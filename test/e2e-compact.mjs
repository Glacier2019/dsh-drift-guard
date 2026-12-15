/**
 * End-to-end check for `recovery: 'compact'` against the real compaction
 * service. It boots the real agent loop, session store, token meter and
 * `BasicCompactionEngine`, drives real turns whose answers drift, and records
 * whether a compact checkpoint actually replaced history.
 *
 * Run: node plugins/dsh-drift-guard/test/e2e-compact.mjs
 */
import assert from 'node:assert/strict'

const ROOT = '/data/cy/deepseek-harness'
const load = (path) => import(`${ROOT}/${path}`)

const { Context } = await load('vendor/cordis/lib/index.js')
const { default: AgentLoop } = await load('packages/core/agent-loop/lib/index.js')
const { mountAgentLoopTestDependencies } = await load('packages/test-support/agent-loop-testkit/lib/index.js')
const { LlmAdapter, createUserMessage } = await load('packages/llm/llm/lib/index.js')
const { default: TokenMeter } = await load('packages/llm/token-meter/lib/index.js')
const { BasicCompactionEngine } = await load('packages/compaction/compaction-basic/lib/index.js')
const driftGuard = await load('plugins/dsh-drift-guard/index.js')

/** A tiny context window makes the real pressure threshold reachable. */
const CONTEXT_WINDOW = 1_200

/** Answers that share nothing with the task vocabulary, long enough to score. */
const DRIFT_ANSWERS = [
  'Goatskin bindings were historically favoured for their durability. Tanners split the hide differently depending on the intended grain and finish.',
  'The migrating herd crossed the ridge before dawn, and the herders counted each ewe twice to keep the tally straight.',
  'Copper kettles patina fastest above a wood fire, so the smith rotates the vessel every few minutes while the tin layer settles.',
  'Late frosts ruin the blossom, which is why orchard keepers keep smudge pots ready along the northern rows until June.',
]

/** Task text with vocabulary the drifting answers never reuse. */
const TASK = 'Refactor the benchmark harness so every case streams partial results and the runner reports failures per suite.'

/** One scripted adapter for both the loop and the summarizer. */
class ScriptedAdapter extends LlmAdapter {
  constructor() {
    super()
    this.requests = 0
  }

  override
  resolveModel(provider, model) {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: CONTEXT_WINDOW } })
  }

  async *stream(options) {
    this.requests += 1
    const text = DRIFT_ANSWERS[(this.requests - 1) % DRIFT_ANSWERS.length]
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const ctx = new Context()
await mountAgentLoopTestDependencies(ctx)
await ctx.plugin(AgentLoop, {})
await ctx.plugin(TokenMeter)
const adapter = new ScriptedAdapter()
ctx.llm.registerAdapter(['mock'], adapter)
// The default headroom (65 536 tokens) exceeds this deliberately tiny window,
// which would leave no pressure budget at all.
const compaction = new BasicCompactionEngine(ctx, {
  auto: false,
  headroomTokens: 100,
  retainTokens: 40,
})

const plugin = await ctx.plugin(driftGuard, {
  recovery: 'compact',
  remindAfter: 2,
  escalateAfter: 2,
  compactAfter: 2,
  // Keep the anchor fixed so each follow-up does not reset the streak.
  resetOnNewHuman: false,
  judge: { enabled: false },
})

assert.notEqual(ctx.get('compaction'), undefined, 'the real compaction service must be mounted')

const compactionEvents = []
const driftLogs = []
ctx.on('session/event', (session, event) => {
  if (event.type.startsWith('compaction/')) compactionEvents.push(event.type)
  if (event.type === 'user/message' && event.data.source?.kind === 'drift-guard') {
    driftLogs.push(event.data.content.map(block => block.text ?? '').join(''))
  }
})

const agent = await ctx.agentLoop.create('e2e-compact', { provider: 'mock', model: 'mock' })

/** Drive one real turn and let it settle. */
async function turn(text) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await agent.whenIdle()
}

/** Model-visible messages after compaction, with their sources. */
function derived() {
  return agent.session.deriveMessages().map(message => ({
    role: message.role,
    source: message.source?.kind,
    text: message.content.map(block => (block.type === 'text' ? block.text : '')).join('').slice(0, 50),
  }))
}

/**
 * Long filler keeps real token pressure above the threshold. A 1200-token
 * window leaves a 960-token threshold, which roughly three of these turns
 * cross.
 */
const FILLER = 'Padding the transcript so the token meter crosses the compaction threshold. '.repeat(20)

await turn(`${TASK} ${FILLER}`)
await turn(`Continue. ${FILLER}`)
const beforeCompaction = derived()
await turn(`Continue. ${FILLER}`)
await turn(`Continue. ${FILLER}`)
await turn(`Continue. ${FILLER}`)

const afterCompaction = derived()
const checkpointSeen = afterCompaction.some(message => message.source === 'compact-checkpoint')
const stats = await Promise.resolve(plugin)

console.log(JSON.stringify({
  compactionEvents: [...new Set(compactionEvents)],
  compactionEventCount: compactionEvents.length,
  checkpointInHistory: checkpointSeen,
  driftReminders: driftLogs.length,
  firstReminder: driftLogs[0] ?? null,
  lastReminder: driftLogs.at(-1) ?? null,
  messagesBefore: beforeCompaction.length,
  messagesAfter: afterCompaction.length,
  sourcesAfter: afterCompaction.map(message => message.source),
  compactionAvailable: ctx.get('compaction') !== undefined,
  statsHandle: stats === undefined ? 'no-handle' : typeof stats,
}, null, 2))

assert.ok(compactionEvents.includes('compaction/start'), 'compaction must actually start')
assert.ok(compactionEvents.includes('compaction/end'), 'compaction must actually end')
assert.ok(checkpointSeen, 'history must hold a compact checkpoint after recovery=compact fires')
assert.ok(driftLogs.length >= 1, 'the escalation reminder still rides on the same step')

// The fold is first seen by the pass that rewrites the anchor (turn-end or
// commit), and the step that renders the reminder can no longer see the gap.
// A reminder that names it here is the only proof the loss survives that hand.
const foldLines = driftLogs.filter(text => text.includes('折叠前计到'))
assert.ok(foldLines.length >= 1, `a reminder names what the fold swallowed (reminders: ${driftLogs.length})`)
const named = foldLines.at(-1)
const shown = Number(/最近连续 (\d+) 条/.exec(named)?.[1])
const kept = Number(/折叠后只剩 (\d+) 条/.exec(named)?.[1])
const carried = Number(/折叠前计到 (\d+) 条/.exec(named)?.[1])
assert.equal(kept, shown, 'the fold note repeats the streak the same reminder reports')
assert.ok(carried > kept, `the fold note counts more before than after (${carried} > ${kept})`)
assert.equal(foldLines.length, 1, 'the loss is named once, not repeated on every later reminder')

await plugin.dispose()
console.log('\ne2e-compact: real compaction replaced history and the reminder still landed')
