# Policy compiler

Turns one approved rule set into Cedar, OPA (Rego), SQL (SQLite), Python and JavaScript, and checks each output by asking its real engine. The rules, their meaning and the commands are defined in [SPEC.md](SPEC.md).

```bash
npm ci
```

```bash
node bin/polc.mjs compile test/depot.json --out out
```

```bash
node bin/polc.mjs check --rules test/depot.json --engine sql --artifact out/policy.sql
```

`check` exits 0 when the artifact gives the approved answers and 2 when it does not, and names the rules that changed.

## What it needs

- Node 22 or later, and Python 3 with SQLite 3.45 or later.
- Go, to build the OPA runner on first use.
- Rust, to build the native Cedar runner on first use. The first build takes some minutes. Without Rust, the official WebAssembly build of Cedar is used, which is much slower on large rule sets.

Built runners are kept in `.cache/`, under a name that carries a digest of their source.

## What a check shows

A check asks the engine a set of requests aimed at each rule: its boundaries, missing values, wrong types, and pairs of rules that meet. Agreement on those requests is strong evidence, not a proof for every possible request.

Cedar cannot add up amounts or work out the day of the week, so `cedar.adapter.mjs` does both before Cedar is asked. That file is part of the Cedar artifact and must be deployed with it.

## Tests

```bash
npm test
```

The tests use made-up rule sets and exist to find bugs. They are not a measure of how good the compiler is; that comes from tests held by people or agents who have not seen it.
