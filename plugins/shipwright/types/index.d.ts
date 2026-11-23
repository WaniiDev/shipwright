export type Outcome = 'DONE' | 'PARTIAL' | 'BLOCKED'

/** active: working · wrapup: a budget tripped, finish soon · ended: run_finish called · stopped: the watchdog ended it */
export type Phase = 'active' | 'wrapup' | 'ended' | 'stopped'

export type Limits = {
  maxHours: number
  maxIdleCalls: number
  maxSameFailure: number
  graceCalls: number
  maxQuietMinutes: number
  /** Sub-agent reports in a row, with no new commit, that still count as progress. */
  maxReports: number
  /** Times a lane's gaps may go back to its implementer before it is dropped. */
  maxRetries: number
}

/** planned: in the plan · contract: its tests are being written · retry: gaps sent back · waiting: on another lane · merged and dropped are final */
export type LaneStatus = 'planned' | 'contract' | 'building' | 'retry' | 'waiting' | 'merged' | 'dropped'

/** One row of the run's lane ledger, as `lane_update` last set it. */
export type Lane = {
  id: string
  wave: number
  /** The issue keys the lane covers. */
  issues: string
  /** A fix lane (review or gate findings), not a planned one. */
  fix: boolean
  /** A fix lane carrying a must or security finding: dropped, it still keeps the run from DONE. True unless set false. */
  blocking: boolean
  status: LaneStatus
  retries: number
  /** The merged sha, the lane it waits for, or why it was dropped. */
  note: string
  /** Once merged: the full sha the mod found on the branch. Never the agent's word. */
  sha: string
}

/**
 * What the mod saw when it ran one gate check itself (run_check): the only evidence DONE accepts.
 * A check id, once run, stays required for the rest of the run, with the same command.
 */
export type Receipt = {
  id: string
  command: string
  /** The checkout it ran in. */
  cwd: string
  /** HEAD of that checkout when it started, equal to the branch head then. */
  headSha: string
  /** The child's exit code; -1 when it timed out or could not start. */
  exitCode: number
  timedOut: boolean
  startedAt: number
  endedAt: number
  /** The last lines of its output, for the deny message and the audit. */
  tail: string
}

export type Run = {
  branch: string
  repoDir: string
  startedAt: number
  lastActivityAt: number
  checkedAt: number
  head: string
  idleCalls: number
  /** Sub-agent reports since the last new commit. */
  reports: number
  lanes: Record<string, Lane>
  /** The last receipt of every gate check, by its id. */
  checks: Record<string, Receipt>
  failures: Record<string, number>
  quietWakes: number
  graceLeft: number
  phase: Phase
  reason: string
  outcome: Outcome | null
  summary: string
  limits: Limits
}

/** The finish line of the run this session is orchestrating, as `start_goal` set it. */
export type ActiveGoal = {
  /** The `/goal` condition, word for word. */
  condition: string
  /** Where the run keeps its state (`RUN.md`), so it can be re-read after a compaction. */
  runFile: string
  /** When the goal was queued, in epoch milliseconds. */
  setAt: number
}

/** wayfinder: chart the way · spec: write the spec · tickets: split it into tickets · ship is never stored: it hands over to the run. */
export type PlanStage = 'wayfinder' | 'spec' | 'tickets'

/** A plan `/shipwright:plan` is taking from an idea to tickets, as `plan_step` last moved it. */
export type ActivePlan = {
  stage: PlanStage
  /** The idea in the user's words, as the plan started. */
  goal: string
  /** The issue the stage works from (the map or the spec), once there is one. */
  issue: string
  /** Extra arguments for `/shipwright:run` (`--auto`). */
  runArgs: string
}

declare module 'claude-code' {
  interface PluginState {
    'shipwright': { run: Run | null; goal: ActiveGoal | null; plan: ActivePlan | null }
  }
}
