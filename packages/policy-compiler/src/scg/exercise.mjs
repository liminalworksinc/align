// The handbook's own exercise, against the handbook's own answer key. The only outside answers this part is held to.
import { readFileSync } from "node:fs";
import { loadGuides } from "./guide.mjs";
import { NONE, banner, declassifyOn, join, portion } from "./marking.mjs";

const read = (f) => JSON.parse(readFileSync(new URL(`guides/${f}`, import.meta.url), "utf8"));
const tidy = (s) => s.replace(/[()]/g, "").replaceAll("//", "/");

export async function exercise() {
  const x = read("three-little-pigs-exercise.json");
  const guides = await loadGuides(read(x.guide));
  let whole = NONE;
  const portions = x.portions.map((p) => {
    const found = p.elements.map((element) => guides.mark({ subject: x.subject, element }));
    if (found.some((f) => f.problems.length)) throw new Error(`cannot mark: ${p.text}`);
    const rows = [...new Set(found.flatMap((f) => f.rows))];
    const m = guides.sum(rows, x.date);
    whole = join(whole, m);
    return { text: p.text, ours: portion(m), key: p.key, agrees: tidy(portion(m)) === tidy(p.key), because: rows.filter((r) => guides.rows.get(r).limits.level === m.level) };
  });
  const document = { banner: banner(whole), declassifyOn: declassifyOn(whole) };
  return { source: "public training guide", portions, agree: portions.filter((p) => p.agrees).length, of: portions.length, document, documentAgrees: { banner: document.banner === x.key.banner, declassifyOn: document.declassifyOn === x.key.declassifyOn } };
}
