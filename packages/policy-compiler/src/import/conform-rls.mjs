// Compares imported row-level security with PostgreSQL itself. Only the CREATE POLICY statements that the importer has read
// from end to end are given to Postgres, on tables and stand-in functions made here; nothing else of the file is run. Even
// those are written out again from what the importer read: the words come from a list here, and every name and value is
// written in hexadecimal, so that no text of the file reaches Postgres.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { ENGINES } from "../compile.mjs";
import { files } from "./conform-cedar.mjs";
import { runUnits, sameResult } from "./conform.mjs";
import { random } from "./generate-cedar.mjs";
import { importRls, rlsRequest } from "./rls.mjs";

const HOME = "/usr/lib/postgresql";
export const postgresHere = () => existsSync(HOME) && readdirSync(HOME).length > 0;

// A database of its own, without a network port, deleted at the end.
export function startPostgres() {
  const bin = join(HOME, readdirSync(HOME).sort((a, b) => b - a)[0], "bin");
  const root = process.getuid() === 0;
  const as = (cmd, args, o = {}) => execFileSync(root ? "runuser" : cmd, root ? ["-u", "postgres", "--", cmd, ...args] : args, { encoding: "utf8", cwd: tmpdir(), maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "pipe"], ...o });
  const dir = mkdtempSync(join(tmpdir(), "polc-pg-"));
  if (root) execFileSync("chown", ["postgres", dir]);
  chmodSync(dir, 0o700);
  const data = join(dir, "data");
  as(join(bin, "initdb"), ["-D", data, "-A", "trust", "-E", "UTF8", "--locale=C", "-U", "postgres", "-N"]);
  as(join(bin, "pg_ctl"), ["-D", data, "-w", "-l", join(dir, "log"), "-o", `-c listen_addresses='' -k ${dir} -c fsync=off`, "start"], { stdio: "ignore" });
  return {
    roles: new Set(),
    run: (sql) => as(join(bin, "psql"), ["-h", dir, "-U", "postgres", "-d", "postgres", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], { input: sql }),
    stop: () => {
      as(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], { stdio: "ignore" });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const hex = (s) => {
  if (s.includes("\0") || !s.isWellFormed()) throw new Error("a text that Postgres cannot hold");
  return [...s].map((c) => `\\+${c.codePointAt(0).toString(16).padStart(6, "0")}`).join("");
};
const q = (s) => (s === null || s === undefined ? "NULL" : `U&'${hex(String(s))}'`);
const id = (s) => `U&"${hex(s)}"`;
const WORDS = new Set("create policy on as permissive restrictive for all select insert update delete to using with check and or not is null true false in any some coalesce public current_user session_user uuid text varchar character varying int integer bigint smallint boolean json jsonb".split(" "));
const SIGNS = new Set(["(", ")", "[", "]", ",", ".", "::", "->", "->>", "=", "<>", "!=", "<", "<=", ">", ">=", "-"]);
export const rewritten = (tokens) =>
  tokens.map(({ kind, s }) => {
    if (kind === "word") return WORDS.has(s) ? s : id(s);
    if (kind === "name") return id(s);
    if (kind === "text") return q(s);
    if (kind === "number" && /^\d+(\.\d+)?$/.test(s)) return s;
    if (SIGNS.has(kind)) return kind;
    throw new Error(`a policy with the part ${kind} was imported, and it cannot be written out`);
  }).join(" ");
const table = (t) => t.split(".").map(id).join(".");
const SQLTYPE = { uuid: "uuid", text: "text", enum: "text", int: "bigint", bool: "boolean", json: "jsonb", "text[]": "text[]", "uuid[]": "uuid[]" };
const [U1, U2] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-2222222222ab"];

function cases(r, count, seed) {
  const rnd = random(seed);
  const pick = (l) => l[Math.floor(rnd() * l.length)];
  const lits = new Set(["", "x"]);
  const walk = (e) => {
    if (Array.isArray(e)) e.forEach(walk);
    else if (e && typeof e === "object") {
      for (const v of [e.lit, ...(e.lits ?? [])]) if (typeof v === "string") [v, v, `${v}x`].forEach((x) => lits.add(x));
      Object.values(e).forEach(walk);
    }
  };
  walk(r.ruleSet.rules.map((x) => x.when ?? null));
  const texts = [...lits, U1, `${U1}/a.png`, `${U2}/a/b.png`, "a.png", "/a.png"];
  const roles = [...new Set(["anon", "authenticated", ...r.ruleSet.rules.flatMap((x) => JSON.stringify(x.when ?? "").includes("principal.roles") ? rolesIn(x.when) : [])])];
  const value = (type) => (rnd() < 0.12 ? null : type === "uuid" ? pick([U1, U1, U2]) : type === "int" ? pick(["0", "1", "5"]) : type === "bool" ? pick(["true", "false"]) : type === "json" ? "{}" : pick(texts));
  const terms = r.map.attributes.map((a) => a.term);
  const leaves = [];
  const down = (t) => (t.args ? t.args.forEach(down) : t.either ? t.either.forEach(down) : t.of ? (t.part !== undefined && leaves.push(t), down(t.of)) : leaves.push(t));
  terms.forEach(down);
  const asks = r.asked;
  const columns = new Map(r.ruleSet.schema.resourceTypes.map((t) => [t, Object.entries(r.columns.get(t) ?? {}).filter(([c]) => leaves.some((l) => l.col === c)).map(([c, type]) => [c, SQLTYPE[type] ? type : "text"])]));
  const json = (paths) => {
    const o = {};
    for (const p of paths) {
      if (rnd() < 0.1) continue;
      let at = o;
      p.forEach((k, i) => (i === p.length - 1 ? (at[k] = pick([U1, U1, U2, ...lits])) : (at = at[k] ??= typeof p[i + 1] === "number" ? [] : {})));
    }
    return o;
  };
  const pathsOf = (key) => {
    const seen = new Map();
    const go = (t, tail) => (t.args ? t.args.forEach((x) => go(x, [])) : t.either ? t.either.forEach((x) => go(x, [])) : t.part !== undefined ? go(t.of, [t.part, ...tail]) : t.cast === "json" ? go(t.of, tail) : t.of ? go(t.of, []) : (t.call ?? t.setting) === key && tail.length && seen.set(tail.join("\n"), tail));
    terms.forEach((t) => go(t, []));
    return [...seen.values()].sort((a, b) => b.length - a.length);
  };
  const calls = [...new Set(leaves.filter((l) => l.call).map((l) => l.call))];
  const settings = [...new Set(leaves.filter((l) => l.setting).map((l) => l.setting))];
  const TYPES = { "auth.uid": "uuid", "auth.jwt": "json" };
  const uuidSetting = (k) => JSON.stringify(terms).includes(`{"cast":"uuid","of":{"setting":"${k}"`);
  const list = [];
  for (let i = 0; i < count; i++) {
    const t = pick(r.ruleSet.schema.resourceTypes);
    const row = () => Object.fromEntries(columns.get(t).map(([c, type]) => [c, value(type)]));
    const session = {};
    for (const c of calls) {
      const own = r.functions.get(c);
      session[c] = own?.type === "text[]" ? texts.filter(() => rnd() < 0.3) : own?.set || own?.type === "uuid[]" ? [U1, U2].filter(() => rnd() < 0.5) : TYPES[c] === "json" ? json(pathsOf(c)) : value(own?.type ?? TYPES[c] ?? "text");
      if (c === "auth.role" && rnd() < 0.7) session[c] = pick(roles);
    }
    for (const s of settings) session[s] = pathsOf(s).length ? JSON.stringify(json(pathsOf(s))) : uuidSetting(s) ? pick([U1, U2]) : pick(texts);
    const c = { command: pick(r.ruleSet.schema.actions), table: t, row: row(), newRow: row(), roles: [pick(roles)], session, facts: {} };
    // What the functions answer for the values this request leads to. Postgres works those values out again by itself.
    for (let again = asks.size > 0; again; ) {
      again = false;
      try {
        rlsRequest(r.map, c, (f, k) => {
          const known = (c.facts[f] ??= {});
          if (Object.hasOwn(known, k)) return;
          known[k] = pick([true, true, false, null]);
          again = true;
        });
      } catch {
        // The first asking always ends here; with an answer in place the next one gets further.
      }
    }
    list.push(c);
  }
  return { list, columns, asks, calls, settings, roles, TYPES };
}
const rolesIn = (e) => (Array.isArray(e) ? e.flatMap(rolesIn) : e && typeof e === "object" ? (e.left?.attr === "principal.roles" && e.right?.lits ? e.right.lits : e.right?.attr === "principal.roles" && e.left?.lit ? [e.left.lit] : Object.values(e).flatMap(rolesIn)) : []);

// A JSON list as Postgres prints it.
const spaced = (k) => `[${JSON.parse(k).map((x) => JSON.stringify(x)).join(", ")}]`;
// What Postgres does with each request: "permit", "deny" or "error ...".
export function askPostgres(pg, r, plan) {
  const key = (k) => `t.${k.replace(/\W/g, "_")}`;
  const schemas = [...new Set(["auth", "storage", "realtime", ...[...plan.columns.keys(), ...plan.calls, ...plan.asks.keys()].filter((x) => x.includes(".")).map((x) => x.split(".")[0])])].filter((x) => x !== "public");
  const sql = ["DROP DATABASE IF EXISTS work;", "CREATE DATABASE work;", "\\c work", "SET client_min_messages TO error;"];
  for (const x of new Set([...plan.roles, "nobody_special"])) if (!["public", "postgres"].includes(x)) if (!pg.roles.has(x)) sql.push(`CREATE ROLE ${id(x)} NOLOGIN;`), pg.roles.add(x);
  for (const s of schemas) sql.push(`CREATE SCHEMA ${id(s)}; GRANT USAGE ON SCHEMA ${id(s)} TO PUBLIC;`);
  for (const c of plan.calls) {
    const own = r.functions.get(c);
    const type = own?.type ?? plan.TYPES[c] ?? "text";
    const read = `nullif(current_setting('${key(c)}', true), '')`;
    if (["current_user", "session_user"].includes(c)) continue;
    sql.push(`CREATE FUNCTION ${table(c.includes(".") ? c : `public.${c}`)}() RETURNS ${own?.set ? "SETOF " : ""}${SQLTYPE[type]} LANGUAGE sql STABLE AS $f$ SELECT ${own?.set ? `unnest(string_to_array(${read}, ','))` : type.endsWith("[]") ? `string_to_array(current_setting('${key(c)}', true), ',')` : read}::${SQLTYPE[type]} $f$;`);
  }
  // Stand-ins that look their answer up by the values Postgres gives them.
  for (const [f, ways] of plan.asks) for (const way of ways) {
    const kinds = way === "" ? [] : way.split(",").map((x) => SQLTYPE[x]);
    const list = kinds.map((_, i) => `$${i + 1}`);
    const name = table(f.includes(".") ? f : `public.${f}`);
    const text = `jsonb_build_array(${list.map((x) => `${x}::text`).join(", ")})::text`;
    sql.push(`CREATE FUNCTION ${name}(${kinds.join(", ")}) RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT (nullif(current_setting('t.facts', true), '')::jsonb -> ${q(f)} ->> (${text}))::boolean $f$;`);
  }
  sql.push("CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE plpgsql AS $f$ DECLARE p text[]; BEGIN SELECT string_to_array(name, '/') INTO p; RETURN p[1:array_length(p, 1) - 1]; END $f$;");
  sql.push(`CREATE FUNCTION public.attempt(cmd text) RETURNS text LANGUAGE plpgsql AS $f$ DECLARE n int; BEGIN
 BEGIN EXECUTE cmd; GET DIAGNOSTICS n = ROW_COUNT; RAISE EXCEPTION USING ERRCODE = 'ZZ999', MESSAGE = CASE WHEN n > 0 THEN 'permit' ELSE 'deny' END;
 EXCEPTION WHEN SQLSTATE 'ZZ999' THEN RETURN SQLERRM; WHEN insufficient_privilege THEN RETURN CASE WHEN SQLERRM LIKE '%row-level security%' THEN 'deny' ELSE 'error ' || SQLERRM END; WHEN OTHERS THEN RETURN 'error ' || SQLERRM; END; END $f$;`);
  for (const [t, cols] of plan.columns) sql.push(`CREATE TABLE ${table(t)} (${[...cols.map(([c, type]) => `${id(c)} ${SQLTYPE[type]}`), "zz int"].join(", ")}); ALTER TABLE ${table(t)} ENABLE ROW LEVEL SECURITY; GRANT ALL ON ${table(t)} TO PUBLIC;`);
  for (const p of r.policies) sql.push(`${rewritten(p.tokens)};`);
  for (const c of plan.list) {
    const cols = plan.columns.get(c.table);
    const values = (row) => [...cols.map(([k]) => q(row[k])), "1"].join(", ");
    const names = [...cols.map(([k]) => id(k)), "zz"].join(", ");
    const cmd = {
      select: `SELECT * FROM ${table(c.table)}`, delete: `DELETE FROM ${table(c.table)}`, insert: `INSERT INTO ${table(c.table)} (${names}) VALUES (${values(c.row)})`,
      update: `UPDATE ${table(c.table)} SET ${[...cols.map(([k]) => `${id(k)} = ${q(c.newRow[k])}`), "zz = 2"].join(", ")}`,
    }[c.command];
    sql.push("BEGIN;");
    if (c.command !== "insert") sql.push(`INSERT INTO ${table(c.table)} (${names}) VALUES (${values(c.row)});`);
    for (const k of plan.calls) sql.push(`SET LOCAL ${key(k)} TO ${q(Array.isArray(c.session[k]) ? c.session[k].join(",") : c.session[k] && typeof c.session[k] === "object" ? JSON.stringify(c.session[k]) : c.session[k] ?? "")};`);
    if (plan.asks.size) sql.push(`SET LOCAL t.facts TO ${q(JSON.stringify(Object.fromEntries(Object.entries(c.facts).map(([f, m]) => [f, Object.fromEntries(Object.entries(m).map(([k, v]) => [spaced(k), v]))]))))};`);
    for (const k of plan.settings) sql.push(`SELECT set_config(${q(k)}, ${q(c.session[k])}, true) \\g /dev/null`);
    sql.push(`SET LOCAL ROLE ${id(c.roles[0])};`, `SELECT public.attempt(${q(cmd)});`, "ROLLBACK;");
  }
  sql.push("\\c postgres", "DROP DATABASE work;");
  return pg.run(sql.join("\n")).split("\n").filter(Boolean);
}

export async function rlsCorpus(o) {
  if (!postgresHere()) throw new Error("PostgreSQL is not installed here, and it is what the import is compared with");
  const list = files(o.suite, (n) => n.endsWith(".sql"));
  const top = (f) => relative(o.suite, f).split(sep)[0];
  const texts = new Map(list.map((f) => [f, readFileSync(f, "utf8")]));
  const rows = [];
  const totals = { documents: 0, imported: 0, refused: 0, policiesImported: 0, policiesRefused: 0, policiesReadInRefusedDocuments: 0, requests: 0, agree: 0, disagree: 0, unauthorisedPermits: 0, permits: 0, denials: 0, databaseErrors: 0, notAnswered: 0, refusedReasons: {} };
  const units = [];
  const pg = startPostgres();
  try {
    for (const f of list) {
      if (!/create\s+policy/i.test(texts.get(f))) continue;
      totals.documents++;
      const name = relative(o.suite, f).split(sep).join("/");
      let r;
      try {
        r = importRls(texts.get(f), { file: name, refs: list.filter((x) => x !== f && top(x) === top(f)).map((x) => texts.get(x)), functions: o.functions, tables: o.tables });
      } catch (e) {
        if (!e.reason) throw e;
        totals.refused++;
        totals.policiesRefused += e.rules ?? 0;
        totals.policiesReadInRefusedDocuments += e.readable ?? 0;
        for (const x of e.all) totals.refusedReasons[x.refused] = (totals.refusedReasons[x.refused] ?? 0) + 1;
        rows.push({ id: name, outcome: "refused", reasons: e.all });
        continue;
      }
      totals.imported++;
      totals.policiesImported += r.policies.length;
      totals.policiesLeftOut = (totals.policiesLeftOut ?? 0) + r.left;
      const plan = cases(r, Number(o.cases ?? 200), 5);
      const said = askPostgres(pg, r, plan);
      const unit = { id: name, ruleSet: r.ruleSet, cases: [], want: [] };
      const row = { id: name, outcome: "imported", policies: r.policies.length, requests: 0, agree: 0, disagree: 0, permits: 0 };
      if (said.length !== plan.list.length) throw new Error(`${name}: Postgres gave ${said.length} answers to ${plan.list.length} requests`);
      for (const [i, c] of plan.list.entries()) {
        if (said[i].startsWith("error")) {
          totals.databaseErrors++;
          row.databaseError ??= said[i].slice(0, 160);
          continue;
        }
        let request;
        try {
          request = rlsRequest(r.map, c);
        } catch {
          // The adapter gives no request, so there is no access: a bad uuid inside a JSON value, for one.
          totals.notAnswered++;
          continue;
        }
        unit.cases.push(request);
        unit.want.push({ want: said[i], c });
      }
      units.push(unit);
      rows.push(row);
      unit.row = row;
    }
  } finally {
    pg.stop();
  }
  const results = await runUnits(units, { workers: Number(o.workers ?? 2) });
  for (const [i, u] of units.entries()) {
    if (results[i].error) throw new Error(`${u.id}: ${results[i].error}`);
    for (const [j, { want, c }] of u.want.entries()) {
      const got = results[i][j];
      const same = got.reference.status === "ok" && got.reference.decision === want && ENGINES.every((e) => !got.engines[e].error && sameResult(got.engines[e], got.reference));
      u.row.requests++;
      u.row[same ? "agree" : "disagree"]++;
      if (want === "permit") u.row.permits++;
      else if (ENGINES.some((e) => got.engines[e].decision === "permit")) totals.unauthorisedPermits++;
      if (!same) u.row.firstDifference ??= { want, got: got.reference, request: c };
    }
    for (const k of ["requests", "agree", "disagree", "permits"]) totals[k] += u.row[k];
    totals.denials += u.row.requests - u.row.permits;
  }
  await new Promise((done) => process.stdout.write([...rows, { totals }].map((x) => `${JSON.stringify(x)}\n`).join(""), done));
  return totals.disagree || totals.unauthorisedPermits ? 2 : 0;
}
