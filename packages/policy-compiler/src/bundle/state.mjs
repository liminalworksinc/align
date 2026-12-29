// What a store may do next. A state is plain data. The only way from one state to the next is an event that this file
// allows, so a reader can check any step again, and a state written by anyone else does not pass.
import { canonical, fields, isHash, isTime, readCanonical, refuse, sha256 } from "./canonical.mjs";
import { ENGINES } from "../compile.mjs";
import { checkTimes } from "./bundle.mjs";
import { checkTrust, rank, verifyStatement } from "./sign.mjs";

const FULL = 10_000; // shares are in hundredths of a percent
const NAMES = {
  rollback: ["state", "from", "to", "reason"],
  revoke: ["bundle", "fallback", "reason"],
  trust: ["state", "trust"],
};
const goodShare = (s) => (Number.isInteger(s) && s >= 0 && s <= FULL ? s : refuse("invalid", "a share is from 0 to 100 percent"));

// May this bundle be the active one, given what this store already knows?
function usable(b, hash, now) {
  if (b.revoked[hash]) refuse("revoked", "this bundle was revoked");
  const meta = b.known[hash] ?? refuse("unknown", "this store never activated that bundle");
  if (!b.trust.accept.includes(meta.profile)) refuse("downgrade", `the signing profile "${meta.profile}" is no longer accepted here`);
  checkTimes(meta, now);
  return meta;
}
function signed(b, e, kind) {
  const p = verifyStatement(Buffer.from(e.statement, "utf8"), { trust: b.trust, role: "approver", kind, names: NAMES[kind] });
  if (rank(p.profile) < b.high.rank) refuse("downgrade", `this store already uses a stronger signing profile than "${p.profile}"`);
  return p;
}

const EVENTS = {
  activate(b, e) {
    const m = e.meta;
    if (e.lane !== "stable" && e.lane !== "candidate") refuse("invalid", "a lane is stable or candidate");
    if (b.name !== null && m.name !== b.name) refuse("name", `this store holds "${b.name}", not "${m.name}"`);
    if (b.revoked[m.bundle]) refuse("revoked", "this bundle was revoked");
    if (!b.trust.accept.includes(m.profile)) refuse("downgrade", `the signing profile "${m.profile}" is not accepted here`);
    if (rank(m.profile) < b.high.rank) refuse("downgrade", `this store already uses a stronger signing profile than "${m.profile}"`);
    if (b.trust.evidence === "required" && !m.evidence) refuse("evidence", "this store takes only bundles whose engines were checked against the rule set");
    checkTimes(m, e.at);
    if (m.sequence <= b.high.sequence) refuse("replay", `bundle ${m.sequence} is not newer than bundle ${b.high.sequence}. Going back needs a signed rollback`);
    const before = Object.values(b.known).filter((k) => k.sequence === m.sequence - 1);
    if (before.length && !before.some((k) => k.bundle === m.previous)) refuse("fork", "this bundle does not follow the one this store has");
    if (m.version < b.high.version) refuse("replay", `rule set version ${m.version} is older than version ${b.high.version}`);
    if (m.version === b.high.version && m.ruleset !== b.high.ruleset) refuse("fork", `there are two different rule sets with version ${m.version}`);
    if (b.withdrawn[m.ruleset] >= m.approved_at) refuse("approval", "this rule set was rolled back. It needs a new approval");
    if (e.lane === "candidate") {
      if (!b.lanes.stable) refuse("invalid", "a staged rollout needs a stable bundle first");
      b.lanes.candidate = { bundle: m.bundle, share: goodShare(e.share) };
    } else b.lanes = { stable: m.bundle, candidate: null };
    b.name = m.name;
    b.known[m.bundle] = m;
    b.high = { sequence: m.sequence, version: m.version, ruleset: m.ruleset, rank: rank(m.profile) };
    b.pins = e.pins;
  },
  share(b, e) {
    if (!b.lanes.candidate) refuse("invalid", "there is no candidate");
    b.lanes.candidate.share = goodShare(e.share);
  },
  promote(b, e) {
    if (!b.lanes.candidate) refuse("invalid", "there is no candidate");
    usable(b, b.lanes.candidate.bundle, e.at);
    b.lanes = { stable: b.lanes.candidate.bundle, candidate: null };
  },
  drop(b) {
    if (!b.lanes.candidate) refuse("invalid", "there is no candidate");
    b.lanes.candidate = null;
  },
  rollback(b, e, sum) {
    const p = signed(b, e, "rollback");
    // Bound to the exact state it was signed for, so it works once.
    if (p.state !== sum || p.from !== b.lanes.stable) refuse("replay", "this rollback was signed for another state of the store");
    if (p.to === p.from) refuse("invalid", "that bundle is already active");
    const to = usable(b, p.to, e.at);
    const from = b.known[p.from];
    if (from && from.ruleset !== to.ruleset) b.withdrawn[from.ruleset] = Math.max(p.at, from.approved_at);
    delete b.withdrawn[to.ruleset];
    b.lanes = { stable: p.to, candidate: null };
  },
  revoke(b, e) {
    const p = signed(b, e, "revoke");
    if (!isHash(p.bundle)) refuse("invalid", "a revocation names a bundle hash");
    if (b.revoked[p.bundle]) refuse("replay", "that bundle is already revoked");
    b.revoked[p.bundle] = { at: p.at, reason: String(p.reason) };
    if (b.lanes.candidate?.bundle === p.bundle) b.lanes.candidate = null;
    // With no fallback the lane is empty and every request is denied.
    if (b.lanes.stable === p.bundle) {
      b.lanes.stable = null;
      try {
        if (p.fallback !== null) b.lanes.stable = usable(b, p.fallback, e.at).bundle;
      } catch {
        // A fallback that cannot be used does not hold up the revocation.
      }
    }
  },
  trust(b, e, sum) {
    const p = signed(b, e, "trust");
    if (p.state !== sum) refuse("replay", "this trust change was signed for another state of the store");
    const low = (t) => Math.min(...t.accept.map(rank));
    checkTrust(p.trust);
    if (low(p.trust) < low(b.trust)) refuse("downgrade", "a store never goes back to a weaker signing profile");
    b.trust = p.trust;
    for (const h of [b.lanes.stable, b.lanes.candidate?.bundle]) if (h && !b.trust.accept.includes(b.known[h].profile)) refuse("downgrade", "an active bundle uses a signing profile the new trust does not accept. Activate a newer bundle first");
  },
  pin(b, e) {
    b.pins = e.pins;
  },
};

const FIELDS = ["format", "n", "prev", "event", "name", "trust", "engines", "lanes", "high", "known", "withdrawn", "revoked", "seen", "pins"];
export function genesis(trust, engines, at) {
  checkTrust(trust);
  if (!engines.length || engines.some((e) => !ENGINES.includes(e))) refuse("invalid", `engines are ${ENGINES.join(", ")}`);
  return {
    format: "align-store/1", n: 0, prev: null, event: { kind: "init", at }, name: null, trust, engines, lanes: { stable: null, candidate: null },
    high: { sequence: 0, version: 0, ruleset: null, rank: 0 }, known: {}, withdrawn: {}, revoked: {}, seen: at, pins: {},
  };
}
export function step(prev, sum, event) {
  if (!isTime(event.at)) refuse("invalid", "an event needs a time");
  if (event.at < prev.seen - 300) refuse("clock", "the clock of this machine went back");
  const b = structuredClone(prev);
  if (!Object.hasOwn(EVENTS, event.kind)) refuse("invalid", `unknown event "${event.kind}"`);
  EVENTS[event.kind](b, event, sum);
  return { ...b, n: prev.n + 1, prev: sum, event, seen: Math.max(prev.seen, event.at) };
}
// On disk a state carries its own checksum, so that damage can be told from a difference.
export function writeState(state) {
  const sum = sha256(canonical(state));
  return { sum, bytes: Buffer.from(canonical({ state, sum })) };
}
export function readState(bytes) {
  const { state, sum } = fields(readCanonical(bytes, "a store state"), ["state", "sum"], "a store state");
  fields(state, FIELDS, "a store state");
  if (state.format !== "align-store/1" || sum !== sha256(canonical(state))) refuse("tampered", "a store state is damaged");
  return { state, sum };
}
export const follows = (a, b) => {
  try {
    return writeState(step(a.state, a.sum, b.state.event)).sum === b.sum;
  } catch {
    return false;
  }
};
