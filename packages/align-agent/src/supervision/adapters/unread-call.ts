// A custom adapter's tool call that Align cannot read or check at all: too large, not JSON, or on a Node too old for Align.
import { blockRuleMayApply } from "../block-rules.ts";
import { layout } from "../paths.ts";
import { loadManifests } from "./manifest.ts";

/** Refuse the call in the adapter's words when a block rule could cover it. False, with nothing written, otherwise. */
export function denyUnreadCall(home: string, operatorHome: string, args: string[], reason: string): boolean {
  const [id, event] = args;
  const events = loadManifests(layout(home).adapters, operatorHome).manifests.get(id)?.hooks?.events;
  if (!events || !Object.hasOwn(events, event) || events[event] !== "pre_tool") return false;
  if (!blockRuleMayApply(home, null, [])) return false;
  process.stdout.write(JSON.stringify({ decision: "deny", deny: true, reason }));
  return true;
}
