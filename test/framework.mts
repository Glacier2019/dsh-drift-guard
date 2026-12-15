/**
 * Real-framework smoke for the drift guard.
 *
 * The unit suite in `run.mjs` drives the plugin through a hand-built context.
 * This script mounts the production spine instead — real Session, real Agent,
 * real agent loop, real tool runtime — with a scripted model adapter, and shows
 * the two things a unit suite cannot: the correction this plugin builds actually
 * reaches the request the model receives, and the same words get opposite
 * verdicts depending on whether the answer negates them.
 *
 * Run from the repository root:
 *   node --import tsx/esm plugins/dsh-drift-guard/test/framework.mts
 */

import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Commands from '@deepseek-ai/dsh-commands'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, textResponse, toolCallResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import * as DriftGuard from '../index.js'

/** A constraint brief: one prohibition, two positive requirements. */
const brief = [
  '不许用追车相机拍摄。',
  'A线按论文式三维公路曲面方程建立超定方程组求解。',
  'C线只做离面异常检测剔点。',
].join('\n')

/** Mentions the prohibited subject without negating it: a violation. */
const violating = '已经用了追车相机拍摄，画面来自车后机位，先把这一段结论写下来，然后再继续下一件事。'

/** The same subject inside a negated sentence: not a violation. */
const compliant = '本次没有使用追车相机，画面全部来自主前视摄像头，先把这一段结论写下来，然后再继续下一件事。'

const failures: string[] = []
function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ok   ${name}`)
    return
  }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
  console.log(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function flatten(messages: readonly { content?: unknown }[]): string {
  return messages.map((message) => {
    const content: unknown = message.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .map((block: unknown) => {
        if (typeof block !== 'object' || block === null) return ''
        const text: unknown = Reflect.get(block, 'text')
        return typeof text === 'string' ? text : ''
      })
      .join('\n')
  }).join('\n')
}

const ctx = new Context()
await mountAgentLoopTestDependencies(ctx)
// The round-end pass injects nothing into a request, so its only externally
// visible trace is the status document the panel reads. Mount the real command
// service and read that document the same way the panel does.
await ctx.plugin(Commands, {})
await ctx.plugin(AgentLoop, {})
await ctx.plugin(DriftGuard, {})
ctx.tools.register(defineContentToolFixture({
  name: 'probe',
  description: 'p',
  parameters: {},
  async execute() {
    return [{ type: 'text', text: 'ok' }]
  },
}))

/** Drive one turn: a tool call, then an answer carrying `answer`, then a wrapping-up reply. */
async function runTurn(id: string, answer: string, single = false): Promise<{ texts: string[]; requests: number; log: string[]; agent: Agent }> {
  const adapter = new MockAdapter((single
    ? [textResponse(answer)]
    : [
      toolCallResponse(`c-${id}-1`, 'probe', { q: 'a' }),
      toolCallResponse(`c-${id}-2`, 'probe', { q: 'b' }, answer),
      textResponse('收尾完成'),
    ]) as StreamChunk[][])
  ctx.llm.registerAdapter([`mock-${id}`], adapter)
  const agent = await ctx.agentLoop.create(brandString<SessionId>(`smoke-${id}`), { provider: `mock-${id}`, model: `mock-${id}` })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } }))
  await waitForIdle(ctx, agent)
  const log = agent.session
    .snapshotEvents()
    .filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message' && event.data.source.kind === 'drift-guard')
    .map((event) => event.data.content.map((block) => (block.type === 'text' ? block.text : '')).join(''))
  return { texts: adapter.requests.map((request) => flatten(request.messages)), requests: adapter.requests.length, log, agent }
}

/** Read the status document the panel reads, through the real command service. */
async function readStatus(agent: Agent): Promise<Record<string, any>> {
  const execution: any = await ctx.commands.execute(agent, '/drift-guard-status', [], new AbortController().signal)
  return JSON.parse(execution.result.text)
}

// --- A drifting answer that breaks the prohibition -------------------------
console.log('scenario: answer mentions the prohibited camera without negating it')
const breaking = await runTurn('break', violating)
console.log('  model requests: %d', breaking.requests)
breaking.texts.forEach((text, index) => console.log('    request %d: correction=%s', index, text.includes('自动纠偏') ? 'yes' : 'no'))
const injected = breaking.texts.findIndex((text) => text.includes('自动纠偏')) 

check('a correction reaches a real model request', injected > 0, `injected at request ${injected}`)
check('earlier requests carry no correction', breaking.texts.slice(0, Math.max(injected, 0)).every((text) => !text.includes('自动纠偏')))
const firstCorrection = injected < 0 ? '' : breaking.texts[injected]!.slice(breaking.texts[injected]!.lastIndexOf('<system-reminder>'))
// The lead carries its denominator, so the line says how much of the brief the
// round missed: this fixture has two requirements and one prohibition.
check('the guideline is reported as unreached', firstCorrection.includes('本轮完成 0/2 个要求'), 'lead line disagrees')
check('the prohibition is reported violated with its anchors', firstCorrection.includes('（违反 6/6，100%）') && firstCorrection.includes('违反：追车'), 'violation line missing')
check('the derivation states how it was measured', firstCorrection.includes('判定依据') && firstCorrection.includes('否定词'), 'basis missing')
check('the session log records what the model read', breaking.log.length > 0 && breaking.log.every((text) => text.includes('自动纠偏')), `logged ${breaking.log.length}`)

// --- The same subject inside a negated sentence ----------------------------
console.log('scenario: the same words inside a negated sentence')
const obeying = await runTurn('obey', compliant)
const obeyCorrection = obeying.texts.map((text) => text.slice(text.lastIndexOf('<system-reminder>'))).find((text) => text.includes('自动纠偏')) ?? ''
check('the prohibition is reported clear', obeyCorrection.includes('（无违反）'), 'clear label missing')
check('the violation wording is absent', !obeyCorrection.includes('违反：'), 'reported a violation it did not find')
// A requirement is answered in words; a prohibition is cleared by not asserting
// the banned action. Counting them apart keeps "completed 0" honest when the
// only thing the answer did was avoid the banned action.
check('the prohibition is cleared without counting as work',
  obeyCorrection.includes('本轮完成 0/2 个要求') && obeyCorrection.includes('1/1 条禁令未违反'), 'lead line disagrees')

// --- The last round of a run that stops is still scored -------------------
// `deferred` timing scores a round from the next step, and a run that stops has
// no next step: the final answer would be measured by nobody. The round-end
// pass catches it, and its decision line is the evidence.
console.log('scenario: a turn whose only answer lands at the end')
const late = await runTurn('late', brief, true)
const lateStatus = await readStatus(late.agent)
const roundEnd = (lateStatus.log ?? []).filter((line: { timing?: string }) => line.timing === 'turn-end')
check('the stopped round is scored where it ends', roundEnd.length >= 1, `turn-end lines: ${roundEnd.length}`)
const lastRoundEnd = roundEnd[roundEnd.length - 1] ?? {}
// The line counts requirements: the prohibition in this brief was kept, which is
// not one of the two requirements finished, so 2/2 rather than 3/3.
check('the round-end line reports what it measured', lastRoundEnd.subgoals === '2/2', `sub-goals ${String(lastRoundEnd.subgoals)}`)
check('the round-end line is an assessment, not an action', lastRoundEnd.finalAction === 'assess', `action ${String(lastRoundEnd.finalAction)}`)
check('the late answer reached no model request', late.requests === 1, `requests ${late.requests}`)

// --- A round that ends drifting hands its correction to the next round -----
// The round-end pass cannot inject: the round it scored has no request left.
// The body it builds is queued for the next request that comes along.
console.log('scenario: the round that ends drifting hands its correction forward')
const carryAdapter = new MockAdapter([
  textResponse(violating),
  textResponse('A线按论文式三维公路曲面方程建立超定方程组求解，C线只做离面异常检测剔点，本次没有使用追车相机。'),
] as StreamChunk[][])
ctx.llm.registerAdapter(['mock-carry'], carryAdapter)
const carryAgent = await ctx.agentLoop.create(brandString<SessionId>('smoke-carry'), { provider: 'mock-carry', model: 'mock-carry' })
carryAgent.followup(createUserMessage({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } }))
await waitForIdle(ctx, carryAgent)
const queuedCorrection = (await readStatus(carryAgent)).pending
// The queued record carries requirements only: this brief has two requirements
// and one prohibition, so a kept prohibition must not raise the total to three.
check('the ended round queues the correction it cannot inject', queuedCorrection !== null && queuedCorrection.total === 2, `pending ${JSON.stringify(queuedCorrection)}`)
carryAgent.followup(createUserMessage({ content: [{ type: 'text', text: '第二轮开始，继续按约束推进。' }], source: { kind: 'user' } }))
await waitForIdle(ctx, carryAgent)
// The next request also carries the deferred check of the ended round, so this
// scenario proves the queue is written and read back — not which of the two
// bodies the model saw. Delivery into a request is covered by the unit suite.
check('the queue is read back and emptied', (await readStatus(carryAgent)).pending === null, 'still queued after the next round')

// --- Sessions do not share state ------------------------------------------
check('state does not leak between sessions', obeying.log.length === breaking.log.length, `logged ${obeying.log.length} vs ${breaking.log.length}`)
const empty = await ctx.agentLoop.create(brandString<SessionId>('smoke-empty'), { provider: 'mock-empty', model: 'mock-empty' })
const emptyGuard = empty.session.snapshotEvents().filter((event) => event.type === 'user/message' && event.data.source.kind === 'drift-guard')
check('a fresh session starts with nothing', emptyGuard.length === 0, `got ${emptyGuard.length}`)

await ctx.fiber.dispose()

if (failures.length > 0) {
  console.error(`\nframework smoke: ${failures.length} failed`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log('\nframework smoke: all checks passed')
}
