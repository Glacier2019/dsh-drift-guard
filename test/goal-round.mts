/**
 * Goal-round smoke: the drift guard inside an actual `/goal` continuation.
 *
 * The framework smoke in `framework.mts` drives one human turn. This script
 * mounts the real goal service and the real round driver, so the messages the
 * model receives are `<goal_round>` prompts the driver injected — the exact
 * situation the guard exists for. It shows three things the unit suite cannot:
 * a correction reaches a goal-round request, the round prompt itself never
 * becomes the ruler, and the ruler is still what the human typed.
 *
 * Run from the repository root:
 *   node --import tsx/esm plugins/dsh-drift-guard/test/goal-round.mts
 */

import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import Commands from '@deepseek-ai/dsh-commands'
import GoalService from '@deepseek-ai/dsh-goal'
import * as GoalRoundDriver from '@deepseek-ai/dsh-goal-round-driver'
import { MockAdapter, textResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import * as DriftGuard from '../index.js'

/** What the human typed: the constraint the guard must measure against. */
const brief = [
  '不许用追车相机拍摄。',
  'A线按论文式三维公路曲面方程建立超定方程组求解。',
  'C线只做离面异常检测剔点。',
].join('\n')

/** The `/goal` objective: a different sentence, and never the ruler. */
const objective = '把整条数据流水线跑通并交一份完整报告。'

/** A goal objective shaped like a task book, so it would decompose if it were the ruler. */
const bareObjective = ['1、跑通数据流水线。', '2、整理交付文档。', '3、复核第 2 节推导。'].join('\n')

/** A drifting goal round: mentions the prohibited camera without negating it. */
const drifting = '已经用了追车相机拍摄，先把第 2 节的推导补上，接着再整理交付文档，然后继续往下推进整体进度。'

const failures: string[] = []
function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ok   ${name}`)
    return
  }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
  console.log(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
}

const ctx = new Context()
await mountAgentLoopTestDependencies(ctx)
await ctx.plugin(GoalService)
await ctx.plugin(GoalRoundDriver)
await ctx.plugin(AgentLoop, {})
// Mounted after the guard on purpose: the guard asks for the command service
// through an injection, so the order these two load in must not decide whether
// `drift-guard-status` exists.
await ctx.plugin(DriftGuard, {})
await ctx.plugin(Commands, {})

const adapter = new MockAdapter(
  Array.from({ length: 12 }, (): StreamChunk[] => textResponse(drifting)),
)
ctx.llm.registerAdapter(['mock-goal'], adapter)

const agent: Agent = await ctx.agentLoop.create(brandString<SessionId>('goal-round-smoke'), {
  provider: 'mock-goal',
  model: 'mock-goal',
})

function requestText(texts: readonly string[]): string {
  return texts.join('\n')
}

function texts(): string[] {
  return (adapter.requests as readonly { messages: readonly { content?: unknown }[] }[]).map((request) => request.messages.map((message) => {
    const content: unknown = message.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.map((block: unknown) => {
      if (typeof block !== 'object' || block === null) return ''
      const value: unknown = Reflect.get(block, 'text')
      return typeof value === 'string' ? value : ''
    }).join('\n')
  }).join('\n'))
}

function waitFor(predicate: () => boolean, timeoutMs = 20000): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve(true)
        return
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        resolve(false)
      }
    }, 50)
  })
}

// --- The human states the constraint, then arms a goal ---------------------
agent.followup(createUserMessage({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } }))
await waitFor(() => adapter.requests.length >= 1)
ctx.goals.create(agent, { objective, maxGoalRounds: 3 })

const roundRan = await waitFor(() => texts().some((text) => text.includes('<goal_round>')))
const corrected = await waitFor(() => texts().filter((text) => text.includes('<goal_round>')).some((text) => text.includes('自动纠偏')))

const all = texts()
const roundRequests = all.filter((text) => text.includes('<goal_round>'))
const correctedRound = roundRequests.find((text) => text.includes('自动纠偏')) ?? ''
const correction = correctedRound.slice(correctedRound.lastIndexOf('<system-reminder>'))

console.log('  model requests: %d, goal rounds seen: %d', all.length, roundRequests.length)

check('the real round driver injected goal rounds', roundRan && roundRequests.length > 0, `rounds ${roundRequests.length}`)
check('a goal round carries the objective prompt', roundRequests.some((text) => text.includes(objective)), 'objective missing from every round request')
check('a correction reaches a goal-round request', corrected && correction.includes('自动纠偏'), `corrected=${String(corrected)}`)
check('the correction lists the human constraints', correction.includes('追车相机') && correction.includes('A线') && correction.includes('C线'), 'item lines disagree')
check('the round objective never becomes the ruler', !correction.includes('数据流水线'), 'objective leaked into the ruler')
check('the prohibition is tracked inside goal rounds', correction.includes('违反') || correction.includes('无违反'), 'no prohibition verdict')
check('the derivation is carried into the round', correction.includes('判定依据'), 'basis missing')

const logged = agent.session.snapshotEvents()
  .filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message' && event.data.source.kind === 'drift-guard')
check('the session records what the model read', logged.length > 0, `logged ${logged.length}`)
check('the goal round prompt is logged as goal input, not human',
  agent.session.snapshotEvents().some((event) => event.type === 'user/message' && event.data.source.kind === 'goal'))

// --- Progress across rounds -----------------------------------------------
// Round 2 does the A-line work; the check that runs at round 3 must say so.
const fulfilling = 'A线按论文式三维公路曲面方程建立超定方程组，用最小二乘解出来；结果与设计面偏差在容许范围内，这一项到此收口。'
// Human turn, then rounds: drift, drift, do the A-line work, drift again.
const script: StreamChunk[][] = [textResponse(drifting), textResponse(drifting), textResponse(drifting), textResponse(fulfilling), ...Array.from({ length: 10 }, () => textResponse(drifting))]
const progress = new MockAdapter(script)
ctx.llm.registerAdapter(['mock-progress'], progress)
const progressAgent: Agent = await ctx.agentLoop.create(brandString<SessionId>('goal-round-progress'), { provider: 'mock-progress', model: 'mock-progress' })
progressAgent.followup(createUserMessage({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } }))
await waitFor(() => (progress.requests as readonly unknown[]).length >= 1)
ctx.goals.create(progressAgent, { objective, maxGoalRounds: 5 })
const progressRounds = await waitFor(() => (progress.requests as readonly unknown[]).length >= 6)
const progressTexts = (progress.requests as readonly { messages: readonly { content?: unknown }[] }[]).map((request) => request.messages.map((message) => {
  const content: unknown = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block: unknown) => {
    if (typeof block !== 'object' || block === null) return ''
    const value: unknown = Reflect.get(block, 'text')
    return typeof value === 'string' ? value : ''
  }).join('\n')
}).join('\n'))
const roundTails = progressTexts
  .filter((text) => text.includes('<goal_round>'))
  .map((text) => (text.includes('自动纠偏') ? text.slice(text.lastIndexOf('<system-reminder>')) : ''))
const reachedOf = (tail: string): string => {
  const start = tail.indexOf('做到：')
  const end = tail.indexOf('没做到：')
  return start < 0 || end < 0 ? '' : tail.slice(start, end)
}
const missedOf = (tail: string): string => {
  const start = tail.indexOf('没做到：')
  const end = tail.indexOf('下一轮先做')
  return start < 0 || end < 0 ? '' : tail.slice(start, end)
}
const first = roundTails[0] ?? ''
// A round's answer is judged by the next round's step, so the first judged round
// is round 2 and the A-line answer of round 3 shows up in round 4's request.
const afterWork = roundTails[3] ?? ''
const afterDrift = roundTails[4] ?? ''
console.log('  progress: rounds=%d, corrections=%d', roundTails.length, roundTails.filter((tail) => tail !== '').length)

check('the later rounds still run', progressRounds, `requests ${(progress.requests as readonly unknown[]).length}`)
check('round 1 reports nothing reached', first.includes('本轮完成 0/2 个要求') && first.includes('违反 1 条'), 'lead line disagrees')
// The A-line work is done, and the prohibition counts as reached because the
// answer never asserted the banned action; only the C line is left.
check('a later round reports the finished item', afterWork.includes('本轮完成 1/2 个要求') && reachedOf(afterWork).includes('A线') && reachedOf(afterWork).includes('无违反'), 'reached section disagrees')
check('the unfinished item stays in the missed list', missedOf(afterWork).includes('C线'), 'missed list disagrees')
check('the finished item leaves the missed list', !missedOf(afterWork).includes('A线'), 'A-line still listed as missed')
check('the verdict is per round, not cumulative', afterDrift.includes('本轮完成 0/2 个要求'), 'a drifting round inherited the earlier progress')
// History is replayed into every request, so the number of correction messages
// must grow by exactly one per round: one new message, none duplicated inside one.
const counts = progressTexts
  .filter((text) => text.includes('<goal_round>'))
  .map((text) => text.match(/偏离守卫 · 自动纠偏/gu)?.length ?? 0)
console.log('  corrections per round: %s', counts.join(', '))
check('one new correction per round, none repeated inside one',
  counts.every((count, index) => count === index + 1), `counts ${counts.join(',')}`)

check('the later rounds still run', progressRounds, `requests ${(progress.requests as readonly unknown[]).length}`)

// The panel does not read the correction text: it reads the status command and
// renders what that returns. These are the numbers a person would see at the end
// of this run, after the A-line round and the drifting round that followed it.
const rawExecution: any = await ctx.commands.execute(progressAgent, '/drift-guard-status', [], new AbortController().signal)
check('the status command is registered despite the later service', typeof rawExecution?.result?.text === 'string', 'no document returned')
const panelStatus: Record<string, any> = JSON.parse(rawExecution.result.text)
const panelSubgoals: Record<string, any> = panelStatus.subgoals ?? {}
const panelItems: Record<string, any>[] = Array.isArray(panelSubgoals.items) ? panelSubgoals.items : []
const panelCorrection: string = panelStatus.correction?.text ?? ''
console.log(
  '  panel: reached=%s done=%s frontier=%s',
  String(panelSubgoals.reached), String(panelSubgoals.done), String(panelSubgoals.frontier ?? '').slice(0, 16),
)
check('the final round reports nothing reached', panelSubgoals.reached === 0, `reached ${String(panelSubgoals.reached)}`)
check('the finished requirement stays finished', panelSubgoals.done === 1, `done ${String(panelSubgoals.done)}`)
check(
  'the panel lists every requirement exactly once',
  panelItems.length === 3 && panelItems.filter((item) => item.done === true).length === 1,
  `items ${panelItems.length}, done ${panelItems.filter((item) => item.done === true).length}`,
)
check(
  'the item named next is the unfinished one',
  typeof panelSubgoals.frontier === 'string' && panelSubgoals.frontier.includes('C线'),
  `frontier ${String(panelSubgoals.frontier)}`,
)
// A run of goal rounds is a sequence, not a bag of timestamps: each decision
// record says which round it belongs to, and the numbers start at one and go on
// without a gap, so the panel can read a long run as progress.
const panelRounds: number[] = (Array.isArray(panelStatus.log) ? panelStatus.log : [])
  .map((entry: Record<string, any>) => entry.round)
  .filter((round: unknown): round is number => typeof round === 'number')
check(
  'every decision record names its round',
  panelRounds.length > 0 && panelRounds.every((round, index) => index === 0 || round >= panelRounds[index - 1]),
  `rounds ${panelRounds.join(',')}`,
)
check(
  'the goal rounds are numbered from one without a gap',
  panelRounds.length > 0 && panelRounds[0] === 1 && Math.max(...panelRounds) >= 2
    && new Set(panelRounds).size === Math.max(...panelRounds),
  `rounds ${panelRounds.join(',')}`,
)
check('the correction says which round it is written for', panelCorrection.includes('轮：目标书拆成') || panelCorrection.includes('轮：'), 'no round prefix')
check('the correction carries the running total', panelCorrection.includes('累计做完'), 'no cumulative line')
check('the finished requirement is marked, not asked for again', panelCorrection.includes('之前已经做过'), 'no done-earlier note')

// --- A goal with no human constraint stays unmeasured ----------------------
// The objective is not the ruler, so a goal the human never framed produces no
// sub-goals and no correction: nothing here can tell drift from progress.
const bare = new MockAdapter(
  Array.from({ length: 6 }, (): StreamChunk[] => textResponse(drifting)),
)
ctx.llm.registerAdapter(['mock-goal-bare'], bare)
const bareAgent: Agent = await ctx.agentLoop.create(brandString<SessionId>('goal-round-bare'), {
  provider: 'mock-goal-bare',
  model: 'mock-goal-bare',
})
ctx.goals.create(bareAgent, { objective: bareObjective, maxGoalRounds: 3 })
// Two requests: the deferred check for round 1 runs at round 2's first step.
const bareRan = await waitFor(() => (bare.requests as readonly unknown[]).length >= 2)
const bareGuard = bareAgent.session.snapshotEvents()
  .filter((event) => event.type === 'user/message' && event.data.source.kind === 'drift-guard')
check('a goal round still runs without a human constraint', bareRan)
check('the objective alone seeds no sub-goals and no correction', bareGuard.length === 0, `injected ${bareGuard.length}`)

await ctx.fiber.dispose()

if (failures.length > 0) {
  console.error(`\ngoal-round smoke: ${failures.length} failed`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log('\ngoal-round smoke: all checks passed')
}
