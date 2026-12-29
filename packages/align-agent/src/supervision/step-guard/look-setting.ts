// Whether the person turned the second look on, for what, and with which limit: <supervision home>/step-guard/look.json.
// The hooks read it, so it holds no more than Node built-ins and state.ts.
import fs from "node:fs";
import path from "node:path";
import { guardDir } from "./setting.ts";
import { readPrivate, writePrivate } from "./state.ts";

/** How long a hook waits for the second look. The apps end a hook after 5 seconds and then run the tool. */
export const LOOK_WAIT_MS = 3_500;
export const LOOK_DEFAULT_MICROS = 500_000;
export const LOOK_MAX_MICROS = 5_000_000;

export interface LookSetting {
  readonly audience: string;
  readonly account: string;
  readonly model: string;
  /** The fingerprint of the provider key, never the key. */
  readonly keyId: string;
  readonly dailyMicros: number;
  readonly at: number;
}

export const lookFile = (home: string): string => path.join(guardDir(home), "look.json");

export function readLook(home: string): LookSetting | null {
  try {
    const v = JSON.parse(readPrivate(lookFile(home), 4096) ?? "null") as LookSetting | null;
    return v && [v.audience, v.account, v.model, v.keyId].every((s) => typeof s === "string" && s) &&
      Number.isSafeInteger(v.dailyMicros) && v.dailyMicros > 0 && v.dailyMicros <= LOOK_MAX_MICROS ? v : null;
  } catch {
    return null;
  }
}
export const writeLook = (home: string, setting: LookSetting): void => writePrivate(lookFile(home), JSON.stringify(setting));

/** Off, and with it every step a session kept for the second look. */
export function removeLook(home: string): void {
  fs.rmSync(lookFile(home), { force: true });
  const dir = path.join(guardDir(home), "sessions");
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (name.endsWith(".recent")) fs.rmSync(path.join(dir, name), { force: true });
}
