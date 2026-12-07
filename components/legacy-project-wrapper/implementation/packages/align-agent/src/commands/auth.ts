// Authentication, device pairing/revocation, status, installation, sync, and doctor commands.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { settleActivity, uploadActivity, waitingActivity } from "../activity.ts";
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
import { buildOf, hooksBuildDiffers, hooksBuildWords, selfBuild, supersededWords } from "../build.ts";
import { DEV_SERVER, saveConfig, type Config, type Ctx } from "../context.ts";
import { kvGet, kvSet } from "../db.ts";
import { pullEndedSessions } from "../directives.ts";
import { loadFeed, loadMe, refreshFeed, refreshMe, takeWorkspacesAdded } from "../goals.ts";
import { DEVICE_SIGNED_OUT, endedState, getShare, releaseOf, renderEndedShares } from "../hot.ts";
import { install, uninstall, type InstallRecord } from "../install.ts";
import { newDeviceKey } from "../keys.ts";
import { MIN_NODE } from "../node-version.ts";
import type { Paths } from "../paths.ts";
import { ENDED_UNREAD, endSharesIfSignedOut, endSharesSignedOut, stoppedByPerson } from "../share.ts";
import { contextAddedLine, readContextCost } from "../shared/context-cost.ts";
import { clean } from "../shared/envelope.ts";
import { readJson } from "../shared/fsx.ts";
import { layout } from "../shared/layout.ts";
import { realDir } from "../shared/rules.ts";
import type { MeFile } from "../shared/types.ts";
import { ingestSpool, outboxDepth, syncOnce, type LastSync } from "../sync.ts";
import { VERSION } from "../version.ts";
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
  if (a.status !== 200 || !a.json?.device_code) throw new Error(`device authorize failed: ${a.status} ${a.json?.error || ""}`);
  const { device_code, user_code, verification_uri } = a.json;
  let interval = Number(a.json.interval || 5);
  const expiresAt = Date.now() + Number(a.json.expires_in || 600) * 1000;
  let pairedAs: string | null = null;
  let endedLids: string[] = [];
  let concurrent: string | null = null;
  let replacedDevice: string | null = null;
  const earlierName = readJson<MeFile>(layout.me(ctx.home))?.device?.name ?? null;
  const link = `${verification_uri}?code=${encodeURIComponent(user_code)}`;
  out(`To connect this device, open ${link} and enter the code ${user_code}`);
  out(`On that page: press Look up, check the code matches ${user_code}, tick the workspaces this device may use, and press Approve. Keep this terminal open: it carries on by itself once you approve, and names you and this device once it is connected.`);
  out(`Approving needs a sign-in from the last 15 minutes in that browser: if the page asks you to sign in again, do so. This command waits until the device is approved (the code is good for ${Math.round(Number(a.json.expires_in || 600) / 60)} minutes).`);
  if (!ctx.env.ALIGN_NO_BROWSER && process.platform === "darwin") execFile("open", [link], () => undefined);
  const scale = Number(ctx.env.ALIGN_DEVICE_POLL_SCALE_MS || 1000);
  for (;;) {
    if (Date.now() > expiresAt) throw new Error("the code expired; run `align login` again");
    await new Promise((r) => setTimeout(r, interval * scale));
    let t;
    try {
      const replaces = replacing();
      t = await rawRequest(server, "POST", "/api/v2/device/token", { body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code, ...(replaces ? { replaces } : {}) } });
    } catch (e) {
      if (e instanceof NetworkError) continue;
      throw e;
    }
    if (t.status >= 500) continue;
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
    if (code === "expired_token") throw new Error("the code expired; run `align login` again");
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
  if (me.workspaces.length) out(`Connected. Next: run \`align goals\` to see the goals this device can read, and in a Claude Code session type ::align share to give that session one.`);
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

export async function cmdStatus(ctx: Ctx): Promise<void> {
  ingestSpool(ctx);
  endSharesIfSignedOut(ctx);
  const c = loadCredentials(ctx.home);
  const st = installState(ctx);
  const last = readJson<LastSync>(layout.lastSync(ctx.home));
  out(`Align ${VERSION}  home ${ctx.home}`);
  const who = loadMe(ctx.home)?.user || c?.user;
  const meNow = loadMe(ctx.home);
  const devName = meNow?.device?.id === c?.device_id ? meNow?.device?.name : null;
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
  out(`  Hooks:      Claude Code ${st.claude}; Codex ${st.codex}; hook file ${st.hash}`);
  out(`  Outbox:     ${outboxDepth(ctx)} pending`);
  const shares = ctx.db.prepare("SELECT state, COUNT(*) AS n FROM shares GROUP BY state").all() as { state: string; n: number }[];
  out(`  Shares:     ${shares.length ? shares.map((s) => `${s.n} ${s.state}`).join(", ") : "none (all sessions private)"}`);
  const unpriced = ctx.db.prepare("SELECT unpriced, COUNT(*) AS n FROM requests WHERE unpriced IS NOT NULL GROUP BY unpriced").all() as { unpriced: string; n: number }[];
  out(`  Unpriced:   ${unpriced.length ? unpriced.map((u) => `${u.n} ${u.unpriced}`).join(", ") : "0"}`);
  const latched = (ctx.db.prepare("SELECT COUNT(*) AS n FROM latches WHERE stopped=1").get() as { n: number }).n;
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
  const holds = ctx.db.prepare("SELECT local_id, goal_id, json FROM holds WHERE held=1").all() as { local_id: string; goal_id: string; json: string }[];
  const fromFeed = feedHolds(ctx);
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
  const pending = (ctx.db.prepare("SELECT COUNT(*) AS n FROM goal_requests WHERE state='pending'").get() as { n: number }).n;
  if (pending) out(`  Requests:   ${pending} waiting for your answer; see \`align requests\``);
  const folder = realDir(process.cwd());
  const folders = new Map<string, string>([[process.cwd(), folder], [folder, folder]]);
  const resolved = (cwd: string) => {
    if (!folders.has(cwd)) folders.set(cwd, realDir(cwd));
    return folders.get(cwd)!;
  };
  const here = (ctx.db.prepare("SELECT local_id, cwd FROM sessions ORDER BY COALESCE(last_active, created_at) DESC").all() as { local_id: string; cwd: string | null }[])
    .find((s) => s.cwd && resolved(s.cwd) === folder);
  if (here) out(contextAddedLine(readContextCost(ctx.home, here.local_id).context_added));
}

export function installLines(paths: Paths, env: NodeJS.ProcessEnv, argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { claude: { type: "boolean" }, codex: { type: "boolean" }, "dry-run": { type: "boolean" } } });
  const any = values.claude || values.codex;
  const res = install(paths, {
    claude: !!values.claude || !any,
    codex: !!values.codex || !any,
    dryRun: !!values["dry-run"],
    distDir: distDir(),
    version: VERSION,
    nodePath: stableNodePath(env),
  });
  res.lines.forEach((l) => out(l));
  out("No background process: hooks start a short `align sync` (at most every 10 to 30 seconds) that exits when done.");
  out("Restart running Claude Code and Codex sessions to pick up the hooks.");
}

export async function cmdInstall(ctx: Ctx, argv: string[]): Promise<void> {
  installLines(ctx.paths, ctx.env, argv);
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

export async function cmdDoctor(ctx: Ctx): Promise<void> {
  const checks: [string, "OK" | "WARN" | "FAIL", string][] = [];
  const add = (name: string, level: "OK" | "WARN" | "FAIL", detail: string) => checks.push([name, level, detail]);
  const major = Number(process.versions.node.split(".")[0]);
  add("node", major >= MIN_NODE ? "OK" : "FAIL", `${process.version} at ${process.execPath}`);
  const st = fs.statSync(ctx.home);
  add("align home", (st.mode & 0o077) === 0 ? "OK" : "FAIL", `${ctx.home} mode ${(st.mode & 0o777).toString(8)}`);
  for (const f of [layout.deviceSecret(ctx.home), credentialsFile(ctx.home), layout.deviceKey(ctx.home)]) {
    if (!fs.existsSync(f)) continue;
    const m = fs.statSync(f).mode & 0o777;
    add(path.basename(f), m === 0o600 ? "OK" : "FAIL", `mode ${m.toString(8)}`);
  }
  const s = installState(ctx);
  add("claude hooks", s.claude === "installed" ? "OK" : "WARN", s.claude);
  add("codex hooks", s.codex.startsWith("installed") ? "OK" : "WARN", s.codex);
  add("hook file", s.hash === "ok" ? "OK" : "WARN", s.hash);
  const differs = hooksBuildDiffers(ctx.home, distDir());
  const mine = buildOf(distDir());
  if (differs) add("hooks build", "WARN", hooksBuildWords(differs, mine));
  else if (s.hash !== "not installed" && mine) add("hooks build", "OK", `${mine.version} build ${mine.build}, as this \`align\``);
  if (ctx.superseded) add("newest build", "WARN", supersededWords(ctx.superseded, selfBuild()));
  const rec = readJson<InstallRecord>(layout.install(ctx.home));
  if (rec && !fs.existsSync(rec.node)) add("hook node path", "FAIL", `${rec.node} no longer exists; rerun align install`);
  const hookJs = fs.existsSync(path.join(ctx.home, "bin", "current", "hook.js")) ? path.join(ctx.home, "bin", "current", "hook.js") : path.join(distDir(), "hook.js");
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = process.hrtime.bigint();
    spawnSync(process.execPath, [hookJs, "claude", "PreToolUse"], {
      input: JSON.stringify({ session_id: "align-doctor-probe", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {} }),
      env: { ...process.env, ALIGN_HOME: ctx.home, ALIGN_NO_AUTOSTART: "1" },
      timeout: 5000,
    });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  add("hook latency", p95 < 150 ? "OK" : "WARN", `p50 ${times[Math.floor(times.length / 2)].toFixed(0)} ms, p95 ${p95.toFixed(0)} ms (internal deadline 300 ms)`);
  add("outbox", outboxDepth(ctx) < 100 ? "OK" : "WARN", `${outboxDepth(ctx)} queued`);
  const c = loadCredentials(ctx.home);
  const expires = c?.access_expires_at ? serverIso(c.access_expires_at, Number(c.clock_offset_ms) || 0) : null;
  add("sign-in", c && !c.signed_out ? "OK" : "WARN", c && !c.signed_out ? `access token expires ${expires}${c.clock_offset_ms ? " (on the server's clock)" : ""}` : "signed out (local metering only)");
  for (const [n, l, dtl] of checks) out(`${pad(l, 5)} ${pad(n, 16)} ${dtl}`);
  if (checks.some((c) => c[1] === "FAIL")) process.exitCode = 1;
}
