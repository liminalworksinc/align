import fs from "node:fs";
import { api, bindDevice, loadCredentials, signedIn } from "./api.ts";
import { excerptSource } from "./analysis.ts";
import type { Ctx } from "./context.ts";
import { kvGet, kvSet, tx } from "./db.ts";
import { getShare } from "./hot.ts";
import { confirmedPreview, previewCode } from "./preview-code.ts";
import { readSharingChoices, requestGrant } from "./transfer.ts";

const CONSENT = "excerpt_sharing_consent";
const BIDI_OR_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;

export function excerptSharingOn(ctx: Ctx): boolean {
  const device = loadCredentials(ctx.home);
  return !!device && !device.signed_out && kvGet(ctx.db, CONSENT) === device.device_id;
}

const revisionKey = (device: string) => `excerpt_sharing_revision:${device}`;

/** Read what the person chose in the browser, and keep it as this machine's early refusal. */
export async function refreshExcerptChoice(ctx: Ctx): Promise<void> {
  const choices = await readSharingChoices(ctx);
  if (!choices) return;
  tx(ctx.db, () => {
    // A lower revision was read before a choice this machine has made since.
    if (choices.excerpts.revision < Number(kvGet(ctx.db, revisionKey(choices.device)) ?? 0)) return;
    kvSet(ctx.db, revisionKey(choices.device), String(choices.excerpts.revision));
    kvSet(ctx.db, CONSENT, choices.excerpts.enabled ? choices.device : "");
  });
}

/** Off here at once, then at Align. False when this machine is not signed in, so Align was not told. */
export async function turnExcerptsOff(ctx: Ctx): Promise<boolean> {
  kvSet(ctx.db, CONSENT, "");
  const device = loadCredentials(ctx.home);
  if (!device || !signedIn(ctx.home)) return false;
  const unbind = bindDevice(ctx, device.device_id);
  try {
    let known = Number(kvGet(ctx.db, revisionKey(device.device_id)) ?? 0);
    // A machine whose local store was reset starts low: Align answers with the current revision, and the next one counts.
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = known + 1;
      const { status, json } = await api(ctx, "PUT", "/api/v2/devices/self/data-sharing", { body: { tier: 4, enabled: false, revision }, redirect: "error" });
      if (status !== 200 || !Number.isSafeInteger(json?.revision)) break;
      known = json.revision;
      kvSet(ctx.db, revisionKey(device.device_id), String(known));
      if (json.enabled === false) return true;
    }
    throw new Error("Align did not save this sharing choice. Excerpts are off on this machine. Run the command again.");
  } finally {
    unbind();
  }
}

function sessionDestination(ctx: Ctx, lid: string) {
  const device = loadCredentials(ctx.home);
  const share = getShare(ctx, lid);
  if (!device || !excerptSharingOn(ctx)) throw new Error("Excerpts are off for this machine. Run align data-sharing excerpts on for the page where you can turn them on.");
  if (share?.state !== "shared") throw new Error("Choose a session you are sharing from this machine.");
  return {
    device: device.device_id,
    server: device.server_url,
    ws: share.workspace_id,
    key: share.session_key,
    goal: share.binding_goal,
    revision: Number(kvGet(ctx.db, revisionKey(device.device_id)) ?? 0),
    url: `/api/v2/workspaces/${encodeURIComponent(share.workspace_id)}/sessions/${encodeURIComponent(share.session_key)}/excerpts`,
  };
}

type Reader = { id: string; name: string };

async function readersAt(ctx: Ctx, url: string): Promise<Reader[]> {
  const reply = await api(ctx, "GET", url, { redirect: "error" });
  if (reply.status === 404) throw new Error("This shared session is unavailable.");
  if (reply.status !== 200 || reply.json?.enabled !== true || !Array.isArray(reply.json.readers)) {
    throw new Error("This session cannot share excerpts. Check the workspace's sharing settings.");
  }
  return reply.json.readers as Reader[];
}

export async function excerptReadersOnMachine(ctx: Ctx, lid: string): Promise<Reader[]> {
  await refreshExcerptChoice(ctx);
  const before = sessionDestination(ctx, lid);
  const unbind = bindDevice(ctx, before.device);
  try {
    const readers = await readersAt(ctx, before.url);
    const current = sessionDestination(ctx, lid);
    if (JSON.stringify(before) !== JSON.stringify(current)) throw new Error("The session's sharing changed. Request the readers again.");
    return readers;
  } finally {
    unbind();
  }
}

function loadExactText(file: string) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error();
      const bytes = Buffer.alloc(4001);
      let length = 0;
      while (length < bytes.length) {
        const n = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (!n) break;
        length += n;
      }
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
      if (!length || length > 4000 || BIDI_OR_CONTROL.test(text)) throw new Error();
      return text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throw new Error("Choose a plain text excerpt of 1 to 4,000 bytes with no prohibited controls.");
  }
}

export type ExcerptChoice = { turn: string; file: string; purpose: string; readerIds: string[]; hours: number };

export async function prepareExcerpt(ctx: Ctx, lid: string, choice: ExcerptChoice, code?: string) {
  await refreshExcerptChoice(ctx);
  const { url, device, server, ws, key, goal, revision } = sessionDestination(ctx, lid);
  const { turn, file, purpose, readerIds, hours } = choice;
  if (!purpose.trim() || !purpose.isWellFormed() || [...purpose].length > 160 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(purpose) || BIDI_OR_CONTROL.test(purpose)) {
    throw new Error("Enter a purpose on one line, up to 160 characters.");
  }
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error("Choose an expiry from 1 to 168 whole hours.");
  if (!readerIds.length || readerIds.length > 5 || new Set(readerIds).size !== readerIds.length) {
    throw new Error("Choose one to five different readers.");
  }
  const text = loadExactText(file);
  const sourceMatches = () => {
    const source = excerptSource(ctx, lid, turn);
    return source && [source.prompt, ...source.replies, source.finalReply].some((part) => part?.includes(text));
  };
  if (!sourceMatches()) {
    throw new Error("The excerpt must exactly match part of a prompt or reply in the selected completed turn.");
  }
  const readers = [...readerIds].sort();
  const scope = ["session excerpt", server, url, device, revision, goal, lid, turn, text, purpose, readers, hours];
  if (code !== undefined && !confirmedPreview(ctx.secret, scope, code)) {
    throw new Error("The preview changed or expired. Preview the excerpt again before sharing.");
  }
  const unbind = bindDevice(ctx, device);
  try {
    const roster = await readersAt(ctx, url);
    const selected = readers.map((id) => roster.find((reader) => reader.id === id));
    if (selected.some((reader) => !reader)) throw new Error("Choose readers from this workspace. Run align excerpt readers.");
    if (code === undefined) return { text, purpose, readers: selected as Reader[], hours, server, ws, code: previewCode(ctx.secret, scope) };
    const id = `ex_${code.slice(14)}`;
    const sameSelection = () => {
      if (!sourceMatches()) return false;
      const current = sessionDestination(ctx, lid);
      return current.device === device && current.server === server && current.url === url && current.goal === goal
        && current.revision === revision && confirmedPreview(ctx.secret, scope, code);
    };
    const body = { id, text, purpose, readers, hours };
    const { grant } = await requestGrant(ctx, ws, { capability: "excerpt", session_key: key }, body);
    if (!grant) throw new Error("Align did not give permission to share this excerpt. Nothing was sent.");
    const reply = await api(ctx, "POST", url, {
      body, headers: { "if-match": `"${revision}"`, ...grant.headers }, redirect: "error",
      dispatch: (send) => tx(ctx.db, () => {
        if (!sameSelection() || !grant.live()) {
          throw new Error("The session's sharing changed. Preview the excerpt again.");
        }
        return send();
      }),
    });
    if (reply.status !== 200 || reply.json?.id !== id || typeof reply.json?.expires_at !== "string") {
      throw new Error(reply.json?.message ?? "Align did not confirm the excerpt was shared.");
    }
    if (!sameSelection()) {
      throw new Error("Sharing changed before Align confirmed the excerpt. Check the session's excerpts.");
    }
    return { id, expiresAt: reply.json.expires_at as string, server, ws };
  } finally {
    unbind();
  }
}

export function terminalText(text: string) {
  return JSON.stringify(text).replace(/[\p{C}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u2800\u3164\uFFA0]/gu, (char) => {
    if (char === " ") return char;
    return Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
  });
}
