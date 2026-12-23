// The variables around an agent's shell that change where a git, gh, curl, npm or rsync send goes. The hook client runs
// with the agent's environment and align-d does not, so the client tells align-d which of them are set (SEND_ENV_HEADER).
// A value is sent only for the few that name a folder or a host; the others may hold a password or a token.
import fs from "node:fs";
import path from "node:path";

export const SEND_ENV_HEADER = "x-align-send-env";

const NAMES = /^(?:GH_(?:HOST|REPO|CONFIG_DIR)|GIT_(?:DIR|COMMON_DIR|WORK_TREE|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG\w*|SSL_NO_VERIFY|SSH|SSH_COMMAND|SSH_VARIANT|PROXY_COMMAND|EXEC_PATH|ALLOW_PROTOCOL)|HOME|XDG_CONFIG_HOME|CURL_HOME|CDPATH|RSYNC_\w+|POPT_\w+|PREFIX|DESTDIR|NODE_OPTIONS)$/;
/** npm reads every npm_config_NAME in any letter case. */
const ANY_CASE = /^(?:(?:https?|all|ftp)_proxy|npm_config_.+)$/i;
const WITH_VALUE = /^(?:GH_HOST|HOME|XDG_CONFIG_HOME|CURL_HOME)$/;
/** Not a variable of the shell: the folders npm reads its own settings from (npmFolders). */
export const NPM_FOLDERS = "align npm folders";

/**
 * The folder of the npm that PATH leads to and the prefix of its Node, one per line: npm reads `npmrc` in the first and,
 * unless a prefix is set, `etc/npmrc` in the second. Null when PATH leads to no npm Align knows, or to a launcher that
 * picks one later.
 */
function npmFolders(env: NodeJS.ProcessEnv): string | null {
  const found = (name: string): string | null => {
    for (const dir of (env.PATH ?? "").split(path.delimiter)) {
      try {
        if (path.isAbsolute(dir) && fs.statSync(path.join(dir, name)).isFile()) return fs.realpathSync.native(path.join(dir, name));
      } catch {
        // Not in this folder.
      }
    }
    return null;
  };
  const npm = /^(.+)[\\/]bin[\\/]npm-cli\.js$/.exec(found("npm") ?? "")?.[1];
  const node = npm ? /^(.+)[\\/]bin[\\/]node$/.exec(found("node") ?? "")?.[1] : null;
  return npm && node && `${npm}${node}`.length < 1000 && !/\n/.test(npm + node) ? `${npm}\n${node}` : null;
}

/** The variables of `env` that change where a send goes, by name; "set" stands for a value that is not passed on. */
export function sendEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v && (NAMES.test(k) || ANY_CASE.test(k))) out[k] = WITH_VALUE.test(k) && v.length <= 1000 ? v : "set";
  const npm = npmFolders(env);
  if (npm !== null) out[NPM_FOLDERS] = npm;
  return out;
}

export const sendEnvHeader = (env: NodeJS.ProcessEnv): Record<string, string> => ({ [SEND_ENV_HEADER]: encodeURIComponent(JSON.stringify(sendEnv(env))).slice(0, 8000) });

/** A header Align cannot read (cut short, or not JSON) stands for every kind of variable, so the sends they move are refused. */
const UNREAD: Readonly<Record<string, string>> = { HOME: "set", GH_HOST: "set", GIT_CONFIG: "set", CURL_HOME: "set", npm_config_registry: "set", RSYNC_RSH: "set" };

/** The variables a hook client named, or null when it sent no header (an older client). */
export function readSendEnv(header: unknown): Record<string, string> | null {
  if (typeof header !== "string") return null;
  try {
    const v: unknown = JSON.parse(decodeURIComponent(header));
    if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    // Unread, as below.
  }
  return { ...UNREAD };
}
