// The request map as a file. Values that JSON cannot hold (whole numbers of any size, Cedar entities, sets, records and extension values, and XACML
// numbers and times) are written as {"$": KIND, ...}.
import { rec, set } from "./cedar-values.mjs";
const out = (v) => {
  if (typeof v === "bigint") return { $: "int", v: `${v}` };
  if (typeof v === "number" && !Number.isFinite(v)) return { $: "inf", v: v > 0 };
  if (Array.isArray(v)) return v.map(out);
  if (v === null || typeof v !== "object") return v;
  if (v.t === "Set") return { $: "set", v: v.items.map(out) };
  if (v.t === "Record") return { $: "record", v: [...v.m].map(([k, x]) => [k, out(x)]) };
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, out(x)]));
};
const back = (v) => {
  if (Array.isArray(v)) return v.map(back);
  if (v === null || typeof v !== "object") return v;
  if (v.$ === "int") return BigInt(v.v);
  if (v.$ === "inf") return v.v ? Infinity : -Infinity;
  if (v.$ === "set") return set(v.v.map(back));
  if (v.$ === "record") return rec(v.v.map(([k, x]) => [k, back(x)]));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, back(x)]));
};
export const mapToJson = (map) => JSON.stringify(out(map), null, 2);
export const mapFromJson = (text) => back(JSON.parse(text));
