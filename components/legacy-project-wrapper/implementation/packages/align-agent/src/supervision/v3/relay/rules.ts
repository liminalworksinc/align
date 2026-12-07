// Person rules, server rule registration/reconciliation, approval key, and workspace/person lookup.
import { ALL_ACTIONS, RELAY_ACTIONS } from "../relay-client.ts";
import type { RelayDirectory, RelayRefused } from "../relay-client.ts";
import { currentEnrollment, listRules, requestRule, revokeRules, ruleStillValid } from "../rules.ts";
import { itemHash, personRuleStatement, personSubject as subjectOf } from "../statement.ts";
import { relayMeta, setRelayMeta } from "../store.ts";
import type { DecisionChoice, PersonRuleBinding, RefusalCode, RelayDirection, RuleRecord, SignedDecision } from "../types.ts";
import { fromServer, isAuthStopped, refusal, type ApprovalKeyState, type Named, type PersonRuleView, type Relay, type RuleLink } from "./wire.ts";

export function readBinding(text: string): PersonRuleBinding | null {
  try {
    const b = JSON.parse(text) as PersonRuleBinding;
    return Array.isArray(b.actions) && b.actions.every(a => RELAY_ACTIONS.includes(a)) && typeof b.draftBranch === "boolean" ? b : null;
  } catch { return null; }
}

/** The live standing rule this person signed for one person in one workspace and one direction, or null. */
export function standingRule(relay: Relay, workspace: string, person: string, direction: RelayDirection): { rule: RuleRecord; binding: PersonRuleBinding } | null {
  const subject = subjectOf(workspace, person, direction);
  for (const rule of listRules(relay.rt.db)) {
    if (rule.kind !== "person" || rule.scope !== "always" || rule.subject !== subject) continue;
    const binding = readBinding(rule.binding);
    if (binding) return { rule, binding };
  }
  return null;
}

export function signedOf(relay: Relay, ruleId: string): SignedDecision | null {
  const row = relay.rt.db.prepare("SELECT decision_payload, decision_signature FROM v3_rules WHERE id = ?").get(ruleId) as
    { decision_payload: string; decision_signature: string } | undefined;
  return row ? { payload: row.decision_payload, signature: row.decision_signature } : null;
}

export const linkOf = (relay: Relay, ruleId: string): RuleLink | undefined =>
  relay.rt.db.prepare("SELECT * FROM v3_relay_rules WHERE rule_id = ?").get(ruleId) as unknown as RuleLink | undefined;

/** One approval window at a time, in the order they were asked for. */
function oneWindow<T>(relay: Relay, work: () => Promise<T>): Promise<T> {
  const run = relay.live.window.then(work, work);
  relay.live.window = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Show the person-rule window and store what was signed. The statement names the person, the workspace, the direction
 * and the kinds of request, exactly as the server will rebuild it. `item` names the one request the window is about,
 * or is null when it is about none: what is signed is good for that request and no other, and the server checks it
 * against its own record of the request. Returns the rule, or why there is none.
 */
export async function askPersonRule(relay: Relay, input: {
  workspace: Named; person: Named; direction: RelayDirection; draftBranch: boolean; choices: readonly DecisionChoice[]; item: string | null;
}): Promise<RuleRecord | RefusalCode> {
  const { rt } = relay;
  const { statement, binding } = personRuleStatement({
    person: input.person.label, workspace: input.workspace.label, direction: input.direction, actions: ALL_ACTIONS, draftBranch: input.draftBranch,
  });
  const made = await oneWindow(relay, async () => {
    if (rt.paused()) return "paused" as const;
    return requestRule(rt.db, rt.cfg, rt.helper, {
      kind: "person", subject: subjectOf(input.workspace.id, input.person.id, input.direction), binding, statement, choices: input.choices,
      item: input.item,
    });
  });
  // Only a standing rule is registered with the server. "Allow once" travels with the one request it answers.
  if (typeof made === "string" || made.scope !== "always") return made;
  // A new standing rule replaced the old one for this subject: the old one's server rule goes when this one registers.
  rt.db.prepare(`INSERT INTO v3_relay_rules(rule_id, workspace, person, direction, person_label, workspace_label) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(rule_id) DO NOTHING`).run(made.id, input.workspace.id, input.person.id, input.direction, input.person.label, input.workspace.label);
  return made;
}

/** Drop a local rule that the server will never accept or no longer has, so the person is asked again next time. */
function dropRule(relay: Relay, ruleId: string, reason: string): void {
  try { revokeRules(relay.rt.db, { id: ruleId }, reason, relay.rt.cfg.now()); } catch { /* It stays unregistered and is retried. */ }
  relay.rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(ruleId);
}

/**
 * Register a standing rule with the server by presenting the decision the person signed. Turns requests on for this
 * person in the workspace first: they just approved a rule there. Returns the requests the new rule accepted.
 */
export async function registerRule(relay: Relay, ruleId: string): Promise<{ ok: true; accepted: string[] } | RelayRefused> {
  const { rt, client } = relay;
  const link = linkOf(relay, ruleId);
  const row = rt.db.prepare("SELECT binding, item FROM v3_rules WHERE id = ? AND revoked_at IS NULL").get(ruleId) as
    { binding: string; item: string | null } | undefined;
  const binding = row ? readBinding(row.binding) : null;
  const signed = signedOf(relay, ruleId);
  if (!link || !row || !binding || !signed) return { ok: false, status: 409, code: "rule_gone", message: "That rule no longer exists on this Mac." };
  if (link.remote_id) return { ok: true, accepted: [] };
  const on = await client.setAccount(link.workspace, { opted_in: true });
  if (!on.ok) return on;
  // The window that made the rule may have been about one request. Its hash goes along, so the server can check that
  // what was signed is what it is being shown.
  const about = itemHash(row.item);
  const made = await client.createRule({
    workspace_id: link.workspace, person_id: link.person, direction: link.direction, actions: [...binding.actions].sort(),
    draft_branch: binding.draftBranch, signed, ...(about === null ? {} : { item_sha256: about }),
  });
  if (made.ok) {
    rt.db.prepare("UPDATE v3_relay_rules SET remote_id = ?, registered_at = ? WHERE rule_id = ?").run(made.value.id, rt.cfg.now(), ruleId);
    return { ok: true, accepted: made.value.accepted };
  }
  if (made.code === "decision_used") {
    // The server already took this decision and the answer was lost on the way back. Find the rule it made.
    const listed = await client.rules(link.workspace);
    const mine = listed.ok ? listed.value.find(r => r.person_id === link.person && r.direction === link.direction && r.source === "device" &&
      r.draft_branch === binding.draftBranch && r.actions.length === binding.actions.length) : undefined;
    if (mine) {
      rt.db.prepare("UPDATE v3_relay_rules SET remote_id = ?, registered_at = ? WHERE rule_id = ?").run(mine.id, rt.cfg.now(), ruleId);
      return { ok: true, accepted: [] };
    }
  }
  // An approval the server cannot verify, has used for something else, or that is too old never becomes a rule.
  if (made.code === "decision_invalid" || made.code === "decision_used") dropRule(relay, ruleId, "not_registered");
  return made;
}

/** Tell the server about every local revocation it has not heard, and register rules that are waiting. */
export async function settleRules(relay: Relay): Promise<void> {
  const { rt, client } = relay;
  const gone = rt.db.prepare("SELECT * FROM v3_relay_rules WHERE revoke_pending = 1").all() as unknown as RuleLink[];
  for (const link of gone) {
    const done = link.remote_id ? await client.revokeRule(link.workspace, link.remote_id) : { ok: true as const };
    if (done.ok || (done.status >= 400 && done.status < 500 && !isAuthStopped(done.code))) {
      rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(link.rule_id);
    }
  }
  const waiting = rt.db.prepare("SELECT rule_id FROM v3_relay_rules WHERE remote_id IS NULL AND revoke_pending = 0").all() as { rule_id: string }[];
  for (const { rule_id } of waiting) {
    if (ruleStillValid(rt.db, rule_id)) await registerRule(relay, rule_id);
    else rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(rule_id);
  }
}

/** Local rules the server no longer has (or narrowed away from draft_branch) were changed there, in the browser. They end here too. */
export function reconcileRules(relay: Relay, workspace: string, remote: readonly { readonly id: string; readonly draft_branch?: boolean }[]): void {
  const byId = new Map(remote.map(r => [r.id, r]));
  const links = relay.rt.db.prepare("SELECT * FROM v3_relay_rules WHERE workspace = ? AND remote_id IS NOT NULL AND revoke_pending = 0")
    .all(workspace) as unknown as RuleLink[];
  for (const link of links) {
    const matched = byId.get(link.remote_id!);
    if (!matched) {
      dropRule(relay, link.rule_id, "revoked_on_server");
      continue;
    }
    if (matched.draft_branch === false) {
      const row = relay.rt.db.prepare("SELECT binding FROM v3_rules WHERE id = ? AND revoked_at IS NULL").get(link.rule_id) as { binding: string } | undefined;
      if (row && readBinding(row.binding)?.draftBranch === true) dropRule(relay, link.rule_id, "narrowed_on_server");
    }
  }
}

/** Every standing person rule on this computer. */
export function personRules(relay: Relay): PersonRuleView[] {
  const out: PersonRuleView[] = [];
  for (const rule of listRules(relay.rt.db)) {
    if (rule.kind !== "person" || rule.scope !== "always") continue;
    const binding = readBinding(rule.binding);
    const link = linkOf(relay, rule.id);
    if (!binding || !link || link.revoke_pending) continue;
    out.push({ workspace: link.workspace_label, workspace_id: link.workspace, person: link.person_label, person_id: link.person,
      direction: link.direction, actions: binding.actions, draft_branch: binding.draftBranch, registered: link.remote_id !== null,
      created_at: rule.createdAt });
  }
  return out;
}

/**
 * Forget a person: revoke this computer's rules for them, at once, and tell the server. The local revocation does not
 * wait for the server. Returns how many rules ended.
 */
export async function revokePerson(relay: Relay, input: { workspace: string; person: string; direction?: RelayDirection }): Promise<number> {
  const { rt } = relay;
  const directions: readonly RelayDirection[] = input.direction ? [input.direction] : ["send", "receive"];
  let count = 0;
  for (const direction of directions) {
    count += revokeRules(rt.db, { kind: "person", subject: subjectOf(input.workspace, input.person, direction) }, "revoked_by_person", rt.cfg.now());
    rt.db.prepare("UPDATE v3_relay_rules SET revoke_pending = 1 WHERE workspace = ? AND person = ? AND direction = ?")
      .run(input.workspace, input.person, direction);
  }
  // What had not been shown yet from that person is no longer shown.
  if (directions.includes("receive")) {
    rt.db.prepare(`UPDATE v3_inbox SET state = 'denied' WHERE workspace = ? AND sender = ? AND state IN ('waiting','accepted','ready')`).run(input.workspace, input.person);
  }
  await settleRules(relay);
  return count;
}

/**
 * Let, or stop letting, change requests from one person draft a branch. This is a new standing rule, so it shows the
 * approval window with the new sentence. Returns true when the rule now says what was asked.
 */
export async function setDraftBranch(relay: Relay, input: { workspace: string; person: string; on: boolean }): Promise<boolean> {
  const { rt } = relay;
  if (rt.paused()) throw refusal("paused");
  if (!currentEnrollment(rt.db)) throw refusal("not_enrolled");
  const dir = await directory(relay, input.workspace);
  const person = dir.people.find(p => p.id === input.person);
  if (!person) throw refusal("person_unknown", "That person is not in this workspace.", "Check the name and the workspace, then ask again.");
  const made = await askPersonRule(relay, {
    workspace: dir.workspace, person, direction: "receive", draftBranch: input.on, choices: ["always"], item: null,
  });
  if (typeof made === "string") throw refusal(made);
  const registered = await registerRule(relay, made.id);
  if (!registered.ok) throw fromServer(relay, registered, input.workspace);
  return true;
}

// ---- The approval key and the directory ------------------------------------------------------------------------

/**
 * Make sure the server knows this computer's approval key. A new key is registered only by its owner, in a browser
 * signed in recently: the answer then carries the page to open. `align v3 on` calls this once.
 */
export async function ensureApprovalKey(relay: Relay): Promise<ApprovalKeyState> {
  const enrolled = currentEnrollment(relay.rt.db);
  if (!enrolled) throw refusal("not_enrolled");
  const answer = await relay.client.requestApprovalKey(enrolled.publicKeyX963);
  if (!answer.ok) throw fromServer(relay, answer);
  if (answer.value.registered) return { registered: true };
  return { registered: false, url: `${relay.options.server.replace(/\/+$/, "")}${answer.value.verify_path}`, code: answer.value.code ?? "",
    expires_at: answer.value.expires_at ?? 0 };
}

const onKey = (relay: Relay, workspace: string): string => `relay_on:${relay.options.server}:${workspace}`;

/**
 * Turn requests on for this person in each workspace this computer is paired for, once per workspace. `align v3 on`
 * is the one switch, so a workspace is switched on the first time it is seen and never again: someone who later
 * turns requests off in the browser is not switched back on. After `turnOff` only `turnOn` switches a workspace on
 * again (`again`). Returns how many workspaces were switched on now.
 */
export async function switchOn(relay: Relay, again = false): Promise<number> {
  let count = 0;
  for (const { id } of relay.options.workspaces()) {
    const seen = relayMeta(relay.rt.db, onKey(relay, id));
    if (seen === "1" || (seen !== null && !again)) continue;
    const answer = await relay.client.setAccount(id, { opted_in: true });
    if (answer.ok) { setRelayMeta(relay.rt.db, onKey(relay, id), "1"); count++; }
  }
  return count;
}

/**
 * What `align v3 on` does for requests between people: turn them on in this computer's workspaces and make sure the
 * server knows its approval key. When the key is new the answer carries the page its owner confirms it on.
 */
export async function turnOn(relay: Relay): Promise<ApprovalKeyState> {
  if (!currentEnrollment(relay.rt.db)) throw refusal("not_enrolled");
  const key = await ensureApprovalKey(relay);
  await switchOn(relay, true);
  return key;
}

/** What `align v3 off` does: stop taking and sending requests in this computer's workspaces. Rules stay until revoked. */
export async function turnOff(relay: Relay): Promise<void> {
  for (const { id } of relay.options.workspaces()) {
    const answer = await relay.client.setAccount(id, { opted_in: false });
    if (answer.ok) setRelayMeta(relay.rt.db, onKey(relay, id), "off");
  }
}

export async function directory(relay: Relay, workspace: string): Promise<RelayDirectory> {
  const answer = await relay.client.directory(workspace);
  if (!answer.ok) throw fromServer(relay, answer, workspace);
  reconcileRules(relay, workspace, answer.value.rules);
  return answer.value;
}

export function resolveWorkspace(relay: Relay, wanted: string | undefined): string {
  const all = relay.options.workspaces();
  const pick = wanted?.trim() || relay.options.defaultWorkspace?.() || (all.length === 1 ? all[0].id : "");
  if (!pick) {
    throw refusal("person_unknown", "This computer is paired for more than one workspace, so the request needs one named.", "Name the workspace, then ask again.");
  }
  const byId = all.find(w => w.id === pick);
  if (byId) return byId.id;
  const byName = all.filter(w => w.name.toLowerCase() === pick.toLowerCase());
  if (byName.length === 1) return byName[0].id;
  throw refusal("person_unknown", "This computer is not paired for a workspace with that name.", "Check the workspace name with `align status`, then ask again.");
}

export function resolvePerson(dir: RelayDirectory, wanted: string): Named & { takes_requests: boolean } {
  const key = wanted.trim().toLowerCase();
  const matches = dir.people.filter(p => p.id === wanted.trim() || p.email.toLowerCase() === key);
  const found = matches.length > 0 ? matches : dir.people.filter(p => p.name.toLowerCase() === key);
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    throw refusal("person_unknown", "More than one person in this workspace has that name.", "Use their email address, then ask again.");
  }
  throw refusal("person_unknown", "Nobody in this workspace matches that name or address.", "Check the name and the workspace, then ask again.");
}

export function workspaceLabel(relay: Relay, id: string): string {
  const known = relay.rt.db.prepare("SELECT workspace_label FROM v3_relay_rules WHERE workspace = ? LIMIT 1").get(id) as { workspace_label: string } | undefined;
  if (known) return known.workspace_label;
  const named = relay.options.workspaces().find(w => w.id === id);
  return named ? `${named.name} [${named.id}]` : id;
}
