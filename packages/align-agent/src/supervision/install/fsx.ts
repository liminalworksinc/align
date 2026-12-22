import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { linkTarget } from "../../adapters/shared/config-editor.ts";

export const sha256File = (p: string): string | null => {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
};

/** Write via a temp file and rename, keeping the target's mode (new files get `mode`). A symbolic link (a dotfiles
 *  repository's, say) stays one: its target is written. */
export function writeAtomic(link: string, data: string | Buffer, mode = 0o600, preserveMode = true): void {
  const file = linkTarget(link);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const keep = preserveMode && fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : mode;
  const tmp = `${file}.align-tmp-${process.pid}`;
  fs.writeFileSync(tmp, data, { mode: keep });
  fs.chmodSync(tmp, keep);
  fs.renameSync(tmp, file);
}

export function readJsonObject(file: string): Record<string, any> {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  const v = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${file} is not a JSON object`);
  return v;
}

export const jsonText = (v: unknown) => JSON.stringify(v, null, 2) + "\n";

export function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

/** Directories from `dir` upward that do not exist yet, outermost first. */
export function missingDirs(dir: string): string[] {
  const out: string[] = [];
  let d = dir;
  while (!fs.existsSync(d)) {
    out.unshift(d);
    const p = path.dirname(d);
    if (p === d) break;
    d = p;
  }
  return out;
}
