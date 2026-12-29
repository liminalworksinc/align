// Markings as a join semilattice: joining is associative, commutative and idempotent, and never lowers a marking. So the
// marking of a merged record does not depend on the order in which its parts arrived.
export const LEVELS = ["U", "C", "S", "TS"];
const LONG = ["UNCLASSIFIED", "CONFIDENTIAL", "SECRET", "TOP SECRET"];
export const NEVER = "9999-12-31"; // 50X1-HUM and 50X2-WMD carry no date
// release: null is "no limit". A classified marking always has a limit, and ["USA"] alone means no foreign release.
export const NONE = Object.freeze({ level: 0, release: null, noforn: false, controls: [], cui: [], declassify: null, codes: [] });

export function levelOf(text) {
  const t = String(text).trim().toUpperCase();
  const i = Math.max(LEVELS.indexOf(t), LONG.indexOf(t));
  return i < 0 ? null : i;
}
const union = (a, b) => (b.every((x) => a.includes(x)) ? a : [...new Set([...a, ...b])].sort());

export function join(a, b) {
  return {
    level: Math.max(a.level, b.level),
    release: a.release === null ? b.release : b.release === null ? a.release : a.release.filter((x) => b.release.includes(x)),
    noforn: a.noforn || b.noforn,
    controls: union(a.controls, b.controls),
    cui: union(a.cui, b.cui),
    declassify: a.declassify === null || (b.declassify !== null && b.declassify > a.declassify) ? b.declassify : a.declassify,
    codes: union(a.codes, b.codes),
  };
}
export const equal = (a, b) => JSON.stringify(join(a, NONE)) === JSON.stringify(join(b, NONE));
export const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

export function addYears(date, years) {
  const [y, m, d] = date.split("-");
  const out = `${String(Number(y) + years).padStart(4, "0")}-${m}-${d}`;
  return isDate(out) ? out : `${out.slice(0, 4)}-03-01`; // 29 February in a common year: the later day, never the earlier
}
// Checks a marking that arrived with a source. Returns null when it cannot be read, which refers the record to a person.
export function readMarking(m) {
  if (m === null || typeof m !== "object" || Array.isArray(m)) return null;
  for (const k of Object.keys(m)) if (!Object.hasOwn(NONE, k)) return null;
  const x = { ...NONE, ...m };
  const list = (l) => Array.isArray(l) && l.every((s) => typeof s === "string" && s);
  if (!Number.isInteger(x.level) || x.level < 0 || x.level > 3 || typeof x.noforn !== "boolean") return null;
  if (!list(x.controls) || !list(x.cui) || !list(x.codes) || !(x.release === null || list(x.release))) return null;
  if (!(x.declassify === null || isDate(x.declassify)) || (x.level > 0 && x.declassify === null)) return null;
  if (x.noforn || (x.level > 0 && x.release === null)) x.release = ["USA"];
  const tidy = (l) => [...new Set(l)].sort();
  return { ...x, release: x.release && tidy(x.release), controls: tidy(x.controls), cui: tidy(x.cui), codes: tidy(x.codes) };
}
const tail = (m, nf) => [
  ...(m.cui.length && m.level ? m.cui : []),
  ...m.controls,
  ...(m.noforn ? [nf] : m.release && m.release.length > 1 ? [`REL TO ${["USA", ...m.release.filter((c) => c !== "USA")].join(", ")}`] : []),
];
export const banner = (m) => [m.level === 0 && m.cui.length ? m.cui.join("/") : LONG[m.level], ...tail(m, "NOFORN")].join("//");
export const portion = (m) => `(${[m.level === 0 && m.cui.length ? "CUI" : LEVELS[m.level], ...tail(m, "NF")].join("//")})`;
export const declassifyOn = (m) => (m.level === 0 ? null : [...m.codes, ...(m.declassify === NEVER ? [] : [m.declassify.replaceAll("-", "")])].join(", "));
