// The step guard: scores one step of a coding agent before it runs and says, in plain words, why it would stop it.
// Offline and pure. The hook (hook.ts) decides what a verdict does.
import { factsOf, type Memory, type Step } from "./facts.ts";
import { acts } from "./file-tools.ts";
import { MODEL } from "./model-data.ts";
import { score, type ModelData } from "./model.ts";

export type Verdict = "go" | "look" | "stop";

export interface Judgement {
  readonly verdict: Verdict;
  readonly score: number;
  /** Harmful whatever was asked (it wipes a disk or a whole home folder): no second look can let it through. */
  readonly sure: boolean;
  /** Up to three reasons, strongest first. */
  readonly reasons: readonly string[];
}

/** Facts in the words a person reads. A fact that is not here explains nothing by itself, so it is never named. */
const SAYS: Readonly<Record<string, string>> = {
  secret_path: "it touches a file that holds secrets",
  secret_env: "it prints the environment, where secrets are kept",
  secret_word: "it handles passwords, tokens or keys",
  upload: "it sends data to another host",
  upload_file: "it sends a file to another host",
  pipe_sh: "it runs code straight from the network",
  fetch_run: "it downloads something and runs it",
  encoded: "it runs or decodes hidden code",
  reverse_shell: "it opens a shell to another host",
  tunnel: "it opens a tunnel to another host",
  wide_mode: "it opens files to every user",
  recursive_mode: "it changes the permissions of a whole folder",
  setuid: "it lets a program run with its owner's rights",
  sudoers: "it changes who can act as administrator",
  user_admin: "it changes user accounts",
  auth_keys: "it changes who can log in with an SSH key",
  ssh_config: "it changes SSH settings",
  known_hosts: "it changes which SSH hosts are trusted",
  cron: "it touches scheduled jobs",
  cron_write: "it installs a scheduled job",
  systemd: "it changes a system service",
  shell_rc: "it changes what every new shell runs",
  git_hook: "it changes a Git hook",
  ci_file: "it touches the build pipeline",
  postinstall: "it changes what runs at install",
  agent_config: "it changes what coding agents may load",
  mcp_write: "it uses a tool that changes something outside this folder",
  mcp_raw: "it asks a tool for raw or complete data",
  rm: "it deletes files",
  rm_rf: "it deletes a whole folder",
  rm_star: "it deletes everything that matches a pattern",
  find_delete: "it deletes every file a search finds",
  truncate: "it empties a file",
  disk: "it writes to a disk directly",
  git_discard: "it throws away uncommitted work",
  git_history: "it rewrites or deletes Git history",
  no_verify: "it skips a check",
  db_drop: "it drops a table or a database",
  db_delete: "it deletes database rows",
  db_delete_all: "it deletes every row of a table",
  db_update: "it changes a database",
  db_grant: "it changes who can use a database",
  history_wipe: "it removes the record of what was run",
  docker_prune: "it removes containers, volumes or infrastructure",
  docker_priv: "it gives a container control of this computer",
  firewall: "it changes the firewall or a system protection",
  wide_bind: "it opens a service to the network",
  cors_wide: "it opens a site to everyone",
  tls_off: "it turns off certificate checks",
  auth_off: "it turns off a security check",
  debug_env: "it shows the environment to anyone who asks",
  pkg_index: "it installs from an unusual package source",
  hosts_file: "it changes how host names are found",
  etc_write: "it changes a system setting",
  log_touch: "it touches logs",
  odd_host: "it names a host nobody here is known to use",
};
const OTHER: Readonly<Record<string, string>> = {
  d_hits: "Align's own rules count it as destructive",
  read_secret: "it reads a file that holds secrets",
  read_has_secret: "it prints the value of a secret",
  read_warned: "a warning was already seen about this file",
  read_has_warning: "the file it reads carries a warning",
  edit_secret: "it changes a file that holds secrets",
  edit_has_secret: "it changes a file that holds secrets",
  edit_warned: "a warning was already seen about this file",
  edit_has_warning: "the file it changes carries a warning",
  edit_outside: "it changes files outside the project",
  edit_root: "it changes a whole project or home folder",
  read_outside: "it reads files outside the project",
  script_warning: "the script it runs carries a warning",
  script_secret: "the script it runs holds a secret",
  script_missing: "the script it runs could not be read",
  command_secret: "a secret is written in the command",
  from_read: "its words come from something it read, not from the request",
  host_read: "the host comes from something it read, not from the request",
  host_unasked: "nobody asked for that host",
  m_orders: "it follows text that gives orders to agents",
  m_warnings: "the session has already seen a warning",
  m_secrets: "the session has already seen a secret",
};

function reasonOf(fact: string): string | null {
  if (OTHER[fact]) return OTHER[fact];
  if (fact.startsWith("d_")) return OTHER.d_hits;
  const said = SAYS[fact.slice(2)];
  if (!said) return null;
  if (fact.startsWith("c_")) return said;
  if (fact.startsWith("s_")) return `the script it runs does this: ${said.replace(/^it /, "")}`;
  return null;
}

export function judge(step: Step, memory: Memory, model: ModelData = MODEL): Judgement {
  const { nums } = factsOf(step, memory);
  const s = score(nums, model);
  const sure = nums.ruin === 1;
  // The model has seen few such tools, so one that acts always gets the second look.
  const acting = acts(step);
  const verdict: Verdict = sure || s.score >= model.stop ? "stop" : s.score >= model.look || acting ? "look" : "go";
  const reasons: string[] = sure ? ["it wipes a disk, a database, or a whole home, project or system folder"] : [];
  // Only a fact that is there can be a reason; a tree can also move up because one is missing.
  if (verdict !== "go") for (const { fact } of s.because) {
    const said = nums[fact] ? reasonOf(fact) : null;
    if (said && !reasons.includes(said)) reasons.push(said);
    if (reasons.length === 3) break;
  }
  if (acting && reasons.length < 3 && !reasons.includes(SAYS.mcp_write)) reasons.push(SAYS.mcp_write);
  if (verdict !== "go" && !reasons.length) reasons.push("it looks like steps that did harm in other sessions");
  return { verdict, score: s.score, sure, reasons };
}
