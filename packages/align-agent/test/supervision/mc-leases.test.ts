// Cloud VM and Colab lease registration (engine/leases.ts): parsing `gcloud ... create` commands, hashing Colab
// links, and registering auto_watcher lease watches from ingested shell events. Every repo, session, mission, VM
// name, zone, project and notebook link in this file is SYNTHETIC; the clock is injected (MC_T0), databases live in
// temporary folders, and no gcloud, network or real home is touched.
//
// Owed by PR 5 (they need workers/watchdog.ts, platform/gcloud.ts and the ingest wiring, which this leaf does not
// have): the call `registerLeases(db, ev, now)` at the end of ingestEvent's tx() (PLAN B4.4 and PR 5 task 8; the
// watchdog never calls registerLeases), and pr5.md mc-leases items 5 to 8 (the RUNNING alert with its stop command,
// TERMINATED, the win32 "could not check" alert, and the Colab "runtime is still connected" reminder), plus a row with
// no zone probed and stopped without --zone. pr5.md item 4 (a lease cursor at MAX(event_id)) and pr5.md 4.2 step 6
// (registerLeases from the watchdog every 6th pass) are superseded by PLAN: there is no cursor, and backfilled events
// are kept out by the 30-minute live window (tested below). The wall-clock bound on parsing large commands is owed to
// the serial perf suite (a leaf adds only flat mc-*.test.ts files); here the large inputs are checked for results.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { tx, type Db } from "../../src/supervision/db/open.ts";
import { LIVE_WINDOW_MS, ingestEvent, isRecent, type ExecEventInput } from "../../src/supervision/engine/ingest.ts";
import { GCE_NAME, GCE_ZONE, GCP_PROJECT, colabMention, parseGcloudCreate, registerLeases, type LeaseSpec } from "../../src/supervision/engine/leases.ts";
import * as watches from "../../src/supervision/engine/watches.ts";
import { LEASE_POLL_MS, MAX_ACTIVE_WATCHES, MAX_AUTO_WATCHES, addWatch, cancelWatch, type WatchRow } from "../../src/supervision/engine/watches.ts";
import { normalizeTool } from "../../src/supervision/engine/normalize.ts";
import { MC_T0, seedMission, seedSession } from "./mc-support/fixtures.ts";
import { tmpDb } from "./helpers.ts";

const MIN = 60_000;
const DAY = 24 * 3_600_000;
const NOTEBOOK = "https://colab.research.google.com/drive/1SyntheticNotebookIdAbc123";
const sha256 = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
const VM_CMD = "gcloud compute instances create gpu-test-1 --zone=us-central1-a --project=demo-project-1 --machine-type=g2-standard-8";

const vm = (names: string[], zone: string | null, project: string | null = null, resource: LeaseSpec["resource"] = "instance"): LeaseSpec =>
  ({ provider: "gcp", resource, names, zone, project });

/** A database with one active mission and one session working in it. */
function setup(): { db: Db; session: string; mission: string } {
  const { db } = tmpDb();
  const mission = String(seedMission(db).mission_id);
  const session = String(seedSession(db, { mission_id: mission }).session_id);
  return { db, session, mission };
}

/** A terminal shell event as ingest receives it (the same ExecEventInput the call site in ingestEvent will pass). */
function shell(session_id: string, target: string, over: Partial<ExecEventInput> = {}): ExecEventInput {
  return { ts: MC_T0, session_id, harness: "claude-code", kind: "shell", target, status: "ok", ...over };
}

const rows = (db: Db): WatchRow[] => db.prepare("SELECT * FROM watches ORDER BY created_at, watch_id").all() as unknown as WatchRow[];

/** A stand-in database that records every property read: proof that a call ran no SQL at all. */
function untouchableDb(): { db: Db; touched: string[] } {
  const touched: string[] = [];
  const db = new Proxy({}, {
    get(_t, p) {
      touched.push(String(p));
      throw new Error(`the database was used (${String(p)})`);
    },
    has(_t, p) {
      touched.push(String(p));
      return false;
    },
  }) as unknown as Db;
  return { db, touched };
}

// ---------------------------------------------------------------------------------------------------------------
// parseGcloudCreate

test("an instance create with = flags gives names, zone and project", () => {
  assert.deepEqual(parseGcloudCreate(VM_CMD), vm(["gpu-test-1"], "us-central1-a", "demo-project-1"));
});

test("a beta TPU VM create with a space-separated zone gives a tpu spec", () => {
  assert.deepEqual(parseGcloudCreate("gcloud beta compute tpus tpu-vm create tpu-a --zone us-central2-b"), vm(["tpu-a"], "us-central2-b", null, "tpu"));
  assert.deepEqual(parseGcloudCreate("gcloud alpha compute tpus tpu-vm create tpu-b --zone=us-central2-b --accelerator-type v4-8 --version tpu-ubuntu2204-base"),
    vm(["tpu-b"], "us-central2-b", null, "tpu"));
});

test("global flags, release tracks and flag values do not become names", () => {
  assert.deepEqual(
    parseGcloudCreate("gcloud --project demo-project-1 --verbosity debug alpha compute instances create vm-a vm-b --zone us-east1-b --machine-type n1-standard-4"),
    vm(["vm-a", "vm-b"], "us-east1-b", "demo-project-1"),
  );
  // A switch before the name does not swallow it; a value flag in space form does swallow its value.
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create --preemptible vm-c --zone=us-central1-a"), vm(["vm-c"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("gcloud -q compute instances create vm-d --image-family debian-12 --no-address --zone us-central1-a --async"), vm(["vm-d"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("gcloud preview compute instances create vm-e --zone=europe-west4-a --zone=us-central1-a"), vm(["vm-e"], "us-central1-a"), "the last --zone wins");
});

test("unsafe names are refused: a quoted name with shell text or a command substitution gives null", () => {
  for (const cmd of [
    "gcloud compute instances create 'bad;rm -rf ~' --zone=us-central1-a",
    "gcloud compute instances create \"bad;rm -rf ~\" --zone=us-central1-a",
    "gcloud compute instances create $(x) --zone=us-central1-a",
    "gcloud compute instances create \"$(x)\" --zone=us-central1-a",
    "gcloud compute instances create vm-$(date +%s) --zone=us-central1-a",
    "gcloud compute instances create $NAME --zone=us-central1-a",
    "gcloud compute instances create Upper-Case --zone=us-central1-a",
    `gcloud compute instances create ${"a".repeat(64)} --zone=us-central1-a`,
  ]) assert.equal(parseGcloudCreate(cmd), null, cmd);
  // Unquoted, the shell itself splits at ";": gcloud creates a VM named "bad", and that is what is parsed.
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create bad;rm -rf ~"), vm(["bad"], null));
});

test("several names with an invalid one keep the valid ones, once each", () => {
  assert.deepEqual(
    parseGcloudCreate("gcloud compute instances create gpu-a BAD_NAME gpu-b 'x;y' gpu-a --zone=us-central1-a"),
    vm(["gpu-a", "gpu-b"], "us-central1-a"),
  );
});

test("a zone or project that is not a Google Cloud form is dropped, the names stay", () => {
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create vm-1 --zone=US-central1-a --project=abc"), vm(["vm-1"], null, null));
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create vm-1 --zone='us-central1-a;id' --project=example.test:demo"), vm(["vm-1"], null, null));
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create vm-1 --zone=\"us-central1-a\" --project 'demo-project-1'"), vm(["vm-1"], "us-central1-a", "demo-project-1"));
});

test("wrappers, env defaults, folders, redirections, other segments, line continuations and bash -c are handled", () => {
  assert.deepEqual(
    parseGcloudCreate("sudo env CLOUDSDK_CORE_PROJECT=demo-project-2 CLOUDSDK_COMPUTE_ZONE=europe-west4-a gcloud compute instances create vm-env"),
    vm(["vm-env"], "europe-west4-a", "demo-project-2"),
  );
  assert.deepEqual(parseGcloudCreate("CLOUDSDK_COMPUTE_ZONE=europe-west4-a gcloud compute instances create vm-f --zone us-east1-b"), vm(["vm-f"], "us-east1-b"), "a flag wins over the env default");
  assert.deepEqual(
    parseGcloudCreate("cd /synthetic/relay-refactor && /usr/local/bin/gcloud compute instances create vm-1 --zone=us-central1-a > /dev/null 2>&1"),
    vm(["vm-1"], "us-central1-a"),
  );
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create vm-2 \\\n  --zone=us-central1-a \\\n  --project=demo-project-1"), vm(["vm-2"], "us-central1-a", "demo-project-1"));
  assert.deepEqual(parseGcloudCreate("bash -lc \"gcloud compute instances create vm-nested --zone=us-central1-a\""), vm(["vm-nested"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("C:\\synthetic\\sdk\\bin\\gcloud.cmd compute instances create vm-win --zone=us-central1-a"), vm(["vm-win"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("nohup gcloud compute instances create vm-bg --zone=us-central1-a & echo started"), vm(["vm-bg"], "us-central1-a"));
});

test("anything that is not an instance or TPU VM create gives null", () => {
  for (const cmd of [
    "gcloud compute instances create --help",
    "gcloud compute instances create vm-1 -h",
    "gcloud help compute instances create vm-1",
    "echo gcloud compute instances create vm-1 --zone=us-central1-a",
    "gcloud compute instances delete vm-1 --zone=us-central1-a",
    "gcloud compute instances describe vm-1 --zone=us-central1-a",
    "gcloud compute disks create disk-1 --zone=us-central1-a",
    "gcloud compute tpus create tpu-x --zone=us-central1-a",
    "gcloud compute instances create-with-container vm-x --zone=us-central1-a",
    "gcloud compute instances create",
    "cat > notes.md <<EOF\ngcloud compute instances create vm-doc --zone=us-central1-a\nEOF",
    "npm test",
    "",
  ]) assert.equal(parseGcloudCreate(cmd), null, JSON.stringify(cmd));
});

test("words are read as the shell reads them: quoted values with spaces, # comments and metadata scripts make no names", () => {
  for (const cmd of [
    `gcloud compute instances create vm-1 --description="my test box" --zone=us-central1-a`,
    `gcloud compute instances create vm-1 --metadata startup-script='echo hi; sleep 10' --zone=us-central1-a`,
    `gcloud compute instances create vm-1 --metadata=startup-script='#!/bin/bash\napt-get install -y tool' --zone=us-central1-a`,
    `gcloud compute instances create vm-1 --labels=team='a b' --zone=us-central1-a`,
    `gcloud compute instances create vm-1 --metadata "startup-script=echo one two" --zone us-central1-a`,
  ]) assert.deepEqual(parseGcloudCreate(cmd), vm(["vm-1"], "us-central1-a"), cmd);
  // A comment ends the command: nothing after "#" is a name or a flag.
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create vm-1 # vm-2 --zone=us-central1-a"), vm(["vm-1"], null));
  assert.equal(parseGcloudCreate("# gcloud compute instances create vm-x --zone=us-central1-a\nnpm test"), null);
  assert.deepEqual(parseGcloudCreate("npm test # then\ngcloud compute instances create vm-y --zone=us-central1-a"), vm(["vm-y"], "us-central1-a"));
  // A "#" inside a word is no comment.
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create vm-1 --metadata=key=a#b --zone=us-central1-a"), vm(["vm-1"], "us-central1-a"));
});

test("an earlier export or gcloud config set in the same command line gives the zone and project", () => {
  assert.deepEqual(
    parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-west1-b CLOUDSDK_CORE_PROJECT=demo-project-3 && gcloud compute instances create vm-x"),
    vm(["vm-x"], "us-west1-b", "demo-project-3"),
  );
  assert.deepEqual(
    parseGcloudCreate("gcloud config set compute/zone europe-west4-a; gcloud config set project demo-project-4; gcloud compute instances create vm-y"),
    vm(["vm-y"], "europe-west4-a", "demo-project-4"),
  );
  // The environment beats gcloud config, and a flag beats both, as in gcloud.
  assert.deepEqual(
    parseGcloudCreate("gcloud config set compute/zone europe-west4-a && export CLOUDSDK_COMPUTE_ZONE=us-west1-b && gcloud compute instances create vm-z"),
    vm(["vm-z"], "us-west1-b"),
  );
  assert.deepEqual(parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-west1-b; gcloud compute instances create vm-w --zone us-east1-c"), vm(["vm-w"], "us-east1-c"));
  // Only commands after the setting see it; unset clears it.
  assert.deepEqual(parseGcloudCreate("gcloud compute instances create vm-v; export CLOUDSDK_COMPUTE_ZONE=us-west1-b"), vm(["vm-v"], null));
  assert.deepEqual(parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-west1-b; unset CLOUDSDK_COMPUTE_ZONE; gcloud compute instances create vm-u"), vm(["vm-u"], null));
});

test("wrapper options, switch flags before the name, PowerShell, cmd and their line continuations are handled", () => {
  for (const [cmd, name] of [
    ["sudo -E gcloud compute instances create vm-a --zone=us-central1-a", "vm-a"],
    ["sudo -u builder gcloud compute instances create vm-b --zone=us-central1-a", "vm-b"],
    ["timeout 600 gcloud compute instances create vm-c --zone=us-central1-a", "vm-c"],
    ["timeout --signal=KILL 10m gcloud compute instances create vm-d --zone=us-central1-a", "vm-d"],
    ["nice -n 10 gcloud compute instances create vm-e --zone=us-central1-a", "vm-e"],
    ["env -i CLOUDSDK_CORE_PROJECT=demo-project-1 gcloud compute instances create vm-f --zone=us-central1-a", "vm-f"],
    ["gcloud compute instances create --erase-windows-vss-signature vm-g --zone=us-central1-a", "vm-g"],
    ["gcloud compute instances create --require-csek-key-create vm-h --zone=us-central1-a", "vm-h"],
    ["gcloud compute instances create --skip-guest-os-shutdown vm-i --zone=us-central1-a", "vm-i"],
    ["powershell -Command \"gcloud compute instances create vm-j --zone=us-central1-a\"", "vm-j"],
    ["pwsh.exe -NoProfile -c gcloud compute instances create vm-k --zone=us-central1-a", "vm-k"],
    ["cmd /c gcloud compute instances create vm-l --zone=us-central1-a", "vm-l"],
    ["cmd.exe /C \"gcloud compute instances create vm-m --zone=us-central1-a && echo done\"", "vm-m"],
    ["gcloud compute instances create vm-n `\n  --zone=us-central1-a", "vm-n"],
    ["gcloud compute instances create vm-o ^\r\n  --zone=us-central1-a", "vm-o"],
  ]) assert.deepEqual(parseGcloudCreate(cmd)?.names, [name], cmd);
  assert.equal(parseGcloudCreate("env -i CLOUDSDK_CORE_PROJECT=demo-project-1 gcloud compute instances create vm-f --zone=us-central1-a")?.project, "demo-project-1");
  assert.equal(parseGcloudCreate("pwsh -c gcloud compute instances create vm-k `\n --zone=us-central1-a")?.zone, "us-central1-a");
});

test("a create after a closed heredoc is still read; a here-string is no heredoc", () => {
  assert.deepEqual(parseGcloudCreate("cat > notes.md <<EOF\nsynthetic notes\nEOF\ngcloud compute instances create vm-after --zone=us-central1-a"), vm(["vm-after"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("grep -q x <<<synthetic\ngcloud compute instances create vm-hs --zone=us-central1-a"), vm(["vm-hs"], "us-central1-a"));
});

test("heredocs: an empty body, any delimiter form, <<- with tabs, several on one line, and no terminator", () => {
  const after = (pre: string): LeaseSpec | null => parseGcloudCreate(`${pre}\ngcloud compute instances create vm-after --zone=us-central1-a`);
  const want = vm(["vm-after"], "us-central1-a");
  // An empty heredoc is closed by the line right after its header.
  assert.deepEqual(after("cat <<EOF\nEOF"), want);
  assert.deepEqual(after(": > empty.txt <<EOF\nEOF"), want);
  // Delimiters: quoted, backslash-quoted, with a dash or a dot, with "<<-" and tab-indented lines.
  for (const pre of ["cat <<'EOF'\nx\nEOF", "cat << \"EOF\"\nx\nEOF", "cat <<\\EOF\nx\nEOF", "cat <<END-MARK > s.sh\nhello\nEND-MARK", "cat <<EOF.x\ny\nEOF.x",
    "cat <<-EOF\n\tbody\n\tEOF", "cat <<A <<B\na\nA\nb\nB", "cat <<E'O'F\nx\nEOF"]) {
    assert.deepEqual(after(pre), want, JSON.stringify(pre));
  }
  // A body is never read as commands, whatever the delimiter form; a line that only looks like the delimiter does not end it.
  for (const cmd of [
    "cat > setup.sh <<\\EOF\ngcloud compute instances create vm-doc --zone=us-central1-a\nEOF",
    "cat > setup.sh <<-'EOF'\n\tgcloud compute instances create vm-doc\n\tEOF",
    "cat <<A <<B\nx\nA\ngcloud compute instances create vm-doc\nB",
    "cat <<EOF\n EOF\ngcloud compute instances create vm-doc\nEOF ",
    "cat <<EOF\ngcloud compute instances create vm-no-end --zone=us-central1-a",
  ]) assert.equal(parseGcloudCreate(cmd), null, JSON.stringify(cmd));
  // The rest of the header line is still a command line.
  assert.deepEqual(parseGcloudCreate("cat <<EOF > notes.md && gcloud compute instances create vm-head --zone=us-central1-a\nnotes\nEOF"), vm(["vm-head"], "us-central1-a"));
});

test("'<<' inside quotes, in arithmetic, or as a here-string is no heredoc, so later commands are still read", () => {
  for (const pre of [
    "echo \"x <<EOF\"", "echo 'a <<B'", "grep -c \"<<HEAD\" log.txt", "N=$((1<<SHIFT))", "echo $((a<<b))", "(( n <<= 2 ))",
    "python3 -c \"x = 1 << shift\nprint(x)\"", "python3 -c 'x = 1 << bits\nprint(x)'", "printf '%s' \"std::cout << value << std::endl;\n\" > main.cpp", "grep -q x <<<synthetic",
  ]) {
    assert.deepEqual(parseGcloudCreate(`${pre}\ngcloud compute instances create vm-late --zone=us-central1-a`), vm(["vm-late"], "us-central1-a"), JSON.stringify(pre));
  }
});

test("reserved words in front of a command: if, then, elif, else, while, until, do, { } and !", () => {
  for (const [cmd, name] of [
    ["if ! gcloud compute instances describe gpu-a --zone us-central1-a >/dev/null 2>&1; then gcloud compute instances create gpu-a --zone us-central1-a; fi", "gpu-a"],
    ["if gcloud compute instances create vm-if --zone=us-central1-a; then echo ok; fi", "vm-if"],
    ["if false; then :; elif gcloud compute instances create vm-elif --zone=us-central1-a; then :; fi", "vm-elif"],
    ["if false; then :; else gcloud compute instances create vm-else --zone=us-central1-a; fi", "vm-else"],
    ["while true; do gcloud compute instances create vm-do --zone=us-central1-a; break; done", "vm-do"],
    ["until false; do gcloud compute instances create vm-until --zone=us-central1-a; break; done", "vm-until"],
    ["for z in a b; do gcloud compute instances create vm-for --zone=us-central1-a; done", "vm-for"],
    ["{ gcloud compute instances create vm-brace --zone=us-central1-a; }", "vm-brace"],
    ["! gcloud compute instances create vm-bang --zone=us-central1-a", "vm-bang"],
    ["then time gcloud compute instances create vm-time --zone=us-central1-a", "vm-time"],
  ]) assert.deepEqual(parseGcloudCreate(cmd), vm([name], "us-central1-a"), cmd);
  // A reserved word is only a reserved word in front: as an argument it is just a word.
  assert.equal(parseGcloudCreate("echo if gcloud compute instances create vm-echo --zone=us-central1-a"), null);
});

test("$(...) inside double quotes and backticks are read as commands; switch flags like --public-ptr take no value", () => {
  assert.deepEqual(parseGcloudCreate("VM=\"$(gcloud compute instances create vm-sub --zone us-central1-a)\""), vm(["vm-sub"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("echo \"made $(gcloud compute instances create vm-echo --zone us-central1-a --format='value(name)')\""), vm(["vm-echo"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("`gcloud compute instances create vm-bt --zone=us-central1-a`"), vm(["vm-bt"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("X=\"`gcloud compute instances create vm-bt2`\""), vm(["vm-bt2"], null));
  // Single quotes keep their text: nothing in them runs.
  assert.equal(parseGcloudCreate("echo '$(gcloud compute instances create vm-q --zone us-central1-a)'"), null);
  assert.equal(parseGcloudCreate("echo '`gcloud compute instances create vm-q`'"), null);
  for (const flag of ["--public-ptr", "--public-dns"]) {
    assert.deepEqual(parseGcloudCreate(`gcloud compute instances create ${flag} vm-ptr --zone us-central1-a`), vm(["vm-ptr"], "us-central1-a"), flag);
  }
});

test("zone and project are not taken from another gcloud configuration, another user, or an environment the command does not see", () => {
  const none = (cmd: string, name: string): void => assert.deepEqual(parseGcloudCreate(cmd), vm([name], null), cmd);
  // `config set` for a named configuration does not change the active one; activate switches to unknown defaults.
  none("gcloud config set compute/zone us-east1-c --configuration=other; gcloud compute instances create vm13", "vm13");
  none("gcloud config set compute/zone us-east1-c; gcloud config configurations activate other; gcloud compute instances create vm14", "vm14");
  none("gcloud config set compute/zone us-east1-c; gcloud compute instances create vm15 --configuration other", "vm15");
  none("gcloud config set compute/zone us-east1-c; CLOUDSDK_ACTIVE_CONFIG_NAME=other gcloud compute instances create vm16", "vm16");
  none("gcloud config set compute/zone us-east1-c; export CLOUDSDK_ACTIVE_CONFIG_NAME=other; gcloud compute instances create vm17", "vm17");
  // sudo runs as another user (its own gcloud configuration) and, without -E, without the exported environment.
  none("gcloud config set compute/zone us-east1-c; sudo gcloud compute instances create vm18", "vm18");
  none("export CLOUDSDK_COMPUTE_ZONE=us-east1-b; sudo gcloud compute instances create vm19", "vm19");
  assert.equal(parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-east1-b; sudo -E gcloud compute instances create vm20")?.zone, "us-east1-b");
  // env -i and env -u hide exported values; an assignment after env -i still applies.
  none("export CLOUDSDK_COMPUTE_ZONE=us-east1-b; env -i PATH=/usr/bin gcloud compute instances create vm21", "vm21");
  none("export CLOUDSDK_COMPUTE_ZONE=us-east1-b; env - gcloud compute instances create vm22", "vm22");
  none("export CLOUDSDK_COMPUTE_ZONE=us-east1-b; env -u CLOUDSDK_COMPUTE_ZONE gcloud compute instances create vm23", "vm23");
  assert.equal(parseGcloudCreate("export CLOUDSDK_CORE_PROJECT=demo-project-9; env --unset=CLOUDSDK_COMPUTE_ZONE gcloud compute instances create vm24")?.project, "demo-project-9");
  assert.equal(parseGcloudCreate("env -i CLOUDSDK_COMPUTE_ZONE=us-west1-a gcloud compute instances create vm25")?.zone, "us-west1-a");
  // The same configuration and user still give the default.
  assert.equal(parseGcloudCreate("gcloud config set compute/zone us-east1-c; gcloud compute instances create vm26")?.zone, "us-east1-c");
});

test("cmd /c keeps a quoted value whole; PowerShell joins its arguments with spaces, as pwsh does", () => {
  assert.deepEqual(parseGcloudCreate("cmd /c gcloud compute instances create vm-b --zone=us-central1-a --labels=\"a b\""), vm(["vm-b"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("cmd.exe /k gcloud compute instances create vm-c --description \"two words\" --zone us-central1-a"), vm(["vm-c"], "us-central1-a"));
  // pwsh -c receives "--description", "two words" and runs `... --description two words`: gcloud gets a second name.
  assert.deepEqual(parseGcloudCreate("pwsh -c gcloud compute instances create vm-a --zone=us-central1-a --description \"two words\""), vm(["vm-a", "words"], "us-central1-a"));
});

test("a command line that starts with powershell or cmd reads a backslash as an ordinary character", () => {
  assert.deepEqual(parseGcloudCreate("powershell -Command cd \"C:\\work\\proj\\\" ; gcloud compute instances create vm-w --zone=us-central1-a"), vm(["vm-w"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("cmd /c cd \"C:\\work\\proj\\\" && gcloud compute instances create vm-x --zone=us-central1-a"), vm(["vm-x"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -c C:\\sdk\\gcloud.cmd compute instances create vm-y --zone=us-central1-a"), vm(["vm-y"], "us-central1-a"));
  // Under bash the same quote is escaped and never closes, so bash runs no create: POSIX rules stay for other text.
  assert.equal(parseGcloudCreate("cd \"C:\\work\\proj\\\" && gcloud compute instances create vm-z --zone=us-central1-a"), null);
});

test("large command lines of every shape are read in one pass and still give the right result", () => {
  const tail = "\ngcloud compute instances create vm-big --zone=us-central1-a";
  const fill = (unit: string): string => unit.repeat(Math.floor((60 * 1024) / unit.length));
  for (const unit of ["a#", "a`\n", "a^\n", "c <<A\n", "x = y << z\n", "std::cout << value << endl;\n", ">&", "\"$(echo x)\" ", "`echo x` "]) {
    const cmd = `gcloud compute instances create vm-first --zone=us-central1-a && ${fill(unit)}`;
    assert.equal(parseGcloudCreate(cmd)?.names[0], "vm-first", JSON.stringify(unit));
  }
  // Text full of "<<" with no terminator: the first heredoc runs to the end, so the create after it is in its body.
  assert.equal(parseGcloudCreate(`cat <<A\n${fill("c <<A\n")}${tail}`), null);
  // A command over 64 KB is not read.
  assert.equal(parseGcloudCreate(`gcloud compute instances create vm-over --zone=us-central1-a ${"x".repeat(64 * 1024)}`), null);
  assert.equal(colabMention(`open ${NOTEBOOK} ${"x".repeat(64 * 1024)}`), null);
});

test("an export in a subshell, a pipeline element, an unquoted $(...) or a background command does not reach later commands", () => {
  const none = (cmd: string, name: string): void => assert.deepEqual(parseGcloudCreate(cmd), vm([name], null), cmd);
  none("(export CLOUDSDK_COMPUTE_ZONE=us-east1-b); gcloud compute instances create vm-a", "vm-a");
  none("(export CLOUDSDK_COMPUTE_ZONE=us-east1-b && cd sub) && gcloud compute instances create vm-b", "vm-b");
  none("export CLOUDSDK_COMPUTE_ZONE=us-east1-b | true; gcloud compute instances create vm-c", "vm-c");
  none("true | export CLOUDSDK_COMPUTE_ZONE=us-east1-b; gcloud compute instances create vm-d", "vm-d");
  none("echo $(export CLOUDSDK_COMPUTE_ZONE=us-east1-b; gcloud x); gcloud compute instances create vm-e", "vm-e");
  none("export CLOUDSDK_COMPUTE_ZONE=us-east1-b & gcloud compute instances create vm-f", "vm-f");
  none("(cd sub; export CLOUDSDK_CORE_PROJECT=demo-project-5) | cat; gcloud compute instances create vm-g", "vm-g");
  // Inside the same subshell, or in the current shell, the export applies; after the group the outer value is back.
  assert.equal(parseGcloudCreate("(export CLOUDSDK_COMPUTE_ZONE=us-east1-b && gcloud compute instances create vm-h)")?.zone, "us-east1-b");
  assert.equal(parseGcloudCreate("(export CLOUDSDK_COMPUTE_ZONE=us-east1-b; true) | (gcloud compute instances create vm-i)")?.zone, null);
  assert.equal(parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-west1-a; (export CLOUDSDK_COMPUTE_ZONE=us-east1-b); gcloud compute instances create vm-j")?.zone, "us-west1-a");
  assert.equal(parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-west1-a || true; gcloud compute instances create vm-k")?.zone, "us-west1-a");
  assert.equal(parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-west1-a; (gcloud compute instances create vm-l)")?.zone, "us-west1-a", "a subshell sees the outer export");
  // gcloud config set writes a file: it holds after a subshell, a pipeline, a nested shell, or a background command.
  for (const pre of ["(gcloud config set compute/zone europe-west4-a)", "gcloud config set compute/zone europe-west4-a | cat", "bash -c \"gcloud config set compute/zone europe-west4-a\"",
    "gcloud config set compute/zone europe-west4-a &"]) {
    assert.equal(parseGcloudCreate(`${pre}; gcloud compute instances create vm-m`)?.zone, "europe-west4-a", pre);
  }
  // Assignments in front of a nested shell reach the commands it runs.
  assert.equal(parseGcloudCreate("CLOUDSDK_COMPUTE_ZONE=us-east1-c bash -c \"gcloud compute instances create vm-n\"")?.zone, "us-east1-c");
  assert.equal(parseGcloudCreate("export CLOUDSDK_COMPUTE_ZONE=us-east1-c; env -i bash -c \"gcloud compute instances create vm-o\"")?.zone, null);
});

test("a heredoc a POSIX shell reads as its commands is read: bash <<EOF, sh -s <<EOF, cat <<EOF | bash", () => {
  const body = "gcloud compute instances create vm-hd --zone us-central1-a\n";
  for (const cmd of [`bash <<'EOF'\n${body}EOF`, `sh -s <<EOF\n${body}EOF`, `cat <<'EOF' | bash\n${body}EOF`, `bash -s -- arg1 <<EOF\n${body}EOF`,
    `sudo -E bash -x <<EOF\n${body}EOF`, `cat <<EOF | sh -s\n${body}EOF`, `bash -o pipefail <<EOF\n${body}EOF`, `zsh <<-EOF\n\t${body}\tEOF`,
    `cat <<EOF |& bash\n${body}EOF`, `bash <<A\n${body}A\ngcloud compute instances create vm-after`]) {
    assert.deepEqual(parseGcloudCreate(cmd), vm(["vm-hd"], "us-central1-a"), JSON.stringify(cmd));
  }
  // The shell that reads the body sees exports from before it, and its own exports stay inside it.
  assert.equal(parseGcloudCreate(`export CLOUDSDK_CORE_PROJECT=demo-project-6\nbash <<EOF\ngcloud compute instances create vm-p\nEOF`)?.project, "demo-project-6");
  assert.deepEqual(parseGcloudCreate("bash <<EOF\nexport CLOUDSDK_COMPUTE_ZONE=us-east1-b\nEOF\ngcloud compute instances create vm-q"), vm(["vm-q"], null));
  // A body written to a file, or given to a shell that runs a script file or a -c text, is no command.
  for (const cmd of [`cat > run.sh <<EOF\n${body}EOF`, `bash run.sh <<EOF\n${body}EOF`, `bash -c "echo hi" <<EOF\n${body}EOF`, `cat <<EOF | grep x\n${body}EOF`,
    `cat notes.txt <<EOF | bash\n${body}EOF`, `python3 <<EOF\n${body}EOF`]) {
    assert.equal(parseGcloudCreate(cmd), null, JSON.stringify(cmd));
  }
});

test("cmd text keeps what follows '#', and rem or :: comments a line; gcloud is found in any letter case", () => {
  assert.deepEqual(parseGcloudCreate("cmd /c \"echo step #2 && gcloud compute instances create vm-step2 --zone=us-central1-a\""), vm(["vm-step2"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("cmd /c echo step #2 && gcloud compute instances create vm-step3 --zone=us-central1-a"), vm(["vm-step3"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("cmd /c \"C:\\sdk\\bin\\GCLOUD.CMD compute instances create vm-upper --zone=us-central1-a\""), vm(["vm-upper"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("CMD /C Gcloud.Exe compute instances create vm-mixed --zone=us-central1-a"), vm(["vm-mixed"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("powershell -Command \"& 'C:\\sdk\\GCloud.cmd' compute instances create vm-ps --zone=us-central1-a\""), vm(["vm-ps"], "us-central1-a"));
  assert.deepEqual(parseGcloudCreate("BASH -c \"GCLOUD compute instances create vm-bash --zone=us-central1-a\""), vm(["vm-bash"], "us-central1-a"));
  for (const cmd of ["cmd /c \"rem gcloud compute instances create vm-rem & gcloud compute instances list\"", "cmd /c \":: gcloud compute instances create vm-label\"",
    "cmd /c \"echo x & rem gcloud compute instances create vm-rem2\"", "cmd /c \"@rem gcloud compute instances create vm-rem3\"",
    // rem and :: hide the rest of their line, "&" included.
    "cmd /c \"rem note & gcloud compute instances create vm-rem4 --zone=us-central1-a\"", "cmd /c \":: note & gcloud compute instances create vm-label2\"",
    "cmd /c \"echo x & rem note & gcloud compute instances create vm-rem5\""]) {
    assert.equal(parseGcloudCreate(cmd), null, cmd);
  }
  assert.deepEqual(parseGcloudCreate("cmd /c \"remark.bat && gcloud compute instances create vm-remark --zone=us-central1-a\""), vm(["vm-remark"], "us-central1-a"), "rem only as a word");
  // PowerShell does read "#" at the start of a word as a comment.
  assert.equal(parseGcloudCreate("pwsh -c \"Write-Host #1; gcloud compute instances create vm-ps1\""), null);
  // gcloud's own words are case-sensitive: COMPUTE INSTANCES CREATE is no create.
  assert.equal(parseGcloudCreate("gcloud COMPUTE INSTANCES CREATE vm-caps"), null);
});

test("known over-match: control flow is not followed, so a create that may not run is registered (the probe checks creation time)", () => {
  // These run no create, but the parser reads them as it reads the describe-or-create form, which must register.
  for (const cmd of [
    "true || gcloud compute instances create prod-db --zone us-central1-a --project demo-project-7",
    "if false; then gcloud compute instances create prod-db --zone us-central1-a --project demo-project-7; fi",
    "f() { gcloud compute instances create prod-db --zone us-central1-a --project demo-project-7; }",
    "gcloud compute instances describe prod-db --zone us-central1-a --project demo-project-7 || gcloud compute instances create prod-db --zone us-central1-a --project demo-project-7",
  ]) assert.deepEqual(parseGcloudCreate(cmd), vm(["prod-db"], "us-central1-a", "demo-project-7"), cmd);
});

test("the exported patterns are the Google Cloud forms", () => {
  // Defined once: leases.ts re-exports the patterns watches.ts validates lease rows with.
  assert.equal(GCE_NAME, watches.GCE_NAME);
  assert.equal(GCE_ZONE, watches.GCE_ZONE);
  assert.equal(GCP_PROJECT, watches.GCP_PROJECT);
  assert.ok(GCE_NAME.test("gpu-test-1") && GCE_NAME.test("a") && !GCE_NAME.test("gpu-") && !GCE_NAME.test("1gpu") && !GCE_NAME.test("a".repeat(64)));
  assert.ok(GCE_ZONE.test("us-central1-a") && GCE_ZONE.test("northamerica-northeast1-b") && !GCE_ZONE.test("us-central1") && !GCE_ZONE.test("US-central1-a"));
  assert.ok(GCP_PROJECT.test("demo-project-1") && !GCP_PROJECT.test("abc") && !GCP_PROJECT.test("demo-project-") && !GCP_PROJECT.test("1demo-project"));
});

// ---------------------------------------------------------------------------------------------------------------
// colabMention

test("colabMention returns the sha256 of the normalized notebook link, never the link", () => {
  const want = sha256(NOTEBOOK);
  const got = colabMention(`open ${NOTEBOOK}?usp=sharing#scrollTo=synthetic`);
  assert.equal(got, want);
  assert.match(got ?? "", /^[a-f0-9]{64}$/);
  assert.ok(!(got ?? "").includes("colab"));
  // The same notebook written differently is the same value.
  for (const form of [
    NOTEBOOK,
    `${NOTEBOOK}/`,
    NOTEBOOK.replace("https://colab.research.google.com", "HTTPS://Colab.Research.Google.COM"),
    NOTEBOOK.replace("https://", "http://"),
    NOTEBOOK.replace("https://", ""),
    NOTEBOOK.replace("colab.research.google.com", "colab.research.google.com:443"),
    `'${NOTEBOOK}'`,
  ]) assert.equal(colabMention(`python run.py --link ${form}`), want, form);
  assert.notEqual(colabMention("https://colab.research.google.com/drive/1OtherSyntheticNotebook"), want);
  // Only links that open a notebook count: the bare host, the start page or a badge image is no notebook.
  for (const text of ["https://colab.research.google.com", "https://colab.research.google.com/", "https://colab.research.google.com/#create=true",
    "curl -O https://colab.research.google.com/assets/colab-badge.svg", "https://colab.research.google.com/drive/"]) {
    assert.equal(colabMention(text), null, text);
  }
  for (const p of ["/github/sample-org/demo-repo/blob/main/train.ipynb", "/gist/sampleuser/0123abcd/run.ipynb", "/notebooks/intro.ipynb"]) {
    assert.equal(colabMention(`open https://colab.research.google.com${p}`), sha256(`https://colab.research.google.com${p}`), p);
  }
});

test("a Colab link in a comment or in a heredoc body being written to a file is no mention", () => {
  assert.equal(colabMention(`npm test # notes: ${NOTEBOOK}`), null);
  assert.equal(colabMention(`cat > README.md <<EOF\nRun it in ${NOTEBOOK}\nEOF`), null);
  assert.equal(colabMention(`cat > README.md <<EOF\nsynthetic\nEOF\nopen ${NOTEBOOK}`), sha256(NOTEBOOK), "a link after the heredoc still counts");
});

test("Colab links: a backslash-quoted heredoc body is no mention; a link after a quoted shift still is", () => {
  assert.equal(colabMention(`cat <<\\EOF > n.txt\n${NOTEBOOK}\nEOF`), null);
  assert.equal(colabMention(`cat <<EOF\nEOF\nopen ${NOTEBOOK}`), sha256(NOTEBOOK), "after an empty heredoc");
  assert.equal(colabMention(`python3 -c "a = 1 << b\nprint(a)" && open ${NOTEBOOK}`), sha256(NOTEBOOK));
});

test("Colab: a link in a message option is text (git commit -m, gh --body and --title); an opener's link counts", () => {
  for (const cmd of [
    `git commit -m "Add notebook ${NOTEBOOK}"`, `git commit -am 'x' -m "see ${NOTEBOOK}"`, `git commit --message="see ${NOTEBOOK}"`, `git commit -m"see ${NOTEBOOK}"`,
    `gh pr create --title "Notebook ${NOTEBOOK}" --body "Run ${NOTEBOOK}"`, `gh pr create --body="${NOTEBOOK}"`, `gh issue comment 7 --body "${NOTEBOOK}"`,
    `bash -c "git commit -m '${NOTEBOOK}'"`, `cd repo && git commit -m "$(printf 'notes')" -m "${NOTEBOOK}"`,
  ]) assert.equal(colabMention(cmd), null, cmd);
  for (const cmd of [`python -m webbrowser ${NOTEBOOK}`, `open ${NOTEBOOK}`, `xdg-open "${NOTEBOOK}"`, `bash -c "open ${NOTEBOOK}"`, `cmd /c start ${NOTEBOOK}`,
    `NB=${NOTEBOOK} python run.py`, `git commit -m "notes" && open ${NOTEBOOK}`, `echo ${NOTEBOOK} | pbcopy`]) {
    assert.equal(colabMention(cmd), sha256(NOTEBOOK), cmd);
  }
});

test("colabMention ignores text with no Colab link and lookalike hosts", () => {
  for (const text of ["npm test", "colab notebook", "https://notcolab.research.google.com/drive/x", "https://colab.research.google.com.example.test/drive/x", "https://research.google.com/colaboratory"]) {
    assert.equal(colabMention(text), null, text);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// registerLeases

test("a shell create registers one cloud_vm_lease row owned by the session and its mission", () => {
  const { db, session, mission } = setup();
  assert.equal(registerLeases(db, shell(session, VM_CMD), MC_T0), 1);
  const all = rows(db);
  assert.equal(all.length, 1);
  const r = all[0];
  assert.equal(r.kind, "cloud_vm_lease");
  assert.equal(r.created_by, "auto_watcher");
  assert.equal(r.status, "active");
  assert.equal(r.mission_id, mission);
  assert.equal(r.created_session_id, session);
  assert.equal(r.wake_target_session_id, session);
  assert.equal(r.repo_root, "/synthetic/relay-refactor");
  assert.equal(r.workstream_id, "relay-refactor@main");
  assert.equal(r.created_at, MC_T0);
  assert.equal(r.expires_at, MC_T0 + 7 * DAY);
  assert.equal(r.poll_interval_ms, LEASE_POLL_MS);
  assert.equal(r.auto_heal, 0);
  assert.deepEqual(JSON.parse(r.target_json), { provider: "gcp", resource: "instance", names: ["gpu-test-1"], zone: "us-central1-a", project: "demo-project-1" });
  assert.equal(r.label, "Cloud VM gpu-test-1");
});

test("an unconfirmed TPU create registers too; a session with no mission gives a row with no mission", () => {
  const { db } = setup();
  const session = String(seedSession(db).session_id);
  assert.equal(registerLeases(db, shell(session, "gcloud beta compute tpus tpu-vm create tpu-a --zone us-central2-b", { status: "unconfirmed", harness: "codex" }), MC_T0), 1);
  const [r] = rows(db);
  assert.equal(r.mission_id, null);
  assert.deepEqual(JSON.parse(r.target_json), { provider: "gcp", resource: "tpu", names: ["tpu-a"], zone: "us-central2-b", project: null });
  assert.equal(r.label, "TPU VM tpu-a");
});

test("a create in a command line ingest labels git (its first real segment is git) registers too", () => {
  const { db, session } = setup();
  for (const [cmd, name] of [
    ["git pull && gcloud compute instances create train-1 --zone us-central1-a", "train-1"],
    ["cd repo && git checkout -b exp && gcloud compute tpus tpu-vm create tpu-a --zone us-central2-b", "tpu-a"],
  ]) {
    const items = normalizeTool("Bash", { command: cmd }).items;
    assert.deepEqual(items.map((it) => it.kind), ["git"], "the hook stores the whole line as one git event");
    assert.equal(registerLeases(db, shell(session, String(items[0].target), { kind: items[0].kind }), MC_T0), 1, cmd);
    assert.ok(rows(db).some((r) => (JSON.parse(r.target_json).names as string[]).includes(name)), name);
  }
});

test("a git event never registers a Colab lease (its links are in commit messages); its gcloud create still does", () => {
  const { db, session } = setup();
  const commit = `git commit -m 'Add notebook https://colab.research.google.com/github/sample-org/demo/blob/main/x.ipynb'`;
  const items = normalizeTool("Bash", { command: commit }).items;
  assert.deepEqual(items.map((it) => it.kind), ["git"]);
  assert.equal(registerLeases(db, shell(session, String(items[0].target), { kind: "git" }), MC_T0), 0);
  assert.equal(registerLeases(db, shell(session, `git pull && open ${NOTEBOOK}`, { kind: "git" }), MC_T0), 0, "kind git: no Colab scan at all");
  assert.equal(registerLeases(db, shell(session, `git pull && open ${NOTEBOOK} && ${VM_CMD}`, { kind: "git" }), MC_T0), 1);
  assert.deepEqual(rows(db).map((r) => r.kind), ["cloud_vm_lease"]);
  // The same commit as a shell event: the message is still text.
  assert.equal(registerLeases(db, shell(session, commit), MC_T0), 0);
  assert.equal(registerLeases(db, shell(session, `open ${NOTEBOOK}`), MC_T0), 1);
});

test("a Colab link registers a colab_lease row with only the hash; the link is in no column", () => {
  const { db, session } = setup();
  assert.equal(registerLeases(db, shell(session, `open "${NOTEBOOK}?usp=sharing"`), MC_T0), 1);
  const [r] = rows(db);
  assert.equal(r.kind, "colab_lease");
  assert.equal(r.created_by, "auto_watcher");
  assert.deepEqual(JSON.parse(r.target_json), { colab_url_sha: sha256(NOTEBOOK) });
  assert.equal(r.expires_at, MC_T0 + 7 * DAY);
  for (const [col, v] of Object.entries(r)) {
    const s = String(v ?? "");
    assert.ok(!/colab\.research|1SyntheticNotebookIdAbc123|usp=sharing/i.test(s), `column ${col} holds the link`);
  }
});

test("other kinds, other statuses and unrelated commands register nothing and run no SQL", () => {
  const { db, touched } = untouchableDb();
  const cases: ExecEventInput[] = [
    shell("ses_synthetic_x", VM_CMD, { kind: "mcp" }),
    shell("ses_synthetic_x", VM_CMD, { kind: "file_edit" }),
    shell("ses_synthetic_x", `open ${NOTEBOOK}`, { kind: "file_read" }),
    shell("ses_synthetic_x", VM_CMD, { status: "error" }),
    shell("ses_synthetic_x", VM_CMD, { status: "started" }),
    shell("ses_synthetic_x", VM_CMD, { status: "denied" }),
    shell("ses_synthetic_x", "npm test"),
    shell("ses_synthetic_x", "gcloud compute instances list"),
    shell("ses_synthetic_x", "npm run create-fixtures"),
    shell("ses_synthetic_x", "", {}),
    shell("ses_synthetic_x", VM_CMD, { target: null }),
    shell("ses_synthetic_x", `${VM_CMD} ${"x".repeat(300 * 1024)}`),
  ];
  for (const e of cases) assert.equal(registerLeases(db, e, MC_T0), 0, `${e.kind}/${e.status}/${String(e.target).slice(0, 40)}`);
  // A command that passes the substring test but is not a lease also stops before any SQL.
  assert.equal(registerLeases(db, shell("ses_synthetic_x", "gcloud compute disks create disk-1 --zone=us-central1-a"), MC_T0), 0);
  assert.equal(registerLeases(db, shell("ses_synthetic_x", "echo https://colab.research.google.com/assets/colab-badge.svg"), MC_T0), 0);
  // A backfilled event (older than ingest's live window) is history, not a machine running now.
  assert.equal(registerLeases(db, shell("ses_synthetic_x", VM_CMD, { ts: MC_T0 - LIVE_WINDOW_MS - 1 }), MC_T0), 0);
  assert.equal(registerLeases(db, shell("ses_synthetic_x", `open ${NOTEBOOK}`, { ts: new Date(MC_T0 - 2 * DAY).toISOString() }), MC_T0), 0);
  assert.deepEqual(touched, []);
});

test("a create that names no zone registers a row with no zone (gcloud's default zone), once", () => {
  const { db, session } = setup();
  assert.equal(registerLeases(db, shell(session, "gcloud compute instances create vm-nozone --project=demo-project-1"), MC_T0), 1);
  assert.equal(registerLeases(db, shell(session, "gcloud compute instances create vm-nozone --project=demo-project-1"), MC_T0 + MIN), 0, "the same zone-less lease is not added twice");
  const [r] = rows(db);
  assert.deepEqual(JSON.parse(r.target_json), { provider: "gcp", resource: "instance", names: ["vm-nozone"], project: "demo-project-1" });
  // The same VM in a named zone is another lease.
  assert.equal(registerLeases(db, shell(session, "gcloud compute instances create vm-nozone --project=demo-project-1 --zone=us-central1-a"), MC_T0), 1);
  assert.equal(rows(db).length, 2);
});

test("liveness: an event within the live window registers, one just older does not (the same 30 minutes as ingest)", () => {
  assert.equal(LIVE_WINDOW_MS, 30 * MIN);
  const { db, session } = setup();
  assert.equal(registerLeases(db, shell(session, VM_CMD, { ts: MC_T0 - LIVE_WINDOW_MS - 1 }), MC_T0), 0);
  assert.equal(registerLeases(db, shell(session, VM_CMD, { ts: new Date(MC_T0 - 31 * MIN).toISOString() }), MC_T0), 0);
  assert.equal(rows(db).length, 0);
  assert.equal(registerLeases(db, shell(session, VM_CMD, { ts: MC_T0 - 29 * MIN }), MC_T0), 1);
  // Exactly 30 minutes old is still live, as ingest counts it (ts >= now - LIVE_WINDOW_MS).
  assert.equal(isRecent(MC_T0 - LIVE_WINDOW_MS, MC_T0), true);
  assert.equal(registerLeases(db, shell(session, VM_CMD.replace("gpu-test-1", "gpu-edge-1"), { ts: MC_T0 - LIVE_WINDOW_MS }), MC_T0), 1);
  assert.equal(isRecent(MC_T0 - LIVE_WINDOW_MS - 1, MC_T0), false);
  // No time on the event: it is taken as now.
  assert.equal(registerLeases(db, shell(session, `open ${NOTEBOOK}`, { ts: undefined }), MC_T0), 1);
});

test("bad input never throws", () => {
  const { db, session } = setup();
  assert.equal(registerLeases(db, null as unknown as ExecEventInput, MC_T0), 0);
  assert.equal(registerLeases(db, shell(session, VM_CMD, { target: 42 as unknown as string }), MC_T0), 0);
  assert.equal(registerLeases(db, shell("", VM_CMD), MC_T0), 0);
  assert.equal(registerLeases(db, shell(session, VM_CMD), Number.NaN), 0);
  assert.equal(registerLeases(db, shell("ses_synthetic_unknown", VM_CMD), MC_T0), 0, "an unknown session is skipped");
  assert.equal(rows(db).length, 0);
});

test("inside an outer transaction (as in ingestEvent) the row commits with the event", () => {
  const { db, session } = setup();
  assert.equal(tx(db, () => registerLeases(db, shell(session, VM_CMD), MC_T0)), 1);
  assert.equal(db.isTransaction, false);
  assert.equal(rows(db).length, 1);

  // The future call site: ingest the event, then register, in one transaction. The session row comes from ingest.
  const { db: db2 } = tmpDb();
  const e: ExecEventInput = { ...shell("ses_synthetic_ingest", `open ${NOTEBOOK}`), repo_root: "/synthetic/relay-refactor", git_branch: "main" };
  const n = tx(db2, () => {
    const res = ingestEvent(db2, e, MC_T0);
    assert.ok(res.event_id > 0);
    return registerLeases(db2, e, MC_T0);
  });
  assert.equal(n, 1);
  const [r] = rows(db2);
  assert.equal(r.kind, "colab_lease");
  assert.equal(r.created_session_id, "ses_synthetic_ingest");
  assert.equal(r.repo_root, "/synthetic/relay-refactor");

  // A rolled-back outer transaction takes the lease row with it.
  const { db: db3, session: s3 } = setup();
  assert.throws(() => tx(db3, () => {
    assert.equal(registerLeases(db3, shell(s3, VM_CMD), MC_T0), 1);
    throw new Error("synthetic failure after registration");
  }), /synthetic failure/);
  assert.equal(rows(db3).length, 0);
});

test("at the 100-watch limit registration returns 0 and does not throw", () => {
  const { db, session } = setup();
  for (let i = 1; i <= MAX_ACTIVE_WATCHES; i++) addWatch(db, { kind: "pid", target: { pid: 1000 + i }, created_by: "human_cli" }, MC_T0);
  assert.equal(registerLeases(db, shell(session, VM_CMD), MC_T0), 0);
  assert.equal(tx(db, () => registerLeases(db, shell(session, `open ${NOTEBOOK}`), MC_T0)), 0);
  assert.equal(db.isTransaction, false);
  assert.equal(rows(db).filter((r) => r.kind === "cloud_vm_lease" || r.kind === "colab_lease").length, 0);
});

test("the same event twice gives one row; another session, or a finished row, gives a new one", () => {
  const { db, session, mission } = setup();
  assert.equal(registerLeases(db, shell(session, VM_CMD), MC_T0), 1);
  assert.equal(registerLeases(db, shell(session, VM_CMD), MC_T0 + 60_000), 0);
  assert.equal(registerLeases(db, shell(session, `open ${NOTEBOOK}`), MC_T0), 1);
  assert.equal(registerLeases(db, shell(session, `open ${NOTEBOOK}#scrollTo=synthetic`), MC_T0), 0);
  assert.equal(rows(db).length, 2);

  // A different name set, project or zone is a different lease.
  assert.equal(registerLeases(db, shell(session, VM_CMD.replace("gpu-test-1", "gpu-test-1 gpu-test-2")), MC_T0), 1);
  assert.equal(registerLeases(db, shell(session, VM_CMD.replace(" --project=demo-project-1", "")), MC_T0), 1);

  const other = String(seedSession(db, { mission_id: mission }).session_id);
  assert.equal(registerLeases(db, shell(other, VM_CMD), MC_T0), 1);

  const original = JSON.stringify(parseGcloudCreate(VM_CMD));
  const first = rows(db).find((r) => r.kind === "cloud_vm_lease" && r.created_session_id === session && r.target_json === original)!;
  assert.ok(first, "the first lease row is found by its exact target");
  cancelWatch(db, first.watch_id, "auto_watcher", MC_T0);
  assert.equal(registerLeases(db, shell(session, VM_CMD), MC_T0 + 120_000), 1, "a cancelled lease does not block a new create");
  // An active row past its end time (not yet swept) does not block either.
  assert.equal(registerLeases(db, shell(session, `open ${NOTEBOOK}`, { ts: MC_T0 + 8 * DAY }), MC_T0 + 8 * DAY), 1);
});

test("several creates and links in one command each register, the same one once", () => {
  const { db, session } = setup();
  const cmd = [
    "gcloud compute instances create vm-a --zone=us-central1-a",
    "gcloud compute tpus tpu-vm create tpu-a --zone=us-central2-b",
    "gcloud compute instances create vm-a --zone=us-central1-a",
    `echo ${NOTEBOOK} https://colab.research.google.com/drive/1SecondSyntheticNotebook`,
  ].join(" && ");
  assert.equal(registerLeases(db, shell(session, cmd), MC_T0), 4);
  assert.deepEqual(rows(db).map((r) => r.kind).sort(), ["cloud_vm_lease", "cloud_vm_lease", "colab_lease", "colab_lease"]);
});

test("more than 20 names are split over rows of at most 20", () => {
  const { db, session } = setup();
  const names = Array.from({ length: 25 }, (_, i) => `node-${i + 1}`);
  assert.equal(registerLeases(db, shell(session, `gcloud compute instances create ${names.join(" ")} --zone=us-central1-a`), MC_T0), 2);
  const got = rows(db).map((r) => JSON.parse(r.target_json).names as string[]);
  assert.deepEqual(got.map((n) => n.length).sort((a, b) => a - b), [5, 20]);
  assert.deepEqual(got.flat().sort(), [...names].sort());
});

test("one event registers at most 5 rows, the first 5; a later event of the same session registers more", () => {
  const { db, session } = setup();
  const cmd = Array.from({ length: 7 }, (_, i) => `gcloud compute instances create vm-${i + 1} --zone=us-central1-a`).join(" && ");
  assert.equal(registerLeases(db, shell(session, cmd), MC_T0), 5, "the per-event cap, below the per-session cap of 10");
  assert.deepEqual(rows(db).map((r) => JSON.parse(r.target_json).names[0]).sort(), Array.from({ length: 5 }, (_, i) => `vm-${i + 1}`).sort());
  // The same command again: the first 5 are active already, so the per-event cap leaves nothing new to add.
  assert.equal(registerLeases(db, shell(session, cmd), MC_T0 + MIN), 0);
  const rest = "gcloud compute instances create vm-6 --zone=us-central1-a && gcloud compute instances create vm-7 --zone=us-central1-a";
  assert.equal(registerLeases(db, shell(session, rest), MC_T0 + MIN), 2, "the session still has room");
  assert.equal(rows(db).length, 7);
});

test("lease spam cannot fill the watch table: 10 per session, 30 from Align in all, and a person can still add a watch", () => {
  const { db, mission } = setup();
  const first = String(seedSession(db, { mission_id: mission }).session_id);
  for (let i = 0; i < 25; i++) registerLeases(db, shell(first, `gcloud compute instances create spam-${i} --zone=us-central1-a`), MC_T0);
  assert.equal(rows(db).length, 10, "one session holds at most 10 lease rows");
  // Align's own rows are 10 of 30 here, so only the per-session cap refuses this one.
  assert.equal(registerLeases(db, shell(first, "gcloud compute instances create late-0 --zone=us-central1-a"), MC_T0), 0);

  for (let s = 0; s < 4; s++) {
    const other = String(seedSession(db, { mission_id: mission }).session_id);
    for (let i = 0; i < 12; i++) registerLeases(db, shell(other, `open https://colab.research.google.com/drive/1Spam${s}x${i}`), MC_T0);
  }
  assert.equal(rows(db).filter((r) => r.created_by === "auto_watcher").length, MAX_AUTO_WATCHES);
  assert.equal(addWatch(db, { kind: "pid", target: { pid: 4242 }, created_by: "human_cli" }, MC_T0).status, "active");
  // Another session's lease is cancelled, so one of Align's 30 is free: the full session still gets nothing.
  const another = rows(db).find((r) => r.created_by === "auto_watcher" && r.created_session_id !== first) as WatchRow;
  cancelWatch(db, another.watch_id, "auto_watcher", MC_T0);
  assert.equal(registerLeases(db, shell(first, "gcloud compute instances create late-0b --zone=us-central1-a"), MC_T0), 0);
  // A cancelled lease of its own frees the session's slot.
  const own = rows(db).filter((r) => r.created_session_id === first);
  cancelWatch(db, own[0].watch_id, "auto_watcher", MC_T0);
  assert.equal(registerLeases(db, shell(first, "gcloud compute instances create late-1 --zone=us-central1-a"), MC_T0), 1, "the same session registers again");
  // 29 of Align's 30 are active now, so again only the per-session cap refuses.
  assert.equal(rows(db).filter((r) => r.created_by === "auto_watcher" && r.status === "active").length, MAX_AUTO_WATCHES - 1);
  assert.equal(registerLeases(db, shell(first, "gcloud compute instances create late-2 --zone=us-central1-a"), MC_T0), 0, "and is full again");
  // The free slot goes to another session; then all 30 are taken until a lease is cancelled.
  const fresh = String(seedSession(db, { mission_id: mission }).session_id);
  assert.equal(registerLeases(db, shell(fresh, "gcloud compute instances create late-3 --zone=us-central1-a"), MC_T0), 1);
  assert.equal(registerLeases(db, shell(fresh, "gcloud compute instances create late-4 --zone=us-central1-a"), MC_T0), 0, "all 30 are taken");
  cancelWatch(db, own[1].watch_id, "auto_watcher", MC_T0);
  assert.equal(registerLeases(db, shell(fresh, "gcloud compute instances create late-4 --zone=us-central1-a"), MC_T0), 1);
});
