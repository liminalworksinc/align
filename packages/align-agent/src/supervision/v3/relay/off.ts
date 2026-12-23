// What `align off` ends on the Align server.
import { setRelayMeta } from "../store.ts";
import { readStanding } from "./handoffs.ts";
import { endServerRules, onKey } from "./rules.ts";
import { OPEN_IN, OPEN_OUT, inRow, isLink, outRow, setIn, setOut, type InRow, type Named, type OutRow, type Relay } from "./wire.ts";

export interface OffReport {
  /** Permissions that ended on the server and that this computer did not have. */
  readonly ended: number;
  /** Requests that were still open here and ended with it: sent to this person, and sent by them. */
  readonly declined: number; readonly withdrawn: number;
  /** Where the server did not confirm all of it, and what may still stand there: requests, or a permission. */
  readonly open: readonly (Named & { readonly requests: boolean; readonly rules: boolean })[];
}

/**
 * Stop taking and sending requests on the server, which ends the open ones, and end every permission for a person,
 * wherever it was given: in this computer's workspaces, or in the ones named. Once the server gives no answer it is
 * not asked about the rest, so a command does not wait for each of them.
 */
export async function turnOff(relay: Relay, only?: readonly string[]): Promise<OffReport> {
  const { db } = relay.rt;
  // The rules themselves ended on this computer before. Their links say so until the server has confirmed it.
  db.prepare("UPDATE v3_relay_rules SET revoke_pending = 1 WHERE rule_id IN (SELECT id FROM v3_rules WHERE revoked_at IS NOT NULL)").run();
  const open: (Named & { requests: boolean; rules: boolean })[] = [], off: string[] = [];
  let ended = 0, away = false;
  for (const { id, name } of relay.options.workspaces()) {
    if (only && !only.includes(id)) continue;
    const left = { id, label: name, requests: true, rules: true };
    if (!away) {
      const answer = await relay.client.setAccount(id, { opted_in: false });
      if (answer.ok) { setRelayMeta(db, onKey(relay, id), "off"); off.push(id); left.requests = false; } else away = answer.status === 0;
    }
    if (!away) {
      const there = await endServerRules(relay, id);
      ended += there.ended;
      away = !there.answered;
      left.rules = !there.confirmed;
      if (there.confirmed) db.prepare("DELETE FROM v3_relay_rules WHERE workspace = ? AND revoke_pending = 1").run(id);
    }
    if (left.requests || left.rules) open.push(left);
  }

  // How the requests that were open ended is the server's to say: one may have arrived or been withdrawn before.
  const received = (db.prepare("SELECT * FROM v3_inbox").all() as unknown as InRow[]).filter(row => off.includes(row.workspace) && OPEN_IN.includes(row.state));
  const sent = (db.prepare("SELECT * FROM v3_outbox").all() as unknown as OutRow[])
    .filter(row => off.includes(row.workspace) && OPEN_OUT.includes(row.state) && !isLink(row));
  if (!away && received.length + sent.length > 0) await readStanding(relay);
  const declined = received.filter(row => inRow(relay, row.id)?.state === "denied");
  const withdrawn = sent.filter(row => outRow(relay, row.id)?.state === "withdrawn");
  for (const row of declined) setIn(relay, row.id, "denied", { note: "Declined when Align was turned off on your computer." });
  for (const row of withdrawn) setOut(relay, row.id, "withdrawn", { note: "Withdrawn when Align was turned off on your computer. It was not delivered." });
  return { ended, open, declined: declined.length, withdrawn: withdrawn.length };
}
