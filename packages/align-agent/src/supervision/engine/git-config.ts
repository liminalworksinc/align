// Git's config files, read without running git: enough to tell where a push goes, what an alias stands for and where
// the hooks are.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GitPlace } from "../block-rules.ts";

const MAX_CONFIG = 1024 * 1024;

export function readSmall(file: string, max: number): string | null {
  try {
    return fs.statSync(file).size <= max ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/** Values by lower-case `section.` + subsection + `.key`, in the order git reads them. */
export type Config = Map<string, { value: string; maybe: boolean }[]>;

/** The config in force for a command: the files, then what the command line sets (`given`). `read` keeps the files. */
export function configFor(place: GitPlace | null, given: readonly [string, string][], read: Map<string, Config>): Config {
  const key = place?.gitDir ?? "";
  const onDisk = read.get(key) ?? configFiles(place);
  read.set(key, onDisk);
  const config: Config = new Map(onDisk);
  for (const [name, value] of given) {
    const m = /^([^.]+)\.(?:(.*)\.)?([^.]+)$/.exec(name);
    if (m) put(config, m[1], m[2], m[3], value, false);
  }
  return config;
}

function configFiles(place: GitPlace | null): Config {
  const config: Config = new Map();
  const home = os.homedir();
  const files = ["/etc/gitconfig", "/opt/homebrew/etc/gitconfig", "/usr/local/etc/gitconfig", path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config"), path.join(home, ".gitconfig")];
  if (place) files.push(path.join(place.common, "config"), path.join(place.gitDir, "config.worktree"));
  for (const file of files) readConfig(file, config, false, 0);
  return config;
}

function put(config: Config, section: string, sub: string | undefined, key: string, value: string, maybe: boolean): void {
  const k = `${section.toLowerCase()}.${sub === undefined ? "" : sub + "."}${key.toLowerCase()}`;
  config.set(k, [...(config.get(k) ?? []), { value, maybe }]);
}

/** `maybe`: read through an includeIf, whose condition Align does not judge. */
export function readConfig(file: string, config: Config, maybe: boolean, depth: number): void {
  const text = depth > 4 ? null : readSmall(file, MAX_CONFIG);
  if (text === null) return;
  let section = "";
  let sub: string | undefined;
  for (const line of text.split("\n")) {
    const head = /^\s*\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (head) {
      section = head[1];
      sub = head[2]?.replace(/\\(.)/g, "$1");
    }
    const m = /^\s*([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$/.exec(head ? line.slice(head[0].length) : line);
    if (!m) continue;
    const value = m[2] === undefined ? "true" : [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"?|([#;].*)|([^"#;]+)/g)].map((x) => (x[2] ? "" : (x[1] ?? x[3]))).join("").trim();
    put(config, section, sub, m[1], value, maybe);
    if (/^include(if)?$/i.test(section) && m[1].toLowerCase() === "path") {
      const to = value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : path.resolve(path.dirname(file), value);
      readConfig(to, config, maybe || section.length > 7, depth + 1);
    }
  }
}

/** The values that may be in force: the last certain one, and every later one that depends on a condition. */
export function inForce(config: Config, key: string): string[] {
  const all = config.get(key) ?? [];
  const from = all.findLastIndex((v) => !v.maybe);
  return all.slice(Math.max(from, 0)).map((v) => v.value);
}
