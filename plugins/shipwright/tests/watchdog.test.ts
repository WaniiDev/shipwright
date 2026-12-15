import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'

const START = 'mcp__shipwright__run_start'
const FINISH = 'mcp__shipwright__run_finish'
const START_GOAL = 'mcp__shipwright__start_goal'
const PLAN_STEP = 'mcp__shipwright__plan_step'
const CHECK = 'mcp__shipwright__run_check'
const COMPOSE = { model: 'claude-sonnet-5-5', promptModel: 'claude-sonnet-5-5', surfaces: [], tools: [], outputStyle: null, traits: [] } as const
const TRANSCRIPT: SessionMessage[] = [{ role: 'user', text: 'ship WAN-1', toolUses: [] }]
const BAND = {
  plugin: 'shipwright',
  component: 'AbovePrompt',
  requestId: 'band',
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 6, bodyColumns: 80, scroll: { offset: 0, bodyRows: 6 }, view: {} },
} as const
const CONDITION = 'shipwright run for WAN-1. Met when the latest reply ends with a line starting "GOAL: DONE", "GOAL: PARTIAL" or "GOAL: BLOCKED".'

type World = {
  heads: string[]; goals: string[]; goalClears: number; prompts: string[]; toasts: string[]; failing: Set<string>; commands: string[]; installed: string[]
  /** Commits on the branch, for lane_update's merged check. */
  commits: Set<string>
  /** HEAD of each checkout run_check runs in; absent, the branch head. */
  checkouts: Record<string, string>
  dirty: Set<string>
  /** Gate commands: their exit code, or 'hang' to time out. Absent, exit 0. */
  gate: Record<string, number | 'hang'>
  /** How long a gate command takes, in ms: the test's clock moves on by it. */
  takes: Record<string, number>
  wait: (ms: number) => Promise<unknown>
  platform: 'linux' | 'windows'
  /** What `git --exec-path` prints. */
  execPath: string
  /** The shell each gate command ran under, and whether it was read through process.spawn. */
  shells: string[]
  spawned: string[]
}

const exited = (code: number, stdout = '') => ({ exitCode: code, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

// git and the shell as the mod sees them through process.run.
function exec(w: World, argv: readonly string[]) {
  if (argv[0] === 'git' && argv[1] === '-C') {
    const cwd = argv[2] ?? ''
    const [verb, first, , ref] = argv.slice(3)
    if (verb === 'rev-parse' && first === 'HEAD') return exited(0, `${w.checkouts[cwd] ?? w.heads[0]}\n`)
    if (verb === 'rev-parse' && first === '--verify') {
      const sha = (ref ?? '').replace('^{commit}', '')
      return w.commits.has(sha) ? exited(0, `${sha}0000\n`) : exited(1)
    }
    if (verb === 'merge-base') return w.commits.has((argv[5] ?? '').replace(/0000$/, '')) ? exited(0) : exited(1)
    if (verb === 'status') return exited(0, w.dirty.has(cwd) ? ' M src/a.ts\n' : '')
    return exited(0, `${w.heads[0]}\n`)
  }
  if (argv[0] === 'git' && argv[1] === '--exec-path') return exited(0, `${w.execPath}\n`)
  if (argv[1] === '-c') {
    w.shells.push(argv[0] ?? '')
    const code = w.gate[argv[2] ?? ''] ?? 0
    if (code === 'hang') throw new Error('timed out')
    return exited(code, code === 0 ? '12 passed' : '3 failed, 9 passed')
  }
  return exited(0, `${w.heads[0]}\n`)
}

// The world beneath the plugin: git, the UI, /goal, prompts and the tools themselves.
function world(on: On): World {
  const w: World = {
    heads: ['aaa'], goals: [], goalClears: 0, prompts: [], toasts: [], failing: new Set(), commands: [],
    commits: new Set(['abc123', 'a1b2c3d', 'b2c3d4e']), checkouts: {}, dirty: new Set(), gate: {},
    takes: {}, wait: async () => undefined, platform: 'linux', execPath: '/usr/lib/git-core', shells: [], spawned: [],
    installed: ['goal', 'compact', 'shipwright:run', 'mattpocock-skills:wayfinder', 'mattpocock-skills:to-spec', 'mattpocock-skills:to-tickets'],
  }
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('prompt.compose', () => ({ sections: [] }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('session.info', () => ({ value: { transcriptPath: '', platform: w.platform } }) as never)
  on('process.run', async ($, e) => {
    const took = e.argv[1] === '-c' ? (w.takes[e.argv[2] ?? ''] ?? 0) : 0
    if (took > 0) await w.wait(took)
    return { value: exec(w, e.argv) }
  })
  // A long check: the child's output in pieces, then how it ended. A hanging one never ends by itself.
  on('process.spawn', async function* ($, e) {
    const command = e.argv[2] ?? ''
    w.spawned.push(command)
    const code = w.gate[command] ?? 0
    if (code === 'hang') await new Promise(() => undefined)
    yield { stream: 'stdout' as const, text: code === 0 ? '40 passed' : '2 failed' }
    return { value: { code: code === 'hang' ? null : code, signal: null } }
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: { isSent: false, reason: 'no-surface' } }) as never)
  on('ui.toast', ($, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('tool.register', ($, e) => ({ value: { tool: e.name } }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.run', { command: 'goal' }, ($, e) => {
    w.goals.push(e.args)
    if (e.args === 'clear') w.goalClears += 1
    return { text: '' }
  })
  on('command.list', () => ({ value: w.installed.map(name => ({ name })) }) as never)
  on('command.run', ($, e) => {
    w.commands.push(`/${e.command}${e.args ? ` ${e.args}` : ''}`)
    return { text: '' }
  })
  on('prompt.submit', ($, e) => {
    w.prompts.push(e.text)
    return { text: e.text }
  })
  on('tool.call', ($, e) => {
    const command = e.tool === 'Bash' ? e.command : ''
    return (w.failing.has(command) ? { result: 'boom', isError: true } : { result: 'ok' }) as never
  })
  return w
}

async function begin($: Engine, limits: Record<string, number> = {}) {
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
  return $.tool.call({ tool: START, branch: 'feat/x', repo_dir: '/repo', ...limits } as never)
}

const bash = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command } as never)

const mainTurnEnds = ($: Engine) =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)

describe('shipwright watchdog', () => {
  test('guards apply only while a run is active', async ($, on) => {
    mock.clock(on)
    world(on)
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
    expect((await bash($, 'pkill -f vite')).deny).toBeUndefined()

    await begin($)
    expect((await bash($, 'pkill -f vite')).deny).toMatch(/kill only PIDs/)
    expect((await bash($, 'git push --force origin feat/x')).deny).toMatch(/force push/)
    expect((await bash($, 'git push --force-with-lease origin lane-1')).deny).toBeUndefined()
    expect((await bash($, 'git commit --no-verify -m x')).deny).toMatch(/git hooks/)
    expect((await bash($, 'bun test')).deny).toBeUndefined()
  })

  test('run_finish ends the run and locks tools; at turn end /goal is left to clear itself on the GOAL line', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await begin($)
    const finished = await $.tool.call({ tool: FINISH, outcome: 'BLOCKED', summary: 'CI secret missing', user_action: 'add NPM_TOKEN' } as never)
    expect(String(finished.result)).toContain('GOAL: BLOCKED — CI secret missing; you must: add NPM_TOKEN')

    expect((await bash($, 'bun test')).deny).toMatch(/run is over/)
    expect((await $.tool.call({ tool: 'TaskStop', task_id: 'x' } as never)).deny).toBeUndefined()

    await mainTurnEnds($)
    await clock.advance(1)
    expect(w.goalClears).toBe(0)
    expect((await bash($, 'pkill -f vite')).deny).toBeUndefined()
  })

  test('the same failure trips wrap-up, then a hard stop clears /goal', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await begin($, { max_same_failure: 2 })
    w.failing.add('bun test')
    await bash($, 'bun test')
    const tripped = await bash($, 'bun test')
    expect(tripped.context?.join(' ')).toMatch(/watchdog: "bun test" failed 2 times/)

    expect((await $.tool.call({ tool: 'Agent', prompt: 'x', description: 'x' } as never)).deny).toMatch(/No new agents/)
    expect((await $.tool.call({ tool: 'Workflow', name: 'shipwright:ship' } as never)).deny).toMatch(/No new agents or workflows/)
    let last = await bash($, 'git status')
    for (let i = 0; i < 20 && last.deny === undefined; i++) last = await bash($, 'git status')
    expect(last.deny).toMatch(/Hard stop\. GOAL: BLOCKED/)
    await clock.advance(1)
    expect(w.goalClears).toBe(1)
  })

  test('a new commit on the branch resets the idle count', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await begin($, { max_idle_calls: 3 })
    await bash($, 'ls')
    await bash($, 'ls')
    w.heads[0] = 'bbb'
    await bash($, 'git merge --no-ff lane-1')
    const after = await bash($, 'ls')
    expect(after.context).toBeUndefined()
    await clock.advance(1)
    expect(w.goalClears).toBe(0)
  })

  test('idle calls with no commit trip wrap-up', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($, { max_idle_calls: 3 })
    await bash($, 'ls')
    await bash($, 'ls')
    expect((await bash($, 'ls')).context?.join(' ')).toMatch(/3 tool calls with no new commit/)
  })

  test('a quiet run is woken, then stopped as BLOCKED', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await begin($)
    for (let i = 0; i < 3; i++) await clock.advance(50 * 60_000)
    expect(w.prompts.length).toBe(2)
    expect(w.prompts[0]).toMatch(/no tool call and no agent report/)
    expect(w.goalClears).toBe(1)
    expect(w.toasts).toEqual([])
    expect((await bash($, 'ls')).deny).toMatch(/run is over \(BLOCKED\)/)
  })

  test('a sub-agent at work keeps a long lane from looking quiet', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await begin($)
    for (let i = 0; i < 4; i++) {
      await clock.advance(40 * 60_000)
      await $.tool.call({ tool: 'Bash', command: 'bun test', agentId: 'lane-1' } as never)
    }
    expect(w.prompts.length).toBe(0)
    expect(w.goalClears).toBe(0)
  })

  test("the desktop app's turn tools are never counted or locked", async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($, { max_idle_calls: 2 })
    for (let i = 0; i < 3; i++) {
      const plan = await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', advance: true } as never)
      expect(plan.context).toBeUndefined()
    }
    await shipped($)
    await $.tool.call({ tool: FINISH, outcome: 'DONE', summary: 'PR #1 merged' } as never)
    expect((await $.tool.call({ tool: 'mcp__ccd_turn__wrap_up', recap: 'Shipped.' } as never)).deny).toBeUndefined()
    expect((await bash($, 'ls')).deny).toMatch(/run is over/)
  })

  test('/shipwright-stop ends the run and clears /goal', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await begin($)
    const stopped = await $.command.run({
      command: 'shipwright-stop',
      args: '',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    })
    expect(stopped.text).toMatch(/stopped as BLOCKED/)
    expect((await bash($, 'ls')).deny).toMatch(/stopped by the user/)
    await clock.advance(1)
    expect(w.goalClears).toBe(1)
  })
})

describe('shipwright goal mode', () => {
  test('start_goal queues /goal with the condition once the turn is over', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    const called = await $.tool.call({ tool: START_GOAL, condition: CONDITION, run_file: '/state/RUN.md' } as never)
    expect(called.deny).toBeUndefined()
    expect(String(called.result)).toMatch(/End your turn now/)
    expect(w.goals).toEqual([])
    await clock.advance(1)
    expect(w.goals).toEqual([CONDITION])
  })

  test('the finish line rides the system prompt until /goal is cleared', async ($, on) => {
    const clock = mock.clock(on)
    world(on)
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
    await $.tool.call({ tool: START_GOAL, condition: CONDITION, run_file: '/state/RUN.md' } as never)
    await clock.advance(1)
    const [section] = (await $.prompt.compose(COMPOSE as never)).sections
    expect(section?.id).toBe('shipwright:finish-line')
    expect(section?.text).toContain(CONDITION)
    expect(section?.text).toContain('/state/RUN.md')
    await $.command.run({ command: 'goal', args: 'clear' } as never)
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
  })

  test("a compaction keeps the finish line in the main conversation's summary only", async ($, on) => {
    const clock = mock.clock(on)
    world(on)
    const told: (string | undefined)[] = []
    on('session.compact', ($, e) => {
      told.push(e.instructions)
      return { messages: e.messages }
    })
    await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT })
    await $.tool.call({ tool: START_GOAL, condition: CONDITION, run_file: '/state/RUN.md' } as never)
    await clock.advance(1)
    await $.session.compact({ trigger: 'manual', instructions: 'keep the API notes', messages: TRANSCRIPT })
    await $.session.compact({ trigger: 'auto', agentId: 'lane-a', messages: TRANSCRIPT })
    await $.command.run({ command: 'goal', args: 'clear' } as never)
    await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT })
    expect(told[0]).toBeUndefined()
    expect(told[1]).toMatch(/^keep the API notes\n\nKeep this in the summary, word for word:\n/)
    expect(told[1]).toContain(CONDITION)
    expect(told[1]).toContain('/state/RUN.md')
    expect(told[2]).toBeUndefined()
    expect(told[3]).toBeUndefined()
  })

  test('start_goal refuses an empty or oversized condition and queues nothing', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    expect((await $.tool.call({ tool: START_GOAL, condition: '  ' } as never)).deny).toMatch(/needs a condition/)
    expect((await $.tool.call({ tool: START_GOAL, condition: 'x'.repeat(4001) } as never)).deny).toMatch(/at most 4000/)
    await clock.advance(1)
    expect(w.goals).toEqual([])
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
  })

  test("the run's end drops the finish line and leaves /goal to clear itself on the GOAL line", async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await $.tool.call({ tool: START_GOAL, condition: CONDITION, run_file: '/state/RUN.md' } as never)
    await clock.advance(1)
    await begin($)
    await shipped($)
    await $.tool.call({ tool: FINISH, outcome: 'DONE', summary: 'branch pushed' } as never)
    await mainTurnEnds($)
    await clock.advance(1)
    expect(w.goals).toEqual([CONDITION])
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
  })

  test('the band is one line: a ring on desktop, ✻ in the terminal, then how the run ended', async ($, on) => {
    const clock = mock.clock(on)
    world(on)
    await begin($)
    await clock.advance(30 * 60_000)

    const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect((await desktop.find({ type: 'Text', text: /^Shipping$/ }))?.props.color).toBe('claude')
    expect((await desktop.find({ type: 'Text', text: /↻/ }))?.text).toBe('Shipping feat/x   ◷ 30m/8h  ↻ 0/60')
    expect(String((await desktop.find({ type: 'Svg' }))?.props.source)).toContain('stroke-dasharray')
    await desktop.unmount()

    const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await terminal.find({ type: 'Text', text: /^✻$/ }))?.props.color).toBe('claude')
    await terminal.unmount()

    await shipped($)
    await $.tool.call({ tool: FINISH, outcome: 'DONE', summary: 'PR #7 merged' } as never)
    const ended = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect((await ended.find({ type: 'Text', text: /^Shipped$/ }))?.props.color).toBe('success')
    expect(String((await ended.find({ type: 'Svg' }))?.props.source)).toContain('M5.5 9.2')
    await ended.unmount()
  })
})

const LANES = 'mcp__shipwright__lane_update'
const lanes = ($: Engine, ...rows: Record<string, unknown>[]) => $.tool.call({ tool: LANES, lanes: rows } as never)
// A run that has earned DONE: a merged lane and a passing gate check on the head.
const shipped = async ($: Engine) => {
  await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
  await $.tool.call({ tool: CHECK, id: 'unit', command: 'npm test', cwd: '/repo' } as never)
}
const agentReports = ($: Engine) =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'a1', reason: 'answer', agentId: 'lane-a' } as never)

describe('shipwright guards and stalls', () => {
  test("a force push is refused behind git's own options too", async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    expect((await bash($, 'git -C /repo push --force origin feat/x')).deny).toMatch(/force push/)
    expect((await bash($, 'git -C "/my repo" -c push.default=current push -f')).deny).toMatch(/force push/)
    expect((await bash($, 'git --git-dir=/repo/.git push origin +feat/x')).deny).toMatch(/force push/)
    expect((await bash($, 'git -C /repo push origin feat/x')).deny).toBeUndefined()
    expect((await bash($, 'git -C /repo commit -m "push -f later"')).deny).toBeUndefined()
  })

  test('agent reports count as progress only so many times with no new commit', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($, { max_idle_calls: 3 })
    for (let i = 0; i < 12; i++) {
      await bash($, 'ls')
      expect((await bash($, 'ls')).context).toBeUndefined()
      await agentReports($)
    }
    await bash($, 'ls')
    await bash($, 'ls')
    await agentReports($)
    expect((await bash($, 'ls')).context?.join(' ')).toMatch(/3 tool calls with no new commit/)
  })

  test('a new commit lets agent reports count again', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($, { max_idle_calls: 3 })
    for (let i = 0; i < 13; i++) await agentReports($)
    w.heads[0] = 'bbb'
    await bash($, 'git merge --no-ff lane-1')
    await bash($, 'ls')
    await bash($, 'ls')
    await agentReports($)
    expect((await bash($, 'ls')).context).toBeUndefined()
  })
})

describe('shipwright lane ledger', () => {
  test('it keeps the lanes, returns the table and shows the count in the band', async ($, on) => {
    mock.clock(on)
    world(on)
    expect((await lanes($, { id: 'api', status: 'planned' })).deny).toMatch(/call run_start first/)
    await begin($)
    await lanes($, { id: 'api', wave: 1, issues: 'WAN-1', status: 'planned' }, { id: 'ui', wave: 2, issues: 'WAN-2', status: 'planned' })
    const merged = await lanes($, { id: 'api', status: 'merged', note: 'abc123' })
    expect(String(merged.result)).toBe('id | wave | issues | status | note\napi | 1 | WAN-1 | merged | abc123\nui | 2 | WAN-2 | planned | ')
    expect(String((await lanes($)).result)).toContain('ui | 2 | WAN-2 | planned')

    const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await band.find({ type: 'Text', text: /▦/ }))?.text).toBe('Shipping feat/x   ◷ 0m/8h  ↻ 0/60  ▦ 1/2')
    await band.unmount()
  })

  test('a third retry is refused, and a merged or dropped lane is final', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'building' })
    await lanes($, { id: 'api', status: 'retry' })
    expect(String((await lanes($, { id: 'api', status: 'retry' })).result)).toContain('retry 2')
    expect((await lanes($, { id: 'api', status: 'retry' })).deny).toMatch(/used its 2 retries/)
    expect((await lanes($, { id: 'ui', status: 'planned' }, { id: 'api', status: 'retry' })).deny).toMatch(/used its 2 retries/)
    expect(String((await lanes($)).result)).not.toContain('ui')

    await lanes($, { id: 'api', status: 'dropped', note: 'typecheck still fails' })
    expect((await lanes($, { id: 'api', status: 'building' })).deny).toMatch(/dropped, which is final/)
    expect((await lanes($, { id: 'api', status: 'later' })).deny).toMatch(/needs id and status/)
  })

  test('run_finish refuses DONE while a planned lane is not merged', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' }, { id: 'ui', status: 'dropped', note: 'needs a secret' }, { id: 'w1-fix1', fix: true, blocking: false, status: 'dropped' })
    await check($, 'unit', 'npm test')
    const done = await $.tool.call({ tool: FINISH, outcome: 'DONE', summary: 'PR #1 open' } as never)
    expect(done.deny).toMatch(/not merged: ui \(dropped\)\. .*finish as PARTIAL/)
    expect((await bash($, 'ls')).deny).toBeUndefined()
    const partial = await $.tool.call({ tool: FINISH, outcome: 'PARTIAL', summary: 'api shipped; ui dropped' } as never)
    expect(String(partial.result)).toContain('GOAL: PARTIAL')
  })

  test("a compaction keeps the lanes in the main conversation's summary", async ($, on) => {
    mock.clock(on)
    world(on)
    const told: (string | undefined)[] = []
    on('session.compact', ($, e) => {
      told.push(e.instructions)
      return { messages: e.messages }
    })
    await begin($)
    await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT })
    await lanes($, { id: 'api', wave: 1, issues: 'WAN-1', status: 'building' })
    await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT })
    await $.session.compact({ trigger: 'auto', agentId: 'lane-a', messages: TRANSCRIPT })
    expect(told[0]).toBeUndefined()
    expect(told[1]).toContain('api | 1 | WAN-1 | building')
    expect(told[2]).toBeUndefined()
  })
})

const check = ($: Engine, id: string, command: string, cwd = '/repo/.claude/worktrees/check-gate-1', more: Record<string, unknown> = {}) =>
  $.tool.call({ tool: CHECK, id, command, cwd, ...more } as never)
const finish = ($: Engine, outcome: string, summary = 'PR #1 open') => $.tool.call({ tool: FINISH, outcome, summary } as never)

// The loopholes DONE had: each case is a run that looks finished in the agent's words but not in the mod's records.
describe('shipwright completion gate', () => {
  test('all green on the branch head: DONE, and the GOAL line carries the receipts', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'planned' })
    await lanes($, { id: 'api', status: 'merged', note: 'merged a1b2c3d' })
    const ran = await check($, 'unit', 'npm test')
    expect(String(ran.result)).toMatch(/^PASS unit exit 0 @aaa/)
    expect(String(ran.result)).toContain('12 passed')
    const done = await finish($, 'DONE')
    expect(String(done.result)).toContain('GOAL: DONE — PR #1 open [gate: unit exit 0 @aaa]')
  })

  test('a merged ledger alone is not DONE: no receipt, no DONE', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    expect((await finish($, 'DONE')).deny).toMatch(/no gate check was run by the mod/)
    expect(String((await finish($, 'PARTIAL', 'gate not run')).result)).toContain('GOAL: PARTIAL — gate not run')
  })

  test('no lanes at all is not DONE', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await check($, 'unit', 'npm test')
    expect((await finish($, 'DONE')).deny).toMatch(/no lane is merged/)
  })

  test('DONE without run_start is refused; PARTIAL and BLOCKED still end', async ($, on) => {
    mock.clock(on)
    world(on)
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
    expect((await finish($, 'DONE')).deny).toMatch(/call run_start first/)
    expect(String((await finish($, 'BLOCKED', 'no auth')).result)).toContain('GOAL: BLOCKED — no auth')
  })

  test('a failed check blocks DONE and says which, with its exit code', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    w.gate['npm run e2e'] = 1
    await check($, 'unit', 'npm test')
    const red = await check($, 'e2e', 'npm run e2e')
    expect(String(red.result)).toMatch(/^FAIL e2e exit 1/)
    expect(String(red.result)).toContain('3 failed')
    expect((await finish($, 'DONE')).deny).toMatch(/check e2e exit 1 @aaa/)
    const partial = await finish($, 'PARTIAL', 'e2e red')
    expect(String(partial.result)).toContain('[gate: unit exit 0 @aaa, e2e exit 1 @aaa]')
  })

  test('a new commit makes every receipt stale until it runs again', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    await check($, 'unit', 'npm test')
    w.heads[0] = 'bbb'
    expect((await finish($, 'DONE')).deny).toMatch(/check unit is stale: it passed @aaa, the branch is @bbb/)
    await check($, 'unit', 'npm test')
    expect(String((await finish($, 'DONE')).result)).toContain('[gate: unit exit 0 @bbb]')
  })

  test('a check id stays required, with its command: a failing check cannot be renamed away or weakened', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    w.gate['npm test'] = 1
    await check($, 'unit', 'npm test')
    expect((await check($, 'unit', 'true')).deny).toMatch(/its command is fixed/)
    await check($, 'unit-2', 'true')
    expect((await finish($, 'DONE')).deny).toMatch(/check unit exit 1/)
  })

  test('a timed-out check is a failure, not a pass', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    w.gate['npm run e2e'] = 'hang'
    expect(String((await check($, 'e2e', 'npm run e2e')).result)).toMatch(/^FAIL e2e timed out/)
    expect((await finish($, 'DONE')).deny).toMatch(/check e2e timed out/)
  })

  test('a check runs only in a clean checkout of the branch head', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($)
    w.checkouts['/old'] = 'zzz'
    expect((await check($, 'unit', 'npm test', '/old')).deny).toMatch(/only at the head of feat\/x/)
    w.dirty.add('/dirty')
    expect((await check($, 'unit', 'npm test', '/dirty')).deny).toMatch(/uncommitted changes/)
    expect((await check($, 'unit', 'npm test; git push --force')).deny).toMatch(/force push/)
    expect((await lanes($)).result).toBeDefined()
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    expect((await finish($, 'DONE')).deny).toMatch(/no gate check was run/)
  })

  test("a misleading report: an echoed exit=0 and a made-up sha prove nothing", async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await bash($, 'npm test > log 2>&1; echo "exit=0"')
    expect((await lanes($, { id: 'api', status: 'merged', note: 'deadbeef' })).deny).toMatch(/deadbeef is not a commit on feat\/x/)
    expect((await lanes($, { id: 'api', status: 'merged', note: 'done, all green' })).deny).toMatch(/needs the merge commit's sha/)
    expect((await finish($, 'DONE')).deny).toMatch(/no lane is merged.*no gate check/)
  })

  test('a dropped fix lane blocks DONE unless it carried no must or security finding', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' }, { id: 'w1-fix1', fix: true, status: 'dropped', note: 'must: CSRF on /save' })
    await check($, 'unit', 'npm test')
    expect((await finish($, 'DONE')).deny).toMatch(/not merged: w1-fix1 \(dropped, blocking fix\)/)
    await lanes($, { id: 'w1-fix2', fix: true, blocking: false, status: 'dropped', note: 'should only' })
    expect((await finish($, 'DONE')).deny).not.toMatch(/w1-fix2/)
  })

  test('a resume keeps the lanes and receipts; a red check repeated trips wrap-up', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($, { max_same_failure: 2 })
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    await check($, 'unit', 'npm test')
    // A restart: the module's memory is gone, the session's state is not.
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
    const resumed = await $.tool.call({ tool: START, branch: 'feat/x', repo_dir: '/repo', max_same_failure: 2 } as never)
    expect(String(resumed.result)).toContain('kept 1 lanes and 1 gate receipts')
    expect(String((await lanes($)).result)).toContain('api | 1 |  | merged | a1b2c3d')
    w.gate['npm run lint'] = 2
    await check($, 'lint', 'npm run lint')
    expect(String((await check($, 'lint', 'npm run lint')).result)).toMatch(/watchdog: check lint failed 2 times/)
  })

  test("a compaction keeps the receipts with the lanes", async ($, on) => {
    mock.clock(on)
    world(on)
    const told: (string | undefined)[] = []
    on('session.compact', ($, e) => {
      told.push(e.instructions)
      return { messages: e.messages }
    })
    await begin($)
    await check($, 'unit', 'npm test')
    await $.session.compact({ trigger: 'auto', messages: TRANSCRIPT })
    expect(told[0]).toContain('unit exit 0 @aaa | 0s | npm test')
  })
})

// What made a run long, each refused or measured by the mod: lanes that meet in a file, fix lanes that start
// before every finding is in, a slow check nobody could cut, and no record of where the time went.
describe('shipwright proportion', () => {
  test('two lanes of a wave may not own the same file; a later wave or one joined lane may', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    const clash = await lanes(
      $,
      { id: 'tags', wave: 1, status: 'planned', owns: ['src/board.mjs', 'test/tags.test.mjs'] },
      { id: 'due', wave: 1, status: 'planned', owns: ['./src/board.mjs'] },
    )
    expect(clash.deny).toMatch(/Lanes (tags and due|due and tags) both own src\/board\.mjs: one lane per file/)
    expect(String((await lanes($)).result)).toContain('No lanes recorded yet.')

    expect((await lanes($, { id: 'schema', wave: 1, status: 'planned', owns: ['db/'] }, { id: 'api', wave: 1, status: 'planned', owns: ['db\\migrations\\0007.sql'] })).deny).toMatch(/both own db\/migrations\/0007\.sql/)
    expect((await lanes($, { id: 'a', wave: 1, status: 'planned', owns: ['src/a/**/*.ts'] }, { id: 'b', wave: 1, status: 'planned', owns: ['src/a/x.ts'] })).deny).toMatch(/both own src\/a\/x\.ts/)

    const apart = await lanes($, { id: 'tags', wave: 1, status: 'planned', owns: ['src/board.mjs'] }, { id: 'csv', wave: 2, status: 'planned', owns: ['src/board.mjs', 'src/export.mjs'] })
    expect(apart.deny).toBeUndefined()
  })

  test('a fix lane and a lane of the next wave may not build in the same file at once', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await lanes($, { id: 'api', wave: 1, status: 'merged', note: 'a1b2c3d', owns: ['src/api.ts'] }, { id: 'ui', wave: 2, status: 'planned', owns: ['src/api.ts', 'src/ui.tsx'] })
    await lanes($, { id: 'w1-fix1', wave: 1, fix: true, status: 'building', owns: ['src/api.ts'] })
    expect((await lanes($, { id: 'ui', status: 'building' })).deny).toMatch(/both own src\/api\.ts/)
    await lanes($, { id: 'w1-fix1', status: 'merged', note: 'b2c3d4e' })
    expect((await lanes($, { id: 'ui', status: 'building' })).deny).toBeUndefined()
  })

  test("no fix lane starts while a review of its wave is still reviewing, and DONE waits for it too", async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    await lanes($, { id: 'api', wave: 1, status: 'merged', note: 'a1b2c3d' })
    await lanes($, { id: 'review-final', wave: 2, review: true, status: 'reviewing' }, { id: 'audit-lists', wave: 2, review: true, status: 'reviewing' })
    await lanes($, { id: 'review-final', status: 'reported', note: '2 must' })
    const early = await lanes($, { id: 'final-fix1', wave: 2, fix: true, status: 'building', owns: ['src/api.ts'] })
    expect(early.deny).toMatch(/final-fix1 can't start yet: audit-lists of wave 2 is still reviewing/)
    await check($, 'unit', 'npm test')
    expect((await finish($, 'DONE')).deny).toMatch(/still reviewing: audit-lists/)

    const together = await lanes($, { id: 'audit-lists', status: 'reported' }, { id: 'final-fix1', wave: 2, fix: true, status: 'building', owns: ['src/api.ts'] })
    expect(together.deny).toBeUndefined()
    // A review ships nothing: it is not a lane the band counts or DONE waits to see merged.
    const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await band.find({ type: 'Text', text: /▦/ }))?.text).toContain('▦ 1/2')
    await band.unmount()
    await lanes($, { id: 'final-fix1', status: 'merged', note: 'b2c3d4e' })
    // The same reviewer checks the fixes: reviewing again, then reported.
    expect((await lanes($, { id: 'review-final', status: 'reviewing' })).deny).toBeUndefined()
    await lanes($, { id: 'review-final', status: 'reported' })
    expect(String((await finish($, 'DONE')).result)).toContain('GOAL: DONE')
  })

  test('a lane is not a review and a review is not a lane', async ($, on) => {
    mock.clock(on)
    world(on)
    await begin($)
    expect((await lanes($, { id: 'api', status: 'reviewing' })).deny).toMatch(/reviewing is for a review or audit row/)
    expect((await lanes($, { id: 'review-final', review: true, status: 'merged', note: 'a1b2c3d' })).deny).toMatch(/is reviewing, reported or dropped/)
    await lanes($, { id: 'review-final', review: true, status: 'reviewing' })
    expect((await lanes($, { id: 'review-final', status: 'dropped', note: 'the reviewer never answered' })).deny).toBeUndefined()
  })

  test('the mod keeps where the time went: per stage, per lane and status, per check', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    w.wait = ms => clock.advance(ms)
    w.takes['npm run e2e'] = 4 * 60_000
    await begin($)
    await clock.advance(6 * 60_000)
    await $.tool.call({ tool: LANES, stage: 'plan', lanes: [{ id: 'api', wave: 1, status: 'planned', owns: ['src/api.ts'] }] } as never)
    await clock.advance(4 * 60_000)
    await $.tool.call({ tool: LANES, stage: 'wave 1', lanes: [{ id: 'api', status: 'contract' }] } as never)
    await clock.advance(9 * 60_000)
    await lanes($, { id: 'api', status: 'building' })
    await clock.advance(31 * 60_000)
    await lanes($, { id: 'api', status: 'retry' })
    await clock.advance(5 * 60_000)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    await $.tool.call({ tool: LANES, stage: 'finish', lanes: [{ id: 'review-final', wave: 2, review: true, status: 'reviewing' }] } as never)
    await check($, 'e2e', 'npm run e2e')
    await check($, 'e2e', 'npm run e2e')
    await lanes($, { id: 'review-final', status: 'reported' })

    const read = String((await lanes($)).result)
    expect(read).toContain('Times (run 1h3m so far):')
    expect(read).toContain('stages: recon 6m · plan 4m · wave 1 45m · finish 8m')
    expect(read).toContain('lanes: api: contract 9m, building 31m, retry 5m · review-final: reviewing 8m')
    expect(read).toContain('checks: e2e 4m ×2 (8m); 8m in all')
    expect(read).toContain('e2e exit 0 @aaa | 4m | npm run e2e')

    const done = String((await finish($, 'DONE')).result)
    expect(done).toContain('GOAL: DONE')
    expect(done).toContain('stages: recon 6m · plan 4m · wave 1 45m · finish 8m')
  })

  test('a resume keeps the stages and the first start; only the budget starts over', async ($, on) => {
    const clock = mock.clock(on)
    world(on)
    await begin($)
    await clock.advance(20 * 60_000)
    await $.tool.call({ tool: LANES, stage: 'wave 1' } as never)
    await clock.advance(10 * 60_000)
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
    await $.tool.call({ tool: START, branch: 'feat/x', repo_dir: '/repo' } as never)
    expect(String((await lanes($)).result)).toContain('Times (run 30m so far):\nstages: recon 20m · wave 1 10m')
    const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await band.find({ type: 'Text', text: /↻/ }))?.text).toContain('◷ 0m/8h')
    await band.unmount()
  })

  test('a resource queue releases after failure and keeps independent receipts', async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($)
    w.gate['first'] = 1
    w.takes['first'] = 1
    w.takes['second'] = 2
    const sequence: number[] = []
    w.wait = async ms => {
      sequence.push(ms)
      await Promise.resolve()
      sequence.push(-ms)
    }
    const opts = { resource: 'local-cpu' }
    const [a, b] = await Promise.all([check($, 'a', 'first', undefined, opts), check($, 'b', 'second', undefined, opts)])
    expect(sequence).toEqual([1, -1, 2, -2])
    expect(String(a.result)).toContain('FAIL')
    expect(String(b.result)).toContain('PASS')
    expect(String((await finish($, 'DONE')).deny)).toContain('check a exit 1')
  })

  test('a check that timed out may be cut into parts, which then stand in for it', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    w.wait = ms => clock.advance(ms)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    w.gate['npm run e2e'] = 'hang'
    const hung = String((await check($, 'e2e', 'npm run e2e')).result)
    expect(hung).toMatch(/^FAIL e2e timed out/)
    expect(hung).toContain('cut it into parts of about 5 minutes (two or more checks with split_of: "e2e")')

    const first = String((await check($, 'e2e-a', 'npm run e2e -- --shard=1/2', '/repo/.claude/worktrees/gate-a', { split_of: 'e2e' })).result)
    expect(first).toContain('e2e stays required until a second check names it in split_of')
    expect((await finish($, 'DONE')).deny).toMatch(/check e2e timed out/)
    const second = String((await check($, 'e2e-b', 'npm run e2e -- --shard=2/2', '/repo/.claude/worktrees/gate-b', { split_of: 'e2e' })).result)
    expect(second).toContain('e2e is split into e2e-a, e2e-b: they stand in for it.')
    expect(String((await finish($, 'DONE')).result)).toContain('[gate: e2e split into e2e-a, e2e-b, e2e-a exit 0 @aaa, e2e-b exit 0 @aaa]')
  })

  test('a failing check cannot be split away, and a red part still blocks DONE', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    w.wait = ms => clock.advance(ms)
    await begin($)
    await lanes($, { id: 'api', status: 'merged', note: 'a1b2c3d' })
    w.gate['npm run e2e'] = 1
    await check($, 'e2e', 'npm run e2e')
    expect((await check($, 'e2e-a', 'true', undefined, { split_of: 'e2e' })).deny).toMatch(/neither timed out nor ran close to its limit .*A failing check is fixed, not split/)
    expect((await check($, 'x-a', 'true', undefined, { split_of: 'nope' })).deny).toMatch(/nope is not one/)

    // Slow but green: 8 of its 10 minutes. It may be cut before it times out, and the mod says so.
    w.takes['npm run slow'] = 8 * 60_000
    expect(String((await check($, 'slow', 'npm run slow')).result)).toContain('Slow: 8m of its 10 min limit.')
    w.gate['part 2'] = 1
    await check($, 'slow-a', 'part 1', undefined, { split_of: 'slow' })
    await check($, 'slow-b', 'part 2', undefined, { split_of: 'slow' })
    w.gate['npm run e2e'] = 0
    await check($, 'e2e', 'npm run e2e')
    expect((await finish($, 'DONE')).deny).toMatch(/check slow-b exit 1/)
    expect((await finish($, 'DONE')).deny).not.toMatch(/check slow /)
  })

  test('a check may ask for more than ten minutes: it is read as it runs, and ended at its limit', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await begin($)
    const long = String((await check($, 'e2e', 'npm run e2e', undefined, { timeout_minutes: 25 })).result)
    expect(long).toMatch(/^PASS e2e exit 0 @aaa/)
    expect(long).toContain('40 passed')
    expect(w.spawned).toEqual(['npm run e2e'])
    await check($, 'unit', 'npm test')
    expect(w.spawned).toEqual(['npm run e2e'])

    w.gate['npm run soak'] = 'hang'
    const pending = check($, 'soak', 'npm run soak', undefined, { timeout_minutes: 90 })
    for (let i = 0; i < 31; i++) await clock.advance(60_000)
    expect(String((await pending).result)).toMatch(/^FAIL soak timed out[^]*did not finish within 30 min/)
  })

  test("on Windows a check runs under Git's own sh, wherever the mod learns the platform", async ($, on) => {
    mock.clock(on)
    const w = world(on)
    await begin($)
    await check($, 'unit', 'npm test')
    w.platform = 'windows'
    w.execPath = 'C:\\Program Files\\Git\\mingw64\\libexec\\git-core'
    await check($, 'unit', 'npm test')
    expect(w.shells).toEqual(['sh', 'C:/Program Files/Git/bin/sh.exe'])
  })
})

const step = ($: Engine, input: Record<string, string>) => $.tool.call({ tool: PLAN_STEP, ...input } as never)

describe('shipwright plan', () => {
  test('each stage types the next command once the turn is over, then the run starts on a compacted session', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    const started = await step($, { next: 'wayfinder', goal: 'let users export boards as PDF', run_args: '--auto' })
    expect(String(started.result)).toMatch(/End your turn now/)
    expect(w.commands).toEqual([])
    await clock.advance(1)
    expect(w.commands).toEqual(['/mattpocock-skills:wayfinder let users export boards as PDF'])

    const [section] = (await $.prompt.compose(COMPOSE as never)).sections
    expect(section?.id).toBe('shipwright:plan')
    expect(section?.text).toContain('let users export boards as PDF')
    expect(section?.text).toContain('Stage: wayfinder.')

    await step($, { next: 'spec' })
    await clock.advance(1)
    await step($, { next: 'tickets', issue: '#12' })
    await clock.advance(1)
    expect((await $.prompt.compose(COMPOSE as never)).sections[0]?.text).toContain('Stage: tickets (#12)')
    await step($, { next: 'ship' })
    await clock.advance(1)
    expect(w.commands.slice(1)).toEqual([
      '/mattpocock-skills:to-spec',
      '/mattpocock-skills:to-tickets #12',
      expect.stringMatching(/^\/compact Planning is done; #12 and its sub-issues hold the plan/),
      '/shipwright:run Implement #12 and its sub-issues --auto',
    ])
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
  })

  test('a plan can start from a spec or from tickets', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await step($, { next: 'tickets', issue: 'WAN-9' })
    await step($, { next: 'ship' })
    await clock.advance(1)
    expect(w.commands).toEqual(['/mattpocock-skills:to-tickets WAN-9', expect.stringMatching(/^\/compact /), '/shipwright:run Implement WAN-9 and its sub-issues'])
  })

  test('tickets in a local-markdown tracker are handed over as their folder', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await step($, { next: 'ship', issue: '.scratch/pdf-export/issues' })
    await clock.advance(1)
    expect(w.commands[1]).toBe('/shipwright:run Implement the tickets in .scratch/pdf-export/issues')
  })

  test('tickets in a folder are handed over with the spec they came from', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    await step($, { next: 'tickets', issue: '.scratch/pdf-export/spec.md' })
    await step($, { next: 'ship', issue: '.scratch/pdf-export/issues' })
    await clock.advance(1)
    expect(w.commands[2]).toBe('/shipwright:run Implement the tickets in .scratch/pdf-export/issues (spec: .scratch/pdf-export/spec.md)')
  })

  test('a missing skill, issue or goal is refused and nothing is typed', async ($, on) => {
    const clock = mock.clock(on)
    const w = world(on)
    expect((await step($, { next: 'wayfinder' })).deny).toMatch(/needs goal/)
    expect((await step($, { next: 'tickets' })).deny).toMatch(/needs issue/)
    expect((await step($, { next: 'later' })).deny).toMatch(/needs next/)
    w.installed = ['compact', 'shipwright:run']
    expect((await step($, { next: 'wayfinder', goal: 'x' })).deny).toMatch(/install the mattpocock-skills plugin/)
    await clock.advance(1)
    expect(w.commands).toEqual([])
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
  })

  test('/shipwright-stop and plan_step stop end a plan', async ($, on) => {
    mock.clock(on)
    world(on)
    await step($, { next: 'wayfinder', goal: 'x' })
    const stopped = await $.command.run({ command: 'shipwright-stop', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
    expect(stopped.text).toMatch(/Plan ended/)
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
    await step($, { next: 'wayfinder', goal: 'x' })
    await step($, { next: 'stop' })
    expect((await $.prompt.compose(COMPOSE as never)).sections).toEqual([])
  })
})
