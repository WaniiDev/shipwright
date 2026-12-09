---
name: report
description: Produce a finished shipwright run's final results in the forms chosen at intake.
disable-model-invocation: true
---

Read `RUN.md` (the `results:` line), `DECISIONS.md`, `reports/ship.json` (the ship result) and the PR. Produce only the forms chosen there. `pr-body` and `tracker` follow the run skill's `references/delivery.md`.

**chat**: lead with one line on the outcome (merged as `<sha>` / PR #<n> green, waiting for you / branch pushed / the `GOAL:` line). Then:
```
✅ done · ⚠️ needs you

**Shipped**
- ✅ <ID> <what shipped>
**Checks** (on <sha>)
- ✅ typecheck, lint, unused code
- ✅ unit + integration: <n> pass, 0 fail · e2e: <n> passed · CI: <checks>
**Reviews**
- ✅ <n> rounds; <n> findings fixed (`fixed`), <n> open (`open`), <n> nits (`reviews[].nits`)
**Decisions** (top 3–5; full list in the PR)
- <decision>
**Time** (`times`)
- <size> run: <total>, planned <expected> · build <building> · review, fix and gate <afterTheLastMerge>
- Stages: <stage> <time> · … · gate ran <gate.runs>×: <slowest check> <time>
- ⚠️ <only when it took more than twice the plan, or the gate ran 3 times: the stage that took it and why, in one line>
**Usage**
- Tokens: <n> tokens the ship phase's agents spent (`tokens`)
- Plan: 5-hour <before>% → <after>% (+<n>) · weekly <before>% → <after>% (+<n>) · run took <duration>
- Context: <n> tokens at the end (<n> at the start)

⚠️ <follow-ups, unresolved flaky tests, anything the user must do>
```
Every ✅ stands on a result in `reports/ship.json` or the PR's checks; a check that didn't run, or a claim nobody re-checked, is ⚠️ with the reason.

Time comes from `reports/ship.json`'s `times` and `gate`, which the mod measured (`RUN.md`'s `times:` holds its full table: every lane by status and every check); never estimate it from the conversation. Without the mod, say `not measured`.

Usage comes from `RUN.md`'s `usage.before` and `usage.after` and `reports/ship.json`'s `tokens`. The plan windows are the whole account's, so other sessions in the same hours count too: say so in one line. A window whose `resetsAt` changed between the readings reset during the run: show `reset during the run, now <after>%` instead of a difference. Whatever wasn't measured (`usage: not measured`, `tokens` null) is one line saying so, with the reason.

**page**: make a private Artifact titled "<goal> results", following the Artifact tool's own steps (quickstart first), with these sections: Outcome (status, PR link, merge SHA), What shipped (per issue), Decisions (grouped), Checks (exact commands and counts), Reviews (counts per round, notable fixes), Time (planned against taken; per stage, per lane and per gate check, from the mod's table), Usage (tokens, plan windows before and after, context), Evidence (screenshots and timings, if any), Follow-ups.
