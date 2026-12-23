// The sender's approval for a request to someone invited by email address (`align ask`).
import { currentEnrollment, consumeOnceRule } from "../rules.ts";
import { inviteeLabel, inviteePerson } from "../statement.ts";
import type { RelayAction, SignedDecision } from "../types.ts";
import { askPersonRule, directory, signedOf } from "./rules.ts";
import { fromServer, refusal, type Relay } from "./wire.ts";

export interface InviteRequest {
  readonly workspace: string;
  /** Lower case, as the server keeps it. */
  readonly email: string;
  /** This computer's id for the request. */
  readonly id: string;
  readonly action: RelayAction;
  readonly digest: string;
  readonly bytes: number;
  /** What the server gets with the link, and shows to anyone who has it. */
  readonly summary: string;
  readonly files: readonly string[];
  /** The exact text of the request with its files, as it leaves this computer once the link is accepted. */
  readonly text: string;
}

/**
 * Ask the person at this computer to approve one invite, and return what they signed. It names the address, the
 * workspace, the kind of request and its exact bytes, and it is good for this one request. There is no "always":
 * accepting adds someone to the workspace, so each invite is its own decision. Before this returns nothing about the
 * request has left this computer. `ruleId` is the authority the later upload goes out under.
 */
export async function approveInvite(relay: Relay, request: InviteRequest): Promise<{ readonly ruleId: string; readonly signed: SignedDecision }> {
  const { rt, client } = relay;
  const running = (): void => { const stopped = rt.stopped(); if (stopped) throw refusal(stopped); };
  running();
  if (!currentEnrollment(rt.db)) throw refusal("not_enrolled");
  const dir = await directory(relay, request.workspace);
  if (!dir.approval_key.registered) {
    throw refusal("relay_refused", "This computer's approval key is not registered with your Align account yet.",
      "Run `align on` and confirm the key in the browser, then ask again.");
  }
  const made = await askPersonRule(relay, {
    workspace: dir.workspace, person: { id: inviteePerson(request.email), label: inviteeLabel(request.email) },
    direction: "send", draftBranch: false, choices: ["once"], actions: [request.action],
    about: {
      purpose: "send", id: request.id, action: request.action, digest: request.digest, bytes: request.bytes, files: request.files,
      summary: request.summary, link: true, text: request.text,
    },
  });
  if (typeof made === "string") throw refusal(made);
  const signed = signedOf(relay, made.id);
  if (!signed || !consumeOnceRule(rt.db, made.id, rt.cfg.now())) throw refusal("decision_consumed");
  if (!dir.account.opted_in) {
    const on = await client.setAccount(request.workspace, { opted_in: true });
    if (!on.ok) throw fromServer(relay, on, request.workspace);
  }
  running();
  return { ruleId: made.id, signed };
}
