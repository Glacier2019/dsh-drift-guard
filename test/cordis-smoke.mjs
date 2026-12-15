import assert from 'node:assert/strict'
import { Context } from '/data/cy/deepseek-harness/vendor/cordis/lib/index.js'
import * as plugin from '../index.js'

const user = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const answer = (text) => ({ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }] })
const goal = user('把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试')
const drifts = [
  answer('今天天气不错，我们来聊聊别的，比如音乐与诗歌的韵律结构如何安排比较好听，也可以聊聊摄影构图。'),
  answer('音乐的调式和节奏可以讨论很久，从古典到现代都有很多值得展开的内容可以聊，而且每一种都足够写成一本书。'),
  answer('诗歌的意象与押韵方式也很有意思，可以从唐诗一路讲到现代诗的写作技巧与风格，讲上好几节课都讲不完。'),
  answer('写作技巧之外，画画和摄影同样值得展开，构图与光线都是很值得研究的话题，也都能聊很久很久。'),
]

/** An async iterable of stream chunks carrying one text block. */
async function* streamOf(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function boot(config, route, verdict, provideLlm) {
  const requests = []
  const ctx = new Context()
  if (provideLlm) {
    ctx.provide('llm', { stream: (request) => { requests.push(request); return streamOf(verdict) } })
  }
  ctx.plugin(plugin, config)
  await new Promise((resolve) => setTimeout(resolve, 10))
  const agent = { session: { deriveMessages: () => [goal, ...drifts], id: 'session-smoke' }, options: route }
  const decision = await ctx.waterfall('agent/pre-step', { agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  return { decision, requests }
}

// 1. The vocabulary path: two consecutive drifting answers inject one frozen message.
{
  const ctx = new Context()
  ctx.plugin(plugin, { locale: 'en', recovery: 'remind' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const agent = { session: { deriveMessages: () => [goal, ...drifts.slice(0, 2)], id: 'session-smoke-1' } }
  const decision = await ctx.waterfall('agent/pre-step', { agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(decision.messages.length, 1)
  assert.match(decision.messages[0].content[0].text, /drift-guard reminder/)
  assert.equal(Object.isFrozen(decision.messages[0]), true, 'message is frozen by createUserMessage')
}

// 2. Without an `llm` service the judge level degrades to the word score.
{
  const { decision, requests } = await boot({ locale: 'en', recovery: 'judge' }, { provider: 'deepseek', model: 'deepseek-chat' }, 'aligned', false)
  assert.equal(requests.length, 0, 'no model call without the service')
  assert.equal(decision.messages.length, 1, 'the reminder still lands')
  assert.doesNotMatch(decision.messages[0].content[0].text, /semantic check confirmed this verdict/)
}

// 3. With the service present, an aligned verdict suppresses the escalation.
{
  const { decision, requests } = await boot({ locale: 'en', recovery: 'judge' }, { provider: 'deepseek', model: 'deepseek-chat' }, 'aligned', true)
  assert.equal(requests.length, 1, 'one judge call at the escalation level')
  assert.equal(requests[0].provider, 'deepseek')
  assert.equal(decision.messages.length, 0, 'an aligned verdict stays silent')
}

// 4. A drifted verdict injects the verified escalation.
{
  const { decision } = await boot({ locale: 'en', recovery: 'judge' }, { provider: 'deepseek', model: 'deepseek-chat' }, 'drifted', true)
  assert.equal(decision.messages.length, 1)
  assert.match(decision.messages[0].content[0].text, /semantic check confirmed this verdict/)
}

// 5. With a `commands` service the tally is reachable through a registered command.
{
  const ctx = new Context()
  // The plugin registers several commands, so the fixture keeps them by name:
  // a single slot would only ever hold whichever was registered last.
  const registered = new Map()
  ctx.provide('commands', {
    register: (value) => {
      registered.set(value.name, value)
      return () => { registered.delete(value.name) }
    },
  })
  ctx.plugin(plugin, { locale: 'en', recovery: 'remind' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const definition = registered.get('drift-guard-stats')
  assert.ok(definition !== undefined, 'the stats command is registered through ctx.effect')
  const agent = { session: { deriveMessages: () => [goal, ...drifts], id: 'session-smoke-2' } }
  await ctx.waterfall('agent/pre-step', { agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  const result = await definition.handler({ agent, rawInput: '', attachments: [], signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /totalCheck=1/)
  assert.match(result.text, /remindSent=1/)
  assert.match(result.text, /judgeTriggered=0/)
}

console.log('cordis smoke: vocabulary path injects; judge degrades, confirms, and escalates; tallies are registered')
