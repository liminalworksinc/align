import { chain, height, inComment } from "./lower.mjs";
// SQL target, SQLite 3.45 or later. A script: it reads requests(id, body) and fills fired and decisions.
// Control characters are written with char(), so that no tool that rewrites line ends can change a policy.
// SQLite allows char() 1,000 arguments and an expression 1,000 levels, so long runs are cut and long joins are balanced.
export const sqlText = (s) => {
  const parts = [];
  for (const [i, x] of s.split(/([\u0000-\u001f\u007f-\u009f\u2028\u2029]+)/).entries()) {
    if (i % 2 === 0) {
      if (x) parts.push(`'${x.replaceAll("'", "''")}'`);
    } else for (let k = 0; k < x.length; k += 100) parts.push(`char(${[...x.slice(k, k + 100)].map((c) => c.codePointAt(0)).join(", ")})`);
  }
  return parts.length > 1 ? chain(parts, " || ") : (parts[0] ?? "''");
};
// The first term of a chain sits deepest in SQLite's tree, so the most nested term goes last. With a wide condition at each
// of 200 levels the tree would otherwise pass SQLite's limit of 1,000. The order does not matter to the answer.
const shallowFirst = (l) => [...l].sort((a, b) => height(a) - height(b));
const CMP = { eq: "=", ne: "<>", lt: "<", le: "<=", gt: ">", ge: ">=" };
const PART = { principal: 1, resource: 1, context: 1 };

const path = (a) => {
  const i = a.indexOf(".");
  return `'$.${a.slice(0, i)}."${a.slice(i + 1)}"'`;
};

export function emitSql(p) {
  const { model: m, offsets } = p;
  // SQLite does not tell column names apart by letter case, so a name that repeats an earlier one gets a number.
  const taken = new Map();
  const quoted = new Map();
  for (const a of [...m.base.keys(), ...m.derived.map((d) => d.name)]) {
    const k = a.toLowerCase();
    taken.set(k, (taken.get(k) ?? 0) + 1);
    quoted.set(a, taken.get(k) > 1 ? `"${a}#${taken.get(k)}"` : `"${a}"`);
  }
  // SQLite allows 2,000 columns. In a larger rule set the values past the first 1,900 are worked out where they are used.
  const large = taken.size + 2 * offsets.length > 1900;
  const day = (o) => `(("context.now" + ${o * 60} + 604800) / 86400 + 4) % 7`;
  const minute = (o) => `(("context.now" + ${o * 60} + 604800) / 60) % 1440`;
  const read = (a, t) => `${t === "int" || t === "timestamp" ? "CAST(" : ""}json_extract(body, ${path(a)})${t === "int" || t === "timestamp" ? " AS INTEGER)" : ""}`;
  const columns = new Set([...m.base.keys(), ...m.derived.map((d) => d.name)]);
  if (large) {
    const need = m.derived.flatMap((d) => [...d.match.map((x) => x.attr), ...(d.plus ? [d.plus] : [])]);
    const first = [...(m.base.has("context.now") ? ["context.now"] : []), ...need, ...[...p.used].filter((a) => m.base.has(a)), ...m.base.keys()];
    columns.clear();
    for (const a of first) if (columns.size < 1000) columns.add(a);
    for (const d of m.derived) if (columns.size < 1900) columns.add(d.name);
  }
  const col = new Map();
  for (const [a, t] of m.base) col.set(a, columns.has(a) ? quoted.get(a) : read(a, t));
  for (const d of m.derived) col.set(d.name, columns.has(d.name) ? quoted.get(d.name) : `(${total(d, "history")})`);
  if (large) for (const o of offsets) col.set(`time.day.${o}`, `(${day(o)})`).set(`time.minute.${o}`, `(${minute(o)})`);
  const colOf = (a) => col.get(a) ?? `"${a}"`;
  function total(d, history) {
    const all = (l) => (l.length > 100 ? chain(l, " AND ") : l.join(" AND "));
    const need = ["context.now", ...d.match.map((x) => x.attr), ...(d.plus ? [d.plus] : [])].map((x) => `${col.get(x)} IS NOT NULL`);
    const h = (f) => `json_extract(h.value, '$."${f}"')`;
    const cond = [`${h("at")} > "context.now" - ${d.seconds}`, `${h("at")} <= "context.now"`, ...d.match.map((x) => `${h(x.field)} = ${col.get(x.attr)}`)];
    const sum = d.kind === "count" ? "count(*)" : `coalesce(sum(CAST(${h(d.field)} AS INTEGER)), 0)${d.plus ? ` + ${col.get(d.plus)}` : ""}`;
    return `CASE WHEN history IS NOT NULL AND ${all(need)} THEN (SELECT ${sum} FROM json_each(${history}) h WHERE ${all(cond)}) END`;
  }
  const val = (o) => (o.attr !== undefined ? colOf(o.attr) : typeof o.lit === "string" ? sqlText(o.lit) : o.lit === true ? "1" : o.lit === false ? "0" : String(o.lit));
  const go = (n) => {
    switch (n.k) {
      case "const": return n.v ? "1" : "0";
      case "and": return chain(shallowFirst(n.a).map(go), " AND ");
      case "or": return chain(shallowFirst(n.a).map(go), " OR ");
      case "has": return `${colOf(n.attr)} IS ${n.neg ? "" : "NOT "}NULL`;
      case "test": {
        const { left: l, right: r } = n;
        const lits = (o) => [...new Set(o.lits)].map(sqlText).join(", ");
        const cp = (s) => [...s].length;
        let t;
        if (CMP[n.op]) t = `${val(l)} ${CMP[n.op]} ${val(r)}`;
        else if (n.op === "dayIn") t = `${val(l)} IN (${r.days.join(", ")})`;
        else if (n.op === "in") t = r.attr !== undefined ? `EXISTS (SELECT 1 FROM json_each(${val(r)}) s WHERE s.value = ${val(l)})` : `${val(l)} IN (${lits(r)})`;
        else if (n.op === "startsWith") t = `substr(${val(l)}, 1, ${cp(r.lit)}) = ${sqlText(r.lit)}`;
        else if (n.op === "endsWith") t = `substr(${val(l)}, -${cp(r.lit)}) = ${sqlText(r.lit)}`;
        else if (n.op === "contains") t = `instr(${val(l)}, ${sqlText(r.lit)}) > 0`;
        else {
          const each = (o, alias) => (o.attr !== undefined ? `json_each(${val(o)}) ${alias}` : `(SELECT column1 AS value FROM (VALUES ${[...new Set(o.lits)].map((x) => `(${sqlText(x)})`).join(", ")})) ${alias}`);
          const within = r.attr !== undefined ? `(SELECT r.value FROM ${each(r, "r")})` : `(${lits(r)})`;
          t = n.op === "subset" ? `NOT EXISTS (SELECT 1 FROM ${each(l, "l")} WHERE l.value NOT IN ${within})` : `EXISTS (SELECT 1 FROM ${each(l, "l")} WHERE l.value IN ${within})`;
        }
        if (n.neg) t = `NOT (${t})`;
        return n.missing
          ? `(${n.attrs.map((x) => `${colOf(x)} IS NULL`).join(" OR ")} OR ${t})`
          : `(${n.attrs.map((x) => `${colOf(x)} IS NOT NULL`).join(" AND ")} AND ${t})`;
      }
    }
    throw new Error(n.k);
  };

  // Is the JSON value at this place not of the declared type? `src`, `at` are the document and the path.
  const wrong = (src, at, t) => {
    const ty = `json_type(${src}, ${at})`;
    const v = `json_extract(${src}, ${at})`;
    const whole = (lo, hi) => `${ty} NOT IN ('integer', 'real') OR ${v} NOT BETWEEN ${lo} AND ${hi} OR ${v} <> CAST(${v} AS INTEGER)`;
    return { string: `${ty} <> 'text'`, bool: `${ty} NOT IN ('true', 'false')`, int: whole("-9007199254740991", "9007199254740991"), timestamp: whole("0", "253402300799"),
      set: `${ty} <> 'array' OR EXISTS (SELECT 1 FROM json_each(${src}, ${at}) x WHERE x.type <> 'text')` }[t];
  };
  const byPart = (ns) => [...m.base.keys()].filter((k) => k.startsWith(`${ns}.`)).map((k) => sqlText(k.slice(ns.length + 1)));
  const surrogate = Array.from({ length: 32 }, (_, i) => `instr(b, x'ED${(0xa0 + i).toString(16).toUpperCase()}') > 0`).join(" OR ");
  const field = ([f, t]) => `json_type(h.value, '$."${f}"') IS NULL OR ${wrong("h.value", `'$."${f}"'`, t)}`;
  const checks = [
    `json_type(body, '$.action') IS NOT 'text' OR json_extract(body, '$.action') NOT IN (${m.actions.map(sqlText).join(", ")})`,
    `json_type(body, '$.resourceType') IS NOT 'text' OR json_extract(body, '$.resourceType') NOT IN (${m.resourceTypes.map(sqlText).join(", ")})`,
    `EXISTS (SELECT 1 FROM json_each(body) k WHERE k.key NOT IN ('action', 'resourceType', 'principal', 'resource', 'context', 'history'))`,
    ...Object.keys(PART).map((ns) => `json_type(body, '$.${ns}') <> 'object' OR EXISTS (SELECT 1 FROM json_each(body, '$.${ns}') k WHERE json_type(body, '$.${ns}') = 'object'${byPart(ns).length ? ` AND k.key NOT IN (${byPart(ns).join(", ")})` : ""})`),
    ...[...m.base].map(([a, t]) => wrong("body", path(a), t)),
    m.history
      ? `json_type(body, '$.history') <> 'array' OR json_array_length(body, '$.history') > 1000 OR EXISTS (SELECT 1 FROM json_each(body, '$.history') h WHERE CASE WHEN h.type <> 'object' THEN 1 ELSE
        (SELECT count(*) FROM json_each(h.value)) <> ${m.history.size} OR ${m.history.size > 100 ? chain([...m.history].map(field), " OR ") : [...m.history].map(field).join(" OR ")} END)`
      : `json_type(body, '$.history') IS NOT NULL`,
  ];
  const cols = [...m.base].filter(([a]) => columns.has(a)).map(([a, t]) => `    ${read(a, t)} AS ${colOf(a)}`);
  const worked = [
    ...(large ? [] : offsets).flatMap((o) => [`${day(o)} AS "time.day.${o}"`, `${minute(o)} AS "time.minute.${o}"`]),
    ...m.derived.filter((d) => columns.has(d.name)).map((d) => `${total(d, "a.history")} AS ${colOf(d.name)}`),
  ];
  const sums = m.derived.filter((d) => d.kind === "sum");
  return `-- Generated by align policy-compiler. Rule set ${inComment(m.name)}, version ${inComment(m.version)}. Do not edit.
DROP TABLE IF EXISTS fired;
DROP TABLE IF EXISTS decisions;
DROP TABLE IF EXISTS policy_checked;
DROP TABLE IF EXISTS policy_facts;
CREATE TABLE fired (id TEXT NOT NULL, rule TEXT NOT NULL, effect TEXT NOT NULL);
CREATE TABLE decisions (id TEXT PRIMARY KEY, decision TEXT NOT NULL, status TEXT NOT NULL, reasons TEXT NOT NULL);

-- Which requests are well formed. Broken text is looked for only where the body holds a \\u escape that could make it.
CREATE TABLE policy_checked AS
SELECT id, body, CASE
  WHEN instr(body, char(0)) > 0 THEN 1
  WHEN json_valid(body) = 0 THEN 1
  WHEN json_type(body) <> 'object' THEN 1
  WHEN (instr(lower(body), '\\ud') > 0 OR instr(lower(body), '\\ufffd') > 0 OR instr(body, '\\u0000') > 0 OR instr(CAST(body AS BLOB), x'EFBFBD') > 0) AND EXISTS (
    SELECT 1 FROM (SELECT CAST(t.atom AS BLOB) AS b FROM json_tree(body) t WHERE t.type = 'text')
    WHERE instr(b, x'00') > 0 OR instr(b, x'EFBFBD') > 0 OR ${surrogate}) THEN 1
${checks.map((c) => `  WHEN ${c} THEN 1`).join("\n")}
  ELSE 0 END AS malformed
FROM requests;

-- One column per attribute. NULL means missing.
CREATE TABLE policy_facts AS
SELECT a.*${worked.map((w) => `,\n  ${w}`).join("")}
FROM (
  SELECT id, json_extract(body, '$.action') AS action, json_extract(body, '$.resourceType') AS resource_type,
    json_extract(body, '$.history') AS history${large ? ", body" : ""}${cols.length ? `,\n${cols.join(",\n")}` : ""}
  FROM policy_checked WHERE malformed = 0
) a;
${sums.map((d) => `UPDATE policy_checked SET malformed = 1 WHERE id IN (SELECT id FROM policy_facts WHERE abs(${colOf(d.name)}) > 9007199254740991);`).join("\n")}
${sums.length ? "DELETE FROM policy_facts WHERE id IN (SELECT id FROM policy_checked WHERE malformed = 1);" : ""}
CREATE INDEX policy_facts_scope ON policy_facts (action, resource_type);

${p.rules.map((r) => `-- rule ${r.id}
INSERT INTO fired SELECT id, ${sqlText(r.id)}, ${sqlText(r.effect)} FROM policy_facts
WHERE action IN (${r.actions.map(sqlText).join(", ")}) AND resource_type IN (${r.resourceTypes.map(sqlText).join(", ")})
  AND ${go(r.body)};`).join("\n")}

CREATE INDEX fired_id ON fired (id, effect, rule);
INSERT INTO decisions
SELECT c.id,
  CASE WHEN c.malformed = 0 AND NOT EXISTS (SELECT 1 FROM fired f WHERE f.id = c.id AND f.effect = 'forbid')
    AND EXISTS (SELECT 1 FROM fired f WHERE f.id = c.id AND f.effect = 'permit') THEN 'permit' ELSE 'deny' END,
  CASE WHEN c.malformed = 1 THEN 'malformed' ELSE 'ok' END,
  (SELECT json_group_array(rule) FROM (SELECT f.rule FROM fired f WHERE f.id = c.id AND f.effect =
    CASE WHEN EXISTS (SELECT 1 FROM fired g WHERE g.id = c.id AND g.effect = 'forbid') THEN 'forbid' ELSE 'permit' END ORDER BY f.rule))
FROM policy_checked c;
`;
}
