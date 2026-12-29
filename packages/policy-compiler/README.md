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
- Go, to build the OPA runner and the Rego reader on first use.
- For `prove` and `analyze`: `pip install -r src/prove/requirements.txt` (Z3 and cvc5, versions pinned). Without them `check` still runs, on requests alone.
- Rust, to build the native Cedar runner on first use. The first build takes some minutes. Without Rust, the official WebAssembly build of Cedar is used, which is much slower on large rule sets.

Built runners are kept in `.cache/`, under a name that carries a digest of their source.

## What a check shows

A check asks the engine a set of requests aimed at each rule: its boundaries, missing values, wrong types, and pairs of rules that meet. Agreement on those requests is strong evidence, not a proof for every possible request.

When the text differs from what the compiler writes and every request agrees, `check` also compares each rule for all possible values with a solver. A difference counts only when the real engine shows it. `polc prove` does this for any artifact and lists what it proved, what it could not, and what it takes for granted.

Cedar cannot add up amounts or work out the day of the week, so `cedar.adapter.mjs` does both before Cedar is asked. That file is part of the Cedar artifact and must be deployed with it.

## Known limits

- SQLite allows 2,000 columns. Past 1,900 attributes and derived values, the SQL output works the rest out where they are used, which is slower.
- Very deep or wide conditions are cut into parts so that each engine can load them. `prove` may report such a rule as not proved.

## Tests

```bash
npm test
```

The tests use made-up rule sets and exist to find bugs. They are not a measure of how good the compiler is; that comes from tests held by people or agents who have not seen it. Every run of those tests, good or bad, is listed in [SCORES.md](SCORES.md).
