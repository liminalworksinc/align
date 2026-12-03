#!/usr/bin/env node
// LIM-2529 (specs/align/transfer-authorization.md "Released only when switched on"): every route a device token can
// call, and every MCP tool, is classed here by what it may carry. A route that takes anything above metadata must go
// through the release switch (lib/v2/transfer-release.ts, transfer-gate.ts). A new route, a new method on an old one, or a new tool fails
// this check until someone classes it, so a path that accepts content can't be added unnoticed.
// No server. Usage: node scripts/test-transfer-routes.mjs
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
}

// ---- classes ----
const metadata = { kind: "metadata" }; // tier 0: keys, counts, bindings, hashes, receipts
const reads = { kind: "read" }; // returns data to the caller and stores nothing it sends
const narrows = { kind: "narrows" }; // turns sharing off, deletes, stops or revokes: never refused by the switch
const person = { kind: "person" }; // this method takes the browser cookie only, never a device token
/** Carries data above metadata: `gate` must refuse it unless `capability` is released. */
const transfer = (capability, gate) => ({ kind: "transfer", capability, gate });
/** An explicit record outside the spec's capability table; `why` says where it is covered or still open. */
const explicit = (why) => ({ kind: "explicit", why });
/** Not yet as the spec requires; `why` names the check that tracks it. */
const open = (why) => ({ kind: "open", why });

const SHARING = "lib/v2/data-sharing.ts";
const WS = "v2/workspaces/[ws]";
const SESSION = `${WS}/sessions/[key]`;
const OUT_OF_SCOPE = "the spec's Capabilities section puts measure readings and budget-request reasons out of scope";

// Every route file under app/api that accepts a device token on any method, by method.
const ROUTES = {
  "v2/devices/route.ts": { GET: reads },
  "v2/devices/self/data-sharing/route.ts": {
    PUT: open("a device token can still turn a consent on; the spec moves that to a person (pending checks in scripts/test-v2.mjs: 'a device token cannot turn ... on')"),
  },
  "v2/devices/self/route.ts": { DELETE: narrows },
  "v2/directives/[id]/receipts/route.ts": { POST: metadata },
  "v2/directives/route.ts": { GET: reads },
  "v2/me/route.ts": { GET: reads, DELETE: person },
  [`${WS}/activity/route.ts`]: { POST: transfer("activity_names", "lib/v2/activity.ts"), GET: reads }, // hash-only items are metadata
  [`${WS}/allocation/route.ts`]: { GET: reads },
  [`${WS}/asks/route.ts`]: { GET: reads, POST: person },
  [`${WS}/budget-requests/[id]/route.ts`]: { GET: reads },
  [`${WS}/budget-requests/route.ts`]: { GET: reads },
  [`${WS}/data-sharing/route.ts`]: { GET: transfer("suggestion", SHARING), PATCH: person }, // ?for=model-suggestion&phase=dispatch
  [`${WS}/goals/[goal]/change-requests/[id]/evidence/[evidence]/route.ts`]: { DELETE: narrows },
  [`${WS}/goals/[goal]/change-requests/[id]/evidence/route.ts`]: {
    POST: explicit("an evidence link (kind, https URL, label) on a change request; not in the spec's capability table, and whether it needs a grant is not ruled"),
  },
  [`${WS}/goals/[goal]/measures/[measure]/ci-reading/route.ts`]: { POST: explicit(OUT_OF_SCOPE) },
  [`${WS}/goals/[goal]/measures/[measure]/command-reading/route.ts`]: { GET: reads, POST: explicit(OUT_OF_SCOPE) },
  [`${WS}/goals/route.ts`]: { GET: reads, POST: person },
  [`${SESSION}/analysis/route.ts`]: { GET: transfer("finding", SHARING), POST: transfer("finding", SHARING), DELETE: narrows },
  [`${SESSION}/budget/route.ts`]: { GET: reads },
  [`${SESSION}/epochs/route.ts`]: { POST: metadata },
  [`${SESSION}/excerpts/route.ts`]: { GET: transfer("excerpt", "lib/v2/excerpts.ts"), POST: transfer("excerpt", "lib/v2/excerpts.ts") },
  [`${SESSION}/model-check/route.ts`]: { POST: transfer("model_check", SHARING) },
  [`${SESSION}/route.ts`]: {
    PUT: open("the session's `title` (up to 200 characters) is stored without a release check; the CLI always sends null"),
    DELETE: narrows,
  },
  [`${SESSION}/stop-sharing/route.ts`]: { POST: narrows },
  [`${SESSION}/usage/route.ts`]: { POST: metadata },
  [`${SESSION}/work-signals/route.ts`]: { PUT: transfer("activity_names", SHARING) }, // off is never refused
  [`${WS}/spend/home-team/route.ts`]: { GET: reads, PUT: person },
  [`${WS}/spend/teams/route.ts`]: { GET: reads },
  [`${WS}/steering/route.ts`]: { POST: metadata },
  [`${WS}/teams/[team]/budget-requests/route.ts`]: { GET: reads, POST: explicit(OUT_OF_SCOPE) },
  [`${WS}/teams/[team]/budget/route.ts`]: { GET: reads, PUT: person, DELETE: person },
};

// Every MCP tool (lib/mcp/register.ts). An app token or a device token reaches these through app/api/mcp/route.ts.
const MCP_TOOLS = {
  align_list_goals: reads,
  align_get_goal: reads,
  align_list_change_requests: reads,
  align_get_decision_record: reads,
  align_get_directives: reads,
  align_get_limits: reads,
  align_get_asks: reads,
  align_get_brief: reads,
  align_get_goal_activity: open("returns file paths from named activity to a connected app, a reader no release or grant names"),
  align_add_change_request_evidence: explicit("the same evidence link as the v2 route above, for an app token with the changes:evidence scope"),
};

// ---- what is on disk ----
const DEVICE_CREDENTIAL = /\b(deviceAuth|eitherAuth|eitherWrite|bearerOf|deviceFromAccessToken)\b/;
const METHOD = /export const (GET|POST|PUT|PATCH|DELETE)\b/g;
function routeFiles(dir, rel = "") {
  const out = [];
  for (const entry of readdirSync(path.join(ROOT, dir, rel), { withFileTypes: true })) {
    const next = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) out.push(...routeFiles(dir, next));
    else if (entry.name === "route.ts") out.push(next);
  }
  return out;
}
/** Each exported method of a route file with the source up to the next export. */
function methodsOf(source) {
  const marks = [...source.matchAll(METHOD)];
  return Object.fromEntries(marks.map((mark, i) => [mark[1], source.slice(mark.index, marks[i + 1]?.index ?? source.length)]));
}

// The credential helpers this walk knows. A new one in lib/v2/http.ts must be added to DEVICE_CREDENTIAL or left out here.
const helpers = [...read("lib/v2/http.ts").matchAll(/export (?:async )?function (\w+(?:Auth|Write))\(/g)].map((m) => m[1]).sort();
check("the credential helpers in lib/v2/http.ts are the five this check knows (deviceAuth, eitherAuth, eitherWrite, webAuth, webWrite)",
  helpers.join(",") === "deviceAuth,eitherAuth,eitherWrite,webAuth,webWrite", helpers.join(","));

const MCP_ROUTE = "mcp/route.ts";
const onDisk = routeFiles("app/api").filter((file) => file !== MCP_ROUTE && DEVICE_CREDENTIAL.test(read(`app/api/${file}`))).sort();
const unclassed = onDisk.filter((file) => !ROUTES[file]);
const stale = Object.keys(ROUTES).filter((file) => !onDisk.includes(file));
check(`every route that accepts a device token is classed (${onDisk.length} route files)`, !unclassed.length, `class these in scripts/test-transfer-routes.mjs: ${unclassed.join(", ")}`);
check("no classed route has gone or stopped accepting a device token", !stale.length, stale.join(", "));
check("the MCP endpoint accepts a device token and an app token, and its tools are classed below", DEVICE_CREDENTIAL.test(read(`app/api/${MCP_ROUTE}`)));

const summary = {};
for (const file of onDisk.filter((f) => ROUTES[f])) {
  const methods = methodsOf(read(`app/api/${file}`));
  const expected = Object.keys(ROUTES[file]).sort().join(",");
  const found = Object.keys(methods).sort().join(",");
  check(`${file}: its methods are the classed ones (${expected})`, expected === found, `on disk: ${found}`);
  for (const [method, cls] of Object.entries(ROUTES[file])) {
    summary[cls.kind] = (summary[cls.kind] ?? 0) + 1;
    if (cls.kind === "person" && methods[method]) {
      check(`${file} ${method}: takes the browser cookie only`, /\bweb(Write|Auth)\(/.test(methods[method]) && !DEVICE_CREDENTIAL.test(methods[method]), "it reads a device credential");
    }
    if (cls.kind === "transfer") {
      const gate = new RegExp(`\\b(needReleased|unreleased|released)\\("${cls.capability}"`);
      check(`${file} ${method}: ${cls.capability} goes through the release switch in ${cls.gate}`, gate.test(read(cls.gate)), `no release check for ${cls.capability} in ${cls.gate}`);
    }
  }
}

const tools = [...read("lib/mcp/register.ts").matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]).sort();
const unclassedTools = tools.filter((tool) => !MCP_TOOLS[tool]);
const staleTools = Object.keys(MCP_TOOLS).filter((tool) => !tools.includes(tool));
check(`every MCP tool is classed (${tools.length} tools)`, tools.length > 0 && !unclassedTools.length && !staleTools.length, `unclassed: ${unclassedTools.join(", ")}; gone: ${staleTools.join(", ")}`);

// Not failures: what this slice leaves as it found it, said out loud on every run.
for (const [name, cls] of [...Object.entries(ROUTES).flatMap(([file, methods]) => Object.entries(methods).map(([method, c]) => [`${file} ${method}`, c])), ...Object.entries(MCP_TOOLS)]) {
  if (cls.kind === "open" || cls.kind === "explicit") console.log(`NOTE  ${cls.kind === "open" ? "open" : "outside the capability table"}: ${name}: ${cls.why}`);
}
console.log(`\nclassed: ${Object.entries(summary).map(([kind, n]) => `${n} ${kind}`).join(", ")}; ${tools.length} MCP tools`);
console.log(`test-transfer-routes: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
