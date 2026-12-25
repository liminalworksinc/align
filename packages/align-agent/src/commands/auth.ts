// Authentication, device pairing/revocation, status, installation, sync, and doctor commands.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { namesHeldLines, settleActivity, uploadActivity, waitingActivity } from "../activity.ts";
import {
  api,
  bindDevice,
  clockWords,
  commitPairing,
  credentialsFile,
  loadCredentials,
  loadPendingRevokes,
  logoutLocked,
  NetworkError,
  rawRequest,
  revokePending,
  revokeState,
  serverIso,
  signedIn,
  SignedOut,
  signedOutWords,
  whileSignedInAs,
  type Credentials,
  type PendingRevoke,
  type RevokeOutcome,
} from "../api.ts";
import { fetchAsks } from "../asks.ts";
import { buildOf, hooksBuildDiffers, hooksBuildWords, NEWEST_BUILD, selfBuild, supersededWords, type BuildMark } from "../build.ts";
import { DEV_SERVER, loadConfig, saveConfig, type Config, type Ctx } from "../context.ts";
import { kvGet, kvSet } from "../db.ts";
import { forgetCursor, pullEndedSessions } from "../directives.ts";
import { loadFeed, loadMe, refreshFeed, refreshMe, takeWorkspacesAdded } from "../goals.ts";
import { DEVICE_SIGNED_OUT, endedState, getShare, readWorkspaceLaunchPolicy, releaseOf, renderEndedShares } from "../hot.ts";
import { ADAPTERS, resolveHarnessPaths } from "../adapters/registry.ts";
import type { BuiltinHarnessId, DoctorCheck } from "../adapters/types.ts";
import { appsNotFound, install, uninstall, type InstallRecord } from "../install.ts";
import { newDeviceKey } from "../keys.ts";
import { inspectLocalTopology, type LocalTopology } from "../local-topology.ts";
import { LEASE_NAMES, staleLease } from "../lease.ts";
import { MIN_NODE } from "../node-version.ts";
import { resolvePaths, type Paths } from "../paths.ts";
import { ENDED_UNREAD, endSharesIfSignedOut, endSharesSignedOut, stoppedByPerson } from "../share.ts";
import { contextAddedLine, readContextCost } from "../shared/context-cost.ts";
import { clean } from "../shared/envelope.ts";
import { readJson } from "../shared/fsx.ts";
import { layout } from "../shared/layout.ts";
import { realDir } from "../shared/rules.ts";
import type { MeFile } from "../shared/types.ts";
import { recordSupervisionHome } from "../supervision/v3/armed.ts";
import { ingestSpool, outboxDepth, syncOnce, type LastSync } from "../sync.ts";
import { VERSION } from "../version.ts";
import { nextShare } from "./choices.ts";
import {
  distDir,
  err,
  feedHolds,
  installState,
  out,
  pad,
  shortTime,
  stableNodePath,
  unuploadedRows,
  UsageError,
} from "./common.ts";

/** A device name the server (or this check) refused, with why in the person's words and what to do (cycle 9). */
const nameRefused = (why: string) => `the device name was refused: ${why}. Pass another with \`align login --name <name>\`.`;
/** A name with nothing a person can read in it: said as that, not as "it is required" (cycle 10, section 5). */
const EMPTY_NAME = "it is blank (nothing is left once spaces and invisible characters are dropped)";
/** What the server drops from a name or reads as a space (lib/v2/validate.ts cleanName): controls, spaces, invisible
 *  format characters (zero-width spaces, joiners, bidirectional marks), lone surrogates and the blank fillers. A name
 *  of only these is blank, refused here before a pairing starts (cycle 11, section 5). */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\s\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]+/gu;

/** Combining marks (variation selectors, the combining grapheme joiner, accents): with no character to sit on they
 *  render as nothing, so a name of only these is blank too (E2E-AGENT cycle 12, section 6). */
const MARKS_ONLY = /\p{M}+/gu;

/** A server address as an origin (scheme, host, port), or the address itself when it isn't a URL. */
function serverOrigin(server: string): string {
  try {
    return new URL(server).origin;
  } catch {
    return server;
  }
}

/** Where `align login`'s server came from, in the order it is chosen (LIM-2504 L1). */
function serverSource(ctx: Ctx, values: { server?: string; dev?: boolean }): string {
  if (values.server) return "from --server";
  if (values.dev) return "from --dev, the local dev server";
  if (ctx.env.ALIGN_SERVER) return "from ALIGN_SERVER";
  if (ctx.env.ALIGN_DEV === "1") return "from ALIGN_DEV=1, the local dev server";
  if (readJson<Partial<Config>>(layout.config(ctx.home))?.server_url) return "saved by an earlier login";
  return "the default";
}

/** A device as the Devices page and `align status` show it: `dv_…` and the last 6 characters of its id. */
export function deviceTag(id: string): string {
  return `dv_…${id.slice(-6)}`;
}

/** kv: a pairing a second `align login` replaced moments after another login paired it (two logins at once, cycle 9). */
const PAIRING_NOTE = "pairing_replaced";
interface PairingNote {
  replaced: string;
  by: string;
  at: string;
}

/**
 * Two `align login`s ran at once and the second replaced (and revoked) the device the first paired, which the first may
 * already have reported as signed in: the next command says once which device this machine is now, and `align status`
 * says it as a status line (cycle 9). Forgotten when this machine is no longer that device (another login or a logout
 * since). Null when there is nothing to say.
 */
export function takePairingNote(ctx: Ctx): string | null {
  const v = kvGet(ctx.db, PAIRING_NOTE);
  if (!v) return null;
  ctx.db.prepare("DELETE FROM kv WHERE key=?").run(PAIRING_NOTE);
  let n: PairingNote;
  try {
    n = JSON.parse(v) as PairingNote;
  } catch {
    return null;
  }
  const c = loadCredentials(ctx.home);
  if (!c || c.signed_out || c.device_id !== n.by) return null;
  const me = loadMe(ctx.home);
  const name = me?.device?.id === c.device_id ? me.device.name : null;
  return `two \`align login\`s ran at once on this machine (${shortTime(n.at)}): device ${n.replaced}, which the other one paired (and may have said it signed in as), was replaced and revoked. This machine is ${name ? `${clean(name, 60)} (${c.device_id})` : `device ${c.device_id}`}.`;
}

/** Another `align login` committed after this one and replaced (and revoked) its device: say so, and which device this
 *  machine is signed in as now, instead of "Signed in". */
function replacedMeanwhile(ctx: Ctx, mine: string): void {
  const now = loadCredentials(ctx.home);
  const as = now && !now.signed_out ? `it is signed in as device ${now.device_id}` : "it is signed out now";
  err(`align: another \`align login\` (or \`align logout\`) on this machine finished while this one did, so device ${mine} it paired is replaced and revoked; ${as}. Run \`align status\` to see which.`);
  process.exitCode = 1;
}

/** Lines for the devices `revokePending` revoked or found revoked already (C4-3, C4-9). */
function revokeLines(o: RevokeOutcome, style: "login" | "sync"): string[] {
  const how = (p: PendingRevoke) => (p.reason === "replaced" ? "which `align login` replaced on this machine" : "which this machine signed out of while the server could not be reached");
  return [
    ...o.revoked.map((p) =>
      style === "sync" && p.reason !== "replaced"
        ? `Revoked the device this machine signed out of while the server could not be reached (${p.device_id}); its sessions stopped sharing there.`
        : `Revoked device ${p.device_id}, ${how(p)}; its sessions stopped sharing there.`,
    ),
    ...o.already.map((p) =>
      style === "sync" && p.reason !== "replaced"
        ? `The device this machine signed out of while the server could not be reached was already revoked (on the web, say); nothing was left to do (${p.device_id}).`
        : `Device ${p.device_id}, ${how(p)}, was already revoked (on the web, say); nothing was left to do.`,
    ),
  ];
}

/** The devices still to revoke, each as what it is. */
function waitingRevokes(list: PendingRevoke[]): string {
  const what = (p: PendingRevoke) => (p.reason === "replaced" ? `${p.device_id}, which \`align login\` replaced` : `${p.device_id}, which this machine signed out of`);
  if (list.length === 1) return list[0].reason === "replaced" ? `device ${what(list[0])}, is revoked` : "the device this machine signed out of is revoked";
  return `the ${list.length} devices this machine no longer uses (${list.map(what).join("; ")}) are revoked`;
}

/**
 * What `align login` says of the live shares of this machine's earlier sign-in that it ended (`lids`), read after the
 * server's `ended_sessions` were applied.
 */
function endedLine(ctx: Ctx, lids: string[]): string {
  const head = `${lids.length} session(s) shared from this machine's earlier sign-in stopped sharing`;
  if (kvGet(ctx.db, ENDED_UNREAD)) return `${head}; the next sync tells each session whether \`::align share\` shares it again.`;
  const again = lids.filter((lid) => !stoppedByPerson(ctx, lid) && endedState(ctx, getShare(ctx, lid))?.reshare).length;
  if (again === lids.length) return `${head}; \`::align share\` in a session shares it again.`;
  const gone = lids.filter((lid) => stoppedByPerson(ctx, lid)).length;
  const away = lids.length - again - gone;
  const parts = [
    again ? `${again} can be shared again (\`::align share\` in the session)` : "",
    gone ? `${gone} stay stopped (their sharing was stopped with Stop sharing on the web)` : "",
    away ? `${away} can't be shared again from here (this sign-in does not reach their workspace)` : "",
  ].filter(Boolean);
  return `${head}: ${parts.join("; ")}.`;
}

async function mentionOtherDevices(ctx: Ctx, server: string, pairedAs: string): Promise<void> {
  try {
    const r = await api(ctx, "GET", "/api/v2/devices");
    if (r.status !== 200 || !Array.isArray(r.json?.devices)) return;
    const list = r.json.devices as { id: string; name: string; created_at: string; last_seen_at: string | null; revoked_at: string | null; current?: boolean }[];
    const mine = list.find((d) => d.current);
    const earlier = new Set(loadPendingRevokes(ctx.home).map((p) => p.device_id));
    const others = list.filter((d) => !d.revoked_at && !d.current && !earlier.has(d.id) && (!mine || d.created_at < mine.created_at));
    if (!others.length) return;
    const named = others.slice(0, 5).map((d) => `${clean(d.name, 60)} (${deviceTag(d.id)}, paired ${shortTime(d.created_at)}, last seen ${shortTime(d.last_seen_at || d.created_at)})`);
    const more = others.length > 5 ? ` and ${others.length - 5} more` : "";
    const line = `Your account has ${others.length} other paired device${others.length === 1 ? "" : "s"}: ${named.join(", ")}${more}. This machine is ${mine ? `${clean(mine.name, 60)} (${deviceTag(mine.id)})` : `device ${pairedAs}`}. Revoke any other you no longer use at ${server}/app/devices.`;
    await whileSignedInAs(ctx, pairedAs, () => out(line));
  } catch {
    /* only a hint */
  }
}

export async function cmdLogin(ctx: Ctx, argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { server: { type: "string" }, dev: { type: "boolean" }, name: { type: "string" } }, allowPositionals: false });
  if (values.server && values.dev) throw new UsageError("pass --server <url> or --dev, not both");
  if (values.name !== undefined && !values.name.replace(INVISIBLE, "").replace(MARKS_ONLY, "")) throw new UsageError(nameRefused(EMPTY_NAME));
  const server = (values.server || (values.dev ? DEV_SERVER : ctx.config.server_url)).replace(/\/$/, "");
  out(`Pairing with ${serverOrigin(server)} (${serverSource(ctx, values)}).`);
  const deviceName = values.name || ctx.config.device_name || `${os.userInfo().username}'s ${os.hostname().replace(/\.local$/, "")}`;
  const chosen = values.name ? "." : `${ctx.config.device_name ? "" : " (your user name and the computer's name)"}. To send another, run \`align login --name <name>\`.`;
  out(`Name sent to Align for this computer: ${deviceName}${chosen}`);
  if (loadPendingRevokes(ctx.home).length) revokeLines(await revokePending(ctx), "login").forEach((l) => out(l));
  const key = newDeviceKey();
  const before = loadCredentials(ctx.home);
  const replacing = () => {
    const now = loadCredentials(ctx.home);
    return now && now.server_url.replace(/\/$/, "") === server ? now.device_id : null;
  };
  const a = await rawRequest(server, "POST", "/api/v2/device/authorize", { body: { device_name: deviceName, public_key: key.publicKeyB64 } });
  if (a.status === 429) {
    const secs = Number(a.headers.get("retry-after") ?? a.json?.retry_after);
    const said = typeof a.json?.message === "string" && /try again in/i.test(a.json.message) ? clean(a.json.message, 300) : "";
    const wait = Number.isFinite(secs) && secs > 0 ? ` Try again in ${Math.max(1, Math.ceil(secs / 60))} minute${Math.ceil(secs / 60) > 1 ? "s" : ""}.` : " Try again later.";
    throw new Error(`could not start pairing this device: ${said || `too many device pairings were started recently.${wait}`}`);
  }
  if (a.status === 400 && typeof a.json?.message === "string" && /^device_name /.test(a.json.message)) throw new UsageError(nameRefused(a.json.message === "device_name is required" ? EMPTY_NAME : a.json.message.replace(/^device_name /, "it ")));
  if (a.status !== 200 || !a.json?.device_code) {
    const said = a.json?.message || a.json?.error;
    if (a.status !== 200 && said) throw new Error(`the Align server at ${serverOrigin(server)} could not start pairing this device: ${clean(said, 300)} (HTTP ${a.status})`);
    throw new UsageError(`${serverOrigin(server)} did not answer as an Align server does (HTTP ${a.status}). Pass the address your browser shows for Align, for example \`align login --server ${DEV_SERVER}\` when it runs on this computer.`);
  }
  const { device_code, user_code, verification_uri } = a.json;
  let interval = Number(a.json.interval || 5);
  const expiresAt = Date.now() + Number(a.json.expires_in || 600) * 1000;
  // By address: the server is saved only once a device is connected, so a bare `align login` could go to another one.
  const expired = `the code expired; run \`align login --server ${serverOrigin(server)}\` again`;
  let pairedAs: string | null = null;
  let endedLids: string[] = [];
  let concurrent: string | null = null;
  let replacedDevice: string | null = null;
  const earlierName = readJson<MeFile>(layout.me(ctx.home))?.device?.name ?? null;
  const link = `${verification_uri}?code=${encodeURIComponent(user_code)}`;
  out(`To connect this device, open ${link} and enter the code ${user_code}`);
  out(`On that page: check the code matches ${user_code} (press Look up if no device is shown), tick the workspaces this device may use, and press Approve. Keep this terminal open: it carries on by itself once you approve, and names you and this device once it is connected.`);
  out(`Approving needs a sign-in from the last 15 minutes in that browser: if the page asks you to sign in again, do so. This command waits until the device is approved (the code is good for ${Math.round(Number(a.json.expires_in || 600) / 60)} minutes).`);
  if (!ctx.env.ALIGN_NO_BROWSER && process.platform === "darwin") execFile("open", [link], () => undefined);
  const scale = Number(ctx.env.ALIGN_DEVICE_POLL_SCALE_MS || 1000);
  // A poll whose answer never came may have been the one with the sign-in. The server gives it again; servers up to 0.5.0
  // say the code expired, which would be a wrong reason here.
  let unanswered = false;
  for (;;) {
    if (Date.now() > expiresAt) throw new Error(expired);
    await new Promise((r) => setTimeout(r, interval * scale));
    let t;
    try {
      const replaces = replacing();
      t = await rawRequest(server, "POST", "/api/v2/device/token", { body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code, ...(replaces ? { replaces } : {}) } });
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
      unanswered = true;
      continue;
    }
    // Also a 200 whose body was cut off on the way: the approval is spent on the server, which gives it again.
    if (t.status >= 500 || (t.status === 200 && !t.jsonParsed)) {
      unanswered = true;
      continue;
    }
    if (t.status === 200 && t.json?.access_token) {
      const creds: Credentials = {
        server_url: server,
        device_id: t.json.device_id,
        access_token: t.json.access_token,
        access_expires_at: new Date(Date.now() + Number(t.json.expires_in || 3600) * 1000).toISOString(),
        refresh_token: t.json.refresh_token,
        user: t.json.user || null,
      };
      const { replaced, committed: ended } = await commitPairing(ctx, creds, key.pem, () => {
        const live = (ctx.db.prepare("SELECT local_id FROM shares WHERE state IN ('shared','pending','suspended')").all() as { local_id: string }[]).map((r) => r.local_id);
        kvSet(ctx.db, ENDED_UNREAD, new Date().toISOString());
        if (!replacing()) forgetCursor(ctx);
        endSharesSignedOut(ctx, "login");
        return live;
      });
      renderEndedShares(ctx);
      if (replaced && replaced !== (before && !before.signed_out ? before.device_id : null)) {
        concurrent = replaced;
        kvSet(ctx.db, PAIRING_NOTE, JSON.stringify({ replaced, by: creds.device_id, at: new Date().toISOString() } satisfies PairingNote));
      }
      bindDevice(ctx, creds.device_id);
      saveConfig(ctx.home, { server_url: server });
      ctx.config.server_url = server;
      if (replaced) {
        const o = await revokePending(ctx);
        if (o.pending.some((p) => p.device_id === replaced)) {
          err(`align: could not revoke this machine's earlier device ${replaced}. Align revokes it the next time it reaches the server (the next \`align sync\`); until then its sessions still show as shared there.`);
        }
      }
      endedLids = ended;
      replacedDevice = replaced || null;
      pairedAs = creds.device_id;
      break;
    }
    const code = t.json?.error;
    if (code === "authorization_pending") continue;
    if (code === "slow_down") {
      interval += 5;
      continue;
    }
    if (code === "access_denied") throw new Error("the request was denied in the browser");
    if (code === "expired_token")
      throw new Error(unanswered && Date.now() < expiresAt ? `the connection dropped while the server was answering, so the approval did not reach this computer; run \`align login --server ${serverOrigin(server)}\` again` : expired);
    throw new Error(`device token failed: ${t.status} ${code || ""}`);
  }
  try {
    await pullEndedSessions(ctx);
  } catch {
    /* the next pass */
  }
  let me;
  try {
    me = await refreshMe(ctx);
  } catch (e) {
    if (endedLids.length) out(endedLine(ctx, endedLids));
    if (e instanceof SignedOut) return replacedMeanwhile(ctx, pairedAs!);
    throw e;
  }
  const name = me.device?.name || deviceName;
  const said = () => {
    out(`Signed in as ${me.user.name} <${me.user.email}> on device ${name}.`);
    if (replacedDevice && !concurrent && earlierName === name) out(`This login replaced this machine's earlier device, so it keeps that device's name (the approval page may have shown it with a number added).`);
    if (concurrent) out(`Another \`align login\` on this machine paired device ${concurrent} while this one waited; this login replaced it, so this machine is ${clean(name, 60)} (${pairedAs}).`);
  };
  if (!(await whileSignedInAs(ctx, pairedAs!, said))) {
    if (endedLids.length) out(endedLine(ctx, endedLids));
    return replacedMeanwhile(ctx, pairedAs!);
  }
  for (const w of me.workspaces) {
    out(`  workspace ${w.name} (${w.id}), role ${w.role}`);
    try {
      await refreshFeed(ctx, w.id);
      await fetchAsks(ctx, w.id);
    } catch {
      /* feed later */
    }
  }
  if (endedLids.length) out(endedLine(ctx, endedLids));
  await mentionOtherDevices(ctx, server, pairedAs!);
  if (!me.workspaces.length) return;
  if (installState(ctx).hash === "not installed") return out("Connected. Next: `align install` adds Align to the coding apps on this computer.");
  out("Connected.");
  nextShare(ctx).forEach((l) => out(l));
}

export async function cmdLogout(ctx: Ctx): Promise<void> {
  const signed = loadCredentials(ctx.home);
  if (signed && !signed.signed_out) {
    try {
      ingestSpool(ctx);
      settleActivity(ctx);
      await uploadActivity(ctx);
    } catch {
      /* the sign-out goes on */
    }
  }
  let res;
  try {
    res = await logoutLocked(ctx, () => endSharesSignedOut(ctx));
  } catch (e) {
    if (e instanceof NetworkError && /lock busy/.test(e.message)) {
      throw new Error("could not sign out: another Align command is changing this machine's sign-in (an `align login` finishing, say); nothing was changed. Run `align logout` again.");
    }
    throw e;
  }
  const c = res.device;
  if (!c) return out("Not signed in.");
  const now = loadCredentials(ctx.home);
  if (!now?.signed_out || now.device_id !== c.device_id || fs.existsSync(layout.deviceKey(ctx.home))) {
    throw new Error(`could not sign out: this machine still holds the sign-in of device ${now?.device_id ?? "?"}. Run \`align logout\` again.`);
  }
  out("Signed out. Tokens and the device key were removed; local metering continues.");
  const ended = res.after ?? 0;
  const blocked = ctx.db
    .prepare(
      `SELECT 1 FROM shares s WHERE s.state='stopped' AND s.error=?
         AND (EXISTS (SELECT 1 FROM latches l WHERE l.local_id=s.local_id AND l.stopped=1) OR EXISTS (SELECT 1 FROM holds h WHERE h.local_id=s.local_id AND h.held=1)) LIMIT 1`,
    )
    .get(DEVICE_SIGNED_OUT);
  if (ended) {
    out(
      `${ended} shared session(s) stopped sharing.${blocked ? " Sessions stopped or held from the web stay blocked: after `align login`, `::align share` in such a session shares it again, and then the web can lift the stop or hold." : ""}`,
    );
  }
  if (!res.revoked) {
    err(
      `align: could not reach ${c.server_url} to revoke this device. Align revokes it the next time it reaches the server (the next \`align sync\` or \`align login\`); until then its sessions still show as shared there. You can also revoke it at ${c.server_url}/app/devices.`,
    );
  }
}

function formatUsdMicros(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

export async function cmdStatus(ctx: Ctx, argv: string[] = []): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { json: { type: "boolean" } }, allowPositionals: false });
  ingestSpool(ctx);
  endSharesIfSignedOut(ctx);
  const c = loadCredentials(ctx.home);
  const st = installState(ctx);
  const last = readJson<LastSync>(layout.lastSync(ctx.home));
  const who = loadMe(ctx.home)?.user || c?.user;
  const meNow = loadMe(ctx.home);
  const devName = meNow?.device?.id === c?.device_id ? meNow?.device?.name : null;
  const shares = ctx.db.prepare("SELECT state, COUNT(*) AS n FROM shares GROUP BY state").all() as { state: string; n: number }[];
  const unpriced = ctx.db.prepare("SELECT unpriced, COUNT(*) AS n FROM requests WHERE unpriced IS NOT NULL GROUP BY unpriced").all() as { unpriced: string; n: number }[];
  const noPrice = ctx.db.prepare("SELECT model, COUNT(*) AS n FROM requests WHERE unpriced='unknown_model' AND model<>'antigravity-checkpoint' GROUP BY model ORDER BY n DESC, model").all() as { model: string; n: number }[];
  const latched = (ctx.db.prepare("SELECT COUNT(*) AS n FROM latches WHERE stopped=1").get() as { n: number }).n;
  const holds = ctx.db.prepare("SELECT local_id, goal_id, json FROM holds WHERE held=1").all() as { local_id: string; goal_id: string; json: string }[];
  const fromFeed = feedHolds(ctx);
  const pending = (ctx.db.prepare("SELECT COUNT(*) AS n FROM goal_requests WHERE state='pending'").get() as { n: number }).n;
  const folder = realDir(process.cwd());
  const folders = new Map<string, string>([[process.cwd(), folder], [folder, folder]]);
  const resolved = (cwd: string) => {
    if (!folders.has(cwd)) folders.set(cwd, realDir(cwd));
    return folders.get(cwd)!;
  };
  const here = (ctx.db.prepare("SELECT local_id, cwd FROM sessions ORDER BY COALESCE(last_active, created_at) DESC").all() as { local_id: string; cwd: string | null }[])
    .find((s) => s.cwd && resolved(s.cwd) === folder);
  const contextAdded = here ? readContextCost(ctx.home, here.local_id).context_added : null;
  const topology = await inspectLocalTopology(ctx.env, { distDir: distDir() });

  if (values.json) {
    out(
      JSON.stringify(
        {
          version: VERSION,
          paths: topology.paths,
          workspace: {
            home: ctx.home,
            signedIn: !!(c && !c.signed_out),
            signedOutReason: c?.signed_out ? c.signed_out_reason ?? null : null,
            serverUrl: c?.server_url ?? ctx.config.server_url,
            identity: c && !c.signed_out ? { name: who?.name ?? null, email: who?.email ?? null, deviceId: c.device_id, deviceName: devName } : null,
            pendingRevokes: loadPendingRevokes(ctx.home).length,
            lastSync: last,
            hooks: st,
            outboxPending: outboxDepth(ctx),
            shares: Object.fromEntries(shares.map((s) => [s.state, s.n])),
            unpriced: Object.fromEntries(unpriced.map((u) => [u.unpriced, u.n])),
            unpricedModels: Object.fromEntries(noPrice.map((m) => [m.model, m.n])),
            latchedSessions: latched,
            heldSessions: new Set([...holds.map((h) => h.local_id), ...fromFeed.map((f) => f.local_id)]).size,
            pendingRequests: pending,
            contextAdded,
          },
          coordination: topology.v3,
          service: topology.service,
          links: topology.links,
          warnings: topology.warnings,
        },
        null,
        2,
      ),
    );
    return;
  }

  out(`Align ${VERSION}  home ${ctx.home}`);
  if (c && !c.signed_out) out(`  Identity:   ${who?.name || "?"} <${who?.email || "?"}> device ${devName ? `${clean(devName, 60)} (${c.device_id})` : c.device_id} on ${c.server_url}`);
  else out(`  Identity:   signed out${c?.signed_out_reason ? ` (${signedOutWords(c.signed_out_reason)})` : ""}; local metering only`);
  const note = takePairingNote(ctx);
  if (note) out(`  Pairing:    ${note.charAt(0).toUpperCase()}${note.slice(1)}`);
  if (c && !c.signed_out && c.clock_offset_ms) {
    out(`  Clock:      this computer's clock is ${clockWords(c.clock_offset_ms)} the server's; Align sends times on the server's clock. Set the system clock to update automatically.`);
  }
  for (const p of loadPendingRevokes(ctx.home)) {
    const why = p.reason === "replaced" ? `replaced by \`align login\` ${shortTime(p.since)} and not revoked yet (${p.server_url} could not be told)` : `signed out ${shortTime(p.since)} while ${p.server_url} could not be reached`;
    out(`  Revoke:     pending for device ${p.device_id}, ${why}; the next \`align sync\` or \`align login\` revokes it`);
  }
  out(`  Last sync:  ${last ? `${shortTime(last.at)} (${last.ms} ms)` : "never"}`);
  if (last?.error) out(`  Server:     unreachable since ${shortTime(last.error_since || last.at)}: ${last.error}; ${unuploadedRows(ctx)} usage rows wait to upload`);
  const extraHooks = [
    topology.hooks.antigravity !== "not installed" ? `Antigravity ${topology.hooks.antigravity}` : null,
    topology.hooks.cursor !== "not installed" ? `Cursor ${topology.hooks.cursor}` : null,
    topology.hooks.gemini !== "not installed" ? `Gemini CLI ${topology.hooks.gemini}` : null,
    topology.hooks.opencode !== "not installed" ? `OpenCode ${topology.hooks.opencode}` : null,
  ].filter(Boolean);
  const extraHooksText = extraHooks.length ? `; ${extraHooks.join("; ")}` : "";
  const notFound = appsNotFound(readJson<InstallRecord>(layout.install(ctx.home))?.harnesses ?? [], ctx.paths, ctx.env);
  const missing = notFound.length ? `; ${notFound.join(" and ")} not found on this computer` : "";
  out(`  Hooks:      Claude Code ${st.claude}; Codex ${st.codex}${extraHooksText}; hook file ${st.hash}${missing}`);
  out(`  Outbox:     ${outboxDepth(ctx)} pending`);
  out(`  Shares:     ${shares.length ? shares.map((s) => `${s.n} ${s.state}`).join(", ") : "none (all sessions private)"}`);
  for (const line of namesHeldLines(ctx)) out(`  File names: ${line}`);
  out(`  Unpriced:   ${unpriced.length ? unpriced.map((u) => `${u.n} ${u.unpriced}`).join(", ") : "0"}`);
  if (noPrice.length) {
    out(`  No price:   ${noPrice.slice(0, 5).map((m) => `${clean(m.model, 60)} (${m.n})`).join(", ")}${noPrice.length > 5 ? `, and ${noPrice.length - 5} more models` : ""}; their tokens are counted and their cost is left out of every estimate`);
  }
  const unread = signedIn(ctx.home) && !!kvGet(ctx.db, ENDED_UNREAD);
  const stuck = (e: { stuck: number; again: number; release: number; login: number; stop: boolean }) =>
    (e.again ? `; ${e.again} can be shared again (${unread ? "run `align sync` first, then " : ""}\`::align share\` in the session), after which the web can lift it` : "") +
    (e.login
      ? `; ${e.login} can be shared again once this machine is signed in (\`align login\`, then \`::align share\` in the session), after which the web can lift it${e.stop ? "" : ", or freed now with \`align stop-sharing <session>\`"}`
      : "") +
    (e.release ? `; ${e.release} can still be released from the web (sharing ended, but the release reaches it) or freed with \`align stop-sharing <session>\`` : "") +
    (e.stuck
      ? e.stop
        ? `; ${e.stuck} can't be lifted any more (sharing ended): ${e.stuck > 1 ? "those sessions stay" : "that session stays"} stopped, and a new session is not`
        : `; ${e.stuck} can't be lifted from the web any more (sharing ended): \`align stop-sharing <session>\` unblocks each`
      : "");
  const endedOf = (table: "latches" | "holds", flag: "stopped" | "held") => {
    const lids = (ctx.db.prepare(`SELECT DISTINCT x.local_id AS lid FROM ${table} x JOIN shares s ON s.local_id=x.local_id WHERE x.${flag}=1 AND s.state IN ('stopped','error')`).all() as { lid: string }[]).map((r) => r.lid);
    const again = lids.filter((lid) => endedState(ctx, getShare(ctx, lid))?.reshare).length;
    const login = lids.filter((lid) => endedState(ctx, getShare(ctx, lid))?.login).length;
    const release = table === "holds" ? lids.filter((lid) => !endedState(ctx, getShare(ctx, lid))?.reshare && releaseOf(ctx, lid, getShare(ctx, lid))).length : 0;
    return { stuck: lids.length - again - release - login, again, release, login, stop: table === "latches" };
  };
  if (latched) out(`  Stop latch: ${latched} session(s) stopped${stuck(endedOf("latches", "stopped"))}; see \`align latch status\``);
  if (holds.length || fromFeed.length) {
    const goals = [...new Set([...holds.map((h) => (JSON.parse(h.json) as { goal_title: string }).goal_title), ...fromFeed.map((f) => f.goal_title)].map((t) => `"${clean(t, 80)}"`))];
    const early = fromFeed.length ? ` (${fromFeed.length} from the cached goals, before the hold reaches them)` : "";
    const sessions = new Set([...holds.map((h) => h.local_id), ...fromFeed.map((f) => f.local_id)]).size;
    const missed = new Set(
      holds
        .filter((h) => {
          const share = getShare(ctx, h.local_id);
          const end = endedState(ctx, share);
          if (!share || !end || end.reshare || releaseOf(ctx, h.local_id, share)) return false;
          const g = loadFeed(ctx.home, share.workspace_id)?.goals.find((x) => x.id === h.goal_id);
          return !!g && !g.allocation?.held;
        })
        .map((h) => h.local_id),
    ).size;
    const released = missed ? `; ${missed} of them on a goal whose hold was released on the web since, a release that can't reach them` : "";
    out(`  Goal hold:  ${sessions} session(s) paused on ${goals.join(", ")}${early}${stuck(endedOf("holds", "held"))}${released}; see \`align latch status\``);
  }
  if (pending) out(`  Requests:   ${pending} waiting for your answer; see \`align requests\``);
  if (contextAdded) out(contextAddedLine(contextAdded));

  // Read-only Local coordination (v3) / Inbox / Service summary.
  const { v3, service, warnings } = topology;
  if (!v3.armed && !v3.setUp) {
    out("  Reviews:    off (run `align on` for Touch ID reviews, sandbox edits and teammate requests)");
  } else {
    const stateLabel = v3.paused ? "paused" : v3.armed ? "on" : "off (set up)";
    const parts = [v3.model];
    if (v3.dailySpendMicros !== null && v3.dailyLimitMicros !== null) {
      parts.push(`${formatUsdMicros(v3.dailySpendMicros)} / ${formatUsdMicros(v3.dailyLimitMicros)} today`);
    }
    parts.push(`${v3.savedPermissions} saved permission${v3.savedPermissions === 1 ? "" : "s"} on this computer`);
    parts.push("`align v3 status` for details");
    out(`  Reviews:    ${stateLabel} (${parts.join("; ")})`);
    if (v3.inbox.linked) {
      out(`  Inbox:      linked (${v3.inbox.unread} unread, ${v3.inbox.waitingForYou} waiting for you; \`align inbox\`)`);
    } else {
      out("  Inbox:      not linked (pair with `align login` and run `align on`)");
    }
  }
  if (service.running) out(`  Service:    running (pid ${service.pid ?? "?"})`);
  else if (service.error === "timeout") out("  Service:    running, but it did not answer in time");
  else if (service.staleSocket) out("  Service:    stopped (stale socket; run `align doctor --fix` or `align open`)");
  else out("  Service:    stopped (start it with `align open`)");
  const off = (await import("../supervision/mission-cli.ts")).missionOffNow(topology.paths.supervisionHome) ?? service.missionOff;
  if (off) out(`  Notices:    ${off}`);
  const topologyAlerts = warnings.filter((w) =>
    ["supervision_overlaps_workspace", "supervision_contains_credentials", "supervision_home_mismatch", "relay_link_mismatch"].includes(w.code),
  );
  if (topologyAlerts.length) {
    out(`  Topology:   ${topologyAlerts.length} warning${topologyAlerts.length === 1 ? "" : "s"}; run \`align doctor\``);
  }
}

export function installLines(paths: Paths, env: NodeJS.ProcessEnv, argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      all: { type: "boolean" }, // what no app option does already; kept so that a script with it still runs
      claude: { type: "boolean" },
      codex: { type: "boolean" },
      antigravity: { type: "boolean" },
      cursor: { type: "boolean" },
      gemini: { type: "boolean" },
      opencode: { type: "boolean" },
      "no-mcp": { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  const res = install(paths, {
    claude: !!values.claude,
    codex: !!values.codex,
    antigravity: !!values.antigravity,
    cursor: !!values.cursor,
    gemini: !!values.gemini,
    opencode: !!values.opencode,
    noMcp: !!values["no-mcp"],
    dryRun: !!values["dry-run"],
    distDir: distDir(),
    version: VERSION,
    nodePath: stableNodePath(env),
    env,
  });
  res.lines.forEach((l) => out(l));
  out("No background process: hooks start a short `align sync` (at most every 10 to 30 seconds) that exits when done, and in a shared session a short read of the plan and any holds, at a prompt and every few seconds while the agent works.");
  const installedHarnesses = res.record.harnesses ?? [];
  const missing = appsNotFound(installedHarnesses, paths, env);
  if (missing.length) out(`${missing.join(" and ")} ${missing.length > 1 ? "were" : "was"} not found on this computer. The hooks are in place and start working once ${missing.length > 1 ? "they are" : "it is"} installed.`);
  if (missing.length === installedHarnesses.length) return;
  const onlyClaudeCodex = installedHarnesses.every((h) => h === "claude-code" || h === "codex");
  out(
    onlyClaudeCodex
      ? "Restart running Claude Code and Codex sessions to pick up the hooks."
      : "Restart running coding app sessions to pick up the hooks.",
  );
}

export async function cmdInstall(ctx: Ctx, argv: string[]): Promise<void> {
  installLines(ctx.paths, ctx.env, argv);
  nextShare(ctx).forEach((l) => out(l));
}

async function revokeBeforePurge(ctx: Ctx): Promise<void> {
  const c = loadCredentials(ctx.home);
  const o = loadPendingRevokes(ctx.home).length ? await revokePending(ctx).catch(() => null) : null;
  if (o) revokeLines(o, "login").forEach((l) => out(l));
  const left = o ? o.pending : loadPendingRevokes(ctx.home);
  for (const p of left) err(`align: could not revoke device ${p.device_id}, which this machine no longer uses; revoke it at ${p.server_url}/app/devices.`);
  if (!c || c.signed_out || !c.refresh_token) return;
  let revoked = false;
  try {
    const r = await api(ctx, "DELETE", "/api/v2/devices/self");
    revoked = r.status === 204 || r.status === 200 || r.status === 401;
  } catch (e) {
    revoked = e instanceof SignedOut;
  }
  if (revoked) out(`Revoked this device (${c.device_id}) on ${c.server_url}; its shared sessions stopped sharing there.`);
  else err(`align: could not reach ${c.server_url} to revoke this device (${c.device_id}). Its key is deleted now, so revoke it at ${c.server_url}/app/devices.`);
}

export async function cmdUninstall(ctx: Ctx, argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { purge: { type: "boolean" } } });
  if (values.purge) await revokeBeforePurge(ctx);
  ctx.db.close();
  uninstall(ctx.paths, { purge: !!values.purge }).forEach((l) => out(l));
}

export async function cmdSync(ctx: Ctx, argv: string[] = []): Promise<void> {
  const hook = argv.includes("--hook");
  const settle = argv.indexOf("--settle");
  if (settle >= 0) await new Promise((r) => setTimeout(r, Math.min(10_000, Number(argv[settle + 1]) || 0)));
  const r = await syncOnce(ctx, {
    tailBudgetMs: Number(ctx.env[hook ? "ALIGN_HOOK_TAIL_BUDGET_MS" : "ALIGN_CLI_TAIL_BUDGET_MS"] || (hook ? 5_000 : 20_000)),
    refreshFeeds: !hook,
    waitForLockMs: settle >= 0 ? 15_000 : 0,
  });
  if (hook) return;
  if (r.skipped) return out("Another sync is running.");
  out(`Local: ${r.spooled} hook records, ${r.tail.files} files scanned (${r.tail.bytes} new bytes).`);
  if (r.revoked) revokeLines(r.revoked, "sync").forEach((l) => out(l));
  if (r.aborted) {
    const now = loadCredentials(ctx.home);
    const next =
      now && !now.signed_out && now.refresh_token
        ? `The next sync goes on as the device signed in now (${deviceTag(now.device_id)}).`
        : "This machine is signed out now, so nothing more is uploaded until you run `align login`.";
    out(`This machine's Align pairing changed during this sync (\`align login\` or \`align logout\`), so it stopped there; nothing more was sent as the earlier device. ${next}`);
    if (signedIn(ctx.home)) return;
  }
  if (!signedIn(ctx.home)) {
    const why = loadCredentials(ctx.home)?.signed_out_reason;
    if (!r.aborted) out(`Signed out: nothing uploaded.${why && why !== "logout" ? ` This machine is signed out because ${signedOutWords(why)}; run \`align login\` to sign in again.` : ""}`);
    if (r.revoked && revokeState(r.revoked) === "pending") {
      err(`align: ${r.serverError || "the server could not be reached"}; ${waitingRevokes(r.revoked.pending)} at the next sync that reaches it.`);
      process.exitCode = 1;
    }
    return;
  }
  if (!r.serverError) out(`Server: ${r.sent} queued calls sent, ${r.uploaded} usage rows uploaded, ${r.directives} directives, ${outboxDepth(ctx)} still queued.`);
  for (const line of namesHeldLines(ctx)) out(`File names: ${line}.`);
  for (const w of takeWorkspacesAdded()) out(`This machine can now reach ${clean(w.name, 80)} in Align (given to this device when you accepted an invite or on your Devices page). \`align share\`, or \`::align share\` in a session, shares sessions there.`);
  if (r.serverError) {
    const waiting = unuploadedRows(ctx);
    let acts = 0;
    try {
      acts = waitingActivity(ctx);
    } catch {
      /* a count only */
    }
    err(`align: ${r.serverError}. ${waiting} usage rows, ${acts} activity item${acts === 1 ? "" : "s"} and ${outboxDepth(ctx)} queued calls stay on this machine; the next sync retries.`);
    process.exitCode = 1;
  }
}

/**
 * Apply only safe, non-destructive repairs to existing local state stores. Never creates missing stores or deletes data.
 * On Windows no chmod repair is made or reported: there are no mode bits (Node reports 0o666 or 0o777 for any folder or
 * file, and chmod only toggles the read-only attribute), so a "chmod 700" line would claim a repair that changed nothing.
 * The supervision home's access list is what keeps it private there; `align supervise doctor` reads it back.
 */
export function applySafeDoctorFixes(topology: LocalTopology, platform: NodeJS.Platform = process.platform): string[] {
  const fixed: string[] = [];
  const modeBits = platform !== "win32";
  const tightenDir = (dir: string, exists: boolean, isSymlink: boolean, mode: number | null) => {
    if (!modeBits || !exists || isSymlink || mode === null || (mode & 0o077) === 0) return;
    try {
      fs.chmodSync(dir, 0o700);
      fixed.push(`chmod 700 ${dir}`);
    } catch {
      /* reported by checks below */
    }
  };
  const tightenFile = (file: string) => {
    if (!modeBits) return;
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if ((st.mode & 0o777) === 0o600) return;
      fs.chmodSync(file, 0o600);
      fixed.push(`chmod 600 ${file}`);
    } catch {
      /* absent or inaccessible */
    }
  };

  tightenDir(topology.stores.workspace.path, topology.stores.workspace.exists, topology.stores.workspace.isSymlink, topology.stores.workspace.mode);
  for (const sf of topology.stores.workspace.secretFiles) {
    if (!sf.modeOk) tightenFile(sf.path);
  }
  if (!topology.stores.supervision.overlapsWorkspace) {
    tightenDir(topology.stores.supervision.path, topology.stores.supervision.exists, topology.stores.supervision.isSymlink, topology.stores.supervision.mode);
    for (const suffix of ["", "-wal", "-shm"]) tightenFile(path.join(topology.stores.supervision.path, `align.db${suffix}`));
    tightenDir(topology.stores.v3.path, topology.stores.v3.exists, topology.stores.v3.isSymlink, topology.stores.v3.mode);
    tightenFile(path.join(topology.stores.v3.path, "openai.key"));
    tightenFile(path.join(topology.stores.v3.path, "keys", `${topology.v3.provider}.key`));
    for (const suffix of ["", "-wal", "-shm"]) tightenFile(path.join(topology.stores.v3.path, `state.db${suffix}`));
  }

  // Prune a confirmed stale dead socket file (never touches a live socket or regular file).
  if (topology.service.socketExists && topology.service.staleSocket && !topology.service.running) {
    try {
      const st = fs.lstatSync(topology.service.socketPath);
      if (st.isSocket()) {
        fs.unlinkSync(topology.service.socketPath);
        fixed.push(`removed stale socket ${topology.service.socketPath}`);
      }
    } catch {
      /* already gone */
    }
  }

  // Refresh workspace supervision-home note if v3 is armed and pointers disagree.
  if (
    topology.stores.v3.armed &&
    !topology.stores.supervision.overlapsWorkspace &&
    !topology.links.supervisionHomeNoteMatches &&
    topology.stores.workspace.exists
  ) {
    recordSupervisionHome(topology.paths.workspaceHome, topology.paths.supervisionHome);
    fixed.push(`updated supervision-home pointer to ${topology.paths.supervisionHome}`);
  }

  return fixed;
}

function readWorkspaceDbSummary(home: string): { outboxCount: number; superseded: BuildMark | null } {
  const dbPath = layout.db(home);
  if (!fs.existsSync(dbPath)) return { outboxCount: 0, superseded: null };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
    let outboxCount = 0;
    try {
      const row = db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number } | undefined;
      outboxCount = Number(row?.n) || 0;
    } catch {
      /* table may not exist in empty/older db */
    }
    let superseded: BuildMark | null = null;
    try {
      const row = db.prepare("SELECT value FROM kv WHERE key=?").get(NEWEST_BUILD) as { value: string } | undefined;
      if (row?.value) {
        const parsed = JSON.parse(row.value) as BuildMark;
        if (parsed && typeof parsed.gen === "number" && parsed.gen > selfBuild().gen) superseded = parsed;
      }
    } catch {
      /* ignore */
    }
    return { outboxCount, superseded };
  } catch {
    return { outboxCount: 0, superseded: null };
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

export async function cmdDoctor(env: NodeJS.ProcessEnv = process.env, argv: string[] = []): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      online: { type: "boolean" },
      fix: { type: "boolean" },
      json: { type: "boolean" },
    },
    allowPositionals: false,
  });

  const paths = resolvePaths(env);
  const home = paths.alignHome;
  const config = loadConfig(home, env);

  let topology = await inspectLocalTopology(env, { distDir: distDir() });
  const fixes = values.fix ? applySafeDoctorFixes(topology) : [];
  if (values.fix && fixes.length) {
    topology = await inspectLocalTopology(env, { distDir: distDir() });
  }

  const { outboxCount, superseded } = readWorkspaceDbSummary(home);
  const checks: [string, "OK" | "WARN" | "FAIL", string][] = [];
  const nextSteps: string[] = [];
  const add = (name: string, level: "OK" | "WARN" | "FAIL", detail: string) => checks.push([name, level, detail]);
  const addStep = (step: string) => {
    if (!nextSteps.includes(step)) nextSteps.push(step);
  };

  const major = Number(process.versions.node.split(".")[0]);
  add("node", major >= MIN_NODE ? "OK" : "FAIL", `${process.version} at ${process.execPath}`);
  if (major < MIN_NODE) addStep(`Install Node.js ${MIN_NODE} or later, then rerun \`align install\`.`);
  if (topology.stores.workspace.exists && topology.stores.workspace.mode !== null) {
    const mode = topology.stores.workspace.mode;
    add("align home", (mode & 0o077) === 0 && !topology.stores.workspace.isSymlink ? "OK" : "FAIL", `${home} mode ${mode.toString(8)}`);
    if ((mode & 0o077) !== 0) addStep("Run `align doctor --fix` to tighten state directory permissions.");
  } else {
    add("align home", "WARN", `${home} does not exist yet (created on \`align login\` or \`align install\`)`);
  }
  for (const f of [layout.deviceSecret(home), credentialsFile(home), layout.deviceKey(home)]) {
    if (!fs.existsSync(f)) continue;
    const m = fs.statSync(f).mode & 0o777;
    add(path.basename(f), m === 0o600 ? "OK" : "FAIL", `mode ${m.toString(8)}`);
    if (m !== 0o600) addStep("Run `align doctor --fix` to tighten credential file permissions.");
  }
  const s = topology.hooks;
  const hPaths = resolveHarnessPaths(paths, env);
  /** What is installed for an app, or a FAIL when the app will not run it: then Align sees and stops nothing there. */
  const addHooks = (id: BuiltinHarnessId, name: string, level: "OK" | "WARN" | "FAIL", detail: string, said?: DoctorCheck["off"]) => {
    const off = said !== undefined || detail.includes("not installed") ? said : ADAPTERS[id].hooksOff?.(hPaths, env);
    if (!off) return add(name, level, detail);
    add(name, "FAIL", `installed, but ${off.why}. ${off.fix}`);
    addStep(off.fix);
  };
  addHooks("claude-code", "claude hooks", s.claude === "installed" ? "OK" : "WARN", s.claude);
  const codexIn = s.codex.startsWith("installed");
  addHooks("codex", "codex hooks", codexIn ? "OK" : "WARN", codexIn ? "installed, and trusted in Codex" : s.codex);
  add("hook file", s.hash === "ok" ? "OK" : "WARN", s.hash);
  if (s.claude !== "installed" || !s.codex.startsWith("installed") || s.hash !== "ok") {
    addStep("Run `align install` to install or refresh Claude Code and Codex hooks.");
  }
  const differs = hooksBuildDiffers(home, distDir());
  const mine = buildOf(distDir());
  if (differs) {
    add("hooks build", "WARN", hooksBuildWords(differs, mine));
    addStep("Run `align install` to update hooks to this build.");
  } else if (s.hash !== "not installed" && mine) {
    add("hooks build", "OK", `${mine.version} build ${mine.build}, as this \`align\``);
  }
  if (superseded) add("newest build", "WARN", supersededWords(superseded, selfBuild()));
  for (const name of LEASE_NAMES) {
    const l = staleLease(home, name);
    if (!l) continue;
    const held = l.pid ? `process ${l.pid} (${l.alive ? "still running" : "gone"})` : "an unknown process";
    add(`${name} lock`, "WARN", `${l.file} is held by ${held} and was last refreshed ${Math.round(l.ageMs / 60_000)} min ago; the next pass takes it over`);
    if (l.alive) addStep(`Run \`align sync\` to take over the ${name} lock (up to a minute). If process ${l.pid} is an \`align\` command that hangs, stop it.`);
  }
  const rec = readJson<InstallRecord>(layout.install(home));
  if (rec && !fs.existsSync(rec.node)) {
    add("hook node path", "FAIL", `${rec.node} no longer exists; rerun align install`);
    addStep("Run `align install` so hooks point to your current Node binary.");
  }
  const hookJs = fs.existsSync(path.join(home, "bin", "current", "hook.js")) ? path.join(home, "bin", "current", "hook.js") : path.join(distDir(), "hook.js");
  const found = { antigravity: s.antigravity, cursor: s.cursor, "gemini-cli": s.gemini, opencode: s.opencode };
  for (const id of new Set([...(rec?.harnesses ?? []), ...(Object.keys(found) as (keyof typeof found)[]).filter((k) => found[k] !== "not installed")])) {
    if (id === "claude-code" || id === "codex" || !ADAPTERS[id]) continue;
    const [first, ...more] = await ADAPTERS[id].doctor({
      paths: hPaths,
      env,
      alignHome: home,
      nodePath: process.execPath,
      hookJs,
      runSyntheticProbes: true,
    });
    const level = (chk: DoctorCheck) => (chk.level === "ok" ? "OK" : chk.level === "fail" ? "FAIL" : "WARN");
    addHooks(id, first.name, level(first), first.detail, first.off);
    for (const chk of more) add(chk.name, level(chk), chk.detail);
  }
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = process.hrtime.bigint();
    spawnSync(process.execPath, [hookJs, "claude", "PreToolUse"], {
      input: JSON.stringify({ session_id: "align-doctor-probe", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {} }),
      env: { ...env, ALIGN_HOME: home, ALIGN_NO_AUTOSTART: "1" },
      timeout: 5000,
    });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  add("hook latency", p95 < 150 ? "OK" : "WARN", `p50 ${times[Math.floor(times.length / 2)].toFixed(0)} ms, p95 ${p95.toFixed(0)} ms (internal deadline 300 ms)`);
  add("outbox", outboxCount < 100 ? "OK" : "WARN", `${outboxCount} queued`);
  const c = topology.stores.workspace.exists ? loadCredentials(home) : null;
  const expires = c?.access_expires_at ? serverIso(c.access_expires_at, Number(c.clock_offset_ms) || 0) : null;
  add("sign-in", c && !c.signed_out ? "OK" : "WARN", c && !c.signed_out ? `access token expires ${expires}${c.clock_offset_ms ? " (on the server's clock)" : ""}` : "signed out (local metering only)");
  if (!c || c.signed_out) addStep("Run `align login` (or `align login --dev` for a local server) to pair this machine.");

  // Unified checks across all 3 local state stores (~/.align, ~/.align-local, ~/.align-local/v3).
  const { stores, links, v3, service } = topology;
  if (stores.supervision.overlapsWorkspace) {
    add("state dirs", "FAIL", `supervision dir (${stores.supervision.path}) overlaps workspace home (${stores.workspace.path}); set ALIGN_SUPERVISION_HOME`);
    addStep("Set ALIGN_SUPERVISION_HOME to a directory outside ALIGN_HOME.");
  } else if (stores.supervision.hasWorkspaceCredentials) {
    add("state dirs", "FAIL", `supervision dir (${stores.supervision.path}) contains workspace credentials; set ALIGN_SUPERVISION_HOME`);
    addStep("Set ALIGN_SUPERVISION_HOME to a separate directory without workspace credentials.");
  } else {
    const badPerms: string[] = [];
    if (stores.workspace.exists && !stores.workspace.modeOk) {
      badPerms.push(`workspace ${stores.workspace.isSymlink ? "is a symlink" : `mode ${(stores.workspace.mode ?? 0).toString(8)}`}`);
    }
    if (stores.supervision.exists && !stores.supervision.modeOk) {
      badPerms.push(`supervision ${stores.supervision.isSymlink ? "is a symlink" : `mode ${(stores.supervision.mode ?? 0).toString(8)}`}`);
    }
    if (stores.supervision.dbExists && stores.supervision.dbMode !== null && (stores.supervision.dbMode & 0o077) !== 0) {
      badPerms.push(`supervision align.db mode ${stores.supervision.dbMode.toString(8)}`);
    }
    if (stores.v3.exists && !stores.v3.modeOk) {
      badPerms.push(`v3 ${stores.v3.isSymlink ? "is a symlink" : `mode ${(stores.v3.mode ?? 0).toString(8)}`}`);
    }
    if (stores.v3.stateDbExists && stores.v3.stateDbMode !== null && (stores.v3.stateDbMode & 0o077) !== 0) {
      badPerms.push(`v3 state.db mode ${stores.v3.stateDbMode.toString(8)}`);
    }
    if (stores.v3.keyFileExists && stores.v3.keyFileMode !== null && (stores.v3.keyFileMode & 0o077) !== 0) {
      badPerms.push(`v3 openai.key mode ${stores.v3.keyFileMode.toString(8)}`);
    }
    if (badPerms.length) {
      add("state dirs", "FAIL", `${badPerms.join("; ")}; run \`align doctor --fix\``);
      addStep("Run `align doctor --fix` to tighten permissions on existing state directories and files.");
    } else {
      const present: string[] = [];
      if (stores.workspace.exists && stores.workspace.mode !== null) present.push(`workspace ${stores.workspace.mode.toString(8)}`);
      if (stores.supervision.exists && stores.supervision.mode !== null) present.push(`supervision ${stores.supervision.mode.toString(8)}`);
      if (stores.v3.exists && stores.v3.mode !== null) present.push(`v3 ${stores.v3.mode.toString(8)}`);
      const note = !stores.supervision.exists && !stores.v3.exists ? " (supervision/v3 not set up yet)" : "";
      add("state dirs", "OK", present.length ? `${present.join("; ")}${note}` : "no state directories created yet");
    }
  }

  if (!links.supervisionHomeNoteMatches && links.supervisionHomeNoteRaw) {
    add("state link", "WARN", `supervision-home points to ${links.supervisionHomeNoteRaw}, active supervision home is ${topology.paths.supervisionHome}; run \`align doctor --fix\``);
    addStep("Run `align doctor --fix` to update the supervision-home pointer.");
  } else if (!links.relayLinkMatches && links.relayLinkWorkspaceHome) {
    add("state link", "WARN", `v3/relay.json points to ${links.relayLinkWorkspaceHome}, active workspace home is ${topology.paths.workspaceHome}; rerun \`align on\``);
    addStep("Run `align on` to link teammate requests to this workspace home again.");
  } else {
    add("state link", "OK", links.relayLinkWorkspaceHome ? `consistent (${topology.paths.workspaceHome} <-> ${topology.paths.v3Home})` : "consistent");
  }

  if (!v3.armed && !v3.setUp) {
    add("reviews (v3)", "OK", "off (run `align on` to enable)");
  } else if (v3.unreadableError) {
    add("reviews (v3)", "FAIL", `state.db unreadable: ${v3.unreadableError}`);
    addStep("Check permissions and integrity of v3/state.db, then rerun `align on`.");
  } else {
    const missing: string[] = [];
    if (v3.armed && !v3.setUp) missing.push("state.db missing");
    if (v3.armed && v3.setUp && !v3.enrolled) missing.push("approval key not enrolled");
    if (v3.armed && v3.helperPlatform === "darwin" && !v3.helperReady) missing.push("Touch ID helper missing");
    if (v3.armed && !v3.hasProviderKey) missing.push("provider key missing");
    if (missing.length) {
      add("reviews (v3)", "WARN", `${missing.join(", ")}; run \`align on\``);
      addStep("Run `align on` to finish setting up local reviews and approval keys.");
    } else if (v3.armed && !v3.sandbox.runtime) {
      add("reviews (v3)", "WARN", `${v3.paused ? "paused" : "on"} (${v3.model}; enrolled; key ok; no container runtime detected for sandbox edits)`);
      addStep("Install Colima, OrbStack, or Docker if you want sealed container sandbox edits.");
    } else {
      const modeLabel = v3.paused ? "paused" : v3.armed ? "on" : "off (set up)";
      add("reviews (v3)", "OK", `${modeLabel} (${v3.model}; ${v3.enrolled ? "enrolled" : "not enrolled"}; ${v3.hasProviderKey ? "key ok" : "no key"}; ${v3.sandbox.runtime ? "sandbox ready" : "no container runtime"})`);
    }
  }

  if (service.running) {
    add("service", "OK", `running (pid ${service.pid ?? "?"}, version ${service.version ?? "?"})`);
  } else if (service.staleSocket) {
    add("service", "WARN", `stale socket at ${service.socketPath}; run \`align doctor --fix\` then \`align supervise up\``);
    addStep("Run `align doctor --fix` to remove the stale socket, then start the service with `align supervise up`.");
  } else if (v3.armed || stores.supervision.installRecordExists) {
    add("service", "WARN", "not running; run `align supervise up` or `align supervise install --start`");
    addStep("Start the local background service with `align supervise up` (or `align supervise install --start`).");
  } else {
    add("service", "OK", "not installed (optional)");
  }

  if (values.online) {
    const serverUrl = (c?.server_url || config.server_url || "").replace(/\/$/, "");
    if (!serverUrl) {
      add("server", "WARN", "no server URL configured");
    } else {
      try {
        const health = await rawRequest(serverUrl, "GET", "/api/v2/health", { timeoutMs: 5_000 });
        if (health.status === 200) add("server", "OK", `reachable at ${serverUrl}`);
        else {
          add("server", "WARN", `${serverUrl} returned HTTP ${health.status}`);
          addStep(`Verify the Align server at ${serverUrl} is healthy.`);
        }
      } catch (e) {
        add("server", "WARN", `unreachable at ${serverUrl} (${(e as Error).message})`);
        addStep(`Start your Align server (e.g. \`align start\`) or check network connectivity to ${serverUrl}.`);
      }
      if (c && !c.signed_out && (v3.inbox.linked || v3.armed)) {
        try {
          const fakeCtx = { home, log: () => undefined, boundDevice: c.device_id } as unknown as Ctx;
          const relay = await api(fakeCtx, "GET", "/api/v2/v3/relay/directory", { timeoutMs: 5_000 });
          if (relay.status === 200) add("teammate requests", "OK", `relay reachable on ${serverUrl}`);
          else if (relay.status === 404) add("teammate requests", "WARN", "relay disabled on server (set ALIGN_V3_RELAY=1 on hosted servers)");
          else if (relay.status === 503) add("teammate requests", "WARN", "server database below schema 38 (set ALIGN_SCHEMA_MAX=38)");
          else add("teammate requests", "WARN", `relay returned HTTP ${relay.status}`);
        } catch (e) {
          add("teammate requests", "WARN", `relay check failed (${(e as Error).message})`);
        }
      }
    }
  } else if (v3.inbox.linked) {
    add("teammate requests", "OK", `linked to ${v3.inbox.relayWorkspaceHome} (pass --online to probe server)`);
  }

  const wsPolicy = readWorkspaceLaunchPolicy(home);
  if (wsPolicy) {
    const parts: string[] = [];
    if (wsPolicy.default_tier) parts.push(`tier=${wsPolicy.default_tier}`);
    if (wsPolicy.max_effort_without_approval) parts.push(`max-effort=${wsPolicy.max_effort_without_approval}`);
    if (wsPolicy.allow_cloud_sessions !== "allow") parts.push(`cloud=${wsPolicy.allow_cloud_sessions}`);
    if (wsPolicy.allow_live_chrome !== "allow") parts.push(`chrome=${wsPolicy.allow_live_chrome}`);
    if (wsPolicy.allow_remote_plugins !== "allow") parts.push(`remote-plugins=${wsPolicy.allow_remote_plugins}`);
    if (wsPolicy.default_session_budget_usd != null) parts.push(`budget=$${wsPolicy.default_session_budget_usd}`);
    add("launch policy", "OK", parts.length ? `synced offline (${parts.join(", ")})` : "synced offline (defaults)");
  }

  const failed = checks.some((ch) => ch[1] === "FAIL");
  if (values.json) {
    out(
      JSON.stringify(
        {
          ok: !failed,
          checks: checks.map(([name, level, detail]) => ({ name, level, detail })),
          fixes,
          nextSteps,
          topology,
        },
        null,
        2,
      ),
    );
    if (failed) process.exitCode = 1;
    return;
  }

  if (fixes.length) {
    for (const f of fixes) out(`FIXED ${f}`);
  }
  for (const [n, l, dtl] of checks) out(`${pad(l, 5)} ${pad(n, 16)} ${dtl}`);
  if (values.fix && nextSteps.length) {
    out("");
    out("Next steps:");
    for (const step of nextSteps) out(`  - ${step}`);
  }
  if (failed) process.exitCode = 1;
}

function isAlignAppCheckout(dir: string): boolean {
  const pkg = readJson<{ name?: unknown; scripts?: Record<string, unknown> }>(path.join(dir, "package.json"));
  if (!pkg || pkg.name !== "align") return false;
  return (
    fs.existsSync(path.join(dir, "scripts", "quickstart.mjs")) ||
    typeof pkg.scripts?.quickstart === "string" ||
    typeof pkg.scripts?.dev === "string"
  );
}

/**
 * Locate the local Align web app checkout without creating or mutating any files.
 * Checks ALIGN_APP_DIR, then walks up from cwd, then checks ~/.align-app.
 */
export function findAlignAppDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | null {
  if (env.ALIGN_APP_DIR) {
    const explicit = path.resolve(env.ALIGN_APP_DIR);
    return isAlignAppCheckout(explicit) ? explicit : null;
  }
  let dir = path.resolve(cwd);
  for (;;) {
    if (isAlignAppCheckout(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const home = env.HOME || os.homedir();
  const defaultCheckout = path.join(home, ".align-app");
  return isAlignAppCheckout(defaultCheckout) ? defaultCheckout : null;
}

export async function cmdStart(argv: string[], env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<void> {
  const appDir = findAlignAppDir(env, cwd);
  if (!appDir) {
    const explicitNote = env.ALIGN_APP_DIR ? `ALIGN_APP_DIR (${env.ALIGN_APP_DIR}) is not an Align web app checkout.\n\n` : "";
    out(
      `${explicitNote}No local Align web app checkout was found (checked ALIGN_APP_DIR, current directory, and ~/.align-app).\n\n` +
        "To connect this CLI to an existing or hosted Align server:\n" +
        "  align login --server <address>\n\n" +
        "To install and start the local Align web app:\n" +
        "  curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only\n" +
        "  cd ~/.align-app && npm run quickstart\n\n" +
        "If your checkout lives elsewhere, set ALIGN_APP_DIR=/path/to/align and rerun `align start`.",
    );
    process.exitCode = 1;
    return;
  }

  // Ctrl+C in a terminal reaches the web app as well: this command ends once that has stopped.
  process.on("SIGINT", () => undefined);
  const quickstartScript = path.join(appDir, "scripts", "quickstart.mjs");
  const pkg = readJson<{ scripts?: Record<string, unknown> }>(path.join(appDir, "package.json"));
  let res;
  if (fs.existsSync(quickstartScript)) {
    res = spawnSync(process.execPath, [quickstartScript, ...argv], { cwd: appDir, env, stdio: "inherit" });
  } else if (typeof pkg?.scripts?.quickstart === "string") {
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    res = spawnSync(npmBin, ["run", "quickstart", ...(argv.length ? ["--", ...argv] : [])], { cwd: appDir, env, stdio: "inherit" });
  } else {
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    res = spawnSync(npmBin, ["run", "dev", ...(argv.length ? ["--", ...argv] : [])], { cwd: appDir, env, stdio: "inherit" });
  }
  if (res.error) {
    err(`align: failed to start Align in ${appDir}: ${res.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (res.status) process.exitCode = res.status;
}
