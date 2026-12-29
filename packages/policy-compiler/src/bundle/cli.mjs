// polc bundle ...: approve, sign, deploy, roll back and restore. See USAGE.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkMany, readRules } from "../check.mjs";
import { compile, ENGINES, FILE } from "../compile.mjs";
import { RuleSetError } from "../model.mjs";
import { approve, buildBundle, ruleSetBytes, verifyBundle } from "./bundle.mjs";
import { BundleError, canonical, refuse, sha256 } from "./canonical.mjs";
import { verifyLog } from "./log.mjs";
import { opaEval } from "./opa.mjs";
import { decide, DENY } from "./runtime.mjs";
import { checkTrust, newKey, publicKeys, readKey, saveKey } from "./sign.mjs";
import { Store } from "./store.mjs";
import { readTar, writeTar } from "./tar.mjs";

const USAGE = `Usage: polc bundle COMMAND
Keys and trust
  keygen --role approver|builder --id ID --out KEY         writes KEY (private) and KEY.pub
  trust --approver PUB... --builder PUB... --accept PROFILE,... [--require-evidence] --out TRUST
Make a bundle
  approve --rules RULES --key APPROVER_KEY --profile PROFILE --out APPROVAL
  build --rules RULES --approval APPROVAL --trust TRUST --key BUILDER_KEY --profile PROFILE [--previous BUNDLE] [--days 90] [--check] --out BUNDLE
  verify BUNDLE --trust TRUST [--recompile]
  opa-check BUNDLE --trust TRUST                           the real opa program must accept the OPA bundle inside
Run a store
  init --store DIR --trust TRUST [--engines a,b]           prints the store id. Keep it somewhere else
  activate BUNDLE --store DIR [--candidate --percent N] [--recompile]
  percent N | promote | drop   --store DIR                 the staged rollout
  status --store DIR [--history] [--id STORE_ID]
  restore --store DIR [--from BUNDLE]
  accept-engines --store DIR                               after a patched engine program with the same version
  decide --store DIR --engine ENGINE --cases CASES [--lane stable|candidate] [--key-attr principal.id]
  log --store DIR                                          checks the whole decision log
Changes an approver signs. The first command writes the statement, the second applies it
  sign rollback --store DIR --key KEY --profile PROFILE --to HASH --reason TEXT --out FILE
  sign revoke --store DIR --key KEY --profile PROFILE --bundle HASH [--fallback HASH] --reason TEXT --out FILE
  sign trust --store DIR --key KEY --profile PROFILE --trust TRUST --out FILE
  apply rollback|revoke|trust --store DIR --statement FILE
Profiles: classical (Ed25519), post-quantum (ML-DSA-65), hybrid (both). The cryptography here is not a FIPS 140 validated module.
All store commands take --anchor FILE to keep the second copy of the newest state on other storage.`;

const text = { type: "string" };
const flag = { type: "boolean" };
const options = {
  role: text, id: text, out: text, rules: text, key: text, profile: text, approval: text, trust: text, previous: text, days: text, check: flag, accept: text, recompile: flag, "require-evidence": flag,
  approver: { ...text, multiple: true }, builder: { ...text, multiple: true }, store: text, anchor: text, engines: text, candidate: flag, percent: text, history: flag, from: text, engine: text, cases: text,
  lane: text, "key-attr": text, to: text, reason: text, bundle: text, fallback: text, statement: text,
};
const json = (f) => JSON.parse(readFileSync(f, "utf8"));
const bundleFile = (f) => readTar(readFileSync(f));
const print = (x) => new Promise((r) => process.stdout.write(`${typeof x === "string" ? x : JSON.stringify(x)}\n`, r));

// Every compiled artifact, run in its real engine against the reference evaluator.
async function evidence(ruleSet) {
  const { files } = compile(ruleSet);
  const got = await checkMany(ENGINES.map((e) => ({ id: e, ruleSet, engine: e, text: files[FILE[e]] })));
  const engines = Object.fromEntries(got.map((v) => [v.id, { verdict: v.verdict, cases: v.cases, differ: v.differ ?? null, unauthorised: v.unauthorised ?? null }]));
  if (got.some((v) => v.verdict !== "match")) refuse("evidence", `an engine does not match the rule set: ${JSON.stringify(engines)}`);
  return { verdict: "match", method: "polc check", artifacts: sha256(canonical(Object.fromEntries(ENGINES.map((e) => [e, sha256(files[FILE[e]])])))), engines };
}

export async function run(args) {
  let o;
  let pos;
  try {
    ({ values: o, positionals: pos } = parseArgs({ args: args[0] === "bundle" ? args.slice(1) : args, allowPositionals: true, options }));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    return 1;
  }
  const need = (...names) => names.map((n) => o[n] ?? refuse("usage", `--${n} is missing`));
  const share = (p) => (/^\d{1,3}(\.\d{1,2})?$/.test(p ?? "") ? Math.round(Number(p) * 100) : refuse("usage", "a percentage looks like 5 or 12.5"));
  const store = () => new Store(need("store")[0], o.anchor ? { anchor: o.anchor } : {});
  const after = (s) => ({ state: s.state.n, lanes: s.state.lanes, ...(s.warnings?.length ? { warnings: s.warnings } : {}) });
  const save = (bytes) => writeFileSync(need("out")[0], bytes);
  const commands = {
    async keygen() {
      const [role, id, out] = need("role", "id", "out");
      const k = newKey(id, role);
      saveKey(out, k);
      writeFileSync(`${out}.pub`, `${canonical({ format: "align-public-key/1", id, role, keys: publicKeys(k) })}\n`);
    },
    async trust() {
      need("approver", "builder", "accept");
      const read = (files, role) => Object.fromEntries(files.map((f) => {
        const k = json(f);
        return k.role === role ? [k.id, k.keys] : refuse("key", `${f} is not the public key of ${role === "approver" ? "an approver" : "a builder"}`);
      }));
      save(`${canonical(checkTrust({ approvers: read(o.approver, "approver"), builders: read(o.builder, "builder"), accept: o.accept.split(","), evidence: o["require-evidence"] ? "required" : "optional" }))}\n`);
    },
    async approve() {
      const [rules, key, profile] = need("rules", "key", "profile", "out");
      const rs = readRules(rules);
      save(approve(rs, readKey(key, "approver"), { profile }));
      await print({ approved: sha256(ruleSetBytes(rs)), name: rs.name, version: rs.version, rules: rs.rules.length, permits: rs.rules.filter((r) => r.effect === "permit").length });
    },
    async build() {
      const [rules, approval, trust, key, profile] = need("rules", "approval", "trust", "key", "profile", "out");
      if (!/^[1-9]\d{0,3}$/.test(o.days ?? "90")) refuse("usage", "--days is a whole number from 1 to 9999");
      const ruleSet = readRules(rules);
      const t = checkTrust(json(trust));
      const previous = o.previous ? verifyBundle(bundleFile(o.previous), t, { ignoreTime: true }).meta : null;
      const b = await buildBundle({ ruleSet, approval: readFileSync(approval), trust: t, builder: readKey(key, "builder"), profile, previous, days: Number(o.days ?? 90), evidence: o.check ? await evidence(ruleSet) : null });
      const tar = writeTar(b.files);
      save(tar);
      await print({ bundle: b.hash, sequence: b.manifest.sequence, bytes: tar.length, evidence: b.manifest.evidence?.verdict ?? "none" });
    },
    async verify() {
      const v = verifyBundle(bundleFile(pos[1]), checkTrust(json(need("trust")[0])), { recompile: o.recompile });
      await print(v.meta);
    },
    async "opa-check"() {
      const t = checkTrust(json(need("trust")[0]));
      const f = bundleFile(pos[1]);
      const v = verifyBundle(f, t);
      const r = opaEval(f["opa.tar.gz"], t.builders[v.meta.builder].opa, {});
      await print(r);
      return r.accepted ? 0 : 2;
    },
    async init() {
      const [dir, trust] = need("store", "trust");
      const s = Store.init(dir, { trust: checkTrust(json(trust)), ...(o.engines ? { engines: o.engines.split(",") } : {}), ...(o.anchor ? { anchor: o.anchor } : {}) });
      await print({ id: s.id });
    },
    async activate() {
      const r = await store().activate(bundleFile(pos[1]), { lane: o.candidate ? "candidate" : "stable", ...(o.candidate ? { share: share(o.percent) } : {}), recompile: o.recompile });
      await print({ bundle: r.bundle, ...after(r) });
    },
    async percent() {
      await print(after(store().setShare(share(pos[1]))));
    },
    async promote() {
      await print(after(await store().promote()));
    },
    async drop() {
      await print(after(store().drop()));
    },
    async "accept-engines"() {
      await print(after(await store().pin()));
    },
    async status() {
      const s = store();
      const cur = s.load();
      const lanes = {};
      for (const lane of ["stable", "candidate"]) {
        if (!(lane === "stable" ? cur.state.lanes.stable : cur.state.lanes.candidate)) continue;
        try {
          const { meta } = s.active(lane, cur);
          lanes[lane] = { ok: true, bundle: meta.bundle, version: meta.version, profile: meta.profile, expires_at: meta.expires_at };
        } catch (e) {
          lanes[lane] = { ok: false, code: e.code, error: e.message };
        }
      }
      await print({ name: cur.state.name, state: cur.state.n, accept: cur.state.trust.accept, share: cur.state.lanes.candidate?.share ?? null, lanes, revoked: Object.keys(cur.state.revoked) });
      if (o.history || o.id) for (const h of s.history({ id: o.id }).steps) await print(h);
      return lanes.stable?.ok && lanes.candidate?.ok !== false ? 0 : 2;
    },
    async restore() {
      const s = store();
      if (o.from) {
        // A bundle file can only be put back once the states themselves are sound.
        s.restore();
        await print({ repaired: s.repair(bundleFile(o.from)) });
      }
      const r = s.restore();
      await print(r);
      return r.ok ? 0 : 2;
    },
    async decide() {
      const [, engine, cases] = need("store", "engine", "cases");
      const requests = readFileSync(cases, "utf8").split("\n").filter((x) => x.trim());
      const path = o["key-attr"]?.split(".");
      const keys = path && requests.map((r) => String(JSON.parse(r)?.[path[0]]?.[path[1]] ?? ""));
      try {
        for (const d of await decide(store(), { engine, requests, lane: o.lane, keys })) await print(d);
      } catch (e) {
        console.error(`denied: ${e.message}`);
        for (const _ of requests) await print(DENY);
        return 3;
      }
    },
    async log() {
      const count = {};
      const r = verifyLog(store(), (e) => (count[e.decision ?? e.kind] = (count[e.decision ?? e.kind] ?? 0) + 1));
      await print({ ...r, ...count });
    },
    async sign() {
      const [, key, profile] = need("store", "key", "profile", "out");
      if (!["rollback", "revoke", "trust"].includes(pos[1])) refuse("usage", "sign takes rollback, revoke or trust");
      need(...{ rollback: ["to", "reason"], revoke: ["bundle", "reason"], trust: ["trust"] }[pos[1]]);
      save(store().propose(pos[1], readKey(key, "approver"), profile, { ...o, ...(pos[1] === "trust" ? { trust: checkTrust(json(o.trust)) } : {}) }));
    },
    async apply() {
      const [, f] = need("store", "statement");
      if (!["rollback", "revoke", "trust"].includes(pos[1])) refuse("usage", "apply takes rollback, revoke or trust");
      await print(after(await store().apply(pos[1], readFileSync(f))));
    },
  };
  try {
    if (!Object.hasOwn(commands, pos[0] ?? "")) refuse("usage", USAGE);
    return (await commands[pos[0]]()) ?? 0;
  } catch (e) {
    if (e instanceof RuleSetError) console.error(`rejected: ${e.message}`);
    else if (e instanceof BundleError) console.error(e.code === "usage" ? e.message : `refused (${e.code}): ${e.message}`);
    else console.error(`failed: ${e.message}`);
    return e instanceof RuleSetError ? 4 : e.code === "usage" ? 1 : 2;
  }
}
