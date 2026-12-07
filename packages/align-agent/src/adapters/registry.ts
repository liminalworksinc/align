// Cold-path HarnessAdapter registry: path resolution, detection, lookup, and adapter enumeration.
// Do NOT import this file from hook.ts! Use ./hot.ts on the hot hook path.
import os from "node:os";
import path from "node:path";
import type { Paths } from "../paths.ts";
import { defaultAlignHome } from "../shared/layout.ts";
import { antigravityAdapter } from "./antigravity.ts";
import { claudeCodeAdapter } from "./claude-code.ts";
import { codexAdapter } from "./codex.ts";
import { cursorAdapter } from "./cursor.ts";
import { geminiCliAdapter } from "./gemini-cli.ts";
import { normalizeHarnessId } from "./hot.ts";
import { opencodeAdapter } from "./opencode.ts";
import type { BuiltinHarnessId, DetectionResult, HarnessAdapter, ResolvedHarnessPaths } from "./types.ts";

export { normalizeHarnessId };

export const ADAPTERS: Readonly<Record<BuiltinHarnessId, HarnessAdapter>> = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
  cursor: cursorAdapter,
  "gemini-cli": geminiCliAdapter,
  opencode: opencodeAdapter,
};

export const ALL_ADAPTERS: readonly HarnessAdapter[] = [
  claudeCodeAdapter,
  codexAdapter,
  antigravityAdapter,
  cursorAdapter,
  geminiCliAdapter,
  opencodeAdapter,
];

export function resolveAdapter(name: string | undefined | null): HarnessAdapter | null {
  const id = normalizeHarnessId(name);
  return id ? ADAPTERS[id] : null;
}

/** Resolve all harness config/data directories with full env override support for hermetic tests. */
export function resolveHarnessPaths(
  base?: Partial<Paths> | null,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedHarnessPaths {
  const home = base?.home || env.HOME || os.homedir();
  const henv = { ...env, HOME: home };
  const claudeDir = base?.claudeDir || env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const claudeJson =
    base?.claudeJson ||
    (env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json"));
  const codexHome = base?.codexHome || env.CODEX_HOME || path.join(home, ".codex");
  const geminiBase = env.GEMINI_CLI_HOME || home;
  const geminiDir = path.join(geminiBase, ".gemini");
  const geminiConfigDir = path.join(home, ".gemini", "config");
  const antigravityDir = path.join(home, ".gemini", "antigravity");
  const geminiSettingsFile = path.join(geminiDir, "settings.json");
  const geminiTmpDir = env.GEMINI_DATA_DIR || path.join(geminiDir, "tmp");
  const cursorDir = env.CURSOR_HOME || path.join(home, ".cursor");
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const cursorAppSupportDirs = [
    path.join(home, "Library", "Application Support", "Cursor"),
    path.join(xdgConfig, "Cursor"),
  ];
  const opencodeDir = path.join(xdgConfig, "opencode");
  return {
    home,
    alignHome: base?.alignHome || env.ALIGN_HOME || defaultAlignHome(henv),
    claudeDir,
    claudeJson,
    codexHome,
    geminiDir,
    geminiConfigDir,
    antigravityDir,
    geminiSettingsFile,
    geminiTmpDir,
    cursorDir,
    cursorAppSupportDirs,
    opencodeDir,
    launchAgents: base?.launchAgents || env.ALIGN_LAUNCH_AGENTS_DIR || path.join(home, "Library", "LaunchAgents"),
  };
}

export function detectAllHarnesses(
  paths: ResolvedHarnessPaths,
  env: NodeJS.ProcessEnv = process.env,
): Record<BuiltinHarnessId, DetectionResult> {
  return {
    "claude-code": claudeCodeAdapter.detect(paths, env),
    codex: codexAdapter.detect(paths, env),
    antigravity: antigravityAdapter.detect(paths, env),
    cursor: cursorAdapter.detect(paths, env),
    "gemini-cli": geminiCliAdapter.detect(paths, env),
    opencode: opencodeAdapter.detect(paths, env),
  };
}
