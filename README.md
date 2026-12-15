# shipwright

A Claude Code plugin that ships a goal (an issue and its sub-issues, a plan doc, or a written goal) as **one PR on one branch** with a team of sub-agents. The orchestrator works as the project manager: it plans the lanes, re-checks what each agent claims, and may only call the run done when the mod's own lane ledger agrees.

What sets it apart from asking one session to do the goal:
- **Another agent checks every change.** An agent other than the builder reviews the whole diff, and for the hard parts writes the acceptance tests before any feature code exists.
- **Claims are re-run, not trusted.** A lane's checks are run again and the counts compared before it merges.
- **The run's end is enforced in code.** A watchdog and a lane ledger in the mod stop loops, cap retries, and refuse `DONE` while a planned lane isn't merged or a gate check hasn't passed on the branch head.
- **The run is sized to its goal.** A small goal is one lane, one review and one gate; waves, per-lane contracts and wave reviews are for goals that need them. The mod measures where the time went.

## Time in proportion (5.0.0)

Up to 4.2.0 every goal paid for the full machinery. A goal of four tickets and ten files was built in about 1.5 hours and then spent more than 2.5 hours in review, fix and gate rounds. The reviews found real bugs; the cost was the number of rounds and what each one took. 5.0.0 keeps the checks and cuts the rounds:

| What made the run long | What a run does now |
| --- | --- |
| Lanes cut along tickets met in the same files and in the schema: merge conflicts, a snapshot patched by hand | Lanes follow files: tickets that meet in a file are one lane, built in order. One lane per wave owns the schema; generated files are regenerated, never merged. The mod refuses two open lanes that own the same file |
| Every goal got waves, a contract per lane and a wave review | The plan sets a size (small, medium, large) from the issues, files and overlap, and the size sets the lanes, contracts, reviews and auditors |
| A contract set with wrong tests cost an approval round trip; another passed before any code existed | The contract's writer proves each test fails for the right reason and type-checks it; a test that already passes is reported, not counted. A lane corrects a wrong test in its own commit and builds on; the next review judges the change |
| The hardest rule was built once and changed in three later rounds, each by a new agent | The plan names the goal's crux: its contract is a table of every case and it is reviewed before it merges. Later findings go back to the agent that built the code, with the history of what was already decided in those files |
| A fix of a few lines took 20 to 30 minutes in a fresh agent | Fixes go to the lane's own agent, in its kept worktree, with dependencies installed |
| The full gate ran before the review and the audit, and three times in all; the review and the audit reported apart, so a third fix lane was added | The gate, the whole-diff review and the UI audits start together on one head. All of them report before any fix starts (the mod refuses an early fix lane), one fix round takes everything, and the gate runs once more with a fix check by the same reviewer |
| A slow query was found only because a browser test happened to time out | A lane that adds or changes a list or report query gets a Done-when item with a number, proven by a test that seeds a realistic volume; reviewers and auditors measure at that volume |
| Browser shards ran one after another and hit the 10-minute limit; they were re-cut in the middle of the gate | The plan cuts the gate into parts of about 5 minutes, each with its own worktree, DB, port and state folder, so they run side by side. A check may ask for up to 30 minutes, and a check that timed out or ran close to its limit can be split (`split_of`) without leaving a dead required check behind. A failing check can't be split away |
| No record of wall time per stage | The mod keeps the time of every stage, every lane by status and every gate check; the final results show planned against taken |

What does not shrink with the size: an agent other than the builder reviews every change, the orchestrator re-runs what a lane claims, and `DONE` needs every gate check passing on the branch head, run by the mod.

**Status.** The mod has tests and CI. Whether a whole run beats one plain session on quality and cost is not measured yet: [evals](evals/README.md) holds a fixture goal and a runner for that, with no runs recorded so far.

## What you get

A branch or PR with one merge commit per lane, a PR body listing the issues shipped, the decisions made without you, the final gate's commands and counts, and every finding still open. The reply ends with one line:

```
GOAL: DONE — PR #42 open, CI green; WAN-346 and its 4 sub-issues shipped
GOAL: PARTIAL — PR #42 (draft); 3 of 5 shipped; you must: add STRIPE_KEY for WAN-349
GOAL: BLOCKED — nothing merged; you must: sign in to the tracker
```

## Needs

- Claude Code v2.1.287 or newer for the mod (the watchdog, the ledger, the band); tested on 2.1.335, the build in the current desktop app. Gate checks longer than 10 minutes need a build with `process.spawn` (2.1.335 has it); on an older one they run under the 10-minute limit. Without the mod the skills still run and follow the same rules from their own text.
- `git` with worktrees, and for a PR, `gh` or the session's own PR tools.
- For `/shipwright:plan` only: the mattpocock-skills plugin.
- The usage numbers in the final results need the desktop app.

## What it does

1. **Intake.** Two question sets. First: which model and effort the implementers and reviewers use, whether you'll be away (fully autonomous) or around, and how far to go (branch, PR, or PR and merge when green). Then how it runs (in one go, parallel lanes, issue updates, contract tests: pick the ones you want), the most time it may take (a ceiling: the run is sized to the goal), whether you want a report page, and, for goals with screens, which sizes the UI checks cover. Then the run arms `/goal` itself, so it can't lose its finish line.
2. **Recon and plan.** Reads the repo's steering docs and every issue, and works out what the goal touches: which issues meet in the same files, the schema and other one-writer files, the queries it changes, and the crux (the one rule that is hardest to get right). The plan then sets the run's size and cuts lanes along files, so no two lanes edit the same file. Every way the goal says to run the app (a dev server, a production start) gets an e2e smoke test of its own.
3. **Ship.** The orchestrator drives the build with sub-agents in the background. For each wave:
   - **Contract where it earns its cost.** For the lanes the size gives one (a small goal: the crux and high-risk lanes; otherwise every code lane), another agent turns the Done-when items into failing acceptance tests before any feature code exists, proves each fails for the right reason, and reports any that already pass. The other lanes write their own tests first, and the review checks them.
   - **Lanes.** Implementer agents build in parallel, each in its own worktree from the feature branch, with its own database and port. A lane holding several tickets builds them in order. A contract test that is wrong in itself is corrected by the lane in its own commit, which the orchestrator and the next review judge. A lane that needs another lane's work waits and builds again once that one merges.
   - **Re-checked claims.** The orchestrator re-runs a lane's checks and contract tests, compares the counts, and confirms no lane edited another's files. Gaps go back to the same implementer, which still has its context, at most twice; then the lane is dropped and the run ends `PARTIAL` instead of looping. High-risk lanes get a review before they merge.
   - **Merge and review.** Each lane merges as soon as it is ready, and the fast checks run in a clean worktree. A wave gets a review of its own when the size calls for one (large: every wave but the last; medium: a risky or big wave that a later wave builds on; small: none). Findings go back to the agent that built the code.
4. **Finish.** The full gate, the whole-diff review and the UI audits start together on the same head. When all have reported, every failure and finding goes into one fix round, sent to the lanes' own agents. Then the gate runs again while the same reviewer checks the fixes and the auditors re-shoot the fixed screens. One more round is allowed for what is still red or must-fix; after that the run ends with what is true.
5. **Deliver.** The PR with Issues, Decisions, Migrations, Ops notes and Tests; CI driven to green; a merge if you chose it; tracker checkpoints; and your final results.

## Install

At the prompt of a terminal session:

```
/plugin install shipwright --marketplace WaniiDev/shipwright
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `WaniiDev/shipwright`, then Add plugin.

To update: `claude plugin update shipwright@shipwright-marketplace`, then `/reload-plugins` or a new session. For one session from a clone: `claude --plugin-dir ./plugins/shipwright`.

Shipwright was goal-orchestrator until 3.0.0. To move over, remove the old plugin and marketplace, then install as above:

```bash
claude plugin uninstall goal-orchestrator@goal-orchestrator-marketplace
claude plugin marketplace remove goal-orchestrator-marketplace
```

### Cloud sessions (claude.ai/code)

Cloud sessions don't load plugins from your machine or from a repository's `.claude/settings.json`. Install the plugin in the cloud environment's **setup script** (environment menu in the session title bar → Edit → Setup script), which runs before Claude starts:

```bash
#!/bin/bash
claude plugin marketplace add WaniiDev/shipwright || true
claude plugin install shipwright@shipwright-marketplace --scope user || true
```

- New sessions pick it up; running ones don't. The script clones without your credentials, so this repository must stay public.
- The environment caches the script's result and runs it again only when the script or its allowed hosts change, or after about 7 days. After a release, edit the script (a comment will do) so new sessions get the new version.
- To try a branch before it reaches `main`, pin it: `claude plugin marketplace add WaniiDev/shipwright#<branch>`.

## Use

```
/shipwright:run WAN-346 and its sub-issues
/shipwright:run docs/plan.md --auto
/shipwright:status
/shipwright:report
```

Or ask in plain words ("ship WAN-346 and its sub-issues as one PR while I sleep"). Claude can start the run skill itself, so another session, or a `/goal` that names shipwright, can start a run too.

### From an idea

```
/shipwright:plan let users export a board as PDF --auto
```

`/shipwright:plan` takes an idea in plain words to tickets, then ships them. It chains `/wayfinder`, `/to-spec` and `/to-tickets` from [Matt Pocock's skills](https://github.com/mattpocock/skills), then `/compact`, then `/shipwright:run Implement <spec issue> and its sub-issues`. Each step still asks you what it asks: the grilling, the test seams, the approval of the tickets. When one is done, the mod types the next command for you. It can also start from a cleared wayfinder map, a spec issue, or a parent issue that already has its tickets.

It needs the mattpocock-skills plugin and `/setup-matt-pocock-skills` run once in the repo. If wayfinder charts a map with open decisions, the plan stops there: work the map with `/wayfinder <map>`, then run `/shipwright:plan <map>`. `/shipwright-stop` ends a plan.

After the intake, the run arms `/goal` itself (`start_goal`), so it keeps going until a terminal state and never past one: goal mode waits while the agents run, and every terminal state clears it. The mod's lane ledger shows where each lane is, and the band counts the lanes merged. `/shipwright-stop` ends a run by hand (as `BLOCKED`) and clears `/goal`.

Headless (`claude -p`): set `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`. Otherwise print mode stops background work 10 minutes after the last turn, which cuts the lanes off mid-run.

Every run, without being told, goes in one go (no "shall I continue?", no waiting on the plan), runs in parallel (as many lanes per wave as have disjoint files), and updates the issues along the way (In Progress with the plan, a checkpoint per issue after the ship phase, In Review with the PR, Done after the merge). Leave one unpicked in the intake, or say it: "no tracker updates", "one lane at a time".

`--auto` skips the intake and uses the defaults: models picked per lane after recon (Haiku · low for docs-only lanes, Sonnet · medium for well-specified features, Opus · high for high-risk or big lanes and the crux; Opus · xhigh or high to review), away mode, PR only (branch only when origin is missing or a local path; never merges without your yes), all four ways of running on, 8 h, UI checks at desktop and phone sizes. Results: the chat summary, the PR body, and tracker checkpoints when the run can reach the tracker (a connector such as Linear's, `gh`, `glab`, or local issue files).

## Contents

- `skills/run/`: the method (`SKILL.md`) and its references, each read only at its step: intake, the brief template, the ship phase (waves, checks, merges, fix lanes, the final gate) with its review prompts, and delivery.
- `skills/plan/`: idea to tickets to `/shipwright:run`, through the mod's `plan_step`.
- `skills/status/`, `skills/report/`: the progress and final-results formats. Only you invoke them, so they add nothing to a session's context until used.
- `hooks/register.tsx` (a Claude Code mod, v2.1.287+; tested on 2.1.335): a band above the prompt while a run is active (one line: a thin ring for the time budget in the desktop app, Claude's ✻ in the terminal; amber when the run stalls, a mark when it ends), `start_goal` (arms `/goal` after the intake and keeps the finish line in the system prompt and in what a compaction keeps), `run_start` / `run_finish` tools, a progress and budget watchdog (no new commit, repeated failures, time, quiet runs, agent reports that stop counting as progress after 12 in a row with no commit), the lane ledger (`lane_update`: every lane's status, at most 2 retries a lane, merged and dropped are final, kept through a compaction, a `merged` lane needs its sha on the branch, two open lanes may not own the same file, reviews and audits have rows of their own and no fix lane of their round starts until all have reported, the time of every stage and of every lane in each status, and `run_finish` refuses `DONE` while a planned lane or a blocking fix lane isn't merged or a review is still out), `run_check` (the mod runs each gate command itself and keeps a receipt: exit code, the sha it ran on, how long it took, the output's tail; checks called together run side by side, a check may ask for up to 30 minutes, and one that timed out or ran close to its limit can be split into parts that stand in for it; `DONE` needs every check passing on the branch's current head, and the `GOAL:` line carries the receipts), `plan_step` (types the next command of a `/shipwright:plan` and keeps its stage in the system prompt), `/shipwright-stop`, `/goal clear` on every terminal state, and guards against `pkill`/`killall`, force push and `--no-verify` while a run is active.
- `agents/implementer.md` (default Sonnet · medium), `agents/reviewer.md` and `agents/ui-auditor.md` (default Opus · xhigh). Each carries its own rules, so prompts carry only the lane's facts. The intake's choices override the models per run.
- Tests: `claude plugin test plugins/shipwright` (the mod; CI runs it on every push and PR). The skills' text has no unit tests: [evals](evals/README.md) runs a fixture goal with shipwright and with one plain session and scores both against hidden acceptance tests.

## Time

- The size sets the machinery: a small goal runs as one wave with no wave review, and gets contract tests only for its hardest part.
- Whatever only reads runs at once: the gate, the whole-diff review and the UI audits never wait for each other, and a green gate with nothing to fix is already the final gate.
- One fix round per review round, sent to the agents that built the code, in worktrees that still have their dependencies.
- The gate is cut into parts that run side by side, and its worktrees are kept between runs.
- Measured by the mod: each stage, each lane by status, each check and how often it ran. The final results show the time planned for the size against the time taken, and what the review, fix and gate rounds took after the last lane merged.

## Token use

- The orchestrator keeps one verdict line per agent report in context and saves the reports to files. A gap goes back to the same implementer, so a retry doesn't re-learn the lane; the orchestrator re-checks and merges itself, with no agent to start.
- The generic rules live once, in the agent definitions. `BRIEF.md` is a ~50-line repo profile that agents read instead of the steering docs.
- Agents don't load CLAUDE.md (`omitClaudeMd`; the brief carries the rules that apply) and see only the tools they use, not every tool and MCP server the session has.
- The last wave (so all of a one-wave goal) is reviewed once, by the whole-diff review. The UI audit runs once, at the finish, on the finished screens; the fix check is the same reviewer and auditors, who already know the diff.
- A wave review is one reviewer, and only its must and security findings get fixes. The next wave's contract tests are written while it runs, and a fix runs alongside the next wave when their files don't overlap. A high-risk lane gets a review of its own before it merges, unless the whole-diff review is the next thing to run.
- A lane whose only problem is its pre-merge review's findings merges after its retries, and those findings go to fix lanes. Lanes after a dropped lane leave the items that need it, and a fix lane may leave a finding it judges wrong, so no lane burns retries on work it can't do.
- Docs-only and test-only lanes skip contract tests and review. A blocked lane stops at once instead of retrying.
- The watchdog stops loops before they burn tokens.
- Measured: the final results show the tokens the ship phase's agents spent, and, in the desktop app, your plan's 5-hour and weekly usage before and after the run and the orchestrator's context size (read with the app's `get_usage` tool; the CLI and cloud sessions don't have it).

## License

[MIT](LICENSE)

## Verification profiles (5.1.0)

A repository can put a `SHIPWRIGHT.md` file at the root of its base revision. The run skill reads it during recon. Describe the baseline command, the lane command with explicit test targets, the post-merge command and all required final commands. Give the expected CPU and browser limits and name the slots that checks share. The skill resolves commands into RUN.md. The brief includes just the checks every implementer should run.

For example, on a two-core machine, give the build and local test suite `resource: "local-cpu"` and a remote suite `resource: "remote-ci"`. Within a session the mod queues calls to `run_check` with the same resource before checking the revision and starting the timeout. Unassigned calls retain the original parallel behavior. Each check still needs its own passing receipt on the current head. The orchestrator schedules agent work separately because only gate commands use this queue.
