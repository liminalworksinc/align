---
name: Session audit
summary: A local command that reads a person's own coding-agent logs, reports what they keep repeating with one change to try, and compares equal periods before and after that change without claiming what caused a difference.
kind: area
---

# Session audit

`align audit` helps a person find an instruction they keep repeating to their coding agents, change one thing about it,
and see whether they repeat it less. It reads the Claude Code and Codex logs already on their machine. It needs no
workspace, account, pairing or background service.

It reads the person's turns, not what the agent did. It never says an agent broke a rule, followed one, or improved.

| Term | Meaning |
| --- | --- |
| Labelled instruction | One of a fixed list of common instructions the audit can recognise, under a name written in code |
| Day of the change | The local calendar date the person gives as `--since` |
| Earlier and later period | The same number of whole local days ending the day before the change, and starting the day after it |

## Requirements

### Requirement: The audit stays on the machine

Every form of the command SHALL open no network connection, start no child process and write no file. Output SHALL go
to stdout only and hold counts, dates and text written in code, unless the person passes `--show-text`. `--json` SHALL
never hold the person's words or folder names, and the command SHALL check that before printing.

#### Scenario: Comparing after a change

- **WHEN** a person runs `align audit --since 2026-12-01` and their logs mention a client's name
- **THEN** the output holds no client name, and every file on the machine is as it was

### Requirement: Comparing before and after a change

`--since <YYYY-MM-DD>` SHALL compare two periods of equal length, counted the same way. The day of the change and the
current day SHALL be in neither. The length SHALL be the number of whole days since the change, at most 365, or
`--days <n>` when that is shorter. A session with turns in both periods SHALL be counted in both, each with its own
turns only. The command SHALL keep no record between runs.

#### Scenario: A session that runs across the change

- **WHEN** a session states the instruction before the change, and has an unrelated turn after it
- **THEN** it counts as a session that states the instruction in the earlier period and one that does not in the later

#### Scenario: Too soon

- **WHEN** the change was made yesterday or today
- **THEN** the command exits 2, says it needs one full day after the change, and prints no result

### Requirement: Choosing the instruction

Without `--rule`, the command SHALL compare the labelled instruction stated most in the earlier period, if it was
stated in at least 3 sessions there. It SHALL NOT use the later period to choose. When it then reports a smaller share,
it SHALL say that some drop is expected because the highest count was picked. `--rule` SHALL take a label from the
fixed list and nothing else.

#### Scenario: Repeated only after the change

- **WHEN** no labelled instruction was stated in 3 sessions of the earlier period, and one was in every later session
- **THEN** the result is "nothing to compare"

### Requirement: Saying what the counts support

The result SHALL compare the share of sessions that state the instruction, not the number of statements. It SHALL say
the share is smaller or larger only when a two-sided Fisher exact test gives a gap that size a chance under 5% with no
real difference, and "too close to call" otherwise. It SHALL give no result when either period has fewer than 5
sessions, or when the earliest turn in any log is a day or more after the earlier period starts. It SHALL always say
that the comparison does not show the change caused a difference.

#### Scenario: One long session

- **WHEN** statements fall from 27 to 5, but sessions that state the instruction go from 8 of 21 to 5 of 20
- **THEN** the result is "too close to call"

#### Scenario: Old logs were deleted

- **WHEN** the earlier period starts on 1 November and the person's oldest log starts on 9 November
- **THEN** the command gives no result and says the logs do not go back far enough
