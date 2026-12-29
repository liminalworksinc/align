// Runs JavaScript artifacts. Jobs come as JSON lines on standard input: {artifact, cases, out}.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
let n = 0;
for (const line of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  const j = JSON.parse(line);
  let mod;
  try {
    mod = await import(`${pathToFileURL(resolve(j.artifact)).href}?v=${n++}`);
    if (typeof mod.evaluate !== "function" || typeof mod.fired !== "function") throw new Error("evaluate or fired is missing");
  } catch (e) {
    writeFileSync(j.out, `${JSON.stringify({ loadError: String(e) })}\n`);
    continue;
  }
  const out = readFileSync(j.cases, "utf8").split("\n").filter(Boolean).map((c) => {
    const q = JSON.parse(c);
    try {
      return JSON.stringify({ result: mod.evaluate(q), fired: mod.fired(q) });
    } catch (e) {
      return JSON.stringify({ error: String(e) });
    }
  });
  writeFileSync(j.out, `${out.join("\n")}\n`);
}
