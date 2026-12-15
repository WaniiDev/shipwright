import type { EngineInterface, Register, Timer } from 'claude-code'

import type { ActiveGoal, ActivePlan, Lane, LaneStatus, Limits, Outcome, Receipt, Run, Stage } from '../types'

// Goal mode and exit paths for a shipwright run, enforced in code
// instead of prose: start_goal (queues /goal and keeps its finish line in the
// system prompt), run_start / run_finish tools, a progress and budget
// watchdog, a quiet-run wake-up, the lane ledger (lane_update: the retry cap,
// one owner per file, reviews that report before their fixes start, the time
// each stage and lane took, and what DONE may claim), /shipwright-stop, a /goal clear on every
// terminal state, and command guards while a run is active. Before a run,
// plan_step chains /shipwright:plan's commands: wayfinder, to-spec, to-tickets,
// then a compaction and /shipwright:run.

type $ = EngineInterface

const RUN = { plugin: 'shipwright', key: 'run' } as const
const GOAL = { plugin: 'shipwright', key: 'goal' } as const
const START = 'mcp__shipwright__run_start'
const FINISH = 'mcp__shipwright__run_finish'
const START_GOAL = 'mcp__shipwright__start_goal'
const PLAN = { plugin: 'shipwright', key: 'plan' } as const
const PLAN_STEP = 'mcp__shipwright__plan_step'
const LANES = 'mcp__shipwright__lane_update'
const CHECK = 'mcp__shipwright__run_check'
const CHECK_ID = /^[\w.-]{1,40}$/
/** A check's limit unless it asks for more, and process.run's own ceiling. */
const CHECK_MINUTES = 10
/** The most a check may ask for; past process.run's ceiling it runs through process.spawn. */
const MAX_CHECK_MINUTES = 30
/** A check that used this share of its limit is slow: it may be split, and the mod says so. */
const SLOW = 0.7
const TAIL_CHARS = 2000
const SHA = /\b[0-9a-f]{6,40}\b/
const STATUSES: readonly LaneStatus[] = ['planned', 'contract', 'building', 'retry', 'waiting', 'merged', 'dropped', 'reviewing', 'reported']
const REVIEW_STATUSES: readonly LaneStatus[] = ['reviewing', 'reported', 'dropped']
/** An agent holds the lane's files. */
const ACTIVE: readonly LaneStatus[] = ['contract', 'building', 'retry', 'waiting']
const MAX_STAGES = 60
// The command each plan stage runs, by its name without a plugin prefix.
const STEPS = { wayfinder: 'wayfinder', spec: 'to-spec', tickets: 'to-tickets' } as const
const NEXT = ['wayfinder', 'spec', 'tickets', 'ship', 'stop'] as const
type Next = (typeof NEXT)[number]
/** `/goal`'s own limit on a condition. */
const MAX_CONDITION = 4000
/** `/goal clear` and its aliases. */
const CLEARS = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel'])
// The desktop app's end-of-turn tools (task list, wrap-up box): bookkeeping, not work.
const TURN_TOOLS = 'mcp__ccd_turn__'
const OUTCOMES: readonly Outcome[] = ['DONE', 'PARTIAL', 'BLOCKED']
const CHECK_HEAD_MS = 30_000
// Each tick also redraws the band, so its clock moves between tool calls.
const TICK_MS = 60_000
const MAX_QUIET_WAKES = 2

export const DEFAULTS: Limits = {
  maxHours: 8,
  maxIdleCalls: 60,
  maxSameFailure: 3,
  graceCalls: 15,
  maxQuietMinutes: 45,
  maxReports: 12,
  maxRetries: 2,
}

// Commands no agent may run while a run is active.
export const GUARDS: readonly (readonly [RegExp, string])[] = [
  [/(^|[\s;&|(])(pkill|killall)\s/, 'never kill by pattern; kill only PIDs you started'],
  [/\bkill\b[^;&|]*\$\(\s*pgrep/, 'never kill by pattern; kill only PIDs you started'],
  // git's own options (-C <dir>, -c <key=value>, --git-dir=…) may sit between `git` and `push`.
  [/\bgit(?:\s+(?:-[cC]\s+(?:"[^"]*"|'[^']*'|\S+)|--[\w-]+(?:=\S+)?))*\s+push\b[^;&|]*\s(--force(?![\w-])|-f\b|\+\S)/, 'no force push (use --force-with-lease on your own lane branch if you must)'],
  [/\bgit\b[^;&|]*\s--no-verify\b/, 'never skip git hooks'],
]

export function guardReason(command: string): string | undefined {
  return GUARDS.find(([pattern]) => pattern.test(command))?.[1]
}

export function failureKey(command: string): string {
  return command.trim().replace(/\s+/g, ' ').slice(0, 200)
}

export function finalLine(outcome: Outcome, summary: string, userAction?: string): string {
  const action = userAction ? `; you must: ${userAction}` : ''
  return `GOAL: ${outcome} — ${summary}${action}`
}

let run: Run | null = null

// A run saved by an earlier version has no ledger, no receipts and no newer limits or lane fields.
function restore(stored: Run | null | undefined): Run | null {
  if (!stored) return null
  const lanes: Record<string, Lane> = {}
  for (const [id, lane] of Object.entries(stored.lanes ?? {})) {
    lanes[id] = { ...lane, blocking: lane.blocking ?? true, sha: lane.sha ?? '', review: lane.review ?? false, owns: lane.owns ?? [], times: lane.times ?? {}, since: lane.since ?? stored.startedAt }
  }
  const checks: Record<string, Receipt> = {}
  for (const [id, receipt] of Object.entries(stored.checks ?? {})) {
    checks[id] = { ...receipt, limitMs: receipt.limitMs ?? CHECK_MINUTES * 60_000, runs: receipt.runs ?? 1, totalMs: receipt.totalMs ?? receipt.endedAt - receipt.startedAt, splitOf: receipt.splitOf ?? '' }
  }
  return { ...stored, reports: stored.reports ?? 0, lanes, checks, firstStartedAt: stored.firstStartedAt ?? stored.startedAt, stages: stored.stages ?? [], limits: { ...DEFAULTS, ...stored.limits } }
}

// A path as the ledger compares it: forward slashes, no ./ in front, and a glob cut back to the folder it starts in.
function ownedPath(path: string): string {
  const parts = path.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').split('/').filter(part => part !== '' && part !== '.')
  const glob = parts.findIndex(part => /[*?[{]/.test(part))
  return (glob === -1 ? parts : parts.slice(0, glob)).join('/')
}

// The first path two lanes both own: the same file, or a folder one has and a file of it the other has. An empty
// path is the whole repo.
export function sharedPath(one: readonly string[], other: readonly string[]): string | undefined {
  for (const a of one.map(ownedPath)) {
    for (const b of other.map(ownedPath)) {
      if (a === b || a === '' || b === '' || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return a.length >= b.length ? a || b : b
    }
  }
  return undefined
}

function isOpen(lane: Lane): boolean {
  return lane.status !== 'merged' && lane.status !== 'dropped'
}

// Two open lanes that would write the same file: lanes of one wave, or any two an agent is working in now.
// A merge conflict costs more than the wave it saves, so the ledger refuses the plan instead.
export function ownersClash(lanes: Record<string, Lane>, changed: ReadonlySet<string>): string | undefined {
  const rows = Object.values(lanes).filter(lane => !lane.review && isOpen(lane) && lane.owns.length > 0)
  for (const lane of rows) {
    if (!changed.has(lane.id)) continue
    for (const other of rows) {
      if (other.id === lane.id) continue
      if (lane.wave !== other.wave && !(ACTIVE.includes(lane.status) && ACTIVE.includes(other.status))) continue
      const path = sharedPath(lane.owns, other.owns)
      if (path !== undefined) return `Lanes ${lane.id} and ${other.id} both own ${path}: one lane per file at a time. Join them into one lane that builds both in order, or put one in a later wave (a fix lane: after the other merges).`
    }
  }
  return undefined
}

function laneStatus(lane: Lane): string {
  return lane.status === 'retry' ? `retry ${lane.retries}` : lane.status
}

// The ledger as the orchestrator reads it back: after every lane_update and in a compaction's summary.
export function lanesTable(current: Run): string {
  const rows = Object.values(current.lanes)
  if (rows.length === 0) return 'No lanes recorded yet.'
  return ['id | wave | issues | status | note', ...rows.map(lane => `${lane.id} | ${lane.wave} | ${lane.issues} | ${laneStatus(lane)} | ${lane.note}`)].join('\n')
}

// Lanes that keep a run from being DONE: a planned lane that isn't merged, or a fix lane still open. A dropped
// fix lane counts only when it carried a must or security finding (blocking, the default).
function unshipped(current: Run): Lane[] {
  return Object.values(current.lanes).filter(lane => !lane.review && lane.status !== 'merged' && !(lane.fix && !lane.blocking && lane.status === 'dropped'))
}

// The checks that were cut out of this one. With two or more, they stand in for it and it is no longer required.
function splitsOf(current: Run, id: string): string[] {
  return Object.values(current.checks).filter(receipt => receipt.splitOf === id).map(receipt => receipt.id)
}

function isRetired(current: Run, id: string): boolean {
  return splitsOf(current, id).length >= 2
}

function short(sha: string): string {
  return sha.slice(0, 7)
}

function receiptLine(receipt: Receipt, head: string): string {
  const result = receipt.timedOut ? 'timed out' : `exit ${receipt.exitCode}`
  const stale = head !== '' && receipt.headSha !== head ? ', stale' : ''
  return `${receipt.id} ${result} @${short(receipt.headSha)}${stale}`
}

// A check as the GOAL line and the table show it: its receipt, or the checks that stand in for it.
function checkLine(current: Run, receipt: Receipt, head: string): string {
  return isRetired(current, receipt.id) ? `${receipt.id} split into ${splitsOf(current, receipt.id).join(', ')}` : receiptLine(receipt, head)
}

export function checksTable(current: Run, head: string): string {
  const rows = Object.values(current.checks)
  if (rows.length === 0) return 'No gate checks run yet.'
  return [
    `Gate checks (branch head ${short(head) || 'unknown'}):`,
    ...rows.map(receipt => `${checkLine(current, receipt, head)} | ${span(receipt.endedAt - receipt.startedAt)} | ${receipt.command}`),
  ].join('\n')
}

// The DONE predicate, fail-closed: every reason the run may not be DONE now, from the mod's own records and
// git, never from an agent's report. Empty means DONE is allowed.
export function doneGaps(current: Run, head: string): string[] {
  const gaps: string[] = []
  const lanes = Object.values(current.lanes)
  if (!lanes.some(lane => lane.status === 'merged')) gaps.push('no lane is merged (record the lanes with lane_update)')
  const open = unshipped(current)
  if (open.length > 0) gaps.push(`not merged: ${open.map(lane => `${lane.id} (${laneStatus(lane)}${lane.fix ? ', blocking fix' : ''})`).join(', ')}`)
  const reviewing = lanes.filter(lane => lane.review && lane.status === 'reviewing')
  if (reviewing.length > 0) gaps.push(`still reviewing: ${reviewing.map(lane => lane.id).join(', ')} (record each as reported, or dropped with why)`)
  const checks = Object.values(current.checks)
  if (checks.length === 0) gaps.push('no gate check was run by the mod (run every gate command with run_check)')
  if (head === '') gaps.push(`the head of ${current.branch} cannot be read`)
  for (const receipt of checks) {
    if (isRetired(current, receipt.id)) continue
    if (receipt.timedOut || receipt.exitCode !== 0) gaps.push(`check ${receiptLine(receipt, head)}`)
    else if (head !== '' && receipt.headSha !== head) gaps.push(`check ${receipt.id} is stale: it passed @${short(receipt.headSha)}, the branch is @${short(head)}; run it again`)
  }
  return gaps
}
let ticker: Timer | null = null

async function save($: $): Promise<void> {
  await $.state.set(RUN, run)
}

// The band above the prompt: one quiet line, drawn from the saved run so every save redraws it.
type Tone = 'active' | 'stalling' | 'wrapup' | 'done' | 'partial' | 'blocked'

export type RunView = {
  tone: Tone
  /** What the run is doing, then its branch. */
  label: string
  branch: string
  /** The rest of the line, dim. */
  detail: string
  /** Share of the time budget spent, 0–1. */
  time: number
}

// Claude's own orange while it works; the theme's colors once it needs you or ends.
const TONES: Record<Tone, { theme: string; hex: string }> = {
  active: { theme: 'claude', hex: '#d97757' },
  stalling: { theme: 'warning', hex: '#e0a43a' },
  wrapup: { theme: 'warning', hex: '#e0a43a' },
  done: { theme: 'success', hex: '#5a9e6f' },
  partial: { theme: 'warning', hex: '#e0a43a' },
  blocked: { theme: 'error', hex: '#d0534f' },
}
const STALLING = 2 / 3

function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${Math.floor(minutes / 60)}h${minutes % 60}m`
}

// A short time, to the second below ten minutes: a check's 9m40s is not its 10m limit.
function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds >= 600) return duration(ms)
  return seconds % 60 === 0 ? `${seconds / 60}m` : `${Math.floor(seconds / 60)}m${seconds % 60}s`
}

// Where the run's wall time went: each stage, each lane and review by status, each gate check with its runs.
// From the mod's own clock, so the final results need no piecing together from the conversation.
export function timesReport(current: Run, now: number): string {
  const end = current.phase === 'ended' || current.phase === 'stopped' ? current.lastActivityAt : now
  const lines = [`Times (run ${duration(end - current.firstStartedAt)} so far):`]
  const stages = current.stages.map((stage, at) => `${stage.name} ${duration((current.stages[at + 1]?.at ?? end) - stage.at)}`)
  if (stages.length > 0) lines.push(`stages: ${stages.join(' · ')}`)
  const rows = Object.values(current.lanes).map(lane => {
    const spent: Partial<Record<LaneStatus, number>> = { ...lane.times }
    if (isOpen(lane) && lane.status !== 'planned' && lane.status !== 'reported') spent[lane.status] = (spent[lane.status] ?? 0) + Math.max(0, end - lane.since)
    const parts = STATUSES.filter(status => status !== 'planned' && (spent[status] ?? 0) > 0).map(status => `${status} ${duration(spent[status] ?? 0)}`)
    return parts.length === 0 ? '' : `${lane.id}: ${parts.join(', ')}`
  })
  if (rows.some(row => row !== '')) lines.push(`lanes: ${rows.filter(row => row !== '').join(' · ')}`)
  const checks = Object.values(current.checks).map(receipt => `${receipt.id} ${span(receipt.endedAt - receipt.startedAt)}${receipt.runs > 1 ? ` ×${receipt.runs} (${span(receipt.totalMs)})` : ''}`)
  if (checks.length > 0) lines.push(`checks: ${checks.join(' · ')}; ${span(Object.values(current.checks).reduce((sum, receipt) => sum + receipt.totalMs, 0))} in all`)
  return lines.join('\n')
}

function enterStage(current: Run, name: string, now: number): void {
  const stage: Stage = { name: name.slice(0, 40), at: now }
  if (current.stages[current.stages.length - 1]?.name === stage.name) return
  current.stages = [...current.stages, stage].slice(-MAX_STAGES)
}

// Numbers, not sentences: ◷ time used of the budget, ↻ calls since the last commit of the limit, ▦ lanes merged
// of those recorded. The reasons
// and the summary are in the transcript already.
export function runView(current: Run, now: number): RunView {
  const { limits, branch } = current
  const elapsed = now - current.startedAt
  const budget = limits.maxHours * 3_600_000
  const time = Math.min(1, Math.max(0, elapsed / budget))
  const clock = `◷ ${duration(elapsed)}/${duration(budget)}`
  const all = Object.values(current.lanes).filter(lane => !lane.review)
  const lanes = all.length === 0 ? '' : `  ▦ ${all.filter(lane => lane.status === 'merged').length}/${all.length}`
  const calls = `↻ ${current.idleCalls}/${limits.maxIdleCalls}${lanes}`
  if (current.phase === 'active') {
    const stalling = current.idleCalls / limits.maxIdleCalls >= STALLING
    return { tone: stalling ? 'stalling' : 'active', label: 'Shipping', branch, detail: `${clock}  ${calls}`, time }
  }
  if (current.phase === 'wrapup') {
    return { tone: 'wrapup', label: 'Wrapping up', branch, detail: `${clock}  ${calls}  ${current.graceLeft} left`, time }
  }
  const outcome = current.outcome ?? 'BLOCKED'
  const tone: Tone = outcome === 'DONE' ? 'done' : outcome === 'PARTIAL' ? 'partial' : 'blocked'
  const label = outcome === 'DONE' ? 'Shipped' : outcome === 'PARTIAL' ? 'Partly shipped' : 'Blocked'
  return { tone, label, branch, detail: `◷ ${duration(elapsed)}`, time }
}

// One thin ring, the time budget, that fills clockwise; it ends as a filled dot with a mark.
export function ringSvg(view: RunView): string {
  const { hex } = TONES[view.tone]
  const r = 7
  const length = 2 * Math.PI * r
  const ended = view.tone === 'done' || view.tone === 'partial' || view.tone === 'blocked'
  const body = ended
    ? `<circle cx="9" cy="9" r="8" fill="${hex}"/>` +
      (view.tone === 'done'
        ? '<path d="M5.5 9.2l2.3 2.3 4.7-4.9" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
        : view.tone === 'blocked'
          ? '<path d="M6.5 6.5l5 5m0-5l-5 5" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>'
          : '<path d="M5.8 9h6.4" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>')
    : `<circle cx="9" cy="9" r="${r}" fill="none" stroke="${hex}" stroke-opacity="0.2" stroke-width="2"/>` +
      (view.time > 0
        ? `<circle cx="9" cy="9" r="${r}" fill="none" stroke="${hex}" stroke-width="2" stroke-linecap="round" stroke-dasharray="${Math.max(0.5, length * view.time).toFixed(2)} ${length.toFixed(2)}" transform="rotate(-90 9 9)"/>`
        : '')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" width="18" height="18">${body}</svg>`
}

// The terminal's mark: Claude's ✻ while it works, then how it ended.
export function terminalGlyph(view: RunView): string {
  return view.tone === 'done' ? '✓' : view.tone === 'blocked' ? '✕' : view.tone === 'partial' ? '◐' : '✻'
}

async function headOf($: $, current: Run): Promise<string> {
  const ran = await $.process.run(['git', '-C', current.repoDir, 'rev-parse', current.branch])
  return ran.exitCode === 0 ? ran.stdout.trim() : ''
}

async function git($: $, cwd: string, args: readonly string[]): Promise<{ ok: boolean; out: string }> {
  const ran = await $.process.run(['git', '-C', cwd, ...args]).catch(() => null)
  return ran === null ? { ok: false, out: '' } : { ok: ran.exitCode === 0, out: ran.stdout.trim() }
}

// process.run takes no shell. A POSIX sh: on Windows the one beside Git's (the Bash tool's own), else sh on PATH.
async function posixShell($: $): Promise<string> {
  // session.info is newer than the mod's oldest build, where calling it throws: then a drive letter in git's own
  // path says Windows.
  let info: { platform?: string } | null = null
  try {
    info = await $.session.info()
  } catch {
    info = null
  }
  if (info?.platform !== undefined && info.platform !== 'windows') return 'sh'
  const ran = await $.process.run(['git', '--exec-path']).catch(() => null)
  const path = ran?.exitCode === 0 ? ran.stdout.trim().replace(/\\/g, '/') : ''
  if (info?.platform !== 'windows' && !/^[A-Za-z]:\//.test(path)) return 'sh'
  const root = path.replace(/\/(mingw64|mingw32|clangarm64|usr)\/libexec\/git-core$/i, '')
  return root === '' ? 'sh' : `${root}/bin/sh.exe`
}

// One gate command, to its end or its limit. Up to process.run's ceiling it is one call; a longer limit reads
// the child through process.spawn, which has no ceiling, and ends it when the limit passes. A build without
// process.spawn throws at the call: the check then runs under the ceiling, and its receipt says so in limitMs.
// ran null: it did not finish in time, or could not start.
type Ran = { ran: { exitCode: number; output: string } | null; limitMs: number }

async function runShell($: $, shell: string, command: string, cwd: string, limitMs: number): Promise<Ran> {
  const ceiling = CHECK_MINUTES * 60_000
  const once = async (): Promise<Ran> => {
    const capped = Math.min(limitMs, ceiling)
    const ran = await $.process.run([shell, '-c', command], { cwd, timeoutMs: capped }).catch(() => null)
    return { ran: ran === null ? null : { exitCode: ran.exitCode, output: `${ran.stdout}
${ran.stderr}`.trim() }, limitMs: capped }
  }
  if (limitMs <= ceiling) return once()
  let child: AsyncGenerator<{ text: string }, { code: number | null }>
  try {
    child = $.process.spawn({ argv: [shell, '-c', command], cwd })
  } catch {
    return once()
  }
  const late = new Promise<'late'>(resolve => {
    $.clock.after(limitMs, () => resolve('late'))
  })
  let output = ''
  try {
    for (;;) {
      const step = await Promise.race([child.next(), late])
      if (step === 'late') {
        // Leaving the stream is what ends the child.
        void child.return({ code: null }).catch(() => undefined)
        return { ran: null, limitMs }
      }
      if (step.done) return { ran: { exitCode: step.value.code ?? 1, output: output.trim() }, limitMs }
      output = `${output}${step.value.text}`.slice(-4 * TAIL_CHARS)
    }
  } catch {
    return { ran: null, limitMs }
  }
}

function progress(current: Run, now: number): void {
  current.idleCalls = 0
  current.reports = 0
  current.failures = {}
  current.quietWakes = 0
  current.lastActivityAt = now
}

function wrapUp(current: Run, reason: string): void {
  if (current.phase !== 'active') return
  current.phase = 'wrapup'
  current.reason = reason
  current.graceLeft = current.limits.graceCalls
}

function end($: $, current: Run, phase: 'ended' | 'stopped', outcome: Outcome, summary: string): void {
  current.phase = phase
  current.outcome = outcome
  current.summary = summary
  ticker?.cancel()
  ticker = null
  // A system notification where the surface has a channel; the band and the GOAL line show the end everywhere else.
  void $.ui.notify(finalLine(outcome, summary), { title: 'shipwright' }).catch(() => undefined)
}

// /goal only clears itself on met / impossible / fatal error, so every
// terminal state clears it here, once the session is idle.
function clearGoal($: $): void {
  void $.state.set(GOAL, null)
  $.clock.after(0, () => {
    void $.command.run({ command: 'goal', args: 'clear' }).catch(error => {
      $.ui.log(`shipwright: could not run /goal clear (${String(error)}); run it yourself.`)
    })
  })
}

function wrapUpNotice(current: Run): string {
  return [
    `shipwright watchdog: ${current.reason}.`,
    'Stop starting new work, and stop every running agent with TaskStop. Push the branch, save state (RUN.md, DECISIONS.md, draft PR),',
    `remove lane worktrees, then call run_finish with PARTIAL or BLOCKED. ${current.graceLeft} tool calls left before a hard stop.`,
  ].join(' ')
}

function startTicker($: $): void {
  ticker?.cancel()
  ticker = $.clock.every(TICK_MS, () => {
    void tick($)
  })
}

async function tick($: $): Promise<void> {
  if (run === null) return
  $.ui.invalidate('ui.render')
  if (run.phase !== 'active') return
  const now = await $.clock.now()
  if (now - run.startedAt >= run.limits.maxHours * 3_600_000) {
    wrapUp(run, `time budget of ${run.limits.maxHours}h is spent`)
    await save($)
    await $.prompt.submit({ text: wrapUpNotice(run) }).catch(() => undefined)
    return
  }
  if (now - run.lastActivityAt < run.limits.maxQuietMinutes * 60_000) return
  if (run.quietWakes >= MAX_QUIET_WAKES) {
    end($, run, 'stopped', 'BLOCKED', `no activity for ${run.limits.maxQuietMinutes} min after ${MAX_QUIET_WAKES} wake-ups`)
    await save($)
    clearGoal($)
    return
  }
  run.quietWakes += 1
  run.lastActivityAt = now
  await save($)
  await $.prompt
    .submit({
      text: `shipwright watchdog: no tool call and no agent report for ${run.limits.maxQuietMinutes} min. Check the running agents; relaunch or drop what hangs, or call run_finish if the run cannot continue.`,
    })
    .catch(() => undefined)
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

const startSpec = {
  name: 'run_start',
  description:
    'Start the shipwright watchdog for this run (call once after intake, and again on resume: the same branch keeps its lanes and gate receipts). It ends the run as BLOCKED instead of looping when there is no progress, the same command keeps failing, or the time budget is spent.',
  isDeferred: true,
  inputSchema: {
    type: 'object',
    properties: {
      branch: { type: 'string', description: 'The feature branch; a new commit on it counts as progress.' },
      repo_dir: { type: 'string', description: 'Absolute path of the main checkout.' },
      max_hours: { type: 'number', description: `Wall-clock budget (default ${DEFAULTS.maxHours}).` },
      max_idle_calls: { type: 'number', description: `Orchestrator tool calls without progress before wrap-up (default ${DEFAULTS.maxIdleCalls}).` },
      max_same_failure: { type: 'number', description: `Times the same command may fail without progress (default ${DEFAULTS.maxSameFailure}).` },
    },
    required: ['branch', 'repo_dir'],
  },
}

const finishSpec = {
  name: 'run_finish',
  description:
    'End the shipwright run in exactly one terminal state. Call it last, after pushing the branch, saving state and removing lane worktrees. DONE: everything shipped and verified; the mod refuses it without a merged lane, with a lane or blocking fix lane not merged, with a review still reviewing, or without a passing run_check receipt for every gate check on the current branch head. Its result carries the times of the run. PARTIAL: some issues shipped, the rest listed. BLOCKED: only the user can unblock it (auth, secret, permission, approval) or the run cannot make progress.',
  isDeferred: true,
  inputSchema: {
    type: 'object',
    properties: {
      outcome: { type: 'string', enum: OUTCOMES },
      summary: { type: 'string', description: 'One line: PR/branch, what shipped, what did not and why.' },
      user_action: { type: 'string', description: 'For BLOCKED or PARTIAL: what the user must do.' },
    },
    required: ['outcome', 'summary'],
  },
}

const startGoalSpec = {
  name: 'start_goal',
  description:
    "Turn on Claude Code goal mode for a shipwright run: queues `/goal <condition>` exactly as if the user typed it. Call it once, right after the run skill's intake. The goal starts when this turn ends: say in one line that goal mode is armed, then end your turn.",
  isDeferred: true,
  inputSchema: {
    type: 'object',
    properties: {
      condition: { type: 'string', description: `The /goal completion condition, at most ${MAX_CONDITION} characters.` },
      run_file: { type: 'string', description: "Absolute path of the run's RUN.md." },
    },
    required: ['condition'],
  },
}

const planStepSpec = {
  name: 'plan_step',
  description:
    "Move a /shipwright:plan to its next stage: queues that stage's command exactly as if the user typed it, once this turn ends. wayfinder: `/wayfinder <goal>`. spec: `/to-spec`. tickets: `/to-tickets <spec issue>`. ship: `/compact`, then `/shipwright:run Implement <issue> and its sub-issues` (or `Implement the tickets in <folder>` for a local-markdown tracker). stop: ends the plan. Say in one line what comes next, then end your turn.",
  isDeferred: true,
  inputSchema: {
    type: 'object',
    properties: {
      next: { type: 'string', enum: NEXT },
      goal: { type: 'string', description: "wayfinder: the idea in the user's words." },
      issue: { type: 'string', description: 'tickets: the spec issue. ship: the parent issue whose sub-issues are the tickets, or the folder that holds them for a local-markdown tracker.' },
      run_args: { type: 'string', description: 'The first plan_step of a plan: extra arguments for /shipwright:run at the end, such as --auto.' },
    },
    required: ['next'],
  },
}

function planLine(plan: ActivePlan): string {
  return [
    'A /shipwright:plan is active in this session: it takes an idea to tickets, then ships them with /shipwright:run.',
    `The idea: ${plan.goal}`,
    `Stage: ${plan.stage}${plan.issue ? ` (${plan.issue})` : ''}. When the stage is done, call plan_step (load ${PLAN_STEP} with ToolSearch) with the next stage and end your turn; the plugin runs the next command.`,
    "- wayfinder, then spec: once the way is clear. Wayfinder making no map is normal: when nothing needs research, a prototype or more decisions, go straight to spec with no map. With a map, once every map ticket is closed. That is how to proceed; don't ask. If the map still has open tickets, tell the user to work them with /wayfinder <map> and to run /shipwright:plan <map> once the way is clear, then call plan_step with stop.",
    '- spec, then tickets: once the spec is published, with its issue.',
    '- tickets, then ship: once the user approved the tickets and they are published as sub-issues of the spec, with the spec issue (or, for a local-markdown tracker, the folder the ticket files are in).',
    'If a stage cannot go on (no issue tracker set up: /setup-matt-pocock-skills), tell the user and call plan_step with stop.',
  ].join('\n')
}

// A plugin's command is listed as `<plugin>:<name>`; take whichever spelling this session has.
async function commandNamed($: $, name: string): Promise<string | undefined> {
  const names = (await $.command.list()).map(command => command.name)
  return names.find(one => one === name) ?? names.find(one => one.endsWith(`:${name}`))
}

const laneSpec = {
  name: 'lane_update',
  description:
    "The shipwright run's lane ledger: record every lane when the plan is written, every review and audit when it starts, and every status change after. It returns the whole table; with no lanes it reads it, with the gate checks and where the run's time went. It refuses a retry past the limit (drop the lane instead), any change to a merged or dropped lane, merged unless the note's sha is on the branch, two open lanes that own the same file (lanes of one wave, or any two being built now), and a fix lane that starts while a review of its wave is still reviewing; run_finish refuses DONE while a planned lane or a blocking fix lane isn't merged or a review is still reviewing.",
  isDeferred: true,
  inputSchema: {
    type: 'object',
    properties: {
      stage: { type: 'string', description: 'The stage the run enters with this call (recon, plan, wave 1, finish, deliver): the mod keeps the time each one took.' },
      lanes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            status: { type: 'string', enum: STATUSES, description: 'retry: one more gap list sent back to the same implementer. reviewing and reported: review rows only.' },
            wave: { type: 'number', description: 'The finish (the whole-diff review, the audits and their fix lanes) is the wave after the last.' },
            owns: { type: 'array', items: { type: 'string' }, description: 'The files and folders the lane may change, from the repo root. Give it for every lane and fix lane.' },
            review: { type: 'boolean', description: 'A review or audit (review-wave-1, review-final, audit-lists): reviewing while it runs, reported when its findings are in. Fix lanes of its wave start only then.' },
            issues: { type: 'string', description: 'The issue keys the lane covers.' },
            fix: { type: 'boolean', description: 'A fix lane (review or gate findings), not a planned one.' },
            blocking: { type: 'boolean', description: 'Fix lanes: false only when it carries no must or security finding. A dropped blocking fix lane keeps the run from DONE.' },
            note: { type: 'string', description: 'merged: the merge commit sha on the branch (checked with git). Else the lane it waits for, or why it was dropped.' },
          },
          required: ['id', 'status'],
        },
      },
    },
  },
}

const checkSpec = {
  name: 'run_check',
  description:
    "Run one final-gate command yourself through the mod, which records a receipt: the exit code, the sha it ran on and the output's tail. These receipts are the only evidence run_finish accepts for DONE: every check id run once stays required, with the same command, and must have passed on the branch's current head. Run it in a clean checkout of the branch head (a gate worktree); checks in separate worktrees run side by side when called in one message. It blocks until the command exits or its limit passes. A check that timed out or ran close to its limit may be cut into parts: two or more checks that name it in split_of stand in for it.",
  isDeferred: true,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'A short name for the check (typecheck, unit, e2e), letters, digits, . _ -.' },
      command: { type: 'string', description: 'The shell command, run by sh -c. Fixed once the id has run.' },
      cwd: { type: 'string', description: 'Absolute path of a clean checkout at the branch head.' },
      timeout_minutes: { type: 'number', description: `Default ${CHECK_MINUTES}, at most ${MAX_CHECK_MINUTES}. Prefer parts of about 5 minutes that run side by side to one long check.` },
      resource: { type: 'string', description: 'Optional exclusive resource name, e.g. local-cpu or browser. Checks sharing it queue before validating HEAD and starting the timeout.' },
      split_of: { type: 'string', description: 'The id of a check this one is a part of. Allowed only when that check timed out or used most of its limit, never to replace a failing one.' },
    },
    required: ['id', 'command', 'cwd'],
  },
}

function finishLine(goal: ActiveGoal): string {
  return [
    'A shipwright run is active in this session, in goal mode.',
    `Its finish line (the /goal condition): ${goal.condition}`,
    `Its state is in ${goal.runFile || 'RUN.md in the scratchpad'}: re-read it before acting after a compaction or a resume, then continue the shipwright:run skill from the step it records.`,
    'If `/goal` reports the goal achieved or cleared, this no longer applies.',
  ].join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    run = restore((await $.state.get(RUN)).value)
    await $.tool.register(startGoalSpec)
    await $.tool.register(laneSpec)
    await $.tool.register(checkSpec)
    await $.tool.register(startSpec)
    await $.tool.register(finishSpec)
    await $.tool.register(planStepSpec)
    await $.command.register({
      name: 'shipwright-stop',
      description: 'End the running shipwright run as BLOCKED and clear /goal, or end a /shipwright:plan',
    })
    if (run !== null && run.phase !== 'ended' && run.phase !== 'stopped') startTicker($)
    return next(e)
  })

  on('command.run', { command: 'shipwright-stop' }, async $ => {
    if ((await $.state.get(PLAN)).value) {
      await $.state.set(PLAN, null)
      if (run === null) return { text: 'Plan ended; nothing more runs.' }
    }
    if (run === null || run.phase === 'ended' || run.phase === 'stopped') {
      clearGoal($)
      return { text: 'No shipwright run is active; cleared /goal.' }
    }
    end($, run, 'stopped', 'BLOCKED', 'stopped by the user')
    await save($)
    clearGoal($)
    return { text: 'Run stopped as BLOCKED. The next tool call is refused and /goal is cleared.' }
  })

  on('tool.call', { tool: START_GOAL }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const condition = typeof input.condition === 'string' ? input.condition.trim() : ''
    if (condition === '') return { deny: 'start_goal needs a condition.' }
    if (condition.length > MAX_CONDITION) {
      return { deny: `The condition is ${condition.length} characters; /goal takes at most ${MAX_CONDITION}.` }
    }
    const runFile = typeof input.run_file === 'string' ? input.run_file.trim() : ''
    const goal: ActiveGoal = { condition, runFile, setAt: await $.clock.now() }
    await $.state.set(GOAL, goal)
    // A slash command can't run inside the hook the turn is waiting on: queue it for when the session is idle.
    $.clock.after(0, () => {
      void $.command.run({ command: 'goal', args: condition }).catch(() => {
        $.ui.toast('shipwright: /goal could not start. Type /goal and paste the condition from RUN.md.')
      })
    })
    return {
      result: `Goal mode is queued: /goal starts when this turn ends and keeps the run going until this condition is met:\n${condition}\nEnd your turn now.`,
    }
  }).catch(() => ({ deny: 'start_goal failed inside the shipwright mod; give the user the /goal line from RUN.md to paste.' }))

  on('tool.call', { tool: PLAN_STEP }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string).trim() : '')
    const next = NEXT.find(one => one === input.next) as Next | undefined
    if (next === undefined) return { deny: `plan_step needs next: one of ${NEXT.join(', ')}.` }
    const plan = (await $.state.get(PLAN)).value ?? null
    if (next === 'stop') {
      await $.state.set(PLAN, null)
      return { result: 'Plan ended. Tell the user where it stopped and what to run next.' }
    }
    if (next === 'wayfinder' && text('goal') === '') return { deny: "plan_step wayfinder needs goal: the idea in the user's words." }
    const issue = text('issue') || (plan?.issue ?? '')
    if ((next === 'tickets' || next === 'ship') && issue === '') return { deny: `plan_step ${next} needs issue.` }
    // A plan can start at any stage: from an idea, a cleared map, a spec or published tickets.
    const extra = text('run_args') || (plan?.runArgs ?? '')

    if (next === 'ship') {
      const ship = await commandNamed($, 'shipwright:run')
      if (ship === undefined) return { deny: '/shipwright:run is not in this session; reload the plugin.' }
      const runArgs = extra ? ` ${extra}` : ''
      // A local-markdown tracker's tickets are files in a folder, not sub-issues.
      // The spec named at the tickets stage, when the tickets live elsewhere (a local folder): the run reads it too.
      const spec = plan?.issue && plan.issue !== issue ? ` (spec: ${plan.issue})` : ''
      const work = /[\\/]|\.md$/.test(issue) ? `the tickets in ${issue}${spec}` : `${issue} and its sub-issues${spec}`
      await $.state.set(PLAN, null)
      // Queued in order for when the session is idle: the run starts from the tickets, not the planning talk.
      $.clock.after(0, () => {
        void (async () => {
          await $.command
            .run({ command: 'compact', args: `Planning is done; ${work} hold the plan. Keep only the idea, where the tickets are, and any decision not written in them.` })
            .catch(() => undefined)
          await $.command.run({ command: ship, args: `Implement ${work}${runArgs}` })
        })().catch(() => {
          $.ui.toast(`shipwright: /shipwright:run could not start. Type /shipwright:run Implement ${work}.`)
        })
      })
      return { result: `Queued /compact, then /shipwright:run Implement ${work}${runArgs}. They start when this turn ends. End your turn now.` }
    }

    const command = await commandNamed($, STEPS[next])
    if (command === undefined) {
      return { deny: `/${STEPS[next]} is not in this session: install the mattpocock-skills plugin, run /setup-matt-pocock-skills once in this repo, then try again.` }
    }
    const fresh: ActivePlan =
      next === 'wayfinder' || plan === null
        ? { stage: next, goal: text('goal') || issue, issue: next === 'wayfinder' ? '' : issue, runArgs: extra }
        : { ...plan, stage: next, issue, runArgs: extra }
    await $.state.set(PLAN, fresh)
    const args = next === 'wayfinder' ? fresh.goal : next === 'tickets' ? issue : ''
    $.clock.after(0, () => {
      void $.command.run({ command, args }).catch(() => {
        $.ui.toast(`shipwright: /${command} could not start. Type it yourself.`)
      })
    })
    return { result: `Queued /${command}${args ? ` ${args}` : ''}: it starts when this turn ends. End your turn now.` }
  }).catch(() => ({ deny: 'plan_step failed inside the shipwright mod; tell the user which command to run next.' }))

  // `/goal clear`, or a /goal for something else, ends this run's hold on the finish line.
  on('command.run', { command: 'goal' }, async ($, e, next) => {
    const args = e.args.trim()
    const goal = (await $.state.get(GOAL)).value ?? null
    if (goal !== null && args !== '' && (CLEARS.has(args.toLowerCase()) || args !== goal.condition)) {
      await $.state.set(GOAL, null)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Keeps the finish line in the system prompt, so it survives a compaction even if the conversation does not.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const goal = (await $.state.get(GOAL)).value ?? null
    const plan = (await $.state.get(PLAN)).value ?? null
    if (goal === null && plan === null) return composed
    const sections = [...composed.sections]
    if (goal !== null) sections.push({ id: 'shipwright:finish-line', text: finishLine(goal), scope: 'session' })
    if (plan !== null) sections.push({ id: 'shipwright:plan', text: planLine(plan), scope: 'session' })
    return { ...composed, sections }
  })

  // Some surfaces put session sections in the first message, which a compaction summarizes away: the summary
  // keeps the finish line too. A subagent's compaction is its own.
  on('session.compact', async ($, e, next) => {
    const goal = e.agentId === undefined ? ((await $.state.get(GOAL)).value ?? null) : null
    const plan = e.agentId === undefined ? ((await $.state.get(PLAN)).value ?? null) : null
    const ledger =
      e.agentId === undefined && run !== null && (Object.keys(run.lanes).length > 0 || Object.keys(run.checks).length > 0)
        ? `The run's lanes (lane_update with no lanes reads them again):\n${lanesTable(run)}\n${checksTable(run, run.head)}`
        : null
    if (goal === null && plan === null && ledger === null) return next(e)
    const lines = [goal && finishLine(goal), plan && planLine(plan), ledger].filter(Boolean).join('\n\n')
    const keep = `Keep this in the summary, word for word:\n${lines}`
    return next({ ...e, instructions: e.instructions ? `${e.instructions}\n\n${keep}` : keep })
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: START }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const branch = typeof input.branch === 'string' ? input.branch : ''
    const repoDir = typeof input.repo_dir === 'string' ? input.repo_dir : ''
    if (branch === '' || repoDir === '') return { deny: 'run_start needs branch and repo_dir.' }
    const now = await $.clock.now()
    const limits: Limits = {
      ...DEFAULTS,
      maxHours: num(input.max_hours, DEFAULTS.maxHours),
      maxIdleCalls: num(input.max_idle_calls, DEFAULTS.maxIdleCalls),
      maxSameFailure: num(input.max_same_failure, DEFAULTS.maxSameFailure),
    }
    // A resume of the same run keeps what it has proven: its lanes and receipts. Only the watchdog starts over.
    const resumed = run !== null && run.phase !== 'ended' && run.phase !== 'stopped' && run.branch === branch && run.repoDir === repoDir ? run : null
    const fresh: Run = {
      branch,
      repoDir,
      startedAt: now,
      firstStartedAt: resumed?.firstStartedAt ?? now,
      stages: resumed?.stages ?? [{ name: 'recon', at: now }],
      lastActivityAt: now,
      checkedAt: now,
      head: '',
      idleCalls: 0,
      reports: 0,
      lanes: resumed?.lanes ?? {},
      checks: resumed?.checks ?? {},
      failures: {},
      quietWakes: 0,
      graceLeft: limits.graceCalls,
      phase: 'active',
      reason: '',
      outcome: null,
      summary: '',
      limits,
    }
    fresh.head = await headOf($, fresh)
    run = fresh
    await save($)
    startTicker($)
    const kept = resumed === null ? '' : ` Resumed: kept ${Object.keys(fresh.lanes).length} lanes and ${Object.keys(fresh.checks).length} gate receipts.`
    return {
      result: `Watchdog on for ${branch}: ${limits.maxHours}h, ${limits.maxIdleCalls} idle calls, ${limits.maxSameFailure} same failures.${kept} End the run only through run_finish.`,
    }
  }).catch(() => ({ deny: 'run_start failed inside the shipwright mod; continue without the watchdog and follow the skill\'s stop rules.' }))

  on('tool.call', { tool: FINISH }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const outcome = OUTCOMES.find(one => one === input.outcome)
    const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
    if (outcome === undefined || summary === '') return { deny: 'run_finish needs outcome (DONE, PARTIAL or BLOCKED) and a summary.' }
    const userAction = typeof input.user_action === 'string' && input.user_action.trim() !== '' ? input.user_action.trim() : undefined
    if (run === null && outcome === 'DONE') {
      return { deny: 'DONE needs an active run with its lanes and gate receipts: call run_start first, or finish as PARTIAL or BLOCKED.' }
    }
    // The head now, from git: a receipt from an earlier commit proves nothing about this one.
    const head = run === null ? '' : await headOf($, run)
    if (run !== null && outcome === 'DONE') {
      const gaps = doneGaps(run, head)
      if (gaps.length > 0) {
        return {
          deny: `DONE refused, from the mod's own records: ${gaps.join('; ')}. Fix what you can (a failed or stale check: run_check again once fixed), or finish as PARTIAL with these as what did not ship.`,
        }
      }
    }
    // The GOAL line carries what the mod itself saw, so the human audits receipts, not the summary.
    const finishing = run
    const receipts = finishing === null ? [] : Object.values(finishing.checks).map(receipt => checkLine(finishing, receipt, head))
    const told = receipts.length > 0 ? `${summary} [gate: ${receipts.join(', ')}]` : summary
    const line = finalLine(outcome, told, userAction)
    let times = ''
    if (run !== null) {
      run.lastActivityAt = await $.clock.now()
      end($, run, 'ended', outcome, userAction ? `${told}; you must: ${userAction}` : told)
      times = `\n\n${timesReport(run, run.lastActivityAt)}`
      await save($)
    }
    return {
      result: `Run recorded as ${outcome}. Make no more tool calls, apart from the app's own end-of-turn wrap-up if it asks for one. End your reply with this exact line:\n${line}${times}`,
    }
  }).catch(() => ({ deny: 'run_finish failed inside the shipwright mod; end your reply with the GOAL line yourself.' }))

  on('tool.call', { tool: LANES }, async ($, e) => {
    if (run === null || run.phase === 'ended' || run.phase === 'stopped') return { deny: 'lane_update needs an active run: call run_start first.' }
    const current = run
    const { lanes: rows, stage } = e as unknown as { lanes?: unknown; stage?: unknown }
    const now = await $.clock.now()
    // Every row is checked before any is kept, so a refused call changes nothing.
    const lanes = { ...current.lanes }
    const changed = new Set<string>()
    const started: Lane[] = []
    for (const row of Array.isArray(rows) ? rows : []) {
      const one = (row ?? {}) as Record<string, unknown>
      const text = (key: string) => (typeof one[key] === 'string' ? (one[key] as string).trim() : '')
      const id = text('id')
      const status = STATUSES.find(each => each === one.status)
      if (id === '' || status === undefined) return { deny: `Each lane needs id and status: one of ${STATUSES.join(', ')}.` }
      const before = lanes[id]
      const review = typeof one.review === 'boolean' ? one.review : (before?.review ?? false)
      if (review !== REVIEW_STATUSES.includes(status) && status !== 'dropped') {
        return { deny: review ? `Review ${id} is reviewing, reported or dropped; it is not a lane.` : `Lane ${id}: ${status} is for a review or audit row (review: true).` }
      }
      if (before !== undefined && before.status !== status && (before.status === 'merged' || before.status === 'dropped')) {
        return { deny: `Lane ${id} is ${before.status}, which is final. New work on its files is a fix lane with its own id.` }
      }
      const retries = (before?.retries ?? 0) + (status === 'retry' ? 1 : 0)
      if (retries > current.limits.maxRetries) {
        return {
          deny: `Lane ${id} has used its ${current.limits.maxRetries} retries. Drop it (status dropped, note: its first gap), or merge it if its only gaps are its pre-merge review's findings.`,
        }
      }
      const note = text('note') || (before?.status === status ? before.note : '')
      // merged is git's word, not the agent's: the note's sha must be a commit on the branch.
      let sha = before?.sha ?? ''
      if (status === 'merged' && before?.status !== 'merged') {
        const named = SHA.exec(note)?.[0]
        if (named === undefined) return { deny: `Lane ${id}: merged needs the merge commit's sha in note.` }
        const found = await git($, current.repoDir, ['rev-parse', '--verify', '--quiet', `${named}^{commit}`])
        const onBranch = found.ok && (await git($, current.repoDir, ['merge-base', '--is-ancestor', found.out, current.branch])).ok
        if (!onBranch) return { deny: `Lane ${id}: ${named} is not a commit on ${current.branch}. Merge the lane first, then record it with the merge sha.` }
        sha = found.out
      }
      const fix = typeof one.fix === 'boolean' ? one.fix : (before?.fix ?? false)
      const owns = Array.isArray(one.owns) ? one.owns.filter((path): path is string => typeof path === 'string' && path.trim() !== '') : (before?.owns ?? [])
      const moved = before === undefined || before.status !== status
      const times = { ...before?.times }
      if (before !== undefined && moved) times[before.status] = (times[before.status] ?? 0) + Math.max(0, now - before.since)
      const lane: Lane = {
        id,
        wave: num(one.wave, before?.wave ?? 1),
        issues: text('issues') || (before?.issues ?? ''),
        fix,
        blocking: typeof one.blocking === 'boolean' ? one.blocking : (before?.blocking ?? true),
        status,
        retries,
        note,
        sha,
        review,
        owns,
        times,
        since: moved ? now : (before?.since ?? now),
      }
      lanes[id] = lane
      changed.add(id)
      if (fix && moved && ACTIVE.includes(status) && !(before !== undefined && ACTIVE.includes(before.status))) started.push(lane)
    }
    // Findings that arrive after their round's fix lanes have started cost a lane each: every review of the wave
    // reports first, then all of its findings are grouped once.
    for (const lane of started) {
      const pending = Object.values(lanes).filter(other => other.review && other.wave === lane.wave && other.status === 'reviewing')
      if (pending.length > 0) {
        return { deny: `Fix lane ${lane.id} can't start yet: ${pending.map(other => other.id).join(', ')} of wave ${lane.wave} ${pending.length === 1 ? 'is' : 'are'} still reviewing. Wait for every review and audit of the round, then group all their findings by the lane that owns the files.` }
      }
    }
    const clash = ownersClash(lanes, changed)
    if (clash !== undefined) return { deny: clash }
    current.lanes = lanes
    if (typeof stage === 'string' && stage.trim() !== '') enterStage(current, stage.trim(), now)
    await save($)
    if (changed.size > 0) return { result: lanesTable(current) }
    return { result: `${lanesTable(current)}\n\n${checksTable(current, await headOf($, current))}\n\n${timesReport(current, now)}` }
  }).catch(() => ({ deny: 'lane_update failed inside the shipwright mod; keep the lanes table in RUN.md instead.' }))

  // Serialize only callers sharing an explicit resource. A queued check still has
  // to validate the current revision and earn its own receipt when it starts.
  const queues = new Map<string, Promise<void>>()
  async function schedule<T>(resource: string, task: () => Promise<T>): Promise<T> {
    if (!resource) return task()
    const previous = queues.get(resource)
    let release!: () => void
    const turn = new Promise<void>(resolve => { release = resolve })
    queues.set(resource, turn)
    try {
      await previous
      return await task()
    } finally {
      release()
      if (queues.get(resource) === turn) queues.delete(resource)
    }
  }

  // The gate's evidence: the mod runs the command and records what it saw. Nothing an agent writes becomes a receipt.
  on('tool.call', { tool: CHECK }, async ($, e) => {
    if (run === null || run.phase === 'ended' || run.phase === 'stopped') return { deny: 'run_check needs an active run: call run_start first.' }
    const current = run
    const input = e as unknown as Record<string, unknown>
    const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string).trim() : '')
    const id = text('id')
    const command = text('command')
    const cwd = text('cwd')
    if (!CHECK_ID.test(id) || command === '' || cwd === '') return { deny: 'run_check needs id (letters, digits, . _ -), command and cwd.' }
    const resource = text('resource')
    if (resource && !CHECK_ID.test(resource)) return { deny: 'Use letters, digits, . _ - for resource.' }
    return schedule(resource, async () => {
      if (current !== run || current.phase === 'ended' || current.phase === 'stopped') return { deny: 'The run ended while this check was queued.' }
      const before = current.checks[id]
      if (before !== undefined && before.command !== command) {
        return { deny: `Check ${id} runs \`${before.command}\`; its command is fixed. A different command is a check with its own id, and ${id} stays required.` }
      }
      // A slow check may be cut into parts; a failing one may not be cut away.
      const splitOf = before?.splitOf || text('split_of')
      if (before === undefined && splitOf !== '') {
        const whole = current.checks[splitOf]
        if (whole === undefined || splitOf === id) return { deny: `split_of names a check that has run; ${splitOf} is not one.` }
        const slow = whole.timedOut || whole.endedAt - whole.startedAt >= whole.limitMs * SLOW
        if (!slow) {
          return { deny: `Check ${splitOf} neither timed out nor ran close to its limit (${span(whole.endedAt - whole.startedAt)} of ${span(whole.limitMs)}), so it stays required as it is. A failing check is fixed, not split.` }
        }
      }
      const guard = guardReason(command)
      if (guard !== undefined) return { deny: `shipwright guard: ${guard}.` }

      const branchHead = await headOf($, current)
      const at = await git($, cwd, ['rev-parse', 'HEAD'])
      if (!at.ok || branchHead === '' || at.out !== branchHead) {
        return { deny: `run_check runs only at the head of ${current.branch} (${short(branchHead) || 'unreadable'}); ${cwd} is at ${short(at.out) || 'no commit'}. Check out the head in a clean worktree.` }
      }
      const dirty = await git($, cwd, ['status', '--porcelain', '--untracked-files=no'])
      if (!dirty.ok || dirty.out !== '') return { deny: `${cwd} has uncommitted changes to tracked files; a receipt must be for the commit alone. Use a clean worktree of the head.` }

      const startedAt = await $.clock.now()
      const shell = await posixShell($)
      const { ran, limitMs } = await runShell($, shell, command, cwd, Math.min(num(input.timeout_minutes, CHECK_MINUTES), MAX_CHECK_MINUTES) * 60_000)
      const minutes = Math.round(limitMs / 60_000)
      const endedAt = await $.clock.now()
      const output = ran === null ? `did not finish within ${minutes} min, or could not start (${shell})` : ran.output
      // Checks called in one message run side by side: read the earlier receipt again, not the one from before the wait.
      const earlier = current.checks[id]
      const receipt: Receipt = {
        id,
        command,
        cwd,
        headSha: at.out,
        exitCode: ran === null ? -1 : ran.exitCode,
        timedOut: ran === null,
        startedAt,
        endedAt,
        tail: output.slice(-TAIL_CHARS),
        limitMs,
        runs: (earlier?.runs ?? 0) + 1,
        totalMs: (earlier?.totalMs ?? 0) + (endedAt - startedAt),
        splitOf,
      }
      current.checks = { ...current.checks, [id]: receipt }
      current.lastActivityAt = endedAt
      const passed = receipt.exitCode === 0
      if (!passed) {
        const key = failureKey(`run_check ${id}`)
        const count = (current.failures[key] ?? 0) + 1
        current.failures[key] = count
        if (count >= current.limits.maxSameFailure) wrapUp(current, `check ${id} failed ${count} times with no new commit`)
      }
      await save($)
      const notice = current.phase === 'wrapup' ? `\n\n${wrapUpNotice(current)}` : ''
      const took = endedAt - startedAt
      const parts = splitOf === '' ? [] : splitsOf(current, splitOf)
      const split =
        splitOf === '' ? '' : parts.length >= 2 ? `\n${splitOf} is split into ${parts.join(', ')}: they stand in for it.` : `\n${splitOf} stays required until a second check names it in split_of.`
      const slow =
        receipt.timedOut || took >= limitMs * SLOW
          ? `\nSlow: ${span(took)} of its ${minutes} min limit. Before it runs again, cut it into parts of about 5 minutes (two or more checks with split_of: "${id}"), each in its own worktree with its own state folder, DB and port, called in one message so they run side by side.`
          : ''
      return {
        result: `${passed ? 'PASS' : 'FAIL'} ${receiptLine(receipt, branchHead)} (${Math.round(took / 1000)}s)${split}${slow}\n--- output tail ---\n${receipt.tail}\n\n${checksTable(current, branchHead)}${notice}`,
      }
    })
  }).catch(() => ({ deny: 'run_check failed inside the shipwright mod; no receipt was recorded, so DONE stays refused. Finish as PARTIAL if it keeps failing.' }))

  // Every other tool call: the guards, the terminal lock, and the watchdog.
  on('tool.call', async ($, e, next) => {
    if (e.tool === START || e.tool === FINISH || e.tool === START_GOAL || e.tool === PLAN_STEP || e.tool === LANES || e.tool === CHECK || String(e.tool).startsWith(TURN_TOOLS) || run === null) {
      return next(e)
    }
    const current = run
    const isMain = e.agentId === undefined

    if (current.phase === 'ended' || current.phase === 'stopped') {
      if (e.tool === 'TaskStop') return next(e)
      return {
        deny: `The shipwright run is over (${current.outcome}). Make no more tool calls; end your reply with: ${finalLine(current.outcome ?? 'BLOCKED', current.summary)}`,
      }
    }

    const command = e.tool === 'Bash' ? e.command : ''
    const guard = command === '' ? undefined : guardReason(command)
    if (guard !== undefined) return { deny: `shipwright guard: ${guard}.` }

    if (!isMain) {
      // A sub-agent at work is activity, not progress: a long lane is not a quiet run.
      current.lastActivityAt = await $.clock.now()
      return next(e)
    }

    if (current.phase === 'wrapup') {
      if (e.tool === 'Agent' || e.tool === 'Workflow') return { deny: `No new agents or workflows: ${current.reason}. Wrap up and call run_finish.` }
      current.graceLeft -= 1
      if (current.graceLeft <= 0) {
        end($, current, 'stopped', 'BLOCKED', `watchdog: ${current.reason}, and run_finish was not called`)
        await save($)
        clearGoal($)
        return { deny: `Hard stop. ${finalLine('BLOCKED', current.summary)} — end your reply with that line.` }
      }
    }

    const ran = await next(e)
    const now = await $.clock.now()
    current.lastActivityAt = now
    current.idleCalls += 1

    if (now - current.checkedAt >= CHECK_HEAD_MS || /\bgit\s+(merge|commit|push)\b/.test(command)) {
      current.checkedAt = now
      const head = await headOf($, current)
      if (head !== '' && head !== current.head) {
        current.head = head
        progress(current, now)
      }
    }

    if (command !== '' && ran.deny === undefined && ran.isError === true) {
      const key = failureKey(command)
      const count = (current.failures[key] ?? 0) + 1
      current.failures[key] = count
      if (count >= current.limits.maxSameFailure) {
        wrapUp(current, `"${key.slice(0, 80)}" failed ${count} times with no new commit`)
      }
    }
    if (current.idleCalls >= current.limits.maxIdleCalls) {
      wrapUp(current, `${current.idleCalls} tool calls with no new commit on ${current.branch}`)
    }

    await save($)
    if (current.phase !== 'wrapup' || ran.deny !== undefined) return ran
    return { ...ran, context: [...(ran.context ?? []), wrapUpNotice(current)] }
  }).catch(($, e, next) => {
    // A watchdog failure must not stall the session: keep the guards, let the rest through.
    if (next.called) return next(e)
    const guard = e.tool === 'Bash' ? guardReason(e.command) : undefined
    return guard === undefined ? next(e) : { deny: `shipwright guard: ${guard}.` }
  })

  // The band: a ring on desktop, Claude's ✻ in the terminal, one line each. It yields to a survey and leaves with the run.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = restore((await $.state.get(RUN)).value)
    if (current === null || e.props.hasSurvey) return next(e)
    if (e.surface !== 'terminal' && e.surface !== 'desktop') return next(e)
    const view = runView(current, await $.clock.now())
    const color = TONES[view.tone].theme
    const { Box, Text } = $.ui.resolve(e)
    const line = (
      <Text wrap="truncate-end">
        <Text color={color} weight="medium">{view.label}</Text> <Text mono>{view.branch}</Text>
        <Text dimColor tabular>{'   '}{view.detail}</Text>
      </Text>
    )
    if (e.surface === 'terminal') {
      return (
        <Box flexDirection="row" gap="sm">
          <Text color={color}>{terminalGlyph(view)}</Text>
          {line}
        </Box>
      )
    }
    const { Svg } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" alignItems="center" gap="sm">
        <Svg source={ringSvg(view)} alt={`${view.label} ${view.branch}, ${Math.round(view.time * 100)}% of the time budget used`} width={18} height={18} />
        {line}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (run === null) return done
    if (e.agentId !== undefined) {
      // A sub-agent reported back: activity, and progress for the stall count, but only so many reports in a
      // row with no new commit. Past that, agents that keep failing no longer hold the watchdog off.
      if (run.phase === 'active') {
        const reports = run.reports + 1
        const now = await $.clock.now()
        if (reports <= run.limits.maxReports) progress(run, now)
        run.reports = reports
        run.lastActivityAt = now
        await save($)
      }
      return done
    }
    if (run.phase === 'ended' || run.phase === 'stopped') {
      run = null
      await save($)
      // The reply's GOAL line meets the /goal condition, which clears itself, and a stop already cleared it:
      // another /goal clear would only print "No goal set" as the session's last word.
      await $.state.set(GOAL, null)
    }
    return done
  })
}
