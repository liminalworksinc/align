// A small strict XML reader for untrusted policy files: no document types, no outside entities, nothing fetched.
import { Refuse } from "./formula.mjs";
const NAME = /[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/y;
const NAMED = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function parseXml(text) {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let i = 0;
  const fail = (what) => {
    throw new Refuse(`not well-formed XML: ${what}`, `${src.slice(0, i).split("\n").length}`);
  };
  const expand = (s) =>
    s.replace(/&([^;&]*);|&/g, (m, n) => {
      if (n === undefined) return fail("a stray &");
      if (Object.hasOwn(NAMED, n)) return NAMED[n];
      const c = /^#x([0-9a-fA-F]{1,6})$/.exec(n) ?? /^#(\d{1,7})$/.exec(n);
      const p = c && parseInt(c[1], n[1] === "x" ? 16 : 10);
      return p && p <= 0x10ffff && !(p >= 0xd800 && p < 0xe000) ? String.fromCodePoint(p) : fail(`the entity &${n};`);
    });
  const name = () => {
    NAME.lastIndex = i;
    const m = NAME.exec(src);
    if (!m) return fail("a name is missing");
    i += m[0].length;
    return m[0];
  };
  const space = () => {
    const from = i;
    while (/\s/.test(src[i] ?? "")) i++;
    return i > from;
  };
  const skip = (end) => {
    const at = src.indexOf(end, i);
    if (at < 0) fail(`"${end}" is missing`);
    i = at + end.length;
  };
  const outside = () => {
    for (;;) {
      space();
      if (src.startsWith("<?", i)) skip("?>");
      else if (src.startsWith("<!--", i)) skip("-->");
      else if (src.startsWith("<!", i)) fail("a document type is not accepted");
      else return;
    }
  };
  const element = (scope, depth) => {
    if (depth > 200) fail("nested too deeply");
    const line = src.slice(0, i).split("\n").length;
    i++;
    const tag = name();
    const attrs = {};
    const ns = { ...scope };
    const raw = [];
    for (;;) {
      const gap = space();
      if (src[i] === ">" || src.startsWith("/>", i)) break;
      if (!gap) fail("a space is missing between attributes");
      const n = name();
      space();
      if (src[i++] !== "=") fail(`"=" is missing after ${n}`);
      space();
      const q = src[i++];
      if (q !== '"' && q !== "'") fail(`${n} has no quotes`);
      const end = src.indexOf(q, i);
      if (end < 0) fail(`${n} does not end`);
      const v = src.slice(i, end);
      if (v.includes("<")) fail(`"<" inside ${n}`);
      i = end + 1;
      if (raw.some(([x]) => x === n)) fail(`${n} is there twice`);
      raw.push([n, expand(v.replace(/[\t\n]/g, " "))]);
    }
    for (const [n, v] of raw) if (n === "xmlns") ns[""] = v; else if (n.startsWith("xmlns:")) ns[n.slice(6)] = v; else attrs[n] = v;
    const [prefix, local] = tag.includes(":") ? tag.split(":") : ["", tag];
    if (prefix && ns[prefix] === undefined && prefix !== "xml") fail(`the prefix ${prefix} is not declared`);
    const e = { name: local, ns: ns[prefix] ?? "", attrs, scope: ns, children: [], text: "", line };
    if (src.startsWith("/>", i)) {
      i += 2;
      return e;
    }
    i++;
    for (;;) {
      if (i >= src.length) fail(`<${tag}> does not end`);
      if (src.startsWith("</", i)) {
        i += 2;
        if (name() !== tag) fail(`<${tag}> ends with another name`);
        space();
        if (src[i++] !== ">") fail(`</${tag}> does not end`);
        return e;
      }
      if (src.startsWith("<!--", i)) skip("-->");
      else if (src.startsWith("<![CDATA[", i)) {
        const from = i + 9;
        skip("]]>");
        e.children.push(src.slice(from, i - 3));
        e.text += src.slice(from, i - 3);
      } else if (src.startsWith("<?", i)) skip("?>");
      else if (src[i] === "<") e.children.push(element(ns, depth + 1));
      else {
        const end = src.indexOf("<", i);
        const s = expand(src.slice(i, end < 0 ? src.length : end));
        i = end < 0 ? src.length : end;
        e.children.push(s);
        e.text += s;
      }
    }
  };
  outside();
  if (src[i] !== "<") fail("there is no element");
  const root = element({}, 0);
  outside();
  if (i < src.length) fail("text after the last element");
  return root;
}
export const kids = (e, name) => e.children.filter((c) => typeof c === "object" && (name === undefined || c.name === name));
export const kid = (e, name) => kids(e, name)[0];
