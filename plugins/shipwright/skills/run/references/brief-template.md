# BRIEF.md template

Fill every `<…>` from recon and keep it under ~60 lines. It holds this repo's facts only: the generic rules live in the agent definitions, so don't repeat them here. Agents don't load CLAUDE.md files, so carry over every rule from the user's and the repo's CLAUDE.md that binds how code is built or checked.

```markdown
# Brief: <goal>
Feature branch: `<feature-branch>`.
Mode: <away: never ask; decide by issue > plan > design > repo docs/ADRs > smallest safe option, and list decisions | around: stop and report questions that change scope, architecture or data model>.

## Setup (in your worktree)
- Install: `<cmd>`. A kept worktree installs again only when the lockfile changed.
- Data volume: <rows per main table that a list, search or report must hold up at; the command or helper that seeds them>.
- DB: set `<DATABASE_URL vars>` to the DB your task names (it ends in `_test`); prepare it with `<cmd>`.
- Port: `<PORT var>` = the port your task names. Browser: <notes>. Local config to copy and never commit: <files>.
- Merges (the check worktree of the feature branch): DB `<db>`, port `<port>`. The gate's parts: each its own DB, port and state folder (`<VAR>`), as the plan lists them.

## Lane checks (all of them before you finish, exclude gate-only commands)
- <profile lane command and its explicit base and targets, or the discovered fast checks>
- Focused unit tests: `<cmd> <paths>` (don't export e2e-only flags such as `<FLAG>` for unit runs)
- e2e: `<cmd> <filter from your task>`
- Already failing on the base (don't fix, don't re-prove): <list | none>

## One-writer files
<the schema, migrations and their snapshots, lockfiles, generated files, route and locale registries → the lane that owns each this run, and the command that regenerates it>. Change one only if your task says you own it; never edit a generated file by hand.

## Invariants
<the repo's rules, e.g. auth → authorize → validate → DB; schema and its verification aligned; realtime publish inside the write's transaction; UI only from design-system tokens; all locale files together; size caps; naming>

## Docs to update when behaviour changes
<behaviour area → owning doc>

## Commit message
`<imperative summary> (<ISSUE>)`, a blank line, then <the repo's trailers | your own attribution line (the one your instructions give, naming your model)>

## Read only if your lane touches it
<doc → when it matters>
```
