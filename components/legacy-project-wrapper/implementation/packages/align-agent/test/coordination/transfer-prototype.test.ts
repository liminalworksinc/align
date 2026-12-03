import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalJsonBytes, redactAndDigest } from "../../src/supervision/coordination/redaction.ts";

// Executable reference model only: fixtures stand for already verified identity and current policy.
// No authentication issuer, browser handoff, transport, persistent store, or production wiring.
type Capability = "pilot1_spec" | "pilot1_artifact";
type Choice = "Allow once" | "Not this" | "Always for this workstream";
type Browser = { kind: "browser"; person: string; sameOrigin: boolean; interactive: boolean; signedInAt: number };
type Device = { kind: "device"; person: string; device: string };
type Actor = Browser | Device | { kind: "agent" | "oauth"; person: string };
type Source = { id: string; version: number; workspace: string; workstream: string; capability: Capability;
  author: string | null; canShare: boolean; text: string };
type Recipient = { id: string; workspace: string; readers: readonly string[]; retention: string; revision: number };
type Scope = {
  author: string; workspace: string; workstream: string; capability: Capability; recipient: Recipient;
};
type Selection = { scope: Scope; device: string; source: string; version: number; digest: string; expiresAt: number;
  bytes: Uint8Array; redactionCount: number };
type Receipt = Scope & { id: number; committedAt: number; outcome: "committed"; redactionCount: number;
  redactionNotice: "secrets removed on this machine first" };
type Grant = { selection: string; consentSeq: number; policyRevision: number; expiresAt: number;
  state: "issued" | "void" | "consumed"; receipt?: Receipt };
type Decision = { choice: Choice; state: "pending" | "revoked" | "used" };
type CommitState = { grants: Map<string, Grant>; decisions: Map<string, Decision>;
  stored: Map<string, Uint8Array>; receipts: Receipt[] };

const MIN = 60_000;
const ITEM_TTL = 72 * 60 * MIN;
const browserWindow = 15 * MIN;
const operation = "store_selection";
const denied = (code: string): never => { throw new Error(code); };
const key = (...parts: string[]) => JSON.stringify(parts);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sameBytes = (left: Uint8Array, right: Uint8Array) => Buffer.from(left).equals(right);
const recipientKey = (r: Recipient) => key(r.id, r.workspace, r.retention, String(r.revision), ...[...r.readers].sort());
const scopeKey = (s: Scope) => key(s.author, s.workspace, s.workstream, s.capability, recipientKey(s.recipient));

class LocalTransferModel {
  now = 30 * MIN;
  #policyRevision = 0;
  #released = new Set<Capability>();
  #devices = new Map<string, string>();
  #sources = new Map<string, Source>();
  #recipients = new Map<string, Recipient>();
  #readers = new Set<string>();
  #ceiling = new Set<string>();
  #sessions = new WeakMap<object, Actor>();
  #consent = new Map<string, { seq: number; enabled: boolean }>();
  #rules = new Set<string>();
  #selections = new Map<string, Selection>(); // model of originating-machine storage only
  #store: CommitState = { grants: new Map(), decisions: new Map(), stored: new Map(), receipts: [] };

  fixtureSession(actor: Actor): object {
    const session = {};
    this.#sessions.set(session, { ...actor });
    return session;
  }
  fixtureRelease(capability: Capability, on: boolean) {
    if (on) this.#released.add(capability);
    else this.#released.delete(capability);
    this.#policyChanged();
  }
  fixtureDevice(device: string, owner?: string) {
    if (owner === undefined) this.#devices.delete(device);
    else this.#devices.set(device, owner);
    this.#policyChanged();
  }
  fixtureSource(source: Source) {
    this.#sources.set(source.id, { ...source });
    this.#policyChanged();
  }
  fixtureRecipient(recipient: Recipient) {
    this.#recipients.set(recipient.id, structuredClone(recipient));
    this.#policyChanged();
  }
  fixtureRead(person: string, workspace: string, workstream: string, allow: boolean) {
    const scope = key(person, workspace, workstream);
    if (allow) this.#readers.add(scope);
    else this.#readers.delete(scope);
    this.#policyChanged();
  }
  fixtureCeiling(workspace: string, capability: Capability, allow: boolean) {
    const scope = key(workspace, capability);
    if (allow) this.#ceiling.add(scope);
    else this.#ceiling.delete(scope);
    this.#policyChanged();
  }
  #policyChanged() {
    // Deliberately conservative in this model: void all outstanding fixture grants.
    this.#policyRevision++;
    for (const grant of this.#store.grants.values()) if (grant.state === "issued") grant.state = "void";
  }
  #authorBrowser(session: object, author: string) {
    const actor = this.#sessions.get(session);
    if (actor?.kind !== "browser" || actor.person !== author || !actor.sameOrigin || !actor.interactive ||
        this.now < actor.signedInAt || this.now - actor.signedInAt >= browserWindow) denied("author_browser_required");
  }
  #device(session: object) {
    const actor = this.#sessions.get(session);
    if (actor?.kind !== "device" || this.#devices.get(actor.device) !== actor.person) return denied("device_required");
    return actor;
  }
  getConsent(device: string, capability: Capability) {
    const current = this.#consent.get(key(device, capability)) ?? { seq: 0, enabled: false };
    return { ...current, nextSeq: current.seq + 1 };
  }
  changeConsent(session: object, device: string, capability: Capability, enabled: boolean, seq: number) {
    const owner = this.#devices.get(device);
    if (owner === undefined) return denied("device_required");
    if (enabled || this.#sessions.get(session)?.kind === "browser") this.#authorBrowser(session, owner);
    else if (this.#device(session).device !== device) return denied("device_required");
    if (!Number.isSafeInteger(seq) || seq <= 0 || seq === Number.MAX_SAFE_INTEGER) return denied("invalid_sequence");
    if (seq > this.getConsent(device, capability).seq) {
      this.#consent.set(key(device, capability), { seq, enabled });
      if (!enabled) {
        // An explicit opt-out cancels unused one-time decisions for that device/capability.
        // A later opt-in does not resurrect them; standing rules are separately removable.
        for (const [id, decision] of this.#store.decisions) {
          const selection = this.#selections.get(id);
          if (decision.choice === "Allow once" && decision.state === "pending" && selection?.device === device &&
              selection.scope.capability === capability) this.#store.decisions.set(id, { ...decision, state: "revoked" });
        }
      }
      this.#policyChanged();
    }
    return this.getConsent(device, capability);
  }
  select(session: object, sourceId: string, recipientId: string): string {
    const actor = this.#device(session);
    const source = this.#sources.get(sourceId);
    const recipient = this.#recipients.get(recipientId);
    if (!source?.canShare || source.author !== actor.person || !recipient || recipient.workspace !== source.workspace) {
      return denied("invalid_selection");
    }
    const prepared = redactAndDigest(source.text);
    if (prepared.status === "refused") return denied(prepared.reason);
    const selection = `local-${this.#selections.size + 1}`;
    this.#selections.set(selection, {
      scope: { author: source.author, workspace: source.workspace, workstream: source.workstream,
        capability: source.capability, recipient: structuredClone(recipient) },
      device: actor.device, source: source.id, version: source.version, digest: prepared.sha256,
      expiresAt: this.now + ITEM_TTL, bytes: prepared.canonicalBytes, redactionCount: prepared.redactionCount,
    });
    return selection;
  }
  localBytes(session: object, id: string) {
    const selection = this.#selection(id);
    if (this.#device(session).device !== selection.device) return denied("device_required");
    return selection.bytes.slice();
  }
  #selection(id: string) {
    const selection = this.#selections.get(id);
    if (!selection) return denied("selection_missing");
    return selection;
  }
  decide(session: object, id: string, choice: Choice) {
    const selected = this.#selection(id);
    this.#authorBrowser(session, selected.scope.author);
    if (this.now >= selected.expiresAt) return denied("selection_expired");
    if (choice !== "Not this") this.#current(selected);
    const prior = this.#store.decisions.get(id);
    if ((prior && prior.state !== "pending") || prior?.choice === "Not this" || this.#store.stored.has(id)) {
      return denied("selection_closed");
    }
    if (choice === "Always for this workstream") this.#rules.add(scopeKey(selected.scope));
    this.#store.decisions.set(id, { choice, state: "pending" });
    if (choice === "Not this" || prior) this.#policyChanged();
  }
  removeRule(session: object, id: string) {
    const { scope } = this.#selection(id);
    this.#authorBrowser(session, scope.author);
    this.#rules.delete(scopeKey(scope));
    this.#policyChanged();
  }
  #current(selected: Selection) {
    const { author, workspace, workstream, capability, recipient } = selected.scope;
    if (!this.#released.has(capability)) return denied("capability_not_released");
    if (!this.#ceiling.has(key(workspace, capability))) return denied("ceiling_denies");
    const source = this.#sources.get(selected.source);
    const currentRecipient = this.#recipients.get(recipient.id);
    if (!source?.canShare || source.version !== selected.version || source.author !== author ||
        source.workspace !== workspace || source.workstream !== workstream || source.capability !== capability ||
        this.#devices.get(selected.device) !== author || !currentRecipient || recipientKey(currentRecipient) !== recipientKey(recipient) ||
        recipient.readers.length === 0 || new Set(recipient.readers).size !== recipient.readers.length ||
        ![author, ...recipient.readers].every(reader => reader !== "*" && this.#readers.has(key(reader, workspace, workstream)))) {
      return denied("current_scope_denies");
    }
  }
  #authority(id: string, selection: Selection) {
    if (this.now >= selection.expiresAt) return denied("selection_expired");
    const prior = this.#store.decisions.get(id);
    if ((prior && prior.state !== "pending") || prior?.choice === "Not this" || this.#store.stored.has(id)) {
      return denied("selection_closed");
    }
    if (prior?.choice === "Allow once") return "once";
    if (!this.#rules.has(scopeKey(selection.scope))) return denied("awaiting_author");
    return "standing";
  }
  issue(session: object, id: string, consentSeq: number): string {
    const selected = this.#selection(id);
    if (this.#device(session).device !== selected.device) return denied("grant_mismatch");
    this.#current(selected);
    const consent = this.getConsent(selected.device, selected.scope.capability);
    if (!consent.enabled || consent.seq !== consentSeq) return denied("consent_denies");
    this.#authority(id, selected);
    for (const [grantId, grant] of this.#store.grants) {
      if (grant.selection === id && grant.state === "issued" && this.now < grant.expiresAt) return grantId;
    }
    const grantId = `fixture-grant-${this.#store.grants.size + 1}`;
    this.#store.grants.set(grantId, { selection: id, consentSeq, policyRevision: this.#policyRevision,
      expiresAt: Math.min(this.now + MIN, selected.expiresAt), state: "issued" });
    return grantId;
  }
  write(session: object, grantId: string, id: string, op: string, incoming: Uint8Array, failBeforeCommit = false): Receipt {
    const actor = this.#device(session);
    const grant = this.#store.grants.get(grantId);
    if (!grant) return denied("grant_missing");
    const selected = this.#selection(grant.selection);
    if (op !== operation || grant.selection !== id || selected.device !== actor.device || selected.scope.author !== actor.person) {
      return denied("grant_mismatch");
    }
    if (grant.state === "void" || grant.policyRevision !== this.#policyRevision) return denied("grant_void");
    this.#current(selected);
    const consent = this.getConsent(selected.device, selected.scope.capability);
    if (!consent.enabled || consent.seq !== grant.consentSeq) return denied("grant_void");
    const bytes = Uint8Array.from(incoming);
    // Only the bounded canonical body is accepted: normalize neither spelling, order nor UTF-8.
    let canonical: Uint8Array;
    try {
      if (bytes.length !== selected.bytes.length) return denied("grant_mismatch");
      canonical = canonicalJsonBytes(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch {
      return denied("grant_mismatch");
    }
    if (!sameBytes(bytes, canonical) || sha256(bytes) !== selected.digest) return denied("grant_mismatch");
    if (grant.receipt) return structuredClone(grant.receipt); // identical, currently authorized lost-reply replay
    if (this.now >= grant.expiresAt) return denied("grant_expired");
    const authorization = this.#authority(id, selected);
    if (this.#store.stored.has(id)) return denied("selection_closed");

    // A synchronous snapshot swap is the model's serialization point. This demonstrates invariants,
    // not durable storage or concurrency guarantees from an actual database/HTTP implementation.
    const next = structuredClone(this.#store);
    const live = next.grants.get(grantId);
    if (live?.state !== "issued") return denied("grant_used");
    const receipt: Receipt = { ...structuredClone(selected.scope), id: next.receipts.length + 1,
      committedAt: this.now, outcome: "committed", redactionCount: selected.redactionCount,
      redactionNotice: "secrets removed on this machine first" };
    live.state = "consumed";
    live.receipt = receipt;
    if (authorization === "once") next.decisions.get(id)!.state = "used";
    next.stored.set(id, bytes);
    next.receipts.push(receipt);
    if (failBeforeCommit) return denied("fixture_write_failed");
    this.#store = next;
    return structuredClone(receipt);
  }
  read(session: object, id: string) {
    const actor = this.#sessions.get(session);
    const { scope } = this.#selection(id);
    if (actor?.kind !== "browser" || !scope.recipient.readers.includes(actor.person) ||
        !this.#readers.has(key(actor.person, scope.workspace, scope.workstream))) return denied("reader_denied");
    return this.#store.stored.get(id)?.slice();
  }
  counters() {
    return { grants: this.#store.grants.size, writes: this.#store.stored.size, receipts: this.#store.receipts.length };
  }
}

function fixture(release = true) {
  const model = new LocalTransferModel();
  const source = { id: "spec", version: 1, workspace: "workspace-A", workstream: "stream-A", capability: "pilot1_spec",
    author: "author", canShare: true,
    text: "A synthetic spec about painting a bench blue, for example by sample.author@example.invalid." } as const;
  const recipient = { id: "audience-A", workspace: source.workspace, readers: ["reader"], retention: "test retention", revision: 1 };
  model.fixtureSource(source);
  model.fixtureRecipient(recipient);
  model.fixtureDevice("device-A", "author");
  model.fixtureDevice("device-B", "author");
  model.fixtureDevice("other-device", "owner");
  for (const person of ["author", "reader", "owner"]) model.fixtureRead(person, source.workspace, source.workstream, true);
  model.fixtureCeiling(source.workspace, source.capability, true);
  if (release) model.fixtureRelease(source.capability, true);
  const signIn = (overrides?: Partial<Browser>) => model.fixtureSession({ kind: "browser", person: "author", sameOrigin: true,
    interactive: true, signedInAt: model.now, ...overrides });
  const author = signIn();
  const device = model.fixtureSession({ kind: "device", device: "device-A", person: "author" });
  const alternateDevice = model.fixtureSession({ kind: "device", device: "device-B", person: "author" });
  const ownerDevice = model.fixtureSession({ kind: "device", device: "other-device", person: "owner" });
  const id = model.select(device, source.id, recipient.id);
  const allowOnce = () => {
    const consent = model.changeConsent(author, "device-A", source.capability, true, 1);
    model.decide(author, id, "Allow once");
    return model.issue(device, id, consent.seq);
  };
  return { model, source, recipient, signIn, author, device, alternateDevice, ownerDevice, id, allowOnce };
}

const fails = (invoke: () => unknown, message: string) => assert.throws(invoke, { message });

test("capabilities default off; an owner ceiling only narrows and is not author approval", () => {
  const f = fixture(false);
  const { model, device, id, author, source } = f;
  model.changeConsent(author, "device-A", "pilot1_spec", true, 1);
  fails(() => model.issue(device, id, 1), "capability_not_released");
  fails(() => model.decide(author, id, "Allow once"), "capability_not_released");
  assert.deepEqual(model.counters(), { grants: 0, writes: 0, receipts: 0 });
  model.fixtureRelease("pilot1_spec", true);
  model.fixtureCeiling(source.workspace, "pilot1_spec", false);
  fails(() => model.issue(device, id, 1), "ceiling_denies");
  model.fixtureCeiling(source.workspace, "pilot1_spec", true);
  fails(() => model.issue(device, id, 1), "awaiting_author");
});

test("only the recent same-origin interactive author browser decides or enables consent", () => {
  const { model, id, device, ownerDevice, signIn } = fixture();
  const forbidden = [device, ownerDevice, signIn({ person: "owner" }), signIn({ sameOrigin: false }),
    signIn({ interactive: false }), signIn({ signedInAt: model.now - browserWindow }), signIn({ signedInAt: model.now + 1 }),
    model.fixtureSession({ kind: "agent", person: "author" }), model.fixtureSession({ kind: "oauth", person: "author" }),
    { kind: "browser", person: "author", signedInAt: model.now, sameOrigin: true, interactive: true }];
  for (const session of forbidden) {
    for (const choice of ["Allow once", "Not this", "Always for this workstream"] as const) {
      fails(() => model.decide(session, id, choice), "author_browser_required");
    }
    fails(() => model.changeConsent(session, "device-A", "pilot1_spec", true, 1), "author_browser_required");
  }
  const recent = signIn({ signedInAt: model.now - browserWindow + 1 });
  model.changeConsent(recent, "device-A", "pilot1_spec", true, 1);
  model.decide(recent, id, "Allow once");
  assert.equal(model.issue(device, id, 1), "fixture-grant-1");
});

test("off dominates a late on; consent is independent by device and capability", () => {
  const { model, id, device, author, alternateDevice, allowOnce } = fixture();
  const grant = allowOnce();
  fails(() => model.changeConsent(alternateDevice, "device-A", "pilot1_spec", false, 8), "device_required");
  assert.deepEqual(model.changeConsent(device, "device-A", "pilot1_spec", false, 8), { seq: 8, enabled: false, nextSeq: 9 });
  for (const seq of [7, 8]) assert.deepEqual(model.changeConsent(author, "device-A", "pilot1_spec", true, seq),
    { seq: 8, enabled: false, nextSeq: 9 });
  for (const seq of [-1, 1.5, Infinity, NaN]) fails(() => model.changeConsent(device, "device-A", "pilot1_spec", false, seq), "invalid_sequence");
  assert.equal(model.getConsent("device-B", "pilot1_spec").seq, 0);
  assert.equal(model.getConsent("device-A", "pilot1_artifact").seq, 0);
  fails(() => model.write(device, grant, id, operation, model.localBytes(device, id)), "grant_void");
  fails(() => model.issue(device, id, 8), "consent_denies");
  model.changeConsent(author, "device-A", "pilot1_spec", true, 9);
  fails(() => model.issue(device, id, 9), "selection_closed");
});

test("Allow once binds exact device, source, selection and redacted bytes; mismatch does not consume", () => {
  const { model, id, source, recipient, device, alternateDevice, author, allowOnce } = fixture();
  const grant = allowOnce();
  const sameSource = model.select(device, source.id, recipient.id);
  const otherDeviceSelection = model.select(alternateDevice, source.id, recipient.id);
  model.changeConsent(author, "device-B", "pilot1_spec", true, 1);
  fails(() => model.issue(alternateDevice, id, 1), "grant_mismatch");
  fails(() => model.issue(device, sameSource, 1), "awaiting_author");
  fails(() => model.issue(alternateDevice, otherDeviceSelection, 1), "awaiting_author");
  // The second device policy change conservatively voids all fixture grants; independent authority can issue again.
  const current = model.issue(device, id, 1);
  assert.notEqual(current, grant);
  assert.equal(model.issue(device, id, 1), current, "retrying issuance does not mint another live grant");
  const bytes = model.localBytes(device, id);
  const redacted = new TextDecoder().decode(bytes);
  assert.match(redacted, /\[redacted\]/);
  assert.doesNotMatch(redacted, /example\.invalid/);
  const wrong = bytes.slice();
  wrong[12] ^= 1;
  const noncanonical = new TextEncoder().encode(` ${redacted}`);
  fails(() => model.write(device, current, id, operation, wrong), "grant_mismatch");
  fails(() => model.write(device, current, id, operation, noncanonical), "grant_mismatch");
  fails(() => model.write(device, current, sameSource, operation, bytes), "grant_mismatch");
  fails(() => model.write(alternateDevice, current, id, operation, bytes), "grant_mismatch");
  fails(() => model.write(device, current, id, "another_operation", bytes), "grant_mismatch");
  assert.equal(model.counters().writes, 0);
  assert.equal(model.write(device, current, id, operation, bytes).redactionCount, 1);
  fails(() => model.issue(device, id, 1), "selection_closed");
});

test("standing rule is exact and removable; Not this cannot fall back to it", () => {
  const { model, id, source, recipient, device, alternateDevice, ownerDevice, author } = fixture();
  const sibling = { ...source, id: "sibling", version: 2, text: "A different explicitly selected test snapshot." };
  const otherCapability = { ...source, id: "artifact", capability: "pilot1_artifact" } as const;
  const otherWorkstream = { ...source, id: "other-stream", workstream: "stream-B" };
  const otherAuthor = { ...source, id: "other-author", author: "owner" };
  const otherWorkspace = { ...source, id: "other-workspace", workspace: "workspace-B" };
  const alternateRecipient = { ...recipient, id: "audience-B", readers: ["owner", "reader"] };
  const otherWorkspaceRecipient = { ...recipient, id: "audience-C", workspace: otherWorkspace.workspace };
  for (const value of [sibling, otherCapability, otherWorkstream, otherAuthor, otherWorkspace]) model.fixtureSource(value);
  for (const value of [alternateRecipient, otherWorkspaceRecipient]) model.fixtureRecipient(value);
  for (const value of [otherWorkstream, otherWorkspace]) {
    for (const person of ["reader", "author"]) model.fixtureRead(person, value.workspace, value.workstream, true);
  }
  model.fixtureCeiling(otherWorkspace.workspace, "pilot1_spec", true);
  model.fixtureRelease("pilot1_artifact", true);
  model.fixtureCeiling(source.workspace, "pilot1_artifact", true);
  model.changeConsent(author, "device-A", "pilot1_spec", true, 1);
  model.changeConsent(author, "device-A", "pilot1_artifact", true, 1);
  model.changeConsent(author, "device-B", "pilot1_spec", true, 1);
  model.changeConsent(fixtureOwner(model), "other-device", "pilot1_spec", true, 1);
  model.decide(author, id, "Always for this workstream");
  for (const [from, src, to] of [[device, otherWorkstream, recipient], [device, otherCapability, recipient],
    [device, source, alternateRecipient], [ownerDevice, otherAuthor, recipient], [device, otherWorkspace, otherWorkspaceRecipient]] as const) {
    const selected = model.select(from, src.id, to.id);
    fails(() => model.issue(from, selected, 1), "awaiting_author");
  }
  const explicitlyCancelled = model.select(device, sibling.id, recipient.id);
  const pending = model.issue(device, explicitlyCancelled, 1);
  model.decide(author, explicitlyCancelled, "Not this");
  fails(() => model.write(device, pending, explicitlyCancelled, operation, model.localBytes(device, explicitlyCancelled)), "grant_void");
  fails(() => model.issue(device, explicitlyCancelled, 1), "selection_closed");
  const standing = model.select(device, sibling.id, recipient.id);
  const standingGrant = model.issue(device, standing, 1);
  assert.equal(model.write(device, standingGrant, standing, operation, model.localBytes(device, standing)).outcome, "committed");
  fails(() => model.issue(device, standing, 1), "selection_closed");
  const selected = model.select(alternateDevice, sibling.id, recipient.id);
  const valid = model.issue(alternateDevice, selected, 1);
  model.removeRule(author, id);
  fails(() => model.write(alternateDevice, valid, selected, operation, model.localBytes(alternateDevice, selected)), "grant_void");
  fails(() => model.issue(alternateDevice, selected, 1), "awaiting_author");
});

function fixtureOwner(model: LocalTransferModel) {
  return model.fixtureSession({ kind: "browser", person: "owner", sameOrigin: true, interactive: true, signedInAt: model.now });
}

test("policy, source version, recipient terms, and current reader changes void outstanding grants", () => {
  const invalidators: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => f.model.fixtureRelease("pilot1_spec", false),
    f => f.model.fixtureCeiling(f.source.workspace, "pilot1_spec", false),
    f => f.model.fixtureSource({ ...f.source, version: 2 }),
    f => f.model.fixtureRecipient({ ...f.recipient, retention: "changed synthetic terms", revision: 2 }),
    f => f.model.fixtureRead("reader", f.source.workspace, f.source.workstream, false),
    f => f.model.fixtureRead("author", f.source.workspace, f.source.workstream, false),
    f => f.model.fixtureSource({ ...f.source, canShare: false }),
  ];
  for (const invalidate of invalidators) {
    const f = fixture();
    const grant = f.allowOnce();
    const bytes = f.model.localBytes(f.device, f.id);
    invalidate(f);
    fails(() => f.model.write(f.device, grant, f.id, operation, bytes), "grant_void");
    assert.equal(f.model.counters().writes, 0);
  }
  const { model, source, recipient, id, device, author } = fixture();
  model.changeConsent(author, "device-A", "pilot1_spec", true, 1);
  model.decide(author, id, "Always for this workstream");
  model.fixtureRecipient({ ...recipient, readers: ["reader", "owner"], revision: 2 });
  const newAudience = model.select(device, source.id, recipient.id);
  fails(() => model.issue(device, id, 1), "current_scope_denies");
  fails(() => model.issue(device, newAudience, 1), "awaiting_author");
});

test("invalid authorship and invalid audiences deny; mostly redacted input never creates a selection", () => {
  const { model, device, author, source, recipient, id } = fixture();
  for (const withheld of [null, "owner"]) {
    model.fixtureSource({ ...source, author: withheld });
    fails(() => model.select(device, source.id, recipient.id), "invalid_selection");
  }
  model.fixtureSource({ ...source, canShare: false });
  fails(() => model.select(device, source.id, recipient.id), "invalid_selection");
  model.fixtureSource({ ...source, text: "synthetic.author@example.invalid" });
  fails(() => model.select(device, source.id, recipient.id), "mostly_redacted");
  model.fixtureSource(source);
  model.changeConsent(author, "device-A", "pilot1_spec", true, 1);
  for (const readers of [[], ["*"], ["reader", "reader"], ["not-a-member"]]) {
    model.fixtureRecipient({ ...recipient, readers });
    fails(() => model.issue(device, id, 1), "current_scope_denies");
    const selected = model.select(device, source.id, recipient.id);
    fails(() => model.decide(author, selected, "Allow once"), "current_scope_denies");
  }
  assert.deepEqual(model.counters(), { grants: 0, writes: 0, receipts: 0 });
});

test("failure rolls back grant, once decision, stored bytes and receipt; overlapping retries commit once", async () => {
  const { model, signIn, device, id, alternateDevice, allowOnce, source } = fixture();
  const grant = allowOnce();
  const bytes = model.localBytes(device, id);
  fails(() => model.write(device, grant, id, operation, bytes, true), "fixture_write_failed");
  assert.deepEqual(model.counters(), { grants: 1, writes: 0, receipts: 0 });
  const writes = await Promise.all(Array.from({ length: 8 }, async () => {
    await Promise.resolve();
    return model.write(device, grant, id, operation, bytes);
  }));
  for (const receipt of writes) assert.deepEqual(receipt, writes[0]);
  assert.deepEqual(model.counters(), { grants: 1, writes: 1, receipts: 1 });
  assert.equal(Object.hasOwn(writes[0], "bytes"), false);
  assert.equal(Object.hasOwn(writes[0], "digest"), false);
  assert.equal(writes[0].redactionNotice, "secrets removed on this machine first");
  const mismatch = bytes.slice();
  mismatch[1] ^= 1;
  fails(() => model.write(device, grant, id, operation, mismatch), "grant_mismatch");
  fails(() => model.write(device, grant, id, "another_operation", bytes), "grant_mismatch");
  fails(() => model.write(alternateDevice, grant, id, operation, bytes), "grant_mismatch");
  const reader = signIn({ person: "reader" });
  assert.deepEqual(model.read(reader, id), bytes);
  fails(() => model.read(signIn({ person: "owner" }), id), "reader_denied");
  model.fixtureRead("reader", source.workspace, source.workstream, false);
  fails(() => model.read(reader, id), "reader_denied");
  fails(() => model.write(device, grant, id, operation, bytes), "grant_void");
  assert.deepEqual(model.counters(), { grants: 1, writes: 1, receipts: 1 });
});

test("revocation takes effect before delayed write; expired authority never commits", () => {
  const revoked = fixture();
  const revokedGrant = revoked.allowOnce();
  const bytes = revoked.model.localBytes(revoked.device, revoked.id);
  revoked.model.fixtureDevice("device-A");
  fails(() => revoked.model.write(revoked.device, revokedGrant, revoked.id, operation, bytes), "device_required");
  assert.equal(revoked.model.counters().writes, 0);

  const { model, device, id, allowOnce } = fixture();
  const grant = allowOnce();
  model.now += MIN;
  fails(() => model.write(device, grant, id, operation, bytes), "grant_expired");
  const fresh = model.issue(device, id, 1);
  assert.notEqual(fresh, grant, "new grant needs the still-live once authorization");
  model.now += ITEM_TTL;
  fails(() => model.issue(device, id, 1), "selection_expired");
  fails(() => model.write(device, fresh, id, operation, bytes), "grant_expired");
  assert.equal(model.counters().writes, 0);
});
