// Person rules, server rule registration/reconciliation, approval key, and workspace/person lookup.
import { ALL_ACTIONS, RELAY_ACTIONS } from "../relay-client.ts";
import type { RelayDirectory, RelayRefused } from "../relay-client.ts";
import { currentEnrollment, listRules, requestRule, revokeRules, ruleStillValid } from "../rules.ts";
import { SENT_TEXT, itemHash, personRuleStatement, personSubject as subjectOf, relayItem } from "../statement.ts";
import { relayMeta, setRelayMeta } from "../store.ts";
import type { DecisionChoice, PersonRuleBinding, RefusalCode, RelayAction, RelayDirection, RuleRecord, SignedDecision } from "../types.ts";
import {
  IN_SQL, allMarked, fromServer, inRow, mark, refusal, setIn,
  type ApprovalKeyState, type InRow, type Named, type PersonRuleView, type Relay, type RuleLink,
} from "./wire.ts";

export function readBinding(text: string): PersonRuleBinding | null {
  try {
    const b = JSON.parse(text) as PersonRuleBinding;
    return Array.isArray(b.actions) && b.actions.every(a => RELAY_ACTIONS.includes(a)) && typeof b.draftBranch === "boolean" ? b : null;
  } catch { return null; }
}

/**
 * The live standing rule this person signed for one person in one workspace and one direction, or null. A rule with
 * no relay link cannot be registered or revoked through the server, so it does not count: the person is asked again,
 * and what they sign then replaces it.
 */
export function standingRule(relay: Relay, workspace: string, person: string, direction: RelayDirection): { rule: RuleRecord; binding: PersonRuleBinding } | null {
  const subject = subjectOf(workspace, person, direction);
  for (const rule of listRules(relay.rt.db)) {
    if (rule.kind !== "person" || rule.scope !== "always" || rule.subject !== subject || !linkOf(relay, rule.id)) continue;
    const binding = readBinding(rule.binding);
    if (binding) return { rule, binding };
  }
  return null;
}

/**
 * The rule that backs a request now: the one it moved under, or, when the person since signed a new standing rule for
 * the same person and direction, that rule if it still covers this kind of request. Signing again (for example to
 * change the draft-branch setting) is not taking permission back. Null when nothing backs it any more.
 */
export function authorityFor(relay: Relay, ruleId: string, workspace: string, person: string, direction: RelayDirection, action: RelayAction): string | null {
  const { db } = relay.rt;
  if (ruleStillValid(db, ruleId)) return ruleId;
  const was = db.prepare("SELECT kind, subject, scope, revoked_at, revoke_reason FROM v3_rules WHERE id = ?").get(ruleId) as
    { kind: string; subject: string; scope: string; revoked_at: number | null; revoke_reason: string | null } | undefined;
  if (!was || was.kind !== "person" || was.scope !== "always" || was.revoke_reason !== "replaced" || was.revoked_at === null) return null;
  // Every step since must have been a replacement too. Forgetting the person, or a revocation in the browser, ended
  // what came in under the old rule, and a rule signed after that does not bring it back.
  const ended = db.prepare(`SELECT 1 FROM v3_rules WHERE kind = 'person' AND subject = ? AND revoked_at >= ? AND revoke_reason <> 'replaced'
    LIMIT 1`).get(was.subject, was.revoked_at);
  if (ended) return null;
  const now = standingRule(relay, workspace, person, direction);
  return now && now.binding.actions.includes(action) ? now.rule.id : null;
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

/** The one request a window is about, as the window names it. */
export interface About {
  readonly purpose: "send" | "accept" | "release"; readonly id: string; readonly action: RelayAction; readonly digest: string; readonly bytes: number;
  /** The id the person knows the request by, when it is not the server's. */
  readonly shownId?: string;
  /** The summary this computer sends with the request. Only for a send: a sender's words are never shown here. */
  readonly summary?: string;
  /** The request is a link (`align ask`): its summary can be read by anyone who has the link, before anyone accepts. */
  readonly link?: boolean;
  /** The files the request carries, by their names in the folder it was made in. */
  readonly files?: readonly string[];
  /** The exact text that leaves this computer, secrets removed: the message, or the request with its files. */
  readonly text?: string;
}
const KIND_WORDS: Record<RelayAction, string> = { message: "a message", review: "a review request", change: "a change request" };
/**
 * What the window says about the one request it is about, under "exact content". The signed statement cannot carry it
 * (it must match the server's own byte for byte): the challenge's nonce commits to it, and the item hash to the
 * request's id, kind, size and digest. What this person sends is shown word for word. A request sent to them is
 * described by this computer's own facts, never in the sender's words.
 */
function aboutText(about: About): string {
  const what = `${KIND_WORDS[about.action]} of ${about.bytes} bytes, request ${about.shownId ?? about.id}`;
  const text = about.text === undefined ? "" : `${SENT_TEXT}${about.text}`;
  if (about.purpose === "release") return `This releases one request only: ${what}.${text}`;
  const files = about.files?.length ? `\nFiles in it (${about.files.length}): ${about.files.join(", ")}.` : "";
  const rest = about.purpose === "accept"
    ? `\nClosing this without an answer leaves the request waiting. To decline it, run: align decline ${about.shownId ?? about.id}`
    : about.summary === undefined ? ""
      : about.link ? `\nThe Align server gets the summary now, and anyone who has the link can read it: ${about.summary}${about.files?.length ? "\nThe files stay on this computer until the link is accepted." : ""}`
        : `\nThe summary they see before they accept: ${about.summary}`;
  return `Allow once ${about.purpose === "send" ? "sends" : "accepts"} this one request only: ${what}.${files}${rest}${text}`;
}

/**
 * Show the person-rule window and store what was signed. The statement names the person, the workspace, the direction
 * and the kinds of request, exactly as the server will rebuild it. `about` names the one request the window is about,
 * or is null when it is about none: what is signed is good for that request and no other, and the server checks it
 * against its own record of the request. Returns the rule, or why there is none.
 */
export async function askPersonRule(relay: Relay, input: {
  workspace: Named; person: Named; direction: RelayDirection; draftBranch: boolean; choices: readonly DecisionChoice[]; about: About | null;
  /** The kinds of request the statement names. Every kind unless given. */
  actions?: readonly RelayAction[];
}): Promise<RuleRecord | RefusalCode> {
  const { rt } = relay;
  const { statement, binding } = personRuleStatement({
    person: input.person.label, workspace: input.workspace.label, direction: input.direction, actions: input.actions ?? ALL_ACTIONS, draftBranch: input.draftBranch,
  });
  const about = input.about;
  const made = await oneWindow(relay, async () => {
    const stopped = rt.stopped();
    if (stopped) return stopped;
    return requestRule(rt.db, rt.cfg, rt.helper, {
      kind: "person", subject: subjectOf(input.workspace.id, input.person.id, input.direction), binding, statement, choices: input.choices,
      item: about ? relayItem({ purpose: about.purpose, id: about.id, action: about.action, digest: about.digest, bytes: about.bytes }) : null,
      ...(about ? { detail: aboutText(about) } : {}),
    });
  });
  if (typeof made === "string") return made === "decision_cancelled" ? made : rt.stopped() ?? made;
  // Only a standing rule is registered with the server. "Allow once" travels with the one request it answers.
  if (made.scope !== "always") return made;
  // A new standing rule replaced the old one for this subject: the old one's server rule goes when this one registers.
  try {
    rt.db.prepare(`INSERT INTO v3_relay_rules(rule_id, workspace, person, direction, person_label, workspace_label) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO NOTHING`).run(made.id, input.workspace.id, input.person.id, input.direction, input.person.label, input.workspace.label);
  } catch {
    // Without its link the rule could never reach the server. It is ended here, and the person is asked again.
    try { revokeRules(rt.db, { id: made.id }, "not_registered", rt.cfg.now()); } catch { /* standingRule ignores a rule with no link. */ }
    try { revokeStranded(relay, input.workspace.id, input.person.id, input.direction); } catch { /* The disk is failing: nothing more to do here. */ }
    return "record_failed";
  }
  return made;
}

/**
 * A new standing rule ended the older ones for this person on this Mac when it was signed. The server ends them only
 * when the new one registers. When it never will, each older one still live there is marked to be revoked, and
 * settleRules does that.
 */
function revokeStranded(relay: Relay, workspace: string, person: string, direction: RelayDirection): void {
  relay.rt.db.prepare(`UPDATE v3_relay_rules SET revoke_pending = 1 WHERE workspace = ? AND person = ? AND direction = ?
    AND remote_id IS NOT NULL AND rule_id IN (SELECT id FROM v3_rules WHERE revoked_at IS NOT NULL)`).run(workspace, person, direction);
}

/** Drop a local rule that the server will never accept or no longer has, so the person is asked again next time. */
function dropRule(relay: Relay, ruleId: string, reason: string): void {
  try { revokeRules(relay.rt.db, { id: ruleId }, reason, relay.rt.cfg.now()); } catch { /* It stays unregistered and is retried. */ }
  relay.rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(ruleId);
}

/**
 * Register a standing rule with the server by presenting the decision the person signed. With `turnOn`, when the
 * person has just approved the rule in front of them, requests are turned on for them in the workspace first. A retry
 * in the background never does that: they may have turned requests off in the browser since. Returns the requests the
 * new rule accepted.
 */
export async function registerRule(relay: Relay, ruleId: string, turnOn: boolean): Promise<{ ok: true; accepted: string[] } | RelayRefused> {
  const { rt, client } = relay;
  const link = linkOf(relay, ruleId);
  const row = rt.db.prepare("SELECT binding, item FROM v3_rules WHERE id = ? AND revoked_at IS NULL").get(ruleId) as
    { binding: string; item: string | null } | undefined;
  const binding = row ? readBinding(row.binding) : null;
  const signed = signedOf(relay, ruleId);
  if (!link || !row || !binding || !signed) return { ok: false, status: 409, code: "rule_gone", message: "That rule no longer exists on this computer." };
  if (link.remote_id) return { ok: true, accepted: [] };
  if (turnOn) {
    const on = await client.setAccount(link.workspace, { opted_in: true });
    if (!on.ok) return on;
  }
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
    // Without the list nothing is known: the server may hold the rule. The link stays and the next pass looks again.
    if (!listed.ok) return made;
    const mine = listed.value.find(r => r.person_id === link.person && r.direction === link.direction && r.source === "device" &&
      r.draft_branch === binding.draftBranch && r.actions.length === binding.actions.length);
    if (mine) {
      rt.db.prepare("UPDATE v3_relay_rules SET remote_id = ?, registered_at = ? WHERE rule_id = ?").run(mine.id, rt.cfg.now(), ruleId);
      return { ok: true, accepted: [] };
    }
  }
  // An approval the server cannot verify, has used for something else, or that is too old never becomes a rule.
  if (made.code === "decision_invalid" || made.code === "decision_used") {
    // The rule this one replaced already ended on this Mac. This one never registers, so it is revoked on the server.
    // (This rule has no remote id, so the update never touches its own link.)
    revokeStranded(relay, link.workspace, link.person, link.direction);
    dropRule(relay, ruleId, "not_registered");
  }
  return made;
}

/** Tell the server about every local revocation it has not heard, and register rules that are waiting. */
export async function settleRules(relay: Relay): Promise<void> {
  const { rt, client } = relay;
  const gone = rt.db.prepare("SELECT * FROM v3_relay_rules WHERE revoke_pending = 1").all() as unknown as RuleLink[];
  for (const link of gone) {
    let ended = true;
    if (link.remote_id) {
      const done = await client.revokeRule(link.workspace, link.remote_id);
      if (!done.ok && done.status === 0) return; // No answer. The rest would each wait for one too.
      ended = done.ok;
      // Not found may mean the rule is already gone, or that the relay is off for now or this computer lost the
      // workspace. Only the server's own list, read now, tells those apart. Anything else is tried again later.
      if (!done.ok && done.status === 404) {
        const listed = await client.rules(link.workspace);
        ended = listed.ok && !listed.value.some(r => r.id === link.remote_id);
      }
    }
    if (ended) rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(link.rule_id);
  }
  const waiting = rt.db.prepare("SELECT rule_id FROM v3_relay_rules WHERE remote_id IS NULL AND revoke_pending = 0").all() as { rule_id: string }[];
  for (const { rule_id } of waiting) {
    if (ruleStillValid(rt.db, rule_id)) await registerRule(relay, rule_id, false);
    else rt.db.prepare("DELETE FROM v3_relay_rules WHERE rule_id = ?").run(rule_id);
  }
}

/** Send each decline the server has not heard yet. One for a request past its deadline is dropped: it has ended. */
export async function settleDenials(relay: Relay): Promise<void> {
  for (const { id, value: workspace } of allMarked(relay, "deny")) {
    const row = inRow(relay, id);
    if (!row || row.expires_at <= relay.rt.cfg.now()) { mark(relay, "deny", id, null); continue; }
    const answer = await relay.client.decide(workspace, id, "deny");
    if (!answer.ok && answer.status === 0) return;
    if (answer.ok || answer.code === "relay_conflict") mark(relay, "deny", id, null);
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
      created_at: rule.createdAt, given: "here" });
  }
  return out;
}

/** This computer's links to rules on the server, by the server's id for each. */
const linksByRemote = (relay: Relay, workspace: string): Map<string, RuleLink> => new Map((relay.rt.db
  .prepare("SELECT * FROM v3_relay_rules WHERE workspace = ? AND remote_id IS NOT NULL").all(workspace) as unknown as RuleLink[]).map(l => [l.remote_id!, l]));

/**
 * The standing rules that only the Align server has: given in the browser, or on another of this person's computers.
 * They work without this computer's own rules, so whoever lists or ends permissions looks here too. `unread` names
 * each workspace whose list could not be read.
 */
export async function serverRules(relay: Relay): Promise<{ readonly rules: PersonRuleView[]; readonly unread: Named[] }> {
  const rules: PersonRuleView[] = [], unread: Named[] = [];
  for (const { id, name } of relay.options.workspaces()) {
    const dir = await relay.client.directory(id);
    if (!dir.ok) { unread.push({ id, label: name }); continue; }
    reconcileRules(relay, id, dir.value.rules);
    const links = linksByRemote(relay, id);
    for (const rule of dir.value.rules) {
      const link = links.get(rule.id);
      if (link && !link.revoke_pending) continue;
      rules.push({ workspace: dir.value.workspace.label, workspace_id: id, person_id: rule.person_id,
        person: dir.value.people.find(p => p.id === rule.person_id)?.label ?? rule.person_id, direction: rule.direction, actions: rule.actions,
        draft_branch: rule.draft_branch, registered: true, created_at: rule.created_at,
        given: link ? "ended_here" : rule.source === "browser" ? "browser" : "elsewhere" });
    }
  }
  return { rules, unread };
}

/**
 * End what the Align server holds for this person, wherever it was given: every standing rule in a workspace, or the
 * ones for one other person. Returns how many of them this computer did not have, whether the server confirmed that
 * none is left, and whether it answered at all.
 */
export async function endServerRules(relay: Relay, workspace: string, person?: string): Promise<{
  readonly ended: number; readonly confirmed: boolean; readonly answered: boolean;
}> {
  const { client } = relay;
  let answered = true;
  const read = async (): Promise<string[] | null> => {
    const listed = await client.rules(workspace);
    if (listed.ok) return listed.value.filter(r => person === undefined || r.person_id === person).map(r => r.id);
    if (listed.status === 0) answered = false;
    return null;
  };
  const there = await read();
  if (!there) return { ended: 0, confirmed: false, answered };
  const links = linksByRemote(relay, workspace);
  let left = false;
  for (const id of there) {
    const done = await client.revokeRule(workspace, id);
    if (done.ok) continue;
    left = true;
    if (done.status === 0) break;
  }
  // An answer may have been lost, or the rule removed in the browser meanwhile. The server's list, read again, tells.
  const still = left ? await read() : [];
  return { ended: still ? there.filter(id => !still.includes(id) && !links.has(id)).length : 0, confirmed: still?.length === 0, answered };
}

/** `endServerRules` for everyone, in each workspace. Once the server gives no answer it is not asked about the rest. */
export async function endRulesEverywhere(relay: Relay): Promise<{ readonly ended: number; readonly open: Named[] }> {
  let ended = 0, away = false;
  const open: Named[] = [];
  for (const { id, name } of relay.options.workspaces()) {
    if (!away) {
      const there = await endServerRules(relay, id);
      ended += there.ended;
      away = !there.answered;
      if (there.confirmed) continue;
    }
    open.push({ id, label: name });
  }
  return { ended, open };
}

/** Forget a person on this computer: this computer's rules for them end now. The server is still to be told. Returns how many ended. */
export function forgetPersonHere(relay: Relay, input: { workspace: string; person: string; direction?: RelayDirection }): number {
  const { rt } = relay;
  const directions: readonly RelayDirection[] = input.direction ? [input.direction] : ["send", "receive"];
  let count = 0;
  for (const direction of directions) {
    count += revokeRules(rt.db, { kind: "person", subject: subjectOf(input.workspace, input.person, direction) }, "revoked_by_person", rt.cfg.now());
    rt.db.prepare("UPDATE v3_relay_rules SET revoke_pending = 1 WHERE workspace = ? AND person = ? AND direction = ?")
      .run(input.workspace, input.person, direction);
  }
  // What had not been shown yet from that person is no longer shown. Each such request is declined on the server too:
  // one accepted with Allow once or in a browser is not ended by revoking a standing rule, and would still arrive.
  if (directions.includes("receive")) {
    const open = rt.db.prepare(`${IN_SQL} WHERE i.workspace = ? AND i.sender = ? AND i.state IN ('waiting','accepted','ready')`)
      .all(input.workspace, input.person) as unknown as InRow[];
    for (const row of open) { setIn(relay, row.id, "denied"); mark(relay, "deny", row.id, row.workspace); }
  }
  return count;
}

/**
 * Forget a person: revoke this computer's rules for them, at once, and tell the server. The local revocation does not
 * wait for the server. Returns how many rules ended.
 */
export async function revokePerson(relay: Relay, input: { workspace: string; person: string; direction?: RelayDirection }): Promise<number> {
  const count = forgetPersonHere(relay, input);
  await settleRules(relay);
  await settleDenials(relay);
  return count;
}

const draftRepoKey = (relay: Relay, workspace: string, person: string): string => `relay_draft_repo:${relay.options.server}:${workspace}:${person}`;
/** The repository this person picked for the drafts of one other person's change requests, by its id, or null. */
export const draftRepo = (relay: Relay, workspace: string, person: string): string | null => relayMeta(relay.rt.db, draftRepoKey(relay, workspace, person));
/** The pick widens nothing: a draft still needs that repository to be shared and to have a saved permission. */
export function setDraftRepo(relay: Relay, workspace: string, person: string, repoId: string | null): void {
  setRelayMeta(relay.rt.db, draftRepoKey(relay, workspace, person), repoId);
}

/**
 * Let, or stop letting, change requests from one person draft a branch. This is a new standing rule, so it shows the
 * approval window with the new sentence. `actions` are the kinds of request it covers, every kind unless given. It
 * replaces a rule given in the browser. Returns true when the rule now says what was asked.
 */
export async function setDraftBranch(relay: Relay, input: { workspace: string; person: string; on: boolean; actions?: readonly RelayAction[] }): Promise<boolean> {
  const { rt } = relay;
  const stopped = rt.stopped();
  if (stopped) throw refusal(stopped);
  if (!currentEnrollment(rt.db)) throw refusal("not_enrolled");
  const dir = await directory(relay, input.workspace);
  const person = dir.people.find(p => p.id === input.person);
  if (!person) throw refusal("person_unknown", "That person is not in this workspace.", "Check the name and the workspace, then ask again.");
  const made = await askPersonRule(relay, {
    workspace: dir.workspace, person, direction: "receive", draftBranch: input.on, choices: ["always"], about: null, actions: input.actions,
  });
  if (typeof made === "string") throw refusal(made);
  const registered = await registerRule(relay, made.id, true);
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
  const answer = await relay.client.requestApprovalKey(enrolled.publicKeyX963, {
    keyAlg: enrolled.keyAlg,
    assurance: enrolled.assurance,
  });
  if (!answer.ok) throw fromServer(relay, answer);
  if (answer.value.registered) return { registered: true };
  return { registered: false, url: `${relay.options.server.replace(/\/+$/, "")}${answer.value.verify_path}`, code: answer.value.code ?? "",
    expires_at: answer.value.expires_at ?? 0 };
}

/** Whether this computer switched requests on in a workspace ("1") or off ("off"). Null when it has done neither. */
export const onKey = (relay: Relay, workspace: string): string => `relay_on:${relay.options.server}:${workspace}`;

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
