// Turns requests into what the Cedar engine reads, with the generated adapter. Jobs as in js.mjs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
let n = 0;

for (const line of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  const j = JSON.parse(line);
  let toCedar;
  try {
    const own = join(dirname(j.artifact), "cedar.adapter.mjs");
    ({ toCedar } = await import(`${pathToFileURL(resolve(existsSync(own) ? own : join(j.fallback, "cedar.adapter.mjs"))).href}?v=${n++}`));
    if (typeof toCedar !== "function") throw new Error("the adapter has no toCedar");
  } catch (e) {
    toCedar = () => {
      throw e;
    };
  }
  const out = readFileSync(j.cases, "utf8").split("\n").filter(Boolean).map((c) => {
    try {
      return JSON.stringify(toCedar(JSON.parse(c)));
    } catch (e) {
      return JSON.stringify({ adapterError: String(e) });
    }
  });
  writeFileSync(j.out, `${out.join("\n")}\n`);
}
