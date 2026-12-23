// The commands behind `make <target>` and `npm run <script>`, taken from the text of a Makefile or package.json. Nothing
// is run. A value the file does not hold becomes `unknown`.

const MAX_LINES = 2000;
const MAX_TEXT = 200_000;

export interface Recipe { target: string; line: string }

/** The recipe lines `make goals...` runs, in order, with its variables filled in. `given` holds NAME=value arguments. */
export function makeRecipes(text: string, goals: readonly string[], given: ReadonlyMap<string, string>, unknown: string, include: (name: string) => string | null): Recipe[] {
  const vars = new Map<string, string>();
  const rules = new Map<string, { needs: string[]; lines: string[] }>();
  let first: string | null = null;
  let size = 0;

  const read = (body: string, depth: number) => {
    let now: { needs: string[]; lines: string[] }[] = [];
    let going = false; // the last recipe line ended in a backslash
    let held = "";
    for (const raw of body.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (now.length && (line[0] === "\t" || going)) {
        const own = line.replace(/^\t/, "");
        for (const r of now) {
          if (going) r.lines[r.lines.length - 1] += "\n" + own;
          else r.lines.push(own);
        }
        going = /(?:^|[^\\])(?:\\\\)*\\$/.test(own.slice(-50));
        continue;
      }
      if (line.endsWith("\\")) {
        held += line.slice(0, -1) + " ";
        continue;
      }
      const whole = (held + line).trim();
      held = "";
      if (!whole || whole[0] === "#") continue;
      const set = /^(?:(?:export|override)\s+)*([\w.-]+)\s*(\?|::?:?|\+|!)?=\s*(.*)$/.exec(whole);
      if (set) {
        now = [];
        const [, name, how, value] = set;
        if (how === "+" && vars.has(name)) vars.set(name, `${vars.get(name)} ${value}`);
        else if (how !== "?" || !vars.has(name)) vars.set(name, value);
        continue;
      }
      const more = /^[-s]?include\s+(.+)$/.exec(whole);
      if (more) {
        if (depth < 3) for (const name of expand(more[1], "", 0).split(/\s+/).slice(0, 10)) {
          const other = include(name);
          if (other !== null) read(other, depth + 1);
        }
        continue;
      }
      const rule = /^([^:=]+)::?(?![:=])([^;]*)(?:;(.*))?$/.exec(whole);
      if (!rule) continue;
      const needs = rule[2].includes("=") ? [] : expand(rule[2], "", 0).split(/[\s|]+/).filter(Boolean);
      now = expand(rule[1], "", 0).split(/\s+/).filter(Boolean).slice(0, 100).map((target) => {
        if (first === null && !/^[.]|%/.test(target)) first = target;
        const r = rules.get(target) ?? { needs: [], lines: [] };
        r.needs.push(...needs);
        if (rule[3]) r.lines.push(rule[3].trim());
        rules.set(target, r);
        return r;
      });
    }
  };
  const expand = (s: string, target: string, depth: number, stem = ""): string => {
    if (!s.includes("$")) return s;
    const done = s.replace(/\$(?:([$@<^?*])|[({]([\w.-]+)[)}]|\(shell\s+([^()]*)\)|[({][^(){}]*[)}]|([A-Za-z]))/g, (all, sign: string, name: string, shell: string, letter: string) => {
      if (sign) return sign === "$" ? "$" : sign === "@" ? target : sign === "*" && stem ? stem : unknown;
      if (shell !== undefined) return `$(${shell})`;
      const key = name ?? letter;
      if (key === "MAKE") return "make";
      if (key === "CURDIR") return "$PWD";
      const value = key === undefined ? undefined : (given.get(key) ?? vars.get(key));
      if (value === undefined || depth > 8) return unknown;
      size += value.length;
      return size > MAX_TEXT ? unknown : expand(value, target, depth + 1, stem);
    });
    return done;
  };
  read(text, 0);

  const out: Recipe[] = [];
  const seen = new Set<string>();
  const todo = [...(goals.length ? goals : [vars.get(".DEFAULT_GOAL") ?? first ?? ""])].reverse();
  // What a target needs is made before it. The order matters little here, so a plain list will do.
  while (todo.length && out.length < MAX_LINES) {
    const target = todo.pop()!;
    if (!target || seen.has(target)) continue;
    seen.add(target);
    let rule = rules.get(target);
    let stem = "";
    if (!rule) for (const [pattern, r] of rules) {
      const at = pattern.indexOf("%");
      if (at < 0 || !target.startsWith(pattern.slice(0, at)) || !target.endsWith(pattern.slice(at + 1)) || target.length < pattern.length) continue;
      rule = r;
      stem = target.slice(at, target.length - (pattern.length - at - 1));
      break;
    }
    if (!rule) continue;
    for (const line of rule.lines) out.push({ target, line: expand(line, target, 0, stem).replace(/^[\s@+-]+/, "") });
    for (const need of rule.needs) todo.push(stem ? need.replace("%", stem) : need);
  }
  return out.slice(0, MAX_LINES);
}

/** The scripts of a package.json, by name. */
export function packageScripts(text: string): Map<string, string> {
  try {
    const { scripts } = JSON.parse(text) as { scripts?: Record<string, unknown> };
    return new Map(Object.entries(scripts ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return new Map();
  }
}

const NPM_OWN: Record<string, string[]> = {
  test: ["test"], t: ["test"], tst: ["test"], start: ["start"], stop: ["stop"], restart: ["restart"],
  install: ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"],
  publish: ["prepublishOnly", "prepack", "prepare", "postpack", "publish", "postpublish"],
  pack: ["prepack", "prepare", "postpack"],
  version: ["preversion", "version", "postversion"],
};
NPM_OWN.i = NPM_OWN.ci = NPM_OWN.install;

/** The names of the scripts a package manager runs for `sub operands...`, in order. Null when it runs none. */
export function scriptsRunBy(manager: string, sub: string, operands: readonly string[], scripts: ReadonlyMap<string, string>): { names: string[]; rest: number } | null {
  const around = (name: string) => [`pre${name}`, name, `post${name}`];
  if (/^(?:run|run-script|rum|urn)$/.test(sub)) return operands[0] ? { names: around(operands[0]), rest: 1 } : null;
  const own = Object.hasOwn(NPM_OWN, sub) ? NPM_OWN[sub] : null;
  if (own?.length === 1) return { names: around(own[0]), rest: 0 };
  // `npm install left-pad` adds a package and runs none of the project's own scripts.
  if (own) return own === NPM_OWN.install && operands.length ? null : { names: own, rest: operands.length };
  return manager !== "npm" && scripts.has(sub) ? { names: around(sub), rest: 0 } : null;
}
