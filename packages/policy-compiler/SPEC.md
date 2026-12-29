# Policy compiler specification

Version 1. This text is the only thing the compiler, the independent oracle and the independent defect set share. Where code and this text disagree, this text wins. Where this text is silent, that is a defect in this text: report it.

A **rule set** is one approved JSON document. A **request** is one JSON document. A rule set maps every request to exactly one **result**.

## 1. Result

```json
{ "decision": "permit", "status": "ok", "reasons": ["R-12"] }
```

- `status` is `malformed` when the request breaks section 4, else `ok`.
- A malformed request gives `{"decision":"deny","status":"malformed","reasons":[]}`.
- Otherwise let P be the permit rules that fire and F the forbid rules that fire.
  - F not empty: `deny`, reasons = the ids in F.
  - F empty, P not empty: `permit`, reasons = the ids in P.
  - Both empty: `deny`, reasons = `[]`.
- `reasons` is sorted by code point, with no duplicates.

## 2. Rule set

```json
{
  "format": "align-policy/1",
  "name": "depot-release",
  "version": 7,
  "schema": {
    "actions": ["read", "release"],
    "resourceTypes": ["Document", "WorkOrder"],
    "attributes": {
      "principal.id": "string", "principal.clearance": "int", "principal.roles": "set",
      "resource.sealed": "bool", "context.now": "timestamp", "context.amount": "int"
    },
    "history": { "account": "string", "amount": "int" }
  },
  "derived": [
    { "name": "derived.spent_day", "kind": "sum", "field": "amount", "seconds": 86400,
      "match": [ { "field": "account", "attr": "principal.id" } ] }
  ],
  "machines": [],
  "rules": [
    { "id": "R-1", "effect": "permit", "actions": ["read"], "resourceTypes": ["Document"],
      "when": { "op": "ge", "left": {"attr": "principal.clearance"}, "right": {"lit": 3} },
      "source": { "form": "english", "ref": "policy.txt:4" } }
  ]
}
```

- Attribute names are `principal.K`, `resource.K` or `context.K`, where K matches `[A-Za-z_][A-Za-z0-9_]*`.
- Types: `string`, `int`, `bool`, `set` (a set of strings), `timestamp` (whole seconds since 1970-01-01T00:00:00Z).
- `context.now`, if declared, is a `timestamp`. Declared `history`, any derived attribute, and any time window require `context.now` to be declared.
- `history`, `derived` and `machines` are optional. `history` fields have type `string`, `int` or `bool`; the field `at` (a `timestamp`) always exists and is not listed.
- Rule ids match `[A-Za-z][A-Za-z0-9_.:-]{0,63}` and are unique.
- `effect` is `permit` or `forbid`.
- `actions` and `resourceTypes` are non-empty lists of declared names, or the string `"*"` for all declared names.
- `when` is an expression (section 5). It is optional; the default is `{"op":"true"}`.
- `window` is optional (section 6). `source` is optional and has no effect on results.
- `name`, if given, is a string and `version`, if given, is an `int`. `rules` is required and may be empty.
- An action or resource type is any string that is valid under section 4, compared exactly. A name appears once in its list.
- Whole numbers in a rule set follow the `int` rules of section 4.
- An unknown field anywhere in the rule set is an error, and so is a repeated key. A misspelt `window` must not quietly widen a permit, and two readers of one approved file must not see two rule sets.
- `null` is never the same as leaving a field out: it is an error, except inside `source`, which is not read.
- `schema.actions` and `schema.resourceTypes` hold each name once. A repeat in a rule's own `actions` or `resourceTypes`, in `days`, in `lits` or in `match` is allowed and changes nothing.
- `history` may be `{}`; it then holds only `at`. `at` may not be listed. It may be used in `match`.
- Conditions nest at most 200 deep. There is no other limit in the language, but each engine has its own.
- A rule set that breaks this section, or uses an undeclared or wrongly typed name in an expression, is rejected by the compiler. It never compiles in part.

## 3. When a rule fires

Expressions have three values: **true**, **false**, **unknown**. Unknown means a value was missing.

A rule *covers* a request when the request's action and resource type are in its lists. The rule's condition is `when AND window` (just `when` with no window).

- A **permit** rule fires when it covers the request and its condition is **true**.
- A **forbid** rule fires when it covers the request and its condition is **true or unknown**.

So missing information can never open access and can never switch off a forbid.

## 4. Requests and malformed requests

```json
{ "action": "release", "resourceType": "WorkOrder",
  "principal": {"id": "u1", "clearance": 4}, "resource": {}, "context": {"now": 1798761600},
  "history": [ {"at": 1798761000, "account": "u1", "amount": 50} ] }
```

`principal`, `resource` and `context` may be absent, which means the same as `{}`. An absent attribute is *missing*. A request is malformed when any of these is true:

1. It is not an object, or has a top-level key other than the six above.
2. `action` or `resourceType` is absent, not a string, or not declared.
3. `principal`, `resource` or `context` is present and not an object, or holds a key that is not declared.
4. A present attribute has the wrong type. `null` is always the wrong type.
   - `string`: a JSON string with no U+0000, no U+FFFD and no unpaired surrogate. (Some engines turn broken text into U+FFFD without saying so, so U+FFFD counts as broken text.)
   - `int`: a JSON number whose value is a whole number from -9007199254740991 to 9007199254740991. `3.0` and `3e0` are the whole number 3. A boolean is not a number.
   - `bool`: `true` or `false`.
   - `set`: an array of strings that are each valid as `string`. Order and repeats do not matter.
   - `timestamp`: as `int`, from 0 to 253402300799.
5. `history` is present and the rule set declares no history, or it is not an array, or it has more than 1000 entries, or an entry is not an object with exactly the declared fields plus `at`, each of the right type.
6. A derived sum (section 7), after adding `plus` if it has one, is outside the `int` range. This holds whether or not a rule covering the request reads it.

Requests with repeated keys in one JSON object, and numbers for which rounding to a double changes whether they are whole or in range (such as `3.00000000000000000001`), are outside this specification. `3.1` is inside it: it is not whole, so it is malformed as an `int`.

## 5. Expressions

An **operand** is `{"attr": NAME}` or `{"lit": VALUE}`. A **set operand** is `{"attr": NAME}` of type `set`, or `{"lits": [STRING, ...]}` with at least one string. NAME may also be a derived attribute (type `int`). Literals obey the type rules of section 4.

| Form | Value |
| --- | --- |
| `{"op":"true"}`, `{"op":"false"}` | constant |
| `{"op":"and","args":[...]}`, `{"op":"or","args":[...]}` | at least one argument |
| `{"op":"not","arg":E}` | |
| `{"op":"has","attr":NAME}` | NAME may be derived. True if present, false if missing. Never unknown |
| `{"op":"eq"\|"ne","left":O,"right":O}` | both `string`, both `bool`, or both numeric (`int`, `timestamp`) |
| `{"op":"lt"\|"le"\|"gt"\|"ge","left":O,"right":O}` | both numeric |
| `{"op":"in","left":O,"right":S}` | left is a `string`: is it a member of S |
| `{"op":"subset","left":S,"right":S}` | is every member of left in right. The empty set is a subset of everything |
| `{"op":"overlaps","left":S,"right":S}` | do they share a member |
| `{"op":"startsWith"\|"endsWith"\|"contains","left":O,"right":{"lit":STRING}}` | left is a `string`, the literal is not empty. Plain text: no wildcards, case matters |

At least one side of `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `subset` and `overlaps`, and the left or right of `in`, names an attribute. Strings are compared by exact code points, with no normalisation or case folding.

**Missing values.** An operator other than `has` that names a missing attribute is **unknown**, whatever the other side is.

| | |
| --- | --- |
| `and` | false if any argument is false; else unknown if any is unknown; else true |
| `or` | true if any argument is true; else unknown if any is unknown; else false |
| `not` | true and false swap; unknown stays unknown |

## 6. Time windows

```json
{ "from": 1798761600, "until": 1801440000, "days": [1,2,3,4,5], "start": 480, "end": 1020, "offset": -300 }
```

Every field is optional, but the window has at least one of `from`, `until`, `days`, `start`. `start` and `end` come together, each from 0 to 1439. `offset` is minutes east of UTC, from -840 to 840, default 0. `days` is a non-empty list of 0 (Sunday) to 6 (Saturday), default all seven. No daylight saving is applied.

With `now = context.now`, and floor division and modulo (never negative):

- `local = now + offset * 60`, `minute = floor(local / 60) mod 1440`, `day = (floor(local / 86400) + 4) mod 7`.
- `from` and `until` are timestamps. If `until` is not after `from` the window never opens. `from`: `now >= from`. `until`: `now < until`.
- No `start`: `day` is in `days`.
- `start < end`: `day` in `days` and `start <= minute < end`.
- `start > end` (runs past midnight, and belongs to the day it starts on): (`day` in `days` and `minute >= start`) or (`(day + 6) mod 7` in `days` and `minute < end`).
- `start = end`: the same as no `start`.

The window is the `and` of these. If `context.now` is missing the window is unknown.

## 7. Derived attributes (transaction limits)

`derived` entries have a unique `name` of the form `derived.K`, a `kind` of `sum` or `count`, whole `seconds` from 1 to 315360000, and an optional `match` list. `sum` also has `field`, a declared `int` history field; `count` has neither `field` nor `plus`. Each `match` pairs a history field with an attribute of the same type (not `set`, not derived).

- If `history` is absent, `context.now` is missing, or any matched attribute is missing, the derived attribute is **missing**.
- Otherwise it covers the entries with `now - seconds < at <= now` whose matched fields all equal their attributes. `count` is how many; `sum` is the exact total of `field`. With none, both are 0.

A limit of 10,000 a day is a forbid rule over `derived.spent_day` plus the current amount. Because there is no arithmetic in expressions, a derived `sum` may set `"plus": NAME`, an `int` attribute (not derived) added to the total. If that attribute is missing, the derived attribute is missing.

## 8. State machines

```json
{ "id": "wo", "action": "transition", "resourceType": "WorkOrder", "state": "resource.state", "to": "context.to_state",
  "transitions": [ {"from": "draft", "to": "review"}, {"from": "review", "to": "released", "when": {"op":"ge","left":{"attr":"principal.level"},"right":{"lit":2}}} ] }
```

A machine means exactly one more forbid rule with id `machine:<id>`, covering that action and resource type, whose condition is `not (or over transitions of (state = from and to = to and when))`. `when` defaults to true. `state` and `to` name `string` attributes. There is at least one transition. A state machine never permits anything on its own. `action` and `resourceType` are one declared name each. Two machines may cover the same action. `source` is allowed. The id matches `[A-Za-z][A-Za-z0-9_-]{0,40}`.

## 9. Compiled artifacts

`polc compile RULES.json --out DIR` writes one deployable artifact per engine. Each carries every rule by id. On the command line the engines are called `cedar`, `rego` (OPA), `sql`, `python` and `js`.

| Engine | File | Contract |
| --- | --- | --- |
| Cedar | `policy.cedar`, `policy.cedarschema`, `cedar.adapter.mjs` | one policy per rule, `@id` = rule id. The adapter turns a request into Cedar entities and context, and denies malformed requests |
| OPA | `policy.rego` | package `align.policy`; `result` is the result, `fired_permit` and `fired_forbid` are sets of ids |
| SQL (SQLite 3.45 or later) | `policy.sql` | reads `requests(id TEXT PRIMARY KEY, body TEXT)`; creates and fills `decisions(id, decision, status, reasons)`, with `reasons` as JSON array text, and `fired(id, rule, effect)` |
| Python 3.10 or later | `policy.py` | `evaluate(request) -> dict`, `fired(request) -> dict` |
| JavaScript | `policy.mjs` | `evaluate(request)`, `fired(request)` |

`fired` lists every rule that fires, `{"permit":[...],"forbid":[...],"status":"ok"}`, including permits that a forbid overrides. For a malformed request it is `{"permit":[],"forbid":[],"status":"malformed"}`.

## 10. The check

`polc check --rules RULES.json --engine ENGINE --artifact FILE` decides whether an artifact, in its real engine, means the same as the approved rule set. It prints `{"verdict":"match"|"mismatch","rules":[ids]}` and exits 0 or 2.

- A **defect** is a change to an artifact that changes the result, or the fired rules, of at least one request. The check must say `mismatch`.
- A **harmless rewrite** changes the text and changes no request's result or fired rules. The check must say `match`. Comparing text or hashes is therefore not a valid check.
- `polc check-batch LIST.ndjson` takes lines of `{"id","rules","engine","artifact"}` (paths) and prints one verdict line each: `{"id","verdict"}`.
- For Cedar the artifact is `policy.cedar`. `policy.cedarschema` and `cedar.adapter.mjs` are taken from the same directory if they are there, else from a fresh compile. A defect in any of the three is in scope.
- An artifact that does not load in its engine is a `mismatch`.

`polc run --rules RULES.json --engine ENGINE [--artifact FILE] --cases CASES.ndjson` evaluates one request a line and prints one result a line, in order. Only U+000A ends a line. Empty lines are skipped, and a line that is not JSON is answered as malformed. With `--fired` each line is `{"result":RESULT,"fired":FIRED}`.

## 11. Source forms

`polc import --from FORM FILE [--schema FILE] --out RULES.json` turns a source document into a rule set. Forms: `json` (this format), `english` (controlled sentences), `csv` (decision table), `cedar`, `xacml`, and `sql` (PostgreSQL row-level security policies). A form can hold things this language cannot say. Import then refuses that document: it exits 5 and prints one line per reason, `{"refused":REASON,"where":PLACE}`. It never drops or approximates a rule in silence. An imported rule set gives the same decision as the source engine on every request the source engine accepts.

`polc conform --from cedar|xacml --suite DIR` runs a public conformance suite through import, compile and all five engines, and compares with the answer the suite itself states. It prints one line per test, `{"id","outcome":"agree"|"disagree"|"refused","reason","engines"}`, and a last line of totals. A refused test is counted and reported, never left out.

These options change what is run or counted, and any figure must name them:

- `--obligations carry` (XACML): a permit that comes with a duty for the caller is imported, and the duty becomes a printed note. Without it such a policy is refused.
- `--functions facts` (SQL): a condition may use a function this package does not know. The caller supplies its answer as a fact, and a request without that fact is refused. The function's body is not tested.
- `--tables readable` (SQL): a table with a policy that cannot be read is left out whole, and named. Its access is then not covered.
- `--policies-only`: DIR holds policies without expected answers. The import is then compared with the source's own engine where one is installed, on generated requests.

XACML documents may be version 3.0, 2.0 or 1.x. Where XACML engines are known to answer a request differently, the import refuses it under the rule `engines-differ`, and a comparison must state how often that happened.

Cedar, XACML and SQL requests reach the rules through an adapter that flattens entities, group membership and some computed values. The adapter is part of what must be trusted.

## 12. Classification guides: what `audit` and `check` cover

`polc scg` applies approved guides to records and keeps combinations apart (the write gate). Two commands look for faults in it, and they see different things.

**`polc scg audit`** reads stored files and the guides, and shares no code with the gate. It exits 2 when it finds something. It covers:

- forbidden combinations in a store, for one subject, for linked subjects and for a whole store, and those that built up over time without a ticket that says so;
- records above what their store may hold, and markings below what their facts, their sources or an unchanged stored parent ask for. A mark that is too high is seen only for records written directly;
- facts that the guide cannot settle, wrong rows, and sources, parents or facts that were lost while an unchanged parent is still stored;
- records that are in two stores or none, waiting records without a ticket, and a lookup table that differs from the records;
- a journal setting with which a crash could split a commit.

The comparison of records with each other holds all of them in memory, so a store of millions of records needs several gigabytes.

**`polc scg check --gate FILE [--guide FILE] [--marking FILE]`** runs the code itself. A module that is not given is the one in this package. It prints `{"verdict":"match"|"mismatch","differences":[...]}` and exits 0 or 2. It compares every answer, stored record, mark, waiting item and refusal with a second implementation that shares no code with the three modules: guides that must be refused or accepted, facts and write questions with missing parts, mark arithmetic and dates, some 9,000 generated operations, restarts, a second writer during the check, work broken off at every table, and kills between check and write. It never compares wording. Reasons for people are compared by kind, by the rules they name and by the position of an unclear fact, and must not be empty. When a link forces a record out of a store, any record that had to go is accepted.

**Neither can see:**

- a combination nobody recorded: a fact with the wrong element or subject, an alias that was never linked, or two stores read by one person;
- whether the guide itself is right, or was approved by the person it names;
- a change that shows only on input the check did not try. A match is strong evidence and not a proof;
- writes that go around the gate and leave consistent files, a loss of power during a commit, a full disk, speed, or memory use;
- a fault in what both sides rely on: the same author's reading of this text, SQLite, Node.js, the compiler for the core language, and name folding and link walking, which the second implementation takes from the auditor.

How a rule with `atLeast` counts: each record counts, for each subject it names, with the most matching facts it holds or ever held in that store. A derived copy is a record of its own and counts again.

`audit` alone cannot tell that code is right: most faults leave no trace until the right records arrive, and a request that was wrongly refused leaves files that look sound. Use `check` for a change of code and `audit` for stores in use.
