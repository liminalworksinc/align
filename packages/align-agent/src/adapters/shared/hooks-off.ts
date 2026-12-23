// Why a coding app will not run the hooks Align installed, as far as the settings files on this computer say, and the
// step that turns them on. `align doctor` and `align install` read this; nothing here writes. Settings a company delivers
// from its admin console or by device management are in no file, so they are not seen here.
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gitInfo } from "../../shared/anchors.ts";
import { readJson } from "../../shared/fsx.ts";
import type { HooksOff } from "../types.ts";
import { binaryOnPath } from "./config-editor.ts";

/** The folder in which each vendor documents the settings files a company puts on a computer: macOS, Windows, others. */
const COMPANY = {
  claude: ["/Library/Application Support/ClaudeCode", "C:\\Program Files\\ClaudeCode", "/etc/claude-code"],
  codex: ["/etc/codex", path.join(process.env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex"), "/etc/codex"],
  gemini: ["/Library/Application Support/GeminiCli", "C:\\ProgramData\\gemini-cli", "/etc/gemini-cli"],
};
const companyDir = (app: keyof typeof COMPANY): string => COMPANY[app][process.platform === "darwin" ? 0 : process.platform === "win32" ? 1 : 2];

type Doc = Record<string, unknown>;
const object = (v: unknown): Doc => (v && typeof v === "object" && !Array.isArray(v) ? (v as Doc) : {});
const read = (file: string): { file: string; doc: Doc } => ({ file, doc: object(readJson(file)) });
const readText = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

const ADMIN_PAGE = "https://github.com/liminalworksinc/align/blob/main/packages/align-agent/README.md#for-administrators";
const byCompany = (app: string, setting: string, file: string): HooksOff => ({
  why: `${app} will not run them: ${setting} in ${file}, which your company sets`,
  fix: `Ask the person who manages ${app} at your company. What to change: ${ADMIN_PAGE}`,
});

const ALIGN_PLUGIN = "align@skills-dir";

/** https://code.claude.com/docs/en/managed-settings.md (the files and how they merge), .../settings.md (which file wins)
 *  and .../plugins/loading.md#skills-directory-plugins-blocked-by-managed-settings. */
export function claudeHooksOff(claudeDir: string, cwd = process.cwd(), company = companyDir("claude")): HooksOff | null {
  let more: string[] = [];
  try {
    more = fs.readdirSync(path.join(company, "managed-settings.d")).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
  } catch {
    /* no such folder */
  }
  const managed = [path.join(company, "managed-settings.json"), ...more.map((f) => path.join(company, "managed-settings.d", f))].map(read);
  const plugin = (doc: Doc) => object(doc.enabledPlugins)[ALIGN_PLUGIN];
  const names = (list: unknown) => Array.isArray(list) && list.some((e) => object(e).source === "skills-dir");
  const lists = (doc: Doc) => [doc.strictKnownMarketplaces, doc.allowedMarketplaces].filter(Array.isArray);
  // Of a single value the last file counts; lists are joined, so one file's entry for the skills folder counts for all.
  const isTrue = (key: string) => [managed.findLast((s) => typeof s.doc[key] === "boolean")].find((s) => s?.doc[key] === true)?.file;
  const said = managed.findLast((s) => typeof plugin(s.doc) === "boolean");
  const forced = said !== undefined && plugin(said.doc) === true;
  const allowed = managed.some((s) => lists(s.doc).some(names));
  const blocks: [setting: string, file: string | undefined][] = [
    ["disableAllHooks", isTrue("disableAllHooks")],
    ["allowManagedHooksOnly", forced ? undefined : isTrue("allowManagedHooksOnly")],
    ["strictPluginOnlyCustomization", managed.find(({ doc: { strictPluginOnlyCustomization: v } }) => v === true || (Array.isArray(v) && v.length > 0))?.file],
    ["strictKnownMarketplaces", allowed ? undefined : managed.find((s) => lists(s.doc).length)?.file],
    ["blockedMarketplaces", managed.find((s) => names(s.doc.blockedMarketplaces))?.file],
    [`enabledPlugins "${ALIGN_PLUGIN}": false`, forced ? undefined : said?.file],
  ];
  const block = blocks.find(([, file]) => file);
  if (block) return byCompany("Claude Code", block[0], block[1]!);

  // Among the person's own files the first that names a setting decides.
  const own = [path.join(cwd, ".claude", "settings.local.json"), path.join(cwd, ".claude", "settings.json"), path.join(claudeDir, "settings.json")].map(read);
  const all = own.find((s) => typeof s.doc.disableAllHooks === "boolean");
  if (all?.doc.disableAllHooks === true) {
    return { why: `Claude Code will not run them: disableAllHooks is true in ${all.file}`, fix: `Remove disableAllHooks from ${all.file}, or set it to false.` };
  }
  const off = forced ? undefined : own.find((s) => typeof plugin(s.doc) === "boolean");
  if (off && plugin(off.doc) === false) {
    return {
      why: `Claude Code will not run them: the Align plugin is turned off in ${off.file}`,
      fix: off === own[2] ? `Run \`claude plugin enable ${ALIGN_PLUGIN}\`.` : `Remove "${ALIGN_PLUGIN}" from enabledPlugins in ${off.file}.`,
    };
  }
  return null;
}

const TOML = /"""[^]*?"""|'''[^]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#.*|\n|[[\]{}=,.]|[^\s[\]{}=,.#"']+/g;

/** The strings, true and false of a TOML file by their full name, however it is written: with a table, dots, quotes or
 *  braces. Lists, numbers and dates are stepped over. */
function readToml(file: string): { file: string; get: (...name: string[]) => unknown } {
  const tokens: string[] = readText(file).match(TOML) ?? [];
  const found = new Map<string, unknown>();
  let i = 0;
  const word = (): string => {
    const t = tokens[i++] ?? "";
    if (t[0] === "'") return t.slice(1, -1);
    if (t[0] !== '"') return t;
    try {
      return JSON.parse(t) as string;
    } catch {
      return t.slice(1, -1);
    }
  };
  const name = (): string[] => {
    const parts = [word()];
    while (tokens[i] === ".") {
      i++;
      parts.push(word());
    }
    return parts;
  };
  const stepTo = (...ends: string[]): void => {
    while (i < tokens.length && !ends.includes(tokens[i])) i++;
  };
  const setting = (table: string[]): void => {
    const at = [...table, ...name()];
    if (tokens[i++] !== "=") return;
    const first = tokens[i];
    if (first === "{") {
      for (i++; i < tokens.length && tokens[i] !== "}"; ) {
        if (tokens[i] === "," || tokens[i] === "\n") i++;
        else setting(at);
      }
      i++;
    } else if (first === "[") {
      let depth = 0;
      do depth += tokens[i] === "[" ? 1 : tokens[i] === "]" ? -1 : 0;
      while (++i < tokens.length && depth);
    } else {
      found.set(JSON.stringify(at), first === "true" ? true : first === "false" ? false : word());
      stepTo("\n", ",", "}");
    }
  };
  let table: string[] = [];
  while (i < tokens.length) {
    if (tokens[i] === "\n") i++;
    else if (tokens[i] === "[") {
      while (tokens[i] === "[") i++;
      table = name();
      stepTo("\n");
    } else setting(table);
  }
  return { file, get: (...at) => found.get(JSON.stringify(at)) };
}

/** Codex's names for Align's events in the keys of its trust entries, and whether it reads a matcher for them. */
const CODEX_EVENTS: Readonly<Record<string, { key: string; matcher?: true }>> = {
  SessionStart: { key: "session_start", matcher: true },
  UserPromptSubmit: { key: "user_prompt_submit" },
  PreToolUse: { key: "pre_tool_use", matcher: true },
  Stop: { key: "stop" },
};

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Doc)[k])])) : v;

/** The hash Codex keeps of a hook the person trusted: `hook_hash` in codex-rs/hooks/src/engine/discovery.rs, which gives
 *  the same in 0.150.0 to 0.180.0. Compared with what Codex 0.179.0 itself answers for Align's hooks. */
function codexHookHash(event: string, matcher: unknown, hook: Doc): string {
  const identity = {
    event_name: CODEX_EVENTS[event].key,
    ...(CODEX_EVENTS[event].matcher && matcher !== undefined ? { matcher } : {}),
    hooks: [{ async: false, timeout: 600, ...hook }],
  };
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(sorted(identity))).digest("hex")}`;
}

const TURNED_OFF = "turned off in Codex";

/** A project's own Codex settings files for work in `cwd`, the nearest first: Codex reads them once it trusts the project. */
function codexProject(cwd: string, trust: (dir: string) => unknown): string[] {
  const git = gitInfo(cwd);
  const root = git?.toplevel ?? cwd;
  const files: string[] = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const level = [dir, root, git?.worktreeOf].map((d) => d && trust(d)).find(Boolean);
    if (level === "trusted") files.push(path.join(dir, ".codex", "config.toml"));
    if (dir === root || dir === path.dirname(dir)) return files;
  }
}

/** https://learn.chatgpt.com/docs/hooks.md ("Review and trust hooks", "Turn hooks off", "Managed hooks from
 *  requirements.toml"), .../docs/config-file/config-basic#configuration-precedence and
 *  .../docs/enterprise/managed-configuration.md (where a company's files are, and that managed_config.toml wins). */
export function codexHooksOff(codexHome: string, marker: string, cwd = process.cwd(), company = companyDir("codex")): HooksOff | null {
  const rules = readToml(path.join(company, "requirements.toml"));
  const managed = readToml(path.join(process.platform === "win32" ? codexHome : company, "managed_config.toml"));
  const own = readToml(path.join(codexHome, "config.toml"));
  const system = readToml(path.join(company, "config.toml"));
  const project = codexProject(cwd, (dir) => [managed, own, system].map((f) => f.get("projects", dir, "trust_level")).find(Boolean)).map(readToml);
  if (rules.get("allow_managed_hooks_only") === true) return byCompany("Codex", "allow_managed_hooks_only = true", rules.file);
  // The company's rules, then the settings from the file that wins to the one that yields. `codex_hooks` is the old name.
  const set = [[rules], [managed, ...project, own, system]]
    .flatMap((files) => ["hooks", "codex_hooks"].flatMap((key) => files.map((f) => ({ key, file: f.file, on: f.get("features", key) }))))
    .find((s) => typeof s.on === "boolean");
  if (set?.on === false) {
    if ([rules, managed, system].some((f) => f.file === set.file)) return byCompany("Codex", `${set.key} = false`, set.file);
    return { why: `Codex will not run them: ${set.key} = false under [features] in ${set.file}`, fix: `Remove ${set.key} = false from ${set.file}, or set it to true.` };
  }

  /** Why Codex skips the hook with one of these keys, by what it keeps of the person's choice in their config.toml. */
  const skips = (keys: string[], hash: string): string | null => {
    const kept = keys.map((k) => ({ enabled: own.get("hooks", "state", k, "enabled"), hash: own.get("hooks", "state", k, "trusted_hash") }));
    if (kept.some((k) => k.enabled === false)) return TURNED_OFF;
    const trusted = kept.find((k) => k.hash);
    return !trusted ? "not trusted yet" : trusted.hash === hash ? null : "changed since you trusted them";
  };
  const hooksFile = path.join(codexHome, "hooks.json");
  let files = [hooksFile];
  try {
    files = [...new Set([hooksFile, fs.realpathSync(hooksFile)])];
  } catch {
    /* not installed */
  }
  const skipped = new Map<string, string[]>();
  let hooks = 0;
  for (const [event, groups] of Object.entries(object(read(hooksFile).doc.hooks))) {
    if (!CODEX_EVENTS[event] || !Array.isArray(groups)) continue;
    for (const [g, group] of groups.map(object).entries()) {
      for (const [h, hook] of (Array.isArray(group.hooks) ? group.hooks : []).map(object).entries()) {
        if (!String(hook.command).includes(marker)) continue;
        hooks++;
        const why = skips(files.map((f) => `${f}:${CODEX_EVENTS[event].key}:${g}:${h}`), codexHookHash(event, group.matcher, hook));
        if (why) skipped.set(why, [...(skipped.get(why) ?? []), event]);
      }
    }
  }
  if (!skipped.size) return null;
  const all = skipped.size === 1 && [...skipped.values()][0].length === hooks;
  const off = skipped.has(TURNED_OFF);
  const step = !off ? "trust" : skipped.size > 1 ? "trust and turn on" : "turn on";
  return {
    why: all ? `${[...skipped.keys()][0]}, so Codex skips them` : `Codex skips some: ${[...skipped].map(([why, events]) => `${events.join(", ")} (${why})`).join("; ")}`,
    fix: `In Codex, type /hooks, then ${step} the Align hooks. Codex sessions you start after that run them.`,
    ...(off ? {} : { trust: true }),
  };
}

/** https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md (hooksConfig, and which file wins:
 *  the company's settings, the project's, the person's, the company's defaults). */
export function geminiHooksOff(settingsFile: string, names: readonly string[], env: NodeJS.ProcessEnv, cwd = process.cwd(), company = companyDir("gemini")): HooksOff | null {
  const own = [path.join(cwd, ".gemini", "settings.json"), settingsFile];
  const files = [env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || path.join(company, "settings.json"), ...own, env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || path.join(company, "system-defaults.json")]
    .map((file) => ({ file, cfg: object(read(file).doc.hooksConfig) }));
  const set = files.find((f) => typeof f.cfg.enabled === "boolean");
  if (set?.cfg.enabled === false) {
    if (!own.includes(set.file)) return byCompany("Gemini CLI", "hooksConfig.enabled = false", set.file);
    return { why: `Gemini CLI will not run them: hooksConfig.enabled is false in ${set.file}`, fix: `Set hooksConfig.enabled to true in ${set.file}, then restart Gemini CLI.` };
  }
  for (const { file, cfg } of files) {
    const off = names.filter((n) => Array.isArray(cfg.disabled) && cfg.disabled.includes(n));
    if (!off.length) continue;
    if (!own.includes(file)) return byCompany("Gemini CLI", `hooksConfig.disabled with ${off.join(", ")}`, file);
    return { why: `Gemini CLI will not run ${off.join(", ")}: hooksConfig.disabled names ${off.length > 1 ? "them" : "it"} in ${file}`, fix: `Remove ${off.join(", ")} from hooksConfig.disabled in ${file}, then restart Gemini CLI.` };
  }
  return null;
}

export type OpenCodeVersion = [major: number, minor: number, patch: number];

/** The OpenCode that `opencode` starts on this computer, or null when there is none or it does not say. */
export function openCodeVersion(env: NodeJS.ProcessEnv): OpenCodeVersion | null {
  const bin = binaryOnPath("opencode", env);
  const said = bin ? spawnSync(bin, ["--version"], { env, encoding: "utf8", timeout: 5_000 }).stdout : null;
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(said ?? "");
  return v ? [Number(v[1]), Number(v[2]), Number(v[3])] : null;
}

/** https://opencode.ai/docs/build/plugins/migrate-v1/: one file serves OpenCode 1 from 1.18.29 on, and OpenCode 2. */
export function openCodeHooksOff(v: OpenCodeVersion | null): HooksOff | null {
  const old = v && (v[0] < 1 || (v[0] === 1 && (v[1] < 18 || (v[1] === 18 && v[2] < 29))));
  return old ? { why: `OpenCode ${v.join(".")} does not load it: Align's plugin needs OpenCode 1.18.29 or later, or OpenCode 2`, fix: "Update OpenCode with `opencode upgrade`." } : null;
}
