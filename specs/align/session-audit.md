---
name: Session audit
summary: A local command that reads a person's own coding-agent logs, opens with what their agents used, what they keep repeating and one thing to try, and compares equal periods before and after a change without claiming what caused a difference. Its spend report also works without the Align service.
kind: area
---

# Session audit

`align audit` tells a person what their coding agents used and what they keep repeating to them, names one thing to
change first, and shows whether it helped. It reads the Claude Code and Codex logs already on their machine. It needs
no workspace, account, pairing or background service.

It reads the person's turns, not what the agent did. It never says an agent broke a rule, followed one, or improved.

| Term | Meaning |
| --- | --- |
| Opening block | The first lines of the report, up to the line that says they can be pasted |
| Repeated instruction | What the person told their agents to do or not to do from now on, in 3 or more sessions |
| Labelled instruction | One of a fixed list of common instructions the audit can recognise, under a name written in code |
| Possible correction | A turn of the person's that rejects or redirects what the agent just produced |
| Day of the change | The local calendar date the person gives as `--since` |
| Earlier and later period | The same number of whole local days ending the day before the change, and starting the day after it |

## Requirements

### Requirement: The audit stays on the machine

Every form of the command SHALL open no network connection, start no child process and write no file. Output SHALL go
to stdout only and hold counts, amounts, dates and text written in code, unless the person passes `--show-text`.
`--json` SHALL never hold the person's words or folder names, and the command SHALL check that before printing.

#### Scenario: Comparing after a change

- **WHEN** a person runs `align audit --since 2026-12-01` and their logs mention a client's name
- **THEN** the output holds no client name, and every file on the machine is as it was

### Requirement: The report opens with a block that can be shared

The report SHALL cover the last 30 days, another number of days with `--days <n>`, or the sessions the person spoke in
most recently with `--last <n>`. It SHALL open with a block that says, for the same days or sessions: what the agents
used, the labelled instruction repeated most and how many lines of the instruction files already say it, how many turns
may be corrections, one thing to try first, and the day and the command to check it with. The block SHALL hold no
folder, no person and nothing the person typed, and SHALL say so. Every command the report prints SHALL run as printed,
also on a computer without the Align service.

The thing to try SHALL follow from the person's own numbers, SHALL be worded as something to try, and SHALL be left out
when nothing in them points anywhere. When it is to write an instruction down, it SHALL send the person to the sentences
behind the label first. The day SHALL be one on which the comparison could show a drop, going by the person's own
sessions, and the block SHALL say so when there is none within two weeks.

#### Scenario: A first run

- **WHEN** a person with a month of logs runs `align audit` (`test/audit-opening.test.ts`, "the report opens with what the agents used and what the person typed over the same days, and the total is the one --spend gives")
- **THEN** the block gives the total, its split by coding tool, the repeated instruction and the possible corrections, holds no folder name and none of their words

#### Scenario: Copying a command from the report

- **WHEN** a person without the Align service runs a command the report printed, at the time it names (`test/audit-opening.test.ts`, "every command the report prints runs as printed, on a computer without the Align service")
- **THEN** the command exits 0

#### Scenario: Several things to try

- **WHEN** large contexts took 5% or more of the spend and an instruction was repeated too (`test/audit-opening.test.ts`, "the thing to try follows from the numbers: large contexts, then the repeated instruction, then corrections, then the spend")
- **THEN** the block names one of them, the large contexts

#### Scenario: The README's sample

- **WHEN** the command runs on the made-up sessions the README names (`test/audit-opening.test.ts`, "the sample in the README is what the command prints for 24 made-up sessions")
- **THEN** it prints the block the README shows

#### Scenario: When to check

- **WHEN** a person stated the instruction in 3 of 24 sessions in 30 days (`test/audit-compare.test.ts`, "the wait the report advises is one after which a drop would show, and none is advised when it would not")
- **THEN** the block names no day, and says that a comparison could not show a drop

### Requirement: What the agents used

The amounts SHALL be at list price, with the parsers and prices of `align audit --spend`, and SHALL count each request
once however many logs repeat it. They SHALL include automated and subagent sessions and say how much of the spend the
sessions the person typed in hold. Requests without a list price SHALL be counted and left out of the total. When the
logs hold no token counts the report SHALL say nothing about money. Both reports SHALL say that fees for web search are
not included.

Fast mode and US-only inference SHALL be priced as the provider publishes them, with and without an Align ledger.

#### Scenario: No token counts

- **WHEN** the logs hold turns and no usage (`test/audit-opening.test.ts`, "logs with no token counts: the block leaves the money out and shows no zero")
- **THEN** the block shows no amount

#### Scenario: Prices that differ from the list

- **WHEN** a request ran in fast mode, or with US-only inference (`test/supervision/mc-audit-scan.test.ts`, "fast mode and US-only inference are in the price with no ledger, as they are with one")
- **THEN** it costs what the provider publishes for that, in both reports and in the Align ledger

### Requirement: What counts as a repeated instruction

A statement SHALL be a clause of the person's own turn that tells the agent what to do or not to do from now on. An
errand SHALL NOT be one, nor a sentence about what the person's product does or should do. Statements SHALL be grouped
by what they ask for, not by shared words, and reported when they came up in 3 or more sessions, in at least two of them
as a clear order. The report tells people to write the instruction down, so a false one is worse than a missed one.

A label can say more than the person did, so `--show-text` SHALL print sentences of the person's under each label.

A line of an instruction file SHALL count as saying the instruction when it would count as a statement of it in a turn.

Text a program, a page or another session put into the turn SHALL NOT count as the person's. What the person typed
after it SHALL count wherever the end of that text can be seen. The time to read a turn SHALL grow no faster than its
length.

#### Scenario: Errands

- **WHEN** a person asks in three sessions to check if a job is done (`test/audit-sentences.test.ts`, "errands that open with "check if" are not a repeated instruction")
- **THEN** no repeated instruction is reported

#### Scenario: Sentences about a product

- **WHEN** three sessions hold "the app should ask before deleting a project" and the like (`test/audit-sentences.test.ts`, "bug reports, what an app should do, and errands are not a repeated instruction")
- **THEN** no repeated instruction is reported

#### Scenario: Other words

- **WHEN** a person says "ask before you touch the schema" and, in two more sessions, "don't rename anything without asking me first" (`test/audit-sentences.test.ts`, "one instruction said in different words is one repeated instruction")
- **THEN** the report counts one instruction, stated three times

#### Scenario: The sentences behind a label

- **WHEN** a person runs `align audit --show-text` (`test/audit.test.ts`, "--show-text adds the person's own instruction, the turns that may be corrections, and folder names")
- **THEN** up to three of their sentences stand under each instruction that has a label

#### Scenario: The same words in an instruction file

- **WHEN** the instruction is "don't edit existing migrations" and a file says "Run migrations with npm run migrate." (`test/audit.test.ts`, "for every label, a line of an instruction file that states it plainly is recognised")
- **THEN** that line is not counted as saying it

#### Scenario: Words typed after a paste

- **WHEN** a turn holds pasted JSON or markup, or what Codex or a hook put in front of the prompt, and then an instruction (`test/audit-human-turns.test.ts`, "words typed after a paste are read, and what the paste says is not" and "the prompt after what Codex or a hook put in front of it is read")
- **THEN** the instruction counts, and nothing the paste says does

#### Scenario: A long paste

- **WHEN** a turn holds a run of 200,000 blanks, or one unclosed quotation mark in 200 KB of text (`test/audit-sentences.test.ts`, "a long paste costs little: a run of blanks, an unclosed quotation mark, inch marks, one very long line")
- **THEN** it is read in less than a second and a half of processor time

### Requirement: Possible corrections and how often they are right

The count SHALL stand next to how many of the turns it counts were corrections when they were checked by hand and how
many it missed then, and the package README SHALL say how that was measured. A question, an acknowledgement, an instruction for the future and a
"no" that answers the agent's own question SHALL NOT be counted.

#### Scenario: A plain no

- **WHEN** the agent's last message ended by offering to do more, and the person's turn is "no" (`test/audit-measures.test.ts`, "the reader notes when the agent's last message ended in an offer or a choice, which a "no" answers")
- **THEN** it is not counted

### Requirement: Nothing found

When it finds neither a repeated instruction nor a possible correction, the report SHALL say how many turns and sessions
it read and that it can miss some. It SHALL NOT say that there is nothing to change. It SHALL suggest more days only
when the logs hold older sessions of the person's. When it finds no session, it SHALL say where it looked and which
coding tools it reads.

#### Scenario: Thirty days with nothing in them

- **WHEN** a person runs `align audit --days 30` and the logs hold nothing older (`test/audit-opening.test.ts`, "nothing found: it says how much it read and that it can miss some, and suggests a longer look only when the logs hold one")
- **THEN** the report names the turns and sessions it read, and suggests no other window

### Requirement: The spend report works without the Align service

Without an Align ledger, `align audit --spend` SHALL read every session log of its window, SHALL say once that it did,
and SHALL say that edits, commits and test runs are not known, not that there were none. When no log of the window holds
usage it SHALL show no amount and name the folders it looked in. Each saving SHALL stand with the cost, days and
sessions of the model it was worked out for. A log line too long to read SHALL be counted, and the report SHALL say that
its spend is missing.

With a ledger, the report SHALL say why its total can differ from the one `align audit` gives for the same days.

#### Scenario: A new computer

- **WHEN** a person runs `align audit --spend` with logs and no ledger (`test/supervision/mc-audit-cli.test.ts`, "no ledger: the spend audit reads the transcripts and says so, and every command it suggests works there too")
- **THEN** the report is made from the logs, and each command it suggests exits 0

#### Scenario: Two totals

- **WHEN** a person runs `align audit --spend` on a computer with a ledger (`test/supervision/mc-audit-cli.test.ts`, "align audit on a synthetic ledger: --json and text, read-only, align.db bytes unchanged")
- **THEN** a note says that the ledger keeps the price each request had when it was recorded and leaves out log lines over 512 KiB

#### Scenario: Two models in one temp folder

- **WHEN** a temp folder used one model that has a cheaper one to compare with and another that cost more and has none (`test/supervision/mc-audit.test.ts`, "temp folder burn: each line is about one model, with that model's own cost, days and sessions")
- **THEN** the line holds the first model's cost, days, sessions and saving

### Requirement: Comparing before and after a change

`--since <YYYY-MM-DD>` SHALL compare two periods of equal length, counted the same way. The day of the change and the
current day SHALL be in neither. The length SHALL be the number of whole days since the change, at most 365, or
`--days <n>` when that is shorter. When the logs of a coding tool do not go back that far, both periods SHALL be as long
as its logs cover if that leaves more sessions to compare, and the output SHALL say so. That choice SHALL go by the
number of sessions, never by what was said in them. A session with turns in both periods SHALL be counted in both, each
with its own turns only. The command SHALL keep no record between runs.

#### Scenario: A session that runs across the change

- **WHEN** a session states the instruction before the change, and has an unrelated turn after it
- **THEN** it counts as a session that states the instruction in the earlier period and one that does not in the later

#### Scenario: A change three weeks ago

- **WHEN** the change was made 20 days ago and the logs hold the last 30 days (`test/audit-compare.test.ts`, "--since shortens both periods to what the logs cover, and says so")
- **THEN** both periods are 9 days, and the output says that the logs do not go back far enough for 19

#### Scenario: Too soon

- **WHEN** the change was made yesterday or today
- **THEN** the command exits 2, says it needs one full day after the change, and prints no result

### Requirement: Choosing the instruction

Without `--rule`, the command SHALL compare the labelled instruction stated most in the earlier period, if it was
stated in at least 3 sessions there. It SHALL NOT use the later period to choose. `--rule` SHALL take a label from the
fixed list, or the name an earlier version gave it, and nothing else.

#### Scenario: Repeated only after the change

- **WHEN** no labelled instruction was stated in 3 sessions of the earlier period, and one was in every later session
- **THEN** the result is "nothing to compare"

### Requirement: Saying what the counts support

The result SHALL compare the share of sessions that state the instruction, not the number of statements. It SHALL say
the share is smaller or larger only when a two-sided Fisher exact test gives a gap that size a chance under 5% with no
real difference, and "too close to call" otherwise. For a smaller share it SHALL NOT say the gap is beyond chance
without saying that this holds for an instruction chosen in advance, and less so for one picked because it was coming up
a lot. It SHALL give no result when either period has fewer than 5
sessions, or when no tool used in them has a log last used before the earlier period began. A coding tool with no such log
SHALL be left out of both periods, and the output SHALL name it, with its sessions in each period, before the result. It SHALL always say that the comparison does not show the change caused a difference.

Next to a result it SHALL say, where it applies: that some drop is expected after a smaller share, however the
instruction was chosen; that at least a quarter of the sessions were in different projects or used a different tool; that
sessions were at least twice as long, in the person's turns, in one period; that a session counts in both; that the
periods can hold different numbers of weekend days. With or without a result it SHALL say that some logs could not be read. Next to every result it SHALL say
that trying more dates, instructions or lengths makes a gap by luck likelier. Possible corrections SHALL be
labelled as not tested for chance. `--json` SHALL hold every one of these sentences that the text form prints.

#### Scenario: One long session

- **WHEN** statements fall from 27 to 5, but sessions that state the instruction go from 8 of 21 to 5 of 20
- **THEN** the result is "too close to call"

#### Scenario: Old logs were deleted

- **WHEN** no log was last used before the day of the change, or the only session with turns from before it was last used after it
- **THEN** the command gives no result and says sessions from that period may have been deleted

#### Scenario: Many short sessions afterwards

- **WHEN** the share falls, and sessions had 12 turns each before the change and 2 each after it
- **THEN** the result is a smaller share, with the warning that session length can move it by itself
