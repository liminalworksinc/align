// What a test, build, lint or type-check command covers, read from its words: whether it checks anything at all, which
// kind of check it is, how much of the project it looks at, and whether its output says that no test ran.
// commands.ts leaves out the commands that check nothing; status.ts decides a checkout's state with the rest.
// Pure and without imports: it takes the words of one command, wrappers and runners already removed (commandWords).

/** What a check looks at, the most telling first. `check` is a project's own script (`npm run check`, `make check`). */
export type CheckKind = "tests" | "check" | "types" | "build" | "lint" | "format" | "checksum";
export const CHECK_KINDS: readonly CheckKind[] = ["tests", "check", "types", "build", "lint", "format", "checksum"];
/** Kinds that say nothing about whether changed code works: shown as what they are, never as the checks having passed. */
export const STYLE_ONLY: ReadonlySet<CheckKind> = new Set(["lint", "format", "checksum"]);

/** Options that make any checker describe itself, or list what it would do, and check nothing. */
const DESCRIBES = new Set([
  "--version", "--help", "-h", "--dry-run", "--dryrun", "--dry", "--just-print", "--recon", "--collect-only", "--co", "--setup-plan", "--setup-only", "--fixtures",
  "--fixtures-per-test", "--markers", "--list", "--listTests", "--list-tests", "--listFilesOnly", "--list-files", "--list-suites", "--list-groups", "--listenvs", "--listenvs-all",
  "--show-only", "--showConfig", "--show-config", "--show-settings", "--print-config", "--env-info", "--init", "--clearCache", "--clear-cache", "--cache-show", "--print-labels",
]);
/** The same for options that mean something else in another program. */
const DESCRIBES_IN: Record<string, RegExp> = {
  tsc: /^(-v|--clean)$/, eslint: /^-v$/, jest: /^-v$/, vitest: /^-v$/, prettier: /^(-v|--support-info|--find-config-path|--file-info)$/, rspec: /^-v$/, cypress: /^-v$/,
  pytest: /^-V$/, "py.test": /^-V$/, mypy: /^-V$/, ruff: /^-V$/, biome: /^-V$/, mocha: /^-V$/, playwright: /^-V$/,
  make: /^(-n|-q|--question|-p|--print-data-base)$/, ctest: /^-N$/, gradle: /^-m$/, gradlew: /^-m$/, go: /^(-list(=.*)?|-n)$/, dotnet: /^-t$/, swift: /^-l$/, tox: /^-[la]$/, nox: /^-l$/, bats: /^(-c|--count)$/,
  xcodebuild: /^-(list|version|showsdks|showBuildSettings|showdestinations|showTestPlans|help|usage|dry-run|n)$/,
};
/** First words after the program that do the same. */
const DESCRIBING_COMMANDS: Record<string, RegExp> = {
  ruff: /^(rule|config|linter|version|clean|server|help|analyze)$/, biome: /^(init|migrate|version|rage|start|stop|explain|lsp-proxy|search|help|upgrade|clean)$/,
  "golangci-lint": /^(help|version|linters|formatters|config|cache|completion|migrate|custom)$/, vitest: /^(init|list)$/, tox: /^(list|config|devenv|depends|quickstart)$/, swift: /^test list$/,
};

/** `pytest --version`, `jest --listTests`, `make test -n`, `ruff format .` (which rewrites files): the command ran and checked nothing. */
export function checksNothing(words: readonly string[]): boolean {
  const [program, ...rest] = words;
  const own = DESCRIBES_IN[program];
  // An option's value (`eslint --print-config a.ts`) may be joined with "=".
  if (rest.some((w) => DESCRIBES.has(w) || (w.startsWith("--") && DESCRIBES.has(w.slice(0, w.indexOf("="))) && !/=(false|0|no)$/.test(w)) || own?.test(w))) return true;
  const commands = DESCRIBING_COMMANDS[program];
  const plain = rest.filter((w) => !w.startsWith("-"));
  if (commands && (commands.test(plain[0] ?? "") || commands.test(plain.slice(0, 2).join(" ")))) return true;
  return program === "ruff" && plain[0] === "format" ? !rest.some((w) => w === "--check" || w === "--diff") : program === "biome" && plain[0] === "format" && rest.some((w) => w === "--write" || w === "--fix");
}

const KIND_AT: readonly [CheckKind, RegExp][] = [
  ["checksum", /^(shasum|sha\d+sum|md5sum|b2sum)\b/],
  ["format", /^(prettier|black)\b|^(ruff|biome) format\b/],
  ["lint", /^(eslint|biome|ruff|flake8|pylint|golangci-lint|shellcheck|clippy)\b|^(npm|pnpm|yarn|bun) (run )?lint\b|^cargo clippy\b|^go vet\b|^make lint\b/],
  ["types", /^(tsc|mypy|pyright)\b|^(npm|pnpm|yarn|bun) (run )?(typecheck|type-check|tsc)\b|^(cargo|deno) check\b/],
  ["build", /^(npm|pnpm|yarn|bun) (run )?build\b|^(cargo|go|swift|dotnet|zig) build\b|^cargo test (.* )?--no-run\b|^go test (.* )?-c\b|^xcodebuild\b(?!.* test\b)|^(gradle|gradlew|mvn) (?!.*\b(test|check|verify)\b)|^make( (all|build))?$/],
  ["check", /^(npm|pnpm|yarn|bun) (run )?(check|verify)\b|^(gradle|gradlew|mvn|mix|go|zig|make) (\S+ )*(check|verify)\b/],
];

/** The kind of one command already known to be a check. */
export function kindOf(words: readonly string[]): CheckKind {
  const text = words.join(" ");
  return KIND_AT.find(([, re]) => re.test(text))?.[0] ?? "tests";
}

/** The kind's words for a person, next to the command's name. */
export const KIND_WORDS: Record<CheckKind, string> = { tests: "tests", check: "check", types: "type check", build: "build", lint: "linter only", format: "formatting only", checksum: "checksums only" };

// ---- how much a run covers ------------------------------------------------------------------------------------------

/** What one check command looks at. Two of them compare only when program, tool and unknown options are the same. */
export interface CheckScope {
  /** The thing that runs: "js tests", "pytest", "script build", "tsc", "cargo test". */
  program: string;
  /** Among "js tests", the runner called directly; null for the project's own `npm test`, which decides what it runs. */
  tool: string | null;
  /** Files and folders named; empty means all of them. */
  paths: string[];
  /** Options that leave part of it out (`-t login`, `--project api`, `dir=packages/a`). */
  filters: string[];
  /** Options Align does not know. */
  other: string[];
}

const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const JS_RUNNERS = new Set(["jest", "vitest", "mocha", "ava"]);
/** Programs whose first plain word says what they do. */
const WITH_COMMAND = new Set(["cargo", "go", "deno", "dotnet", "mix", "swift", "gradle", "gradlew", "mvn", "zig", "make", "playwright", "cypress", "ruff", "biome", "golangci-lint"]);
const SHELLS = new Set(["sh", "bash", "zsh"]);

/** What an option does to a run. `...Value` takes a value; an option in no list may change anything. */
interface Options {
  /** It looks different or takes longer, and checks the same. */
  same?: RegExp;
  sameValue?: RegExp;
  /** It leaves some of the checks out. */
  part?: RegExp;
  partValue?: RegExp;
}
/** Options that mean one thing in every program that has them. */
const COMMON: Options = {
  same: /^(-[qv]+|--(silent|verbose|quiet|colors?|no-color|ci|run|coverage|cov|no-coverage|no-cov|bail|exitfirst|forceExit|detectOpenHandles|runInBand|watch|watchAll|no-watch|passWithNoTests|pass-with-no-tests|if-present|noEmit|pretty|no-pretty|noStackTrace|parallel|output-on-failure|cache|no-cache|nocapture|show-output|locked|offline|ff|failed-first|incremental|fix))$/,
  sameValue: /^(-j|--(reporters?|maxWorkers|max-workers|minWorkers|jobs|workers|timeout|testTimeout|test-timeout|hookTimeout|tb|durations|retries|retry|outputFile|output-file|format|log-level|loglevel|pool|maxConcurrency|test-concurrency|test-reporter|test-reporter-destination|cov-report|junitxml|junit-xml|cache-location|cache-dir))$/,
  part: /^--(only|onlyChanged|changed|onlyFailures|related|findRelatedTests|lf|last-failed|sw|stepwise|lib|bins|doc)$/,
  partValue: /^--(testNamePattern|testPathPatterns?|test-name-pattern|f?grep|project|package|filter|changedSince|deselect|ignore|ignore-glob|exclude|testPathIgnorePatterns|shard|tags|spec|workspace|bin|test|skip|dir|root|rootDir|selectProjects|select)$/,
};
const GRADLE: Options = { same: /^(-[is]|--(info|stacktrace|no-daemon|continue))$/, partValue: /^(-x|--tests)$/ };
/** And those of one program, which another uses for something else (`pytest -ra`, `go test -run A`). */
const OWN: Record<string, Options> = {
  pytest: { same: /^-([qsvxl]+|r[a-zA-Z]+)$/, sameValue: /^-[np]$/, partValue: /^-[km]$/ },
  js: { same: /^-[is]$/, part: /^-o$/, partValue: /^-[tgwF]$/ },
  jest: { sameValue: /^-w$/ },
  playwright: { same: /^--headed$/, partValue: /^-g$/ },
  go: { same: /^-(cover|failfast|json)$/, sameValue: /^-(count|timeout|parallel|p|coverprofile|coverpkg|covermode)$/, part: /^-short$/, partValue: /^-(run|skip)$/ },
  cargo: { same: /^--(workspace|all|no-fail-fast)$/, partValue: /^-p$/ },
  mvn: { same: /^-([Beo]|ntp)$/, partValue: /^-(Dtest|pl)$/ },
  gradle: GRADLE, gradlew: GRADLE,
  dotnet: { same: /^--(no-build|no-restore|nologo)$/ },
  make: { same: /^-[sk]$/ },
};
/** Options without a value that make it another check (`go test -race`), so the word after them is not theirs. */
const APART = /^(-race|--release|--all-features|--all-targets|--check|-[DP]\w.*)$/;

const isScript = (w: string): boolean => /\.(py|sh)$/.test(w);
const fileName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const tidy = (p: string): string => p.replace(/^\.\/(?=.)/, "").replace(/(?<=[^/])\/$/, "");

const ABSOLUTE = /^([A-Za-z]:)?[\\/]/;

/**
 * What the command covers. `at` is where it ran: `host` for a command over ssh, `dir` for a folder below the
 * repository, or an absolute one outside it, whose checks are another project's.
 */
export function scopeOf(words: readonly string[], at: { host?: string | null; dir?: string | null } = {}): CheckScope {
  let [program = "", ...rest] = words;
  let tool: string | null = null;
  if (SHELLS.has(program)) {
    [program = "", ...rest] = rest.slice(Math.max(0, rest.findIndex((w) => !w.startsWith("-"))));
    program = fileName(program);
  }
  if (PACKAGE_RUNNERS.has(program)) {
    const [name = "", ...args] = rest[0] === "run" ? rest.slice(1) : rest;
    const script = name === "t" ? "test" : name;
    // `npm run test:unit` is one part of what `npm test` may run.
    program = /^test\b/.test(script) ? "js tests" : `script ${script}`;
    tool = program === "js tests" && script !== "test" ? script : null;
    rest = args;
  } else if (JS_RUNNERS.has(program) || (program === "node" && rest.some((w) => w === "--test"))) {
    tool = program;
    program = "js tests";
    rest = rest.filter((w, i) => w !== "--test" && !(i === 0 && w === "run"));
  } else if (/^python[\d.]*$/.test(program) && rest.some(isScript)) {
    const i = rest.findIndex(isScript);
    const file = rest[i];
    const isTest = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(file);
    program = isTest ? "pytest" : file;
    rest = rest.slice(isTest ? i : i + 1);
  } else if (program === "py.test") program = "pytest";
  else if (program === "unittest" && rest[0] === "discover") rest = rest.slice(1);
  const away = at.host ?? (at.dir && ABSOLUTE.test(at.dir) ? at.dir : null);
  const scope: CheckScope = { program: "", tool, paths: [], filters: at.dir && at.dir !== away ? [`dir=${tidy(at.dir)}`] : [], other: [] };
  const lists = [OWN[tool ?? ""], OWN[program.split(" ")[0]], COMMON];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "--") continue;
    if (!w.startsWith("-")) {
      (/^\w+=/.test(w) ? scope.other : scope.paths).push(tidy(w));
      continue;
    }
    const [, flag, joined] = /^(-[a-zA-Z](?=\d)|[^=]+)=?(.*)$/s.exec(w)!;
    const value = (): string => tidy(joined || (rest[i + 1] !== undefined && !rest[i + 1].startsWith("-") ? rest[++i] : ""));
    const known = lists.find((l) => l && Object.values(l).some((re: RegExp) => re.test(flag)));
    if (known?.same?.test(flag)) continue;
    if (known?.sameValue?.test(flag)) value();
    // Another tsconfig is another check, not a part of the first; the usual one named is the same.
    else if (program === "tsc" && /^(-p|--project)$/.test(flag)) {
      const config = value();
      if (config !== "." && config !== "tsconfig.json") scope.other.push(`-p ${config}`);
    } else if (known?.part?.test(flag)) scope.filters.push(flag);
    else if (known?.partValue?.test(flag)) scope.filters.push(`${flag}=${value()}`);
    // The word after an unknown option may be its value: kept together, so it is never taken for a file.
    else scope.other.push(joined || APART.test(w) ? w : `${w} ${value()}`.trim());
  }
  if (WITH_COMMAND.has(program) && scope.paths.length) {
    if (/^(mvn|gradlew?)$/.test(program) && scope.paths[0] === "clean") scope.paths.shift();
    program = `${program} ${scope.paths.shift() ?? ""}`.trim();
  }
  scope.program = away ? `${away}: ${program}` : program;
  // A bare `go test` is this folder; `./...` is everything below it. Elsewhere `.` is everything.
  if (/^go (test|vet|build)$/.test(program)) scope.paths = scope.paths.includes("...") || scope.paths.includes("./...") ? [] : scope.paths.length ? scope.paths : ["."];
  else if (scope.paths.some((p) => p === "." || p === "./")) scope.paths = [];
  // A bare `cargo test` is the folder's own package, or those its workspace lists as the usual ones.
  if (program.startsWith("cargo ") && !rest.some((w) => /^(--workspace|--all|-p|--package(=.*)?)$/.test(w))) scope.filters.push("usual packages");
  return scope;
}

const inside = (x: string, y: string): boolean => {
  const top = y.replace(/\/\.\.\.$/, "");
  return x === y || x === top || x.startsWith(`${top}/`) || x.startsWith(`${top}::`);
};
const sameWords = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/**
 * Whether a pass of `pass` answers an earlier failure of `failed`: the same command, or one that covers at least as
 * much. False when Align cannot tell, so a narrower or another check never hides a failure.
 */
export function covers(pass: CheckScope, failed: CheckScope): boolean {
  if (pass.program !== failed.program) return false;
  if (pass.tool !== failed.tool && (pass.tool !== null || pass.paths.length || pass.other.length)) return false;
  if (pass.tool === failed.tool && !sameWords(pass.other, failed.other)) return false;
  const kept = (f: string): boolean => failed.filters.some((g) => f === g || (f.startsWith("dir=") && g.startsWith("dir=") && inside(g.slice(4), f.slice(4))));
  if (!pass.filters.every(kept)) return false;
  return !pass.paths.length || (failed.paths.length > 0 && failed.paths.every((x) => pass.paths.some((y) => inside(x, y))));
}

// ---- a run that ran no tests ----------------------------------------------------------------------------------------

const either = (...parts: RegExp[]): RegExp => new RegExp(parts.map((r) => r.source).join("|"), "im");

/** What test runners print when no test ran, or when all of them were skipped. */
const NO_TESTS = either(
  /\bno tests? (files? |cases? |methods? )?((was|were) )?(found|ran|run|to run|executed|collected|matched|matches|specified|is available)\b/,
  /\[no test files\]|\bcollected 0 items\b|\b(ran|executed|running) 0 tests\b|\bTests run: 0\b|^(ℹ|#) tests 0$|\b0 (pass|passed|passing|examples)\b|\b0 total$/,
  /\bTests are skipped\b|:(test|\w+Test) NO-SOURCE\b|\bCouldn.t find any files to test\b|^[^\w\n]*(tests?:? +)?[1-9]\d* skipped\b/,
);
/** What they print when some did. A run over several packages prints both. */
const SOME_TESTS = either(
  /(^|[^\w.-])[1-9]\d*( tests?| examples?| specs?| suites?)?( have)? (pass|x?passed|passing|fail|x?failed|failing|failures?)\b/,
  /\b(ran|executed|running|test run with) [1-9]\d* tests?\b|\bTests run: [1-9]|\b(passed|failed): +[1-9]|^(ℹ|#) (pass|fail) [1-9]|\b[1-9]\d* examples?\b/,
  /^ok\s+\S+\s+(\(cached\)|[\d.]+s)(?!.*\[no tests to run\])|^(--- )?FAIL\b(?!:? +0\b)|^> Task \S*:(test|\w+Test)( UP-TO-DATE| FROM-CACHE| FAILED)?$/,
);
/** "12 tests, 0 failures, 3 skipped" (bats, ExUnit): all of them, and the ones that did not run. */
const COUNTED = /\b(\d+) tests?, \d+ failures?((?:, \d+ \w+)*)/gi;

/** Whether a test run's output says that it ran no test (none found, none selected, all skipped). */
export function noTestsRan(output: string | null | undefined): boolean {
  if (!output) return false;
  const counts = [...output.matchAll(COUNTED)];
  const ran = counts.reduce((n, [, all, rest]) => n + Number(all) - [...rest.matchAll(/(\d+) (?:skipped|excluded)/gi)].reduce((m, x) => m + Number(x[1]), 0), 0);
  return ran <= 0 && (counts.length > 0 || NO_TESTS.test(output)) && !SOME_TESTS.test(output);
}
export const RAN_NO_TESTS = "ran no tests";

/** The words above, counts of nothing, and what a package runner adds when its script ended with an error. */
const ONLY_NO_TESTS = new RegExp(`(\\berror: *)?(${NO_TESTS.source})|\\b0 (errors?|failures?|failed)\\b|((npm )?error )?\\b(Test failed\\. +See above|Command failed with exit code)`, "gim");
const WENT_WRONG = /\b(errors?|exception|traceback|panic\w*|interrupted|fail\w*)\b/i;

/**
 * Whether a stored run that did not pass ran no test, and nothing else went wrong: a broken import or a failing package
 * is a failure. `tail` is the end of its output, so other packages' lines can be missing from it. A run that is stored
 * as passed was judged with all of its output (commands.ts judgeCheck).
 */
export function ranNoTests(r: { status: string; error_summary: string | null; verify_tail: string | null }): boolean {
  if (r.status === "ok") return false;
  return r.error_summary === RAN_NO_TESTS || (noTestsRan(r.verify_tail) && !WENT_WRONG.test(r.verify_tail!.replace(ONLY_NO_TESTS, "")));
}
