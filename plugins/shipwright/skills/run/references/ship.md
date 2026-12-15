# Ship

You drive the build: sub-agents build and review, and you check, merge and decide. Load `SendMessage` and `TaskStop` with one `ToolSearch` (`select:SendMessage,TaskStop`). Prompts for reviews and audits: [review prompts](review-brief.md).

Every agent runs in the background (its definition says so), with `model` and `effort` from the plan (a lane's own override `models.implementer`). Give each agent the name this file says (`name`, where the Agent tool takes one) and note the agent id its launch returns beside its row in `RUN.md`: `SendMessage` reaches an agent by that name or id for the rest of the run, with its context intact. While agents run, end your turn with the line `Waiting for the lanes.`; each result arrives as a notification. A goal check-in or the watchdog's quiet-run notice before then gets the same line and no tool calls. Never poll, and never do an agent's work yourself.

**Two rules decide how long a run takes.** Follow them at every step:
- **Whatever only reads runs at once, on one head.** A review, an audit and a gate check change nothing, so they never wait for each other. Only a merged commit makes earlier results old.
- **A round's findings are grouped once.** Every review, audit and check of a round reports before any of its fixes starts, and one fix round takes them all. A fix lane started early is followed by another for what arrives late, and each one makes the gate's receipts stale again.

**Lanes table.** The mod holds it. Call `lane_update` on every change, fix lanes included (`fix: true`), several rows in one call when they change together: `id`, `status` (`contract`, `building`, `retry`, `waiting`, `merged`, `dropped`), `owns` when the row is new, and a `note` (the merged sha, the lane it waits for, why it was dropped). Name the stage on the call that begins it (`stage: "wave 1"`, `"finish"`). `merged` is refused unless the note's sha is a commit on the branch: record it after the merge, with the merge commit's sha. A fix lane is `blocking` (the default) while it carries a must or security finding; set `blocking: false` only for one that carries none, since a dropped blocking fix lane keeps the run from `DONE`. Reviews and audits get rows too (`review: true`): `reviewing` when launched, `reported` when the findings are in, with the wave they belong to (the finish is the wave after the last). The mod refuses a fix lane that starts while a review of its wave is still `reviewing`, and two open lanes that own the same file. Each call returns the whole table, a call with no lanes reads it with the gate's checks and the time each stage, lane and check has taken, and a compaction keeps it. Record `retry` before you send a lane its gaps: a refused one means the lane is out of retries. Without `lane_update` (mods off), keep the same rows in `RUN.md`, with the time of each change. Save each agent's report to `reports/<agent name>.md` and keep one verdict line in context.

**Worktrees are kept.** A lane's worktree, a reviewer's and the gate's stay until delivery cleans up: the dependencies are installed, the DB is prepared, and the agent that worked there comes back to it for fixes.

## A wave

### 1. Contract

For each lane whose plan says `contract: true`, all at once, so each lane starts as soon as its own tests are in; a lane without one starts right away and writes its own tests first. Skip it for a wave whose branch has no test runner yet (the wave that creates the toolchain): the tests could only come back empty. Wave 1's start after the plan; each later wave's are written while the wave before it finishes. Launch `shipwright:implementer` named `contract-<id>` for each such lane:
```
Write the acceptance contract for lane <id> (<issues>). Main checkout <repo>, feature branch <branch>. Brief: <BRIEF.md>.
Work in a throwaway worktree: git -C <repo> worktree add -b contract-<id> <repo>/.claude/worktrees/contract-<id> <branch>. For each Done-when item below that an automated test can prove, write a failing acceptance test in the repo's test layout, in new files named so the lane's own test files stay free (for example <module>.contract.test.ts) and so the e2e filter <filter> matches its e2e files. Write them as ordinary tests: import what the lane will create the way the code will use it, with no dynamic imports, type copies or any-casts. Import only the lane's own files and code already on the branch, and build by hand any state another lane's code would make, so the lane waits for no other. Scope every UI query to the lane's own part of the screen and its own test data: never assert a page-wide count or that an element is the only one of its role, and scroll an element into view before measuring or dragging it. Work out every expected value from the Done-when item, by hand, never from what the code does today.
<crux: The hard part is <crux>. Test it as a table: one case per input and state the item names, with its expected result, the boundaries and the "nothing changes" cases included.>
<measured item: For the item with a number, seed the data volume the brief names and assert the budget.>
Then prove the tests are sound. Run them: each must fail, and only because the feature is missing (a missing module or export counts; an error in the test itself doesn't). Run the typecheck over them: the only errors allowed are the lane's missing modules and exports. A test that already passes proves nothing about the lane: find out why. If the behaviour is already on the branch, leave the test out and list the item under PASSES; if the test is too weak to fail, strengthen it. Write no feature code and change no config.
<if lanes didn't ship: These earlier lanes didn't ship: <id (issues)>. Write no test for an item that needs their work; list it as untestable with why "needs <lane id>".>
Commit the tests on contract-<id> as one commit ("Add acceptance tests for <issues>"). Don't push. Remove the worktree and keep the branch.
The lane will own <owns>. Done when:
1. <item>
Report:
CONTRACT <sha | none>
FILES <path>, …
UNTESTABLE <Done-when item> — <why>      (one line each)
PASSES <Done-when item> — <the code on the branch that already meets it>      (one line each)
NOTE <what the lane should know, such as the API the tests expect>
```
No answer: the lane builds without contract tests; say so in `DECISIONS.md`. A `PASSES` item is already met: say so in `DECISIONS.md` and keep it in the lane's Done-when, to be proven by its own test.

**A wrong contract test** never stops a lane or waits for you. The lane corrects it in a commit of its own that touches nothing else ("Correct contract test: <why>") and builds on. You judge each such commit when the lane reports: a correction that changes no assertion (an element off-screen, data a shared DB left behind, a type error) stands; one that changes what is asserted (an expected count, a value) stands only if the Done-when item says so in plain words, and either way it goes to the next review as "the lane changed this assertion: check it against the item". Log each in `DECISIONS.md`, and from then on check the lane against that commit's version of the file. Never drop a lane over its contract's own fault.

### 2. Lanes

**Shared config.** When two lanes of a wave need the same change to a shared file (a dependency in `package.json`, a script, a config entry), make it yourself on the feature branch before they start, as its own commit, and log it in `DECISIONS.md`. It is the only code you commit.

For each lane: `git worktree add -b lane-<id> <repo>/.claude/worktrees/lane-<id> <branch>` (not `isolation: "worktree"`: it branches from the default branch), and copy in any untracked local config the brief lists. Launch `shipwright:implementer` named `lane-<id>`:
```
Lane <id>: <issues>. Main checkout <repo>, feature branch <branch>. Brief: <BRIEF.md>. Mode: <away | around>.
Worktree <repo>/.claude/worktrees/lane-<id>, branch lane-<id>.
Done when:
1. <item>
<several issues: Build the issues in this order, one commit or more each: <order>.>
Own: <owns>, with their tests. Don't touch: <avoid>.
<others building: Building alongside you: <id (owns)>; …. If you can't finish without one of them, report blocked with its id in NEEDS.>
DB <db>, port <port>. e2e filter: <filter>.
Report at least these checks: <fast checks>.
<contract: Contract tests: first bring them in with git checkout <contract sha> -- <files> and commit them ("Add acceptance tests for <issues>"). Make them pass and never weaken them. If one is wrong in itself, correct it in a commit that touches nothing else ("Correct contract test: <why>"), list it in DECISIONS, and build on.>
<no contract: No contract tests were written for this lane. For each Done-when item, write the test first and see it fail for the right reason before the code that passes it.>
<crux: The hard part is <crux>. Get it right before the rest.>
<notes: From the contract's writer: <notes>>
<answers: The user's answers: <answers>>
<lanes didn't ship: These earlier lanes didn't ship: <id (issues)>. Report a Done-when item that can't be met without one of them as not met, with proof starting "needs <lane id>"; meet the rest.>
A check that fails only in tests outside your files, which fail the same way on <branch> without your change: report it fail foreign.
You stay this lane's owner: findings on your files come back to you later in the run, in this same worktree.
```

### 3. When a lane reports

Its gaps, first from the report:
- a Done-when item not met, unless its proof starts `needs <id>` for a lane that didn't ship, or `won't fix:` in a fix round (these are **waived**);
- a failing check not marked `foreign`; a code lane with no checks;
- status `partial`, with its OPEN lines.

`blocked` with NEEDS naming a lane of this wave still building: mark it `waiting <id>`; when that lane merges, `SendMessage` it: "<id> merged into <branch>: git merge <branch>, then finish and report again." Any other `blocked` (a secret, a service, a lane that won't merge): drop it, no retry. Every Done-when item waived: drop it, no retry. Around mode, QUESTIONS: ask the user, then send the answers to the same agent.

No gaps in the report: check it yourself, in one Bash call in its worktree:
- `git status --porcelain` prints nothing;
- the contract tests: `git diff <contract sha> HEAD -- <files>` prints only the lane's "Correct contract test" commits, each judged as above;
- `git diff --name-only <branch>...HEAD`: a file another open lane owns is a gap; any other file outside its own goes to the next review;
- re-run the fast checks and its contract tests (`cmd > <log> 2>&1; echo "exit=$?"`, then the summary line), and compare the counts with the report. A failure only in tests outside the lane: run them on `<branch>` in a throwaway worktree (`git worktree add --detach <repo>/.claude/worktrees/base-<id> <branch>`, removed after). Failing the same way there, it is **foreign**: list it for the gate, not against the lane.

A high-risk lane (`risk: "high"`), unless it is the last thing built before the whole-diff review (nothing else builds alongside it and no wave comes after): launch `shipwright:reviewer` named `review-<id>` on its worktree, read only, diff `git diff <branch>...lane-<id>`, with its Done-when items and its `crux`. Its must and security findings are gaps; the rest go to the next review.

Gaps: `SendMessage` to `lane-<id>`: "These gaps remain. Close each one, commit, and report again in the same format:" and the list. At most 2 retries. After that, drop the lane with the first gap as why, except one whose only gaps are its pre-merge review's findings: it merges, and those findings go to the wave's fix round.

### 4. Merge

Merge each lane as soon as it is ready; don't wait for the rest of the wave. In the main checkout: `git merge --no-ff lane-<id> -m "Merge <issues>: <summary>"` plus the brief's trailers. Disjoint lanes merge clean. A conflict in a generated file (a migration snapshot, a lockfile) is never resolved by hand: take either side, finish the merge, regenerate the file with the brief's command and commit that. Any other conflict means two lanes met in a file: resolve it per hunk, keeping both sides' intent, else `git merge --abort` and treat it as a gap. Then run the profile’s post-merge checks (default: fast checks) in the check worktree at the new head (`git worktree add --detach <repo>/.claude/worktrees/check HEAD` the first time, with dependencies installed once; after that `git -C <repo>/.claude/worktrees/check checkout --detach <head>`), not in the main checkout, whose test runner would pick up the lane worktrees. Fix only what the merge broke, as its own commit. Push (unless `"push": false`). Keep the lane's worktree and branch. Note the merged sha in the lanes table, and its untestable and waived items in `RUN.md`.

### 5. Review the wave

When every lane of the wave has merged or dropped. Whether the wave gets a review is the plan's size:
- small: never. One wave, and the whole-diff review is its review.
- medium: only a wave that a later wave builds on, and that has a high-risk lane or changed 400 lines or more (`git diff --shortstat <head before the wave>..<head>`).
- large: every wave but the last.

Never for a wave with no code lane merged, nor for the last wave. Launch one `shipwright:reviewer` named `review-wave-<w>` with the wave prompt (ledger row `review-wave-<w>`, `review: true`, `reviewing`), and the next wave's contracts at the same time. A wave without a review hands its notes on: its untestable items, its lanes' OPEN lines, the contract assertions a lane changed and the files changed outside a lane's own all go into the next review's prompt. No UI audits here: the screens are audited once, at the finish.

Record the review `reported`. Its `must` and security findings, plus any a high-risk lane merged with, go to one fix round ([Fixes](#fixes), ids `w<w>-fix<n>`). A fix whose files no next-wave lane owns builds alongside the next wave; one that does merges first (the mod refuses both building in one file). `should` findings stay open for the whole-diff review; nits are listed in the results.

Then the next wave: each lane starts once its own contract is in.

## Fixes

A finding or a failed check goes back to **the agent that built the code**. It has the lane in its context and a worktree with the dependencies installed, so a fix of a few lines takes minutes; a new agent would read the brief, install and learn the files first, and would know nothing of the rounds before.

1. Group the round's findings and failures **by owning lane**: the lane whose `owns` holds the file (a source file and its tests count as one). One fix lane per owner, however many findings: id `w<w>-fix<n>` or `final-fix<n>`, `fix: true`, `owns` the files its findings name. A file no lane owns goes to the lane whose issue the finding serves.
2. Record the fix lanes `building`, then `SendMessage` each owner (`lane-<id>`):
   ```
   Fix round <fix id>, in your worktree. First bring it up to date: git merge <branch>.
   For each finding: write a test that fails because of it (for a screen finding, the screenshot is the proof), then fix it. Keep every earlier test green.
   Findings:
   1. <severity> <file>:<line> — <problem> — fix: <fix>
   What was already decided in these files, which a fix must not undo:
   - <round>: <finding or decision> — <what changed> — protects <Done-when item>
   <measured: These touch a query: run the test that measures it and report its number.>
   A finding you judge wrong, or not fixable within these files, may stay: report it not met with proof starting "won't fix:" and why. Fix the rest.
   Commit, and report in the lane format, with one DONE-WHEN line per finding.
   ```
   The history lines come from the reports you saved: every earlier finding, fix and logged decision on the same files. A rule changed for the third time by an agent that knows why it was changed twice stays fixed.
3. The owner is gone (`SendMessage` fails: the session restarted, or it is out of turns): launch a new `shipwright:implementer` named `<fix id>` in the same worktree, with the same message, the lane's Done-when items, and "Your worktree has the lane's commits and its dependencies. Read `reports/lane-<id>.md` first: it is the lane's own report."
4. Its report is checked and merged like a lane's (steps 3 and 4 above, without a contract), with the same 2 retries. The fix's commits are on the owner's branch, so the merge is `lane-<id>` again; record the merge sha on the fix lane's row. A merged fix lane closes its findings, except those it left with `won't fix:`.

## Finish

After the last wave and its fix lanes: `lane_update` with `stage: "finish"`. The finish is recorded as the wave after the last. If the base moved, merge it in first (prefer that to rebasing).

### 1. Schedule the gate and reviews

Follow the resource assignments from the plan for this round and every later round. Pass each assigned `resource` to `run_check`. The mod queues checks sharing that resource. Without the mod, wait for the previous check in the slot to finish. A slot shared with an agent (such as a browser auditor) must be scheduled in separate batches by the orchestrator. Run independent work together.

On the same head, one message per available batch:
- **The gate.** Every command of the plan's `checks.full` through `run_check` (`id`, `command`, `cwd`, and `timeout_minutes` where the plan names `minutes`). The mod runs each command itself and keeps a receipt (exit code, the sha it ran on, how long it took, the output's tail): those receipts, not your counts, are what `run_finish` accepts for `DONE`. Checks called in one message run side by side, so each heavy part has its own gate worktree (`git worktree add --detach <repo>/.claude/worktrees/<worktree> <head>`), its own DB, port and state folder, with dependencies installed once; the checks that only read the tree share one. Without `run_check` (mods off), run them in the background with `cmd > <log> 2>&1; echo "exit=$?"`.
- **The whole-diff review**: one `shipwright:reviewer` named `review-final`, with the final prompt.
- **The UI audits**, with `ui` in the plan: one `shipwright:ui-auditor` per area (one for every screen when there are no areas), named `audit-<area>`.

Record a row for each review and audit (`review: true`, `reviewing`, the finish's wave). Record exact counts of each check in `RUN.md`.

**A slow check.** The mod says so on any check that timed out or used most of its limit. Cut it into parts of about 5 minutes before it runs again: two or more new checks that name it in `split_of`, each in its own worktree. They then stand in for it. Only a slow check can be cut; a failing one stays required until it passes. A flaky test is root-caused, and its fix proven with about 10 repeats.

### 2. Wait for all of it, then make one list

When every check, the review and every audit has reported (record each `reported`): one list of the gate's failures (the failing tests, the likely cause, the files) and every actionable finding (`must` and `should`; security nits too), each problem once. The whole-diff review judges every earlier open finding again, so what it leaves open replaces them.

**Nothing to fix and the gate green:** the receipts are on the head. Go to Result.

### 3. One fix round

All of the list, as [Fixes](#fixes) (`final-fix<n>`), every owner at once. Gate failures are `must`. When the last fix has merged:

### 4. Check the fixes, once

On the new head, one message per available batch:
- **The gate again**, every check, in the kept gate worktrees (`git -C <worktree> checkout --detach <head>`; install again only if the lockfile changed). A new commit makes every receipt stale, and only this run's receipts count.
- **The same reviewer** (`SendMessage` to `review-final`; row back to `reviewing`): "Fix check. In your worktree: git checkout --detach <head>. Diff: git diff <head before the fixes>..<head>. For each finding below, say whether its fix closes it, and report anything the fixes broke nearby: a changed query's cost included. Findings: <the list>." It knows the diff already, so this takes minutes.
- **The same auditors**, for the screens whose findings were fixed (`SendMessage` to `audit-<area>`): "Re-shoot only these screens on <head> and say whether each finding is closed: <findings>."

All green and every finding closed: Result. Otherwise **one more round, the last**: only the red checks and the `must` and security findings the fix check reported, as Fixes; then the gate once more, alone. Stop early when no fix merges. After that, finish with what is true: a red gate or an open `must` or security finding is `PARTIAL`; `should` findings left open are listed in the results.

## Result

Write `reports/ship.json` (the report skill and delivery read it):
```json
{
  "outcome": "DONE | PARTIAL | BLOCKED",
  "head": "<sha>",
  "size": "small | medium | large",
  "shipped": [{ "id": "", "issues": [] }],
  "notShipped": [{ "id": "", "issues": [], "why": "" }],
  "lanes": [{ "id": "", "round": "wave 1 | w1-fix | final-fix", "status": "merged | dropped", "attempts": 1, "decisions": [], "notes": [], "outside": [] }],
  "untestable": ["<issues>: <item> (<why>)"],
  "blocked": ["<issues>: <item> (needs <lane>)"],
  "foreign": ["<lane>: <cmd> (<counts>)"],
  "reviews": [{ "round": "wave 1 | final | fix check", "findings": 0, "actionable": 0, "open": 0, "nits": [] }],
  "gate": { "green": true, "runs": 1, "checks": [{ "cmd": "", "pass": true, "counts": "", "time": "" }], "failures": [{ "problem": "", "files": [] }] },
  "fixed": [], "open": [], "security": [],
  "times": { "total": "", "expected": "<the plan's expect>", "stages": { "recon": "", "plan": "", "wave 1": "", "finish": "" }, "building": "", "afterTheLastMerge": "" },
  "tokens": 0,
  "leftover": ["<worktree paths of lanes that never merged>"]
}
```
- `outcome`: `BLOCKED` when nothing shipped; `DONE` when every planned lane shipped, the gate is green and no `must` or security finding is open; else `PARTIAL`. `run_finish` checks the part it can see (lanes merged on the branch, no blocking fix lane open, no review still out, every `run_check` receipt passing on the current head) and refuses `DONE` with the reasons otherwise.
- `gate.failures`: a red gate's failures, or a green gate's open `must` and security findings. `gate.runs`: how many times the whole gate ran.
- `open`: each problem once (the same file, a source file and its tests as one, and lines within 5), keeping the most severe; `security` is the open ones with `security`.
- `times`: from the mod (`lane_update` with no lanes): the stages as it lists them, `building` the time from the plan to the last planned lane's merge, `afterTheLastMerge` the rest of the ship phase. Without the mod, from the times you noted in `RUN.md`.
- `tokens`: the sum of `total_tokens` over every agent's result; `null` if a result didn't report it.

## Resume and stop

- After a compaction, the lanes table (`lane_update` with no lanes) says where each lane and review is; finish the step it records.
- After the session restarted (its agents are gone; a lane's last report never came): for each lane still `building` or `retry`, launch a new implementer with the same name and prompt, plus "Your worktree has your earlier commits: continue from them." Relaunch a lost review or contract the same way, and send later fixes as Fixes step 3 says.
- The watchdog's wrap-up notice: `TaskStop` each running agent, then go to delivery with what merged, as `PARTIAL`.
