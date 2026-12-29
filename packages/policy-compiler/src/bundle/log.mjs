// The decision log: append-only, each line holding the hash of the line before it. Every batch of decisions is one new
// file, created whole or not at all, so a killed writer never leaves half a line and two writers never mix.
// head.json is written after each batch. A log shorter than head.json was cut.
import { join } from "node:path";
import { canonical, readCanonical, refuse, sha256 } from "./canonical.mjs";
import { list, quiet, readFile } from "./disk.mjs";

const file = (n) => `${String(n).padStart(12, "0")}.ndjson`;
const FILE = /^\d{12}\.ndjson$/;
const parse = (bytes) => {
  const text = bytes.toString("utf8");
  if (!text.endsWith("\n")) refuse("log", "a decision log file is cut short");
  return text.slice(0, -1).split("\n").map((l) => ({ entry: readCanonical(Buffer.from(l), "a decision log line"), hash: sha256(l) }));
};
// Checks one file against the end of the one before, and gives the new end.
function follow(end, name, bytes) {
  for (const { entry, hash } of parse(bytes)) {
    if (entry.n !== end.n + 1 || entry.prev !== end.hash) refuse("log", `the decision log is broken at entry ${end.n + 1}`);
    end = { n: entry.n, hash, file: name, state: entry.state };
  }
  return end;
}
const START = { n: 0, hash: null, file: null, state: 0 };

function tail(store) {
  const dir = store.at("log");
  let head;
  try {
    head = readCanonical(readFile(join(dir, "head.json")), "the log head");
  } catch (e) {
    // No head is right only for a log whose very first writer has not finished.
    if (e.code !== "ENOENT" || list(dir).filter((f) => FILE.test(f)).length > 1) refuse("log", "the head of the decision log is damaged. Run restore");
    head = START;
  }
  let end = START;
  if (head.file) {
    const lines = quiet(() => parse(readFile(join(dir, head.file))));
    if (lines?.at(-1).hash !== head.hash || lines.at(-1).entry.n !== head.n) refuse("log", "the decision log does not match its head. Run restore");
    end = head;
  }
  for (;;) {
    let bytes;
    try {
      bytes = readFile(join(dir, file(end.n + 1)));
    } catch (e) {
      if (e.code === "ENOENT") return end;
      throw e;
    }
    end = follow(end, file(end.n + 1), bytes);
  }
}
export function append(store, entries) {
  if (!entries.length) return null;
  const dir = store.at("log");
  for (let i = 0; i < 1000; i++) {
    const end = tail(store);
    let { n, hash } = end;
    const lines = entries.map((e) => {
      const line = canonical({ ...e, n: ++n, prev: hash });
      hash = sha256(line);
      return line;
    });
    const name = file(end.n + 1);
    if (!store.disk.claim(join(dir, name), Buffer.from(`${lines.join("\n")}\n`))) continue;
    store.disk.syncDir(dir);
    store.disk.replace(join(dir, "head.json"), Buffer.from(canonical({ n, hash, file: name, state: entries.at(-1).state })));
    return { n, hash };
  }
  return refuse("busy", "other writers kept winning. Try again");
}
// Reads the whole log. `each` gets every entry.
export function verifyLog(store, each = () => {}) {
  const dir = store.at("log");
  let end = START;
  for (const f of list(dir).filter((x) => FILE.test(x))) {
    if (f !== file(end.n + 1)) refuse("log", `entry ${end.n + 1} of the decision log is missing`);
    const bytes = readFile(join(dir, f));
    end = follow(end, f, bytes);
    for (const { entry } of parse(bytes)) each(entry);
  }
  const last = tail(store);
  if (last.n !== end.n || last.hash !== end.hash) refuse("log", "the decision log does not match its head");
  return { entries: end.n, hash: end.hash };
}
// A damaged log is kept, out of the way, and a new one starts by naming what was lost.
export function restoreLog(store, note) {
  try {
    tail(store);
  } catch (e) {
    note(e.message.replace(/\.? ?Run restore$/, ""), "log");
    const known = quiet(() => readCanonical(readFile(store.at("log", "head.json")), "head"));
    store.quarantine(store.at("log"));
    store.disk.mkdir(store.at("log"));
    append(store, [{ kind: "restart", at: store.now(), state: store.load().state.n, lost: { n: known?.n ?? null, hash: known?.hash ?? null } }]);
  }
}
