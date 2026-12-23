import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  apply,
  planForTests as plan,
  decomposeGoalForTests,
  decomposeGoalReportForTests,
  assessSubgoalsForTests,
  pickFrontierForTests,
  readConfigForTests,
  correctionTextForTests,
  progressRatioForTests,
  reminderTextForTests,
  percentOfForTests,
  formatStatsForTests,
  noteMissesForTests,
  noteProgressForTests,
  dropGoalStateForTests,
  serializeRecordForTests,
  deserializeRecordForTests,
  persistRecordSchemaForTests,
  debounceVerdictForTests,
  noteDebounceForTests,
  debounceCooldownForTests,
  judgementPrintForTests,
} from '../index.js'

/** Minimal ctx that captures the pre-step listener. */
function harness(config, messages, options = {}) {
  let handler
  let commitHandler
  let toolHandler
  const calls = []
  const logs = { warn: [], error: [], info: [] }
  // Every command the plugin registers, keyed by name: the plugin now exposes
  // several and a single slot would keep only the last one.
  const commandsByName = new Map()
  const compactionCalls = []
  // Registered web routes, so the status endpoint is exercised through the
  // same surface the panel uses.
  const routes = new Map()
  const ctx = {
    on(event, fn, opts) {
      if (event === 'session/event') {
        commitHandler = fn
        return () => {}
      }
      if (event === 'tools/pre-execute') {
        toolHandler = fn
        return () => {}
      }
      assert.equal(event, 'agent/pre-step')
      assert.deepEqual(opts, { prepend: true })
      handler = fn
      return () => {}
    },
    effect(fn) {
      fn()
      return () => {}
    },
    inject(names, callback) {
      assert.equal(names.length, 1, `one service per injection, got ${names.join(',')}`)
      if (names[0] === 'storageDomain') {
        // The durable half is waited for, not sampled: a host applies plugins
        // in configuration order, so a plugin may run before storage publishes
        // the service. Nothing to mount means the callback never fires, which
        // is how a deployment without storage keeps its in-memory behaviour.
        const facility = this.get('storageDomain')
        if (facility !== undefined) callback({ storageDomain: facility })
        return
      }
      if (names[0] === 'commands') {
        // The plugin asks for the command service rather than reading it once at
        // load, so a profile may mount that service before or after this plugin.
        if (options.commands !== true) return
        callback({
          commands: {
            register(definition) {
              commandsByName.set(definition.name, definition)
              return () => { commandsByName.delete(definition.name) }
            },
          },
        })
        return
      }
      if (names[0] === 'tools') {
        // `recovery: 'gate'` listens to `tools/pre-execute` through this
        // service; without it the listener is never registered.
        if (options.tools !== true) return
        callback({
          tools: {},
          on(event, fn) {
            if (event === 'tools/pre-execute') {
              toolHandler = fn
              return () => {}
            }
            return () => {}
          },
        })
        return
      }
      assert.deepEqual(names, ['webServer'])
      if (options.webServer !== true) return
      callback({
        webServer: {
          register(route) {
            assert.equal(routes.has(route.path), false, `route ${route.path} registered twice`)
            routes.set(route.path, route)
            return () => { routes.delete(route.path) }
          },
        },
      })
    },
    get(name) {
      if (name === 'storageDomain') {
        // The durable half: one table of records, keyed by session id, shared
        // between two plugin instances the way a restart shares a directory.
        if (options.storageDomain !== true) return undefined
        const store = options.storage ?? (options.storage = { records: new Map(), puts: [], specs: [] })
        return {
          open(spec) {
            store.specs.push(spec)
            return Promise.resolve({
              table() {
                return {
                  get: (key) => store.records.get(key),
                  entries: () => [...store.records.entries()],
                  put: (key, value) => {
                    store.records.set(key, value)
                    store.puts.push([key, value])
                    return Promise.resolve()
                  },
                }
              },
              close: () => Promise.resolve(),
            })
          },
        }
      }
      if (name === 'commands') {
        if (options.commands !== true) return undefined
        return {
          register(definition) {
            commandsByName.set(definition.name, definition)
            return () => { commandsByName.delete(definition.name) }
          },
        }
      }
      if (name === 'compaction') {
        if (options.compaction !== true) return undefined
        return {
          async compactIfNeeded(agent, trigger) {
            compactionCalls.push({ agent, trigger })
            if (options.compactThrows === true) throw new Error('compaction exploded')
            return { compacted: true }
          },
        }
      }
      if (name === 'goals') {
        if (options.goal === undefined) return undefined
        return { get: () => options.goal }
      }
      if (name !== 'llm') return undefined
      return {
        stream(request) {
          calls.push(request)
          if (options.stream === 'throw') throw new Error('provider down')
          if (options.stream === 'timeout') throw new DOMException('timed out', 'TimeoutError')
          if (typeof options.stream === 'function') return fakeStream(options.stream(request))
          return fakeStream(options.stream ?? 'aligned')
        },
      }
    },
    logger: {
      warn(message) { logs.warn.push(message) },
      error(message) { logs.error.push(message) },
      info(message) { logs.info.push(message) },
    },
  }
  // `commands` is a harness switch, not plugin config.
  const { commands: _commands, ...pluginConfig } = config
  apply(ctx, pluginConfig)
  const session = { deriveMessages: () => messages, id: 'session-1' }
  const agent = {
    session,
    options: { provider: 'deepseek', model: 'deepseek-chat' },
  }
  // `options.next` frees a case to end the step some other way than entering,
  // which is how the rejected-step cases below reach the gate.
  const step = async (turn, stepNumber = 1) => {
    const decision = options.next ?? { kind: 'enter', messages: [] }
    return handler({ agent, turn, step: stepNumber, signal: new AbortController().signal }, async () => decision)
  }
  /** Drive one tool call through the tools/pre-execute waterfall. */
  const preExecute = async (name, who = agent) => {
    if (toolHandler === undefined) throw new Error('no tools/pre-execute listener is registered')
    return toolHandler({ name, arguments: {}, agent: who, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
  }
  /** Invoke a registered command by name, defaulting to the tallies command. */
  // `who` lets a case address a second session through the same plugin
  // instance: state that leaked between sessions would answer here.
  const runCommand = (name = 'drift-guard-stats', rawInput = '', who = agent) =>
    commandsByName.get(name).handler({ agent: who, rawInput, signal: new AbortController().signal })
  /** Deliver one committed session event, as immediate timing would. */
  const commit = (message) => {
    if (commitHandler === undefined) return
    commitHandler(session, { type: 'assistant/message', data: { message } })
  }
  /** End one turn, as the runtime does when a round stops, so the round-end pass runs. */
  const turnEnd = (turn) => {
    if (commitHandler === undefined) return
    commitHandler(session, { type: 'turn/end', data: { turn, reason: { kind: 'stop' } } })
  }
  // `handler` and `agent` are exposed so a case can drive a second session
  // through the same listener, which is how cross-session isolation is checked.
  return { step, preExecute, handler, agent, calls, logs, runCommand, commit, turnEnd, compactionCalls, routes, definitions: commandsByName, hasCommand: (name = 'drift-guard-stats') => commandsByName.has(name) }
}

/** An async iterable of stream chunks carrying one text block. */
async function* fakeStream(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

const user = (text, id) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }], ...(id === undefined ? {} : { id }) })
const answer = (text, id) => ({ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }], ...(id === undefined ? {} : { id }) })
const checkpoint = (text, id) => ({ role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text }], ...(id === undefined ? {} : { id }) })

/** Config fields `plan` reads, with the plugin defaults. */
const planConfig = {
  resetOnNewHuman: false, resetOnTinyHuman: false, tinyHumanChars: 3,
  maxAnchors: 24, anchorMinLength: 3, anchorMinScriptShare: 0.25, domainTerms: [],
  minCoverage: 0.2, minAnswerChars: 40,
  windowSteps: 8, maxReminderChars: 1200, locale: 'zh',
  judge: { maxContext: 4, maxSectionChars: 1200 },
}

const goal = user('把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试')
const onTopic = answer('缓存层现在按 session 失效，单元测试覆盖了失效和命中两条路径。')
const drift1 = answer('今天天气不错，我们来聊聊别的，比如音乐与诗歌的韵律结构如何安排比较好听，也可以聊聊摄影构图。')
const drift2 = answer('音乐的调式和节奏可以讨论很久，从古典到现代都有很多值得展开的内容可以聊，而且每一种都足够写成一本书。')
const drift3 = answer('诗歌的意象与押韵方式也很有意思，可以从唐诗一路讲到现代诗的写作技巧与风格，讲上好几节课都讲不完。')
const drift4 = answer('写作技巧之外，画画和摄影同样值得展开，构图与光线都是很值得研究的话题，也都能聊很久很久。')
/** One drifting text reused by the fold tests below. */
const driftText = 'goats kettles frost herds tanners patina '.repeat(2)
/** The anchored task shared by the companion-command cases. */
const taskText = 'Refactor the benchmark harness so every case streams partial results.'

// 1. on-task answers never trigger anything.
{
  const { step } = harness({}, [goal, onTopic, onTopic, onTopic])
  const decision = await step()
  assert.equal(decision.messages.length, 0, 'no reminder for on-task work')
}

// 2. one drifting answer is below the default threshold.
{
  const { step } = harness({}, [goal, drift1])
  const decision = await step()
  assert.equal(decision.messages.length, 0, 'single drift stays quiet')
}

// 3. two consecutive drifting answers trigger a reminder.
{
  const { step } = harness({ recovery: 'remind' }, [goal, drift1, drift2])
  const decision = await step()
  assert.equal(decision.messages.length, 1)
  const text = decision.messages[0].content[0].text
  assert.match(text, /^<system-reminder>/)
  assert.match(text, /benchmark harness/)
  assert.equal(decision.messages[0].source.kind, 'drift-guard')
  assert.equal(decision.kind, 'enter')
  // A nudge has to name what it measured: the model reads the same item count
  // and the same next item the panel shows.
  assert.match(text, /度量：这份任务书有 \d+ 条要求，本轮做到 \d+ 条/)
  assert.match(text, /下一轮先看「/)
}

// 3b. The reminder states the measurement it acted on: both counts when the
// brief mixes requirements and prohibitions, and an explicit "nothing judgeable"
// instead of an empty count when it does not.
{
  const config = readConfigForTests({ anchorMinLength: 2 })
  const plan = { streak: 2, streakCoverage: 0.1, coverage: 0.1, goal: 'brief' }
  const mixed = decomposeGoalForTests('1、A线按论文式三维公路曲面方程建立超定方程组求解。\n2、不许使用追车相机拍摄。', config)
  const mixedText = reminderTextForTests('remind', plan, config, false, assessSubgoalsForTests(mixed, '这一轮什么都没做。', config.subgoalMinCoverage))
  assert.match(mixedText, /1 条要求，本轮做到 0 条/)
  assert.match(mixedText, /1 条禁令，本轮守住 1 条/)
  const bare = decomposeGoalForTests('做。', config)
  const bareText = reminderTextForTests('remind', plan, config, false, assessSubgoalsForTests(bare, '这一轮什么都没做。', config.subgoalMinCoverage))
  assert.match(bareText, /没有可判定的条目/)
  assert.match(bareText, /另有 1 条抽不出可用字面，未判/)
  assert.equal(bareText.includes('这份任务书有 。'), false, 'a brief with nothing judgeable prints no empty count')
  // A long goal must not push the instruction out of the block: the quote gives
  // way first, then the measurement, and the closing tag still arrives.
  const tight = readConfigForTests({ anchorMinLength: 2, maxReminderChars: 220 })
  const tightAssessment = assessSubgoalsForTests(mixed, '这一轮什么都没做。', tight.subgoalMinCoverage)
  const longGoal = '把这条数据线跑完并交付。'.repeat(300)
  const tightText = reminderTextForTests('escalate', { streak: 9, streakCoverage: 0.05, coverage: 0.05, goal: longGoal }, tight, false, tightAssessment)
  assert.ok(tightText.length <= tight.maxReminderChars, 'the block stays inside the configured cap')
  assert.ok(tightText.endsWith('</system-reminder>'), 'the closing tag survives the cap')
  assert.match(tightText, /已经连续 9 条回答偏离/, 'the instruction survives the cap and names the count')
  assert.match(tightText, /这是一条自动提醒，不是人类的新指令/, 'and so does the footer')
  assert.ok(tightText.includes('…'), 'the quote is marked as elided')
  assert.equal(tightText.includes('度量：'), false, 'the measurement is what yields after the quote')
}

// 4. four drifting answers escalate.
{
  const { step } = harness({ recovery: 'remind' }, [goal, drift1, drift2, drift3, drift4])
  const decision = await step()
  const text = decision.messages[0].content[0].text
  assert.match(text, /复述原始任务|restate the original task/)
}

// 5. a new human instruction resets the baseline.
{
  const { step } = harness({}, [
    goal, drift1, drift2,
    user('换个任务：帮我写一首关于秋天的短诗'),
    answer('秋风吹过稻田，金色在风里翻页，远处的山慢慢变淡。'),
  ])
  const decision = await step()
  assert.equal(decision.messages.length, 0, 'the newest human message becomes the task')
}

// 6. short answers are never scored.
{
  const { step } = harness({}, [goal, answer('收到。'), answer('好的。')])
  const decision = await step()
  assert.equal(decision.messages.length, 0)
}

// 7. bad config fails at load.
{
  const bare = { on() {}, get() {}, logger: { warn() {} } }
  assert.throws(() => apply(bare, { minCoverage: 2 }), /minCoverage/)
  assert.throws(() => apply(bare, { nope: 1 }), /unknown config key/)
  assert.throws(() => apply(bare, { remindAfter: 5, escalateAfter: 2 }), /escalateAfter/)
  assert.throws(() => apply(bare, { recovery: 'judge', judge: { nope: 1 } }), /judge\.nope/)
  assert.throws(() => apply(bare, { recovery: 'auto' }), /recovery/)
}

// 8. disabled config registers nothing.
{
  let registered = false
  apply({ on() { registered = true }, inject() {}, get() {}, logger: { warn() {} } }, { enabled: false })
  assert.equal(registered, false)
}

// 9. reject decisions pass through untouched.
{
  let handler
  const ctx = { on(_event, fn) { handler = fn }, inject() {}, get() { return undefined }, logger: { warn() {}, info() {} } }
  apply(ctx, { recovery: 'remind' })
  const agent = { session: { deriveMessages: () => [goal, drift1, drift2], id: 's' } }
  const decision = await handler({ agent, signal: new AbortController().signal }, async () => ({ kind: 'reject' }))
  assert.deepEqual(decision, { kind: 'reject' })
}

// 10. judge says aligned: the escalation reminder is withheld.
{
  const { step, calls } = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { stream: 'aligned' })
  const decision = await step()
  assert.equal(calls.length, 1, 'the escalation level asks the judge once')
  assert.equal(calls[0].maxTokens, 8)
  assert.equal(calls[0].temperature, 0)
  assert.match(calls[0].messages[0].content[0].text, /aligned or drifted/)
  assert.equal(decision.messages.length, 0, 'a confirmed-paraphrase answer stays silent')
}

// 11. judge says drifted: the reminder is injected and marked as verified.
{
  const { step } = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { stream: 'drifted' })
  const decision = await step()
  assert.equal(decision.messages.length, 1)
  const text = decision.messages[0].content[0].text
  assert.match(text, /语义校验确认/)
  assert.match(text, /复述原始任务/)
}

// 12. no resolvable route: degrade to the word score, no verified line.
{
  let handler
  const ctx = {
    on(_event, fn) { handler = fn },
    inject() {},
    get() { return undefined },
    logger: { warn() {}, info() {} },
  }
  apply(ctx, { recovery: 'judge' })
  const agent = { session: { deriveMessages: () => [goal, drift1, drift2, drift3, drift4], id: 's' } }
  const decision = await handler({ agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(decision.messages.length, 1)
  assert.doesNotMatch(decision.messages[0].content[0].text, /语义校验确认/)
}

// 13. a failing judge call degrades instead of swallowing the reminder.
{
  const { step } = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { stream: 'throw' })
  const decision = await step()
  assert.equal(decision.messages.length, 1, 'call failure keeps the reminder')
  assert.doesNotMatch(decision.messages[0].content[0].text, /语义校验确认/)
}

// 14. contradictory or unrecognized judge output counts as drifted.
{
  for (const verdict of ['aligned drifted', 'probably fine?']) {
    const { step } = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { stream: verdict })
    const decision = await step()
    assert.equal(decision.messages.length, 1, `${verdict} is not a clean verdict`)
  }
}

// 14b. the judge prompt honours the configured provider/model and prompt.
{
  const { step, calls } = harness(
    { recovery: 'judge', judge: { provider: 'deepseek', model: 'deepseek-chat', prompt: 'TASK={{goal}} CTX={{context}} ANSWER={{candidate}}' } },
    [goal, drift1, drift2, drift3, drift4],
    { stream: 'drifted' },
  )
  await step()
  assert.equal(calls[0].provider, 'deepseek')
  assert.equal(calls[0].model, 'deepseek-chat')
  assert.match(calls[0].messages[0].content[0].text, /^TASK=把 benchmark harness/)
}

// 15. the same answer is judged once.
// A cache hit still reaches the escalation tier, so the two counters diverge:
// judgeTriggered counts tiers, judgeCalled counts model requests.
{
  const { step, calls, runCommand } = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { stream: 'drifted', commands: true })
  await step()
  await step()
  assert.equal(calls.length, 1, 'a cached verdict is reused')
  const result = await runCommand()
  assert.match(result.text, /judgeTriggered=2/, 'both steps reach the escalation tier')
  assert.match(result.text, /judgeCalled=1/, 'only the first reaches the model')
}

// 16. a half-configured judge route is reported and never falls back silently.
{
  const { step, calls, logs, runCommand } = harness(
    { recovery: 'judge', judge: { provider: 'deepseek' } },
    [goal, drift1, drift2, drift3, drift4],
    { commands: true, stream: 'aligned' },
  )
  const decision = await step()
  assert.equal(calls.length, 0, 'an incomplete route never calls a model')
  assert.equal(decision.messages.length, 1, 'the word-score reminder still fires')
  assert.match(logs.error[0], /judge route is incomplete/)
  // The cell prints one word for a check turned off and for a check turned on
  // with half a route. These two facts are what lets the panel tell them apart.
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.judge, 'word-score', 'an unpaired route never reaches the model')
  assert.equal(status.config.judgeEnabled, true, 'the switch stayed on in the config')
  assert.equal(status.config.judgeHalfRoute, true, 'and the route is what is missing')
}

// 16b. the check turned off is not the same state as a route half configured:
// both read `word-score`, so the config facts have to carry the difference.
{
  const { step, calls, logs, runCommand } = harness(
    { recovery: 'judge', judge: { enabled: false } },
    [goal, drift1, drift2, drift3, drift4],
    { commands: true, stream: 'aligned' },
  )
  await step()
  assert.equal(calls.length, 0, 'a disabled check calls no model')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.judge, 'word-score', 'a disabled check reads as the word score')
  assert.equal(status.config.judgeEnabled, false, 'the switch is what is off')
  assert.equal(status.config.judgeHalfRoute, false, 'and the route is not what is missing')
  assert.equal(logs.error.filter((line) => /judge route is incomplete/.test(line)).length, 0, 'nothing to report about a route nobody asked for')
}

// 17. punctuation, quotes and markdown around the verdict are cleaned.
{
  const { step, logs } = harness(
    { recovery: 'judge' },
    [goal, drift1, drift2, drift3, drift4],
    { stream: '  "**Aligned.**"\n' },
  )
  const decision = await step()
  assert.equal(decision.messages.length, 0, 'a dirty aligned verdict still suppresses the reminder')
  const line = logs.info.find((entry) => entry.startsWith('drift-guard: '))
  assert.equal(JSON.parse(line.slice('drift-guard: '.length)).judgeResult, 'aligned')
}

// 18. an unusable verdict is reported invalid and degrades to drifted.
{
  const { step, logs } = harness(
    { recovery: 'judge' },
    [goal, drift1, drift2, drift3, drift4],
    { stream: 'hard to say' },
  )
  const decision = await step()
  assert.equal(decision.messages.length, 1)
  const line = logs.info.find((entry) => entry.startsWith('drift-guard: '))
  const fields = JSON.parse(line.slice('drift-guard: '.length))
  assert.equal(fields.judgeResult, 'invalid')
  assert.equal(fields.finalAction, 'escalateRemind')
}

// 19. the word-score reminder emits one structured line.
{
  const { step, logs } = harness({}, [goal, drift1, drift2, drift3])
  await step()
  const line = logs.info.find((entry) => entry.startsWith('drift-guard: '))
  const fields = JSON.parse(line.slice('drift-guard: '.length))
  assert.equal(fields.finalAction, 'remind')
  assert.equal(fields.judgeInvoked, false)
  assert.equal(fields.judgeResult, 'skipped')
  assert.equal(fields.escalateAfter, 4)
  assert.equal(Math.round(fields.score), 0)
}

// 20. resetOnNewHuman: false keeps the first anchor after a new human message.
{
  const later = user('顺便问一下，明天几点开会？')
  const { step } = harness({ resetOnNewHuman: false }, [goal, drift1, drift2, drift3, drift4, later])
  assert.equal((await step()).messages.length, 1, 'the original anchor still scores the drift')
  const fresh = harness({}, [goal, drift1, drift2, drift3, drift4, later])
  assert.equal((await fresh.step()).messages.length, 0, 'the default anchor moves to the newest human message')
}

// 21. the tally counts every check, and every reminder that actually went out.
// The second identical step repeats text the model already has, so it is booked
// as a suppressed repeat instead of a second delivery: counting it as sent would
// report a message the model never received again.
{
  const { step, runCommand, hasCommand, logs } = harness({ recovery: 'remind' }, [goal, drift1, drift2, drift3], { commands: true })
  await step()
  await step()
  assert.equal(hasCommand(), true, 'the stats command is registered when the service exists')
  const result = await runCommand()
  assert.equal(result.kind, 'success')
  assert.match(result.text, /totalCheck=2/)
  assert.match(result.text, /remindSent=1/)
  const rows = logs.info
    .filter((entry) => entry.startsWith('drift-guard: '))
    .map((entry) => JSON.parse(entry.slice('drift-guard: '.length)))
  const suppressed = rows.filter((row) => row.debounced !== undefined)
  assert.equal(suppressed.length, 1, 'the repeat leaves one row of its own')
  assert.equal(suppressed[0].debounced, 'repeat', 'and says why: the same body, no answer since')
  assert.match(result.text, /judgeTriggered=0/)
  assert.match(result.text, /judgePassed=0/)
  assert.match(result.text, /judgeFallback=0/)
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.stats.judgeTriggered, 0, 'a session that never reached the check counts nothing')
  assert.equal(status.judge, 'ready', 'and the cell still calls the route ready')
}

// 22. a suppressing verdict counts as passed, not as a reminder.
{
  const { step, runCommand } = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { commands: true, stream: 'aligned' })
  assert.equal((await step()).messages.length, 0)
  const result = await runCommand()
  assert.match(result.text, /judgeTriggered=1/)
  assert.match(result.text, /judgePassed=1/)
  assert.match(result.text, /judgeFallback=0/)
  assert.match(result.text, /remindSent=0/)
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.stats.judgeTriggered, 1, 'the tally carries the round the check was asked for')
  assert.equal(status.stats.judgePassed, 1, 'and the verdict that cleared it')
  assert.equal(status.config.judgeMaxContext, 6,
    'the narrower window the check reads travels with the status')
  assert.equal(status.judge, 'ready', 'so the cell reads the same as the session that never asked')
}

// 23. unusable judge output counts as a fallback and still reminds.
{
  const { step, runCommand } = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { commands: true, stream: 'no idea' })
  assert.equal((await step()).messages.length, 1)
  const result = await runCommand()
  assert.match(result.text, /judgeFallback=1/)
  assert.match(result.text, /judgePassed=0/)
  assert.match(result.text, /remindSent=1/)
}

// 24. the tallies are per session and start empty.
{
  const { step, runCommand } = harness({}, [goal, drift1, drift2, drift3], { commands: true })
  const empty = await runCommand()
  assert.match(empty.text, /totalCheck=0/)
  await step()
  assert.match((await runCommand()).text, /totalCheck=1/)
}

// 25. judge.maxContext trims only the judge prompt, never the scoring window.
{
  const { step, calls } = harness({ recovery: 'judge', judge: { maxContext: 2 } }, [goal, drift1, drift2, drift3, drift4])
  await step()
  assert.equal(calls.length, 1)
  const prompt = calls[0].messages[0].content[0].text
  const context = prompt.split('Recent conversation:')[1].split('Latest answer:')[0]
  const lines = context.split('\n').filter((line) => line.trim().length > 0)
  assert.equal(lines.length, 2, 'only the last two messages reach the judge')
}

// 26. judge.maxContext does not change how the word score counts drift.
{
  const wide = harness({ recovery: 'remind', judge: { maxContext: 1 } }, [goal, drift1, drift2, drift3])
  assert.equal((await wide.step()).messages.length, 1, 'the reminder still fires with a narrow judge window')
}

// 27. resetOnTinyHuman keeps a real anchor through a bare acknowledgement.
{
  const tiny = harness({ resetOnTinyHuman: true }, [goal, drift1, drift2, drift3, user('好'), drift4])
  assert.equal((await tiny.step()).messages.length, 1, 'the short reply does not move the anchor')
  const plain = harness({}, [goal, drift1, drift2, drift3, user('好'), drift4])
  assert.equal((await plain.step()).messages.length, 0, 'the default still resets on any human message')
}

// 28. recovery=compact without a compaction service reports once at load.
{
  const { step, logs } = harness({ recovery: 'compact' }, [goal, drift1, drift2, drift3, drift4])
  assert.equal(logs.warn.length, 1, 'the missing service is not silently ignored')
  assert.match(logs.warn[0], /recovery=compact but no compaction service/)
  const decision = await step()
  assert.equal(decision.messages.length, 1, 'the reminder is still injected')
  const missingRows = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  assert.equal(missingRows.find((row) => row.reminder === 'escalate').compactGate, 'missing',
    'the row says the fold had no service to run on')
}

// 29. recovery=compact calls the service when it exists.
{
  const { step, compactionCalls, logs } = harness({ recovery: 'compact' }, [goal, drift1, drift2, drift3, drift4], { compaction: true })
  await step()
  assert.equal(compactionCalls.length, 1, 'escalation reaches the compaction service')
  assert.equal(compactionCalls[0].trigger, 'pressure')
  const ranRows = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  assert.equal(ranRows.find((row) => row.reminder === 'escalate').compactGate, null,
    'a fold that ran claims no gate')
}

// 30. a failing compaction call keeps the reminder.
{
  const { step, logs } = harness(
    { recovery: 'compact' },
    [goal, drift1, drift2, drift3, drift4],
    { compaction: true, compactThrows: true },
  )
  const decision = await step()
  assert.equal(decision.messages.length, 1)
  assert.match(logs.warn.join('\n'), /compaction failed/)
  const failedRows = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  const failedRow = failedRows.find((row) => row.reminder === 'escalate')
  assert.equal(failedRow.compactGate, 'failed', 'a fold that threw says so on the row')
  assert.equal(failedRow.compactError, 'compaction exploded', 'and carries the message the call gave')
}

// 31. compactAfter gates compaction below the configured streak.
{
  const { step, compactionCalls, logs, runCommand } = harness(
    { recovery: 'compact', compactAfter: 9 },
    [goal, drift1, drift2, drift3, drift4],
    { compaction: true, commands: true },
  )
  await step()
  assert.equal(compactionCalls.length, 0, 'below compactAfter the reminder is the only recovery')
  const belowRows = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  assert.equal(belowRows.find((row) => row.reminder === 'escalate').compactGate, 'below',
    'the row says the fold was below its own line')
  const belowStatus = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(belowStatus.config.compactAfter, 9, 'and the line travels with the status payload')
}

// 31b. A new task restarts the drifting run, and the status keeps the run the
// cut replaced: zero alone reads as a round where every answer met the task.
{
  const messages = [goal, drift1, drift2, drift3]
  const { step, runCommand } = harness({ recovery: 'remind' }, messages, { commands: true })
  await step()
  const before = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(before.stats.last.streak, 3, 'three drifting answers build the run')
  assert.equal(before.streakReset, null, 'a run with no cut behind it claims none')
  messages.push(user('换一件事：把设置页的下拉菜单换成开关，并补一条覆盖开关状态的回归测试。', 'h2'))
  messages.push(answer('设置页的下拉菜单已经换成开关，覆盖开关状态的回归测试也补好了。', 'a2'))
  await step()
  const after = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(after.stats.last.streak, 0, 'the new task restarts the count')
  assert.equal(after.streakReset.from, 3, 'and the status keeps the run the cut replaced')
  assert.equal(after.streakReset.streak, 0, 'with the count it fell to')
}

// 31c. Each row keeps the coverage the previous round read for the same
// requirement: a level with no direction cannot say whether a correction
// worked.
{
  const brief = user(['1、把设置页的下拉菜单换成开关。', '2、把着色器缓存按帧重建并记录命中率。'].join('\n'), 'g1')
  const messages = [brief, answer('设置页的下拉菜单已经换成了开关。', 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2, recovery: 'remind' }, messages, { commands: true })
  await step()
  const first = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.ok(first.subgoals.items.every((item) => item.previousCoverage === null),
    'the first scored round compares against nothing')
  assert.equal(first.config.windowSteps, 8,
    'the window width travels with the status so the panel can name it')
  messages.push(answer('设置页的下拉菜单换成了开关，开关状态回调里也补上了说明。', 'a2'))
  await step()
  const second = JSON.parse((await runCommand('drift-guard-status')).text)
  const moved = second.subgoals.items.filter((item) => typeof item.previousCoverage === 'number')
  assert.ok(moved.length > 0, 'a second round carries the coverage the first one read')
  for (const item of moved) {
    const before = first.subgoals.items.find((row) => row.text === item.text)
    assert.equal(item.previousCoverage, before.coverage,
      'each row pairs with the same requirement in the earlier reading')
  }
  assert.ok(typeof second.subgoals.frontier === 'string' && second.subgoals.frontier.length > 0,
    'the status names the sub-goal the next correction would pick')
  const picked = second.subgoals.items.find((row) => row.text === second.subgoals.frontier)
  assert.ok(picked !== undefined && picked.reached !== true,
    'and it is a requirement the round has not reached')
  // The row's percentage is one ratio of two integers; neither was on the page.
  const scoredRows = second.subgoals.items.filter((item) => typeof item.coverage === 'number')
  assert.ok(scoredRows.length > 0, 'a scored row carries a coverage')
  for (const item of scoredRows) {
    assert.ok(Array.isArray(item.hits), 'together with the anchors it matched')
    assert.ok(Number.isInteger(item.anchors) && item.anchors > 0,
      'and the anchor total the ratio divides')
    assert.ok(item.hits.length <= item.anchors, 'the matches cannot outnumber the anchors')
    assert.ok(Math.abs(item.hits.length / item.anchors - item.coverage) < 1e-9,
      'the ratio on the row is exactly the matches over the anchors')
  }
  // A switched-off recheck leaves every item on the word score; the panel can
  // only say so if the switch travels with the report.
  assert.equal(second.config.subgoalJudge, true, 'the switch the recheck runs behind travels with the report')
  assert.equal(second.judgeChecks.groupTriggered, second.stats.subgoalJudgeTriggered,
    'the grouped recheck reports how often it was scheduled, not only how often it failed')
}

// 31d. With the recheck switched off the report still carries the switch, so a
// note can blame the switch instead of an empty check.
{
  const brief = user(['1、把设置页的下拉菜单换成开关。', '2、把着色器缓存按帧重建并记录命中率。'].join('\n'), 'g1')
  const messages = [brief, answer('设置页的下拉菜单已经换成了开关。', 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2, subgoalJudge: false }, messages, { commands: true })
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.config.subgoalJudge, false, 'a switched-off recheck reports the switch, not a silent absence')
}

// 32. judgeAfter gates the judge call below the configured streak. The row
// carries that gate: an escalation that no check was due for and one that was
// never offered a check both print without a judge tag, and neither names the
// line between them.
{
  const { step, calls, logs, runCommand } = harness(
    { recovery: 'judge', judgeAfter: 9 },
    [goal, drift1, drift2, drift3, drift4],
    { stream: 'aligned', commands: true },
  )
  const decision = await step()
  assert.equal(calls.length, 0, 'below judgeAfter no model is asked')
  assert.equal(decision.messages.length, 1, 'the word-score reminder still fires')
  const rows = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  const escalated = rows.find((row) => row.reminder === 'escalate')
  assert.equal(escalated.judgeGate, 'below', 'the row says the check was below its own line')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.config.judgeAfter, 9, 'and the line travels with the status payload')
}
// 32b. An escalation the check was due for carries no gate, so the note can
// never excuse a round that was in fact checked.
{
  const { step, calls, logs } = harness(
    { recovery: 'judge' },
    [goal, drift1, drift2, drift3, drift4],
    { stream: 'drifted' },
  )
  await step()
  assert.equal(calls.length, 1, 'from judgeAfter up the check runs')
  const rows = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  const escalated = rows.find((row) => row.reminder === 'escalate')
  assert.equal(escalated.judgeGate, null, 'and the row claims no gate it never passed')
}

// 33. checkTiming=immediate scores the answer when it commits.
{
  const messages = [goal, drift1, drift2, drift3, drift4]
  const { step, commit, logs, runCommand } = harness({ checkTiming: 'immediate' }, messages, { commands: true })
  commit(drift4)
  const first = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  assert.equal(first.length, 1)
  assert.equal(first[0].timing, 'immediate')
  assert.equal(first[0].assessedAt, 'commit')
  assert.equal(first[0].finalAction, 'deferred-to-next-step')
  const decision = await step()
  assert.equal(decision.messages.length, 1, 'the reminder still lands on the next step')
  const after = logs.info.map((line) => JSON.parse(line.slice('drift-guard: '.length)))
  assert.equal(after[1].assessedAt, 'commit', 'the step reuses the commit-time assessment')
  assert.match((await runCommand()).text, /totalCheck=1/, 'one answer is counted once')
}

// 33b. immediate timing moves the panel when the answer lands: the commit pass
// scores sub-goals too, so a round whose next request never comes still shows
// what it reached.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、C线只做离面异常检测剔点，不算主拟合真值。',
  ].join('\n')
  const messages = [user(brief, 'h1'), answer(brief, 'a1')]
  const { commit, step, runCommand } = harness({ anchorMinLength: 2, checkTiming: 'immediate' }, messages, { commands: true })
  commit(messages[1])
  const committed = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(committed.subgoals.reached, 3, 'the commit pass scores the sub-goals the answer reached')
  assert.equal(committed.subgoals.preview, undefined, 'those numbers are measured, not a preview of the next round')
  assert.equal(committed.stats.last, null, 'a compliant answer is still not a drifting score')
  const decision = await step()
  assert.equal(decision.messages.length, 0, 'a round that reached everything has nothing to correct')
}

// 34. checkTiming=deferred leaves the commit event untouched.
{
  const messages = [goal, drift1, drift2, drift3, drift4]
  const { step, commit, runCommand } = harness({}, messages, { commands: true })
  commit(drift4)
  assert.match((await runCommand()).text, /totalCheck=0/, 'deferred mode scores nothing on commit')
  await step()
  assert.match((await runCommand()).text, /totalCheck=1/)
}

// 35. checkTiming rejects an unknown value at load.
{
  const bare = { on() {}, get() {}, logger: { warn() {} } }
  assert.throws(() => apply(bare, { checkTiming: 'later' }), /checkTiming/)
}

// 36. the stats command reports the active recovery mode and service readiness.
{
  const { runCommand } = harness({ recovery: 'judge' }, [goal], { commands: true })
  const result = await runCommand()
  assert.match(result.text, /recovery=judge/)
  assert.match(result.text, /compaction=unavailable/)
  assert.match(result.text, /judge=ready/)

  const ready = harness({ recovery: 'compact' }, [goal], { commands: true, compaction: true })
  assert.match((await ready.runCommand()).text, /compaction=ready/)
}

// 37. a long history keeps the streak bounded and the check cheap.
{
  const filler = Array.from({ length: 200 }, (_, index) => answer(`缓存层第 ${index} 段按 session 失效，单元测试覆盖命中与失效两条路径。`))
  const messages = [goal, ...filler, drift1, drift2, drift3]
  const started = Date.now()
  const { step } = harness({ recovery: 'remind' }, messages)
  const decision = await step()
  assert.equal(decision.messages.length, 1, 'the trailing drift still escalates over a long history')
  assert.ok(Date.now() - started < 1000, 'scoring a long session stays fast')
}

// 38. switching recovery on reload takes effect with no stale state.
{
  const messages = [goal, drift1, drift2, drift3, drift4]
  const judged = harness({ recovery: 'judge' }, messages, { stream: 'aligned' })
  assert.equal((await judged.step()).messages.length, 0, 'judge suppresses the escalation note')
  const switched = harness({ recovery: 'remind' }, messages)
  assert.equal((await switched.step()).messages.length, 1, 'after a reload the reminder mode speaks up again')
}

// 39. a long run of drifting answers never exceeds one reminder per level.
{
  const many = Array.from({ length: 40 }, (_, index) => answer(`第 ${index} 段聊的是音乐、诗歌与摄影，从古典到现代都值得展开，每一种都能写成一本书。`))
  const { step } = harness({ recovery: 'remind' }, [goal, ...many])
  const first = await step()
  assert.equal(first.messages.length, 1, 'the first reminder still fires after a long drift')
  assert.match(first.messages[0].content[0].text, /复述原始任务/, 'the level reached escalation')
}

// 40. Compaction folds the anchored human message into a checkpoint summary.
// The anchor must survive: the surviving human messages are continuations, so
// scoring against them would measure the padding, not the task.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const taskMessage = user(task, 'h1')
  const first = plan([taskMessage], planConfig, null)
  assert.equal(first.anchor.id, 'h1', 'the first human message anchors the plan')
  assert.equal(first.anchorHeld, false, 'a live anchor is not held over')

  const continuation = user('Continue. Padding the transcript so the token meter crosses the threshold.', 'h2')
  const beforeFold = plan([taskMessage, continuation], planConfig, first.anchor)
  assert.equal(beforeFold.anchor.id, 'h1', 'a continuation does not steal the anchor')
  assert.equal(beforeFold.anchor.humans, 2, 'both human messages are counted before the fold')

  const afterFold = [
    checkpoint('This is an automatically generated checkpoint condensing an earlier span.', 'c1'),
    continuation,
    answer('goats kettles frost herds tanners patina. '.repeat(3), 'a2'),
  ]
  const folded = plan(afterFold, planConfig, beforeFold.anchor)
  assert.equal(folded.goal, task, 'the folded anchor keeps the original task text')
  assert.equal(folded.anchor.id, 'h1', 'the anchor id outlives its message')
  assert.equal(folded.anchorHeld, true, 'the plan reports that it held the anchor over')
}

// 41. First-human mode keeps the task across the fold and past later messages.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const first = plan([user(task, 'h1')], planConfig, null)
  const folded = plan([
    checkpoint('An automatically generated checkpoint.', 'c1'),
    user('Continue. Padding the transcript so the token meter crosses the threshold.', 'h2'),
  ], planConfig, first.anchor)
  assert.equal(folded.anchorHeld, true, 'the fold is detected')
  assert.equal(folded.anchor.held, true, 'the decision is carried to the next step')

  const later = plan([
    checkpoint('An automatically generated checkpoint.', 'c1'),
    user('Continue. Padding the transcript so the token meter crosses the threshold.', 'h2'),
    answer('goats kettles frost herds tanners patina. '.repeat(3), 'a2'),
    user('Continue again, the meter needs more room. '.repeat(2), 'h3'),
  ], planConfig, folded.anchor)
  assert.equal(later.anchorHeld, true, 'the held anchor survives further steps')
  assert.equal(later.goal, task, 'the goal stays the folded task, not a continuation')
}

// 42. Newest-human mode holds across a fold, then re-anchors on the next new task.
{
  const newest = { ...planConfig, resetOnNewHuman: true }
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const first = plan([user(task, 'h1')], newest, null)
  const folded = plan([
    checkpoint('An automatically generated checkpoint.', 'c1'),
    user('Continue. Padding padding padding.', 'h2'),
  ], newest, first.anchor)
  assert.equal(folded.anchorHeld, true, 'the fold does not fall back to the continuation')

  const replaced = plan([
    checkpoint('An automatically generated checkpoint.', 'c1'),
    user('Continue. Padding padding padding.', 'h2'),
    answer('done. '.repeat(10), 'a2'),
    user('换成另一个任务：整理团队周报模板。', 'h3'),
  ], newest, folded.anchor)
  assert.equal(replaced.anchorHeld, false, 'a genuinely new task releases the hold')
  assert.match(replaced.goal, /周报模板/, 'the newest human task becomes the baseline')
}

// 43. the stats command reports the latest evaluation, not just the tallies.
{
  const { step, runCommand } = harness({}, [goal, drift1, drift2], { commands: true })
  assert.match((await runCommand()).text, /lastCheck=none/, 'nothing scored yet')
  await step()
  const after = (await runCommand()).text
  assert.match(after, /totalCheck=1/, 'the step was counted')
  assert.match(after, /lastCheck=streak 2\/\d+ score=\d+(\.\d)?% at=next-step/, 'the last decision is readable, its streak and its score named and in the form the panel uses')
}

// 44. Repeated folds keep the original task even with no human message left to re-anchor on.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  let anchor = plan([user(task, 'h1')], planConfig, null).anchor
  const goals = []
  for (const round of ['one', 'two', 'three']) {
    const folded = plan([
      checkpoint(`An automatically generated checkpoint (${round}).`, `c-${round}`),
      answer('still working through the cases. '.repeat(2), `a-${round}`),
      user('Continue.', `h-${round}`),
    ], planConfig, anchor)
    assert.equal(folded.anchorHeld, true, `fold ${round} keeps the anchor held`)
    goals.push(folded.goal)
    anchor = folded.anchor
  }
  assert.deepEqual(goals, [task, task, task], 'every fold still scores against the original task')
}

// 45. A held anchor whose message is still in the history is not held any more.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const survivor = plan([
    user(task, 'h1'),
    answer('I will start with the streaming pipeline.', 'a1'),
    user('Continue.', 'h2'),
  ], planConfig, { id: 'h1', text: task, humans: 2, held: true })
  assert.equal(survivor.anchorHeld, false, 'a stale hold cannot outlive the fold it described')
  assert.equal(survivor.anchor.held, false, 'the cleared state is carried forward')
}

// 46. A later fold keeps the task the session was re-anchored on, newest-human mode included.
{
  const newest = { ...planConfig, resetOnNewHuman: true }
  const first = plan([user('Refactor the benchmark harness so every case streams partial results.', 'h1')], newest, null)
  const folded = plan([
    checkpoint('An automatically generated checkpoint.', 'c1'),
    user('Continue. Padding padding padding.', 'h2'),
  ], newest, first.anchor)
  assert.equal(folded.anchorHeld, true, 'the first fold holds')
  const retasked = plan([
    checkpoint('An automatically generated checkpoint.', 'c1'),
    user('Continue. Padding padding padding.', 'h2'),
    answer('done. '.repeat(10), 'a2'),
    user('Audit the token refresh path and write up the findings.', 'h3'),
  ], newest, folded.anchor)
  assert.equal(retasked.anchorHeld, false, 'the new task releases the hold')
  assert.match(retasked.goal, /token refresh/, 'the new task is the baseline')

  const foldedAgain = plan([
    checkpoint('A second automatically generated checkpoint.', 'c2'),
    answer('auditing. '.repeat(6), 'a3'),
    user('Continue.', 'h4'),
  ], newest, retasked.anchor)
  assert.equal(foldedAgain.anchorHeld, true, 'the second fold holds too')
  assert.match(foldedAgain.goal, /token refresh/, 'the re-anchored task survives the fold')
}

// 47. The stats line reports the hold state and the fold losses.
{
  const { step, runCommand } = harness({}, [goal, drift1, drift2], { commands: true })
  await step()
  const text = (await runCommand()).text
  assert.match(text, /held=false/, 'a live anchor reports no hold')
  assert.match(text, /foldLost=0/, 'nothing was folded yet')
}

// 48. A fold that swallows drifting answers says so instead of dropping the tier.
// The messages array is mutated between steps to model a real checkpoint fold.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const messages = [user(task, 'h1')]
  for (let i = 1; i <= 4; i += 1) messages.push(answer(driftText, `a${i}`))
  const { step, runCommand, logs } = harness({}, messages, { commands: true })
  await step()
  assert.match((await runCommand()).text, /lastCheck=streak 4\/\d+/, 'four drifting answers reach the escalation tier')

  // The fold keeps only the newest answer, so three counted answers vanish.
  messages.length = 0
  messages.push(checkpoint('An automatically generated checkpoint.', 'c1'), answer(driftText, 'a4'), user('Continue.', 'h2'), answer(driftText, 'a5'))
  await step()
  const after = (await runCommand()).text
  assert.match(after, /held=true/, 'the anchor survives the fold')
  // Four answers were counted before the fold; two remain (one of them new), so
  // the recorded streak drops by the difference the guard can observe.
  assert.match(after, /foldLost=2/, 'the swallowed answers are reported, not silently forgotten')
  assert.match(logs.warn.join('\n'), /folded away part of the drift streak/, 'the loss is warned once')
}

// 49. A fold that removes no drifting answer stays quiet.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const messages = [user(task, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const { step, runCommand, logs } = harness({}, messages, { commands: true })
  await step()
  messages.length = 0
  messages.push(checkpoint('An automatically generated checkpoint.', 'c1'), answer(driftText, 'a1'), answer(driftText, 'a2'))
  await step()
  assert.match((await runCommand()).text, /foldLost=0/, 'nothing was lost')
  assert.equal(logs.warn.filter(line => /folded away part/.test(line)).length, 0, 'no false alarm')
}

// 50. A session that cannot be scored says so once instead of failing silently.
{
  const broken = {
    id: 'session-broken',
    deriveMessages() { throw new Error('history unavailable') },
  }
  let handler
  const logs = { warn: [], error: [], info: [] }
  const ctx = {
    on(event, fn) {
      if (event === 'agent/pre-step') handler = fn
      return () => {}
    },
    effect(fn) { fn(); return () => {} },
    inject() {},
    get() { return undefined },
    logger: {
      warn(message) { logs.warn.push(message) },
      error(message) { logs.error.push(message) },
      info(message) { logs.info.push(message) },
    },
  }
  apply(ctx, planConfig)
  const agent = { session: broken, options: { provider: 'deepseek', model: 'deepseek-chat' } }
  const run = async () => {
    const decision = { kind: 'enter', messages: [] }
    return handler({ agent, signal: new AbortController().signal }, async () => decision)
  }
  const first = await run()
  assert.equal(first.kind, 'enter', 'a failed read still lets the step through')
  assert.equal(logs.warn.filter(line => /the guard is inactive/.test(line)).length, 1, 'the failure is reported')
  assert.match(logs.warn.join('\n'), /history unavailable/, 'the cause is named')
  await run()
  assert.equal(logs.warn.filter(line => /the guard is inactive/.test(line)).length, 1, 'it is reported only once per session')
}

// 51. Newest-human mode releases the hold for a real new task, not for a fold.
// A fold swaps message ids, so only a larger human count counts as a new task.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const next = 'Now write the release notes for the cache layer.'
  const messages = [user(task, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const { step, runCommand } = harness({ resetOnNewHuman: true }, messages, { commands: true })
  await step()

  // The fold keeps the newest answer and adds a continuation the hold never saw.
  messages.length = 0
  messages.push(checkpoint('ckp', 'c1'), answer(driftText, 'a2'), user('Continue.', 'h2'), answer(driftText, 'a3'))
  await step()
  assert.match((await runCommand()).text, /held=true/, 'a fold alone does not release the hold')

  // A human message that the hold never saw arrives: that is a new task.
  messages.push(user(next, 'h3'), answer(driftText, 'a4'))
  await step()
  const after = (await runCommand()).text
  assert.match(after, /held=false/, 'a new task releases the hold')
  assert.match(after, /foldLost=0/, 'the release does not book a loss')
}

// 52. First-human mode keeps the original task even after a new human message.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const next = 'Now write the release notes for the cache layer.'
  const messages = [user(task, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const { step, runCommand } = harness({ resetOnNewHuman: false }, messages, { commands: true })
  await step()

  // The fold leaves one human message, so the history is shorter, not larger.
  messages.length = 0
  messages.push(checkpoint('ckp', 'c1'), answer(driftText, 'a2'), user('Continue.', 'h2'), answer(driftText, 'a3'))
  await step()
  assert.match((await runCommand()).text, /held=true/, 'the fold engages the hold')

  // A later human message does not release it: this mode never switches tasks.
  messages.push(user(next, 'h3'), answer(driftText, 'a4'))
  await step()
  assert.match((await runCommand()).text, /held=true/, 'the first human message stays the task by design')
}

// 53. The judge still sees the task after a fold: the held anchor is what it
// judges against, so a folded history must not shift the yardstick.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const next = 'Continue.'
  const messages = [user(task, 'h1')]
  for (let i = 1; i <= 4; i += 1) messages.push(answer(driftText, `a${i}`))
  const { step, calls, logs } = harness({ recovery: 'judge' }, messages, { stream: 'aligned' })
  const first = await step()
  assert.equal(calls.length, 1, 'the escalation level asks the judge once')
  assert.equal(first.messages.length, 0, 'an aligned verdict withholds the reminder')

  // The fold drops the human message and most of the answers behind it.
  messages.length = 0
  messages.push(checkpoint('An automatically generated checkpoint.', 'c1'), answer(driftText, 'a4'), user(next, 'h2'), answer(driftText, 'a5'), answer(driftText, 'a6'), answer(driftText, 'a7'))
  const second = await step()

  assert.equal(calls.length, 2, 'the folded answers are new candidates and get judged')
  const prompt = calls[1].messages[0].content[0].text
  assert.match(prompt, /Refactor the benchmark harness/, 'the judge prompt still carries the original task')
  assert.doesNotMatch(prompt, /automatically generated checkpoint/, 'the checkpoint summary never becomes the task')
  assert.equal(second.messages.length, 0, 'aligned still withholds after the fold')

  const line = logs.info.filter((entry) => entry.startsWith('drift-guard: ')).pop()
  const fields = JSON.parse(line.slice('drift-guard: '.length))
  assert.equal(fields.anchorHeld, true, 'the decision is recorded as held')
  assert.equal(fields.judgeResult, 'aligned')
  assert.equal(fields.finalAction, 'none')
}

// 54. A drifting verdict after a fold still escalates, with the hold recorded.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const messages = [user(task, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2'), answer(driftText, 'a3'), answer(driftText, 'a4')]
  const { step, calls, logs } = harness({ recovery: 'judge' }, messages, { stream: 'drifted' })
  await step()
  assert.equal(calls.length, 1, 'the pre-fold answer reaches the escalation level')
  // Keep enough survivors that the recount still lands on the judge tier.
  messages.length = 0
  messages.push(checkpoint('ckp', 'c1'), answer(driftText, 'a4'), user('Continue.', 'h2'), answer(driftText, 'a5'), answer(driftText, 'a6'), answer(driftText, 'a7'))
  const decision = await step()
  assert.equal(calls.length, 2, 'the post-fold answer is judged')
  assert.equal(decision.messages.length, 1, 'a drifting verdict escalates')
  assert.match(decision.messages[0].content[0].text, /语义校验确认/)
  const line = logs.info.filter((entry) => entry.startsWith('drift-guard: ')).pop()
  const fields = JSON.parse(line.slice('drift-guard: '.length))
  assert.equal(fields.anchorHeld, true)
  assert.equal(fields.judgeResult, 'drifted')
  assert.equal(fields.finalAction, 'escalateRemind')
}

// 55. A judge that fails after a fold still degrades to the reminder, and the
// fallback is counted, so a broken route under a held anchor stays visible.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  // One drifting answer first: the anchor is recorded, and nothing escalates yet.
  const messages = [user(task, 'h1'), answer(driftText, 'a1')]
  const { step, runCommand, logs } = harness({ recovery: 'judge', resetOnNewHuman: false }, messages, { commands: true, stream: 'throw' })
  await step()
  // The continuation is the only human message, so the count stays at one.
  messages.length = 0
  messages.push(checkpoint('ckp', 'c1'), answer(driftText, 'a2'), user('Continue.', 'h2'), answer(driftText, 'a3'), answer(driftText, 'a4'), answer(driftText, 'a5'))
  const decision = await step()
  assert.equal(decision.messages.length, 1, 'a failed judge still reminds')
  const stats = (await runCommand()).text
  assert.match(stats, /judgeFallback=1/, 'the failure is counted')
  assert.match(stats, /held=true/, 'the hold is still recorded')
  const line = logs.info.filter((entry) => entry.startsWith('drift-guard: ')).pop()
  const fields = JSON.parse(line.slice('drift-guard: '.length))
  assert.equal(fields.anchorHeld, true)
  assert.equal(fields.judgeResult, 'error')
}

// 56. The companion command reports one JSON document with every fact the
// panel renders, so the panel never parses free-form text.
{
  const { step, runCommand, hasCommand } = harness({ recovery: 'judge' }, [user(taskText, 'h1'), answer(driftText, 'a1')], { commands: true })
  assert.equal(hasCommand('drift-guard-status'), true)
  assert.equal(hasCommand('drift-guard-goal'), true)
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.goal, null, 'no manual goal yet')
  assert.equal(status.config.recovery, 'judge')
  assert.equal(status.config.remindAfter, 2)
  assert.equal(status.judge, 'ready')
  assert.equal(status.stats.totalCheck, 1)
  assert.ok(Array.isArray(status.log), 'the decision log is a list')
}

// 57. A human-set goal replaces the derived anchor, so an answer matching the
// typed task is not counted as drift even though it does not match the message.
{
  // "hi there" would carry no anchor term at all, so the derived goal is a
  // real task and the answers deliberately do not match it.
  const messages = [user(taskText, 'h1'), answer(driftText, 'a1'), answer(`${driftText} more`, 'a2')]
  const derived = harness({}, messages, { commands: true })
  assert.equal((await derived.step()).messages.length, 1, 'the derived anchor counts both answers as drift')

  const overridden = harness({}, messages.map((message) => ({ ...message })), { commands: true })
  await overridden.runCommand('drift-guard-goal', driftText)
  assert.equal((await overridden.step()).messages.length, 0, 'the manual goal clears the word score')
  const status = JSON.parse((await overridden.runCommand('drift-guard-status')).text)
  assert.deepEqual(status.goal, { text: driftText.trim(), manual: true })
}

// 58. `-` returns the session to its derived anchor and resets the tally, so a
// human can undo what the panel set.
{
  const { step, runCommand } = harness({}, [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')], { commands: true })
  await runCommand('drift-guard-goal', driftText)
  await step()
  const cleared = await runCommand('drift-guard-goal', '-')
  assert.match(cleared.text, /cleared/)
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.goal, null, 'the override is gone')
  assert.equal(status.stats.last, null, 'the streak restarts from zero')
  assert.equal((await step()).messages.length, 1, 'the derived anchor reports the drift again')
  // Dropping a brief drops the list measured against it too: a scored list beside
  // an empty goal box describes text the guard no longer reads.
  const brief = [
    '1、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '2、C线只做离面异常检测剔点。',
  ].join('\n')
  const listedMessages = [user(brief, 'h1'), answer(driftText, 'a1')]
  const listed = harness({ anchorMinLength: 2 }, listedMessages, { commands: true })
  await listed.runCommand('drift-guard-goal', brief)
  await listed.step()
  const scored = JSON.parse((await listed.runCommand('drift-guard-status')).text)
  assert.equal(scored.subgoals.total, 2, 'a set brief is measured on the panel')
  await listed.runCommand('drift-guard-goal', '-')
  const afterClear = JSON.parse((await listed.runCommand('drift-guard-status')).text)
  assert.equal(afterClear.goal, null, 'the dropped brief leaves no goal')
  assert.equal(afterClear.subgoals.total, 0, 'and no sub-goal count')
  assert.equal(afterClear.subgoals.items.length, 0, 'and no items')
  // A miss counted against the dropped brief does not carry into the same lines
  // set again: the count restarts with the brief, so the next round counts one.
  await listed.runCommand('drift-guard-goal', brief)
  listedMessages.push(user('继续推进线形部分。', 'h2'), answer(driftText, 'a2'))
  await listed.step()
  const restarted = JSON.parse((await listed.runCommand('drift-guard-status')).text)
  assert.equal(restarted.subgoals.items[0].missStreak, 1, 'the same brief counts one round, not two')
}

// 59. A bare invocation reports the active goal instead of clearing it.
{
  const { runCommand } = harness({}, [user(taskText, 'h1')], { commands: true })
  assert.match((await runCommand('drift-guard-goal', '')).text, /no manual goal/)
  await runCommand('drift-guard-goal', 'ship the migration')
  assert.match((await runCommand('drift-guard-goal', '')).text, /ship the migration/)
}

// 60. Every decision that reached a tier is kept for the panel with a
// timestamp, and the newest entry describes the step that just ran.
{
  const messages = [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const { step, runCommand } = harness({}, messages, { commands: true })
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.log.length, 1, 'one reminder, one entry')
  assert.match(status.log[0].at, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(status.log[0].finalAction, 'remind')
  assert.equal(status.log[0].streak, 2)
  assert.equal(status.log[0].reminder, 'remind', 'the row names the rule that fired')
  // The panel prints this number as `\u7b2cN\u8f6e`, so the entry has to carry the
  // ordinal in `round`; `roundNumber` belongs to queued and sent corrections.
  assert.equal(typeof status.log[0].round, 'number', 'the row carries the round it scored')
  // The fraction counts the requirements of a brief that has them, and the
  // history line needs the tag to say so: the same column counts kept
  // prohibitions for a brief made only of those.
  assert.equal(status.log[0].subgoalsKind, 'requirements', 'the ratio says which polarity it counted')
  assert.match(status.log[0].subgoals, /^\d+\/\d+$/u)
}

// 60b. A brief of nothing but prohibitions counts what it kept, and the log
// says so rather than printing a fraction that reads as work done. It sits
// beside 60 because it is the same log row read with the other polarity.
{
  const messages = [user(taskText, 'h1'), answer(driftText, 'a1')]
  const { step, runCommand } = harness({}, messages, { commands: true })
  await runCommand('drift-guard-goal', '不要改动公开 API 的签名。\n不要引入新的依赖。')
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.log.length > 0, true, 'the step left a line to read')
  assert.equal(status.log[0].subgoalsKind, 'forbidden', 'a prohibition-only brief counts kept items')
  assert.match(status.log[0].subgoals, /^\d+\/\d+$/u)
}

// 61. A manual goal only counts answers that arrive after it was set. Setting
// the goal must not let the next step rescan the history it already covered,
// or the reset would appear to work and then jump back on the very next answer.
{
  const messages = [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const { step, runCommand } = harness({}, messages, { commands: true })
  await step()
  await runCommand('drift-guard-goal', taskText)
  assert.equal((await step()).messages.length, 0, 'nothing new counts against the fresh goal')
  messages.push(answer(driftText, 'a3'))
  const after = await step()
  assert.equal(after.messages.length, 0, 'one drifting answer is still below the remind threshold')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.stats.last.streak, 1, 'only the answer that arrived after the goal counts')
}

// 62. The panel reads status over HTTP, so a refresh never writes a command
// node into the transcript. The route must answer the same document as the
// command.
{
  const { step, runCommand, routes } = harness({}, [goal, drift1, drift2], { commands: true, webServer: true })
  await step()
  const route = routes.get('/drift-guard/status')
  assert.notEqual(route, undefined, 'status route registered')
  assert.equal(route.auth, 'required', 'status route asks the host for admission')
  const fromRoute = await (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  const fromCommand = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.deepEqual(fromRoute, fromCommand, 'route and command agree')
  assert.equal(fromRoute.stats.totalCheck, 1, 'route reports the live counters')
  assert.equal(fromRoute.log.length, 1, 'route reports the decision log')
}

// 63. A route read for an unknown session answers zeros instead of failing or
// creating state for an id that has no session.
{
  const { routes } = harness({}, [goal], { webServer: true })
  const route = routes.get('/drift-guard/status')
  const body = await (await route.resource(new Request('http://host/drift-guard/status?session=nobody'))).json()
  assert.equal(body.stats.totalCheck, 0, 'unknown session reports zeros')
  assert.equal(body.goal, null, 'unknown session has no goal')
  assert.deepEqual(body.log, [], 'unknown session has no log')
}

// 64. A pasted task paragraph keeps its business anchors: the strongest terms
// survive the slot limit and both scripts stay represented, so an answer that
// does the work passes while jargon alone does not.
{
  const config = { ...planConfig, anchorMinLength: 2 }
  const task = '确定我的输入：前视摄像头视频连续帧、imu 陀螺仪三轴加速度与三轴角速度、轮速计瞬时速度。'
    + '确定我的输出：chrono 仿真视频，框出路面区域，右侧含纵断面与横断面。'
    + 'A线按论文式三维公路曲面方程建立超定方程组求解；C线只做离面异常检测剔点。'
    + '请检查并修改 atlas_v33.html 是否偏离目标。'
  const business = 'A线按三维公路曲面方程建立超定方程组并求解，纵断面与横断面都出图；C线作离面异常检测，剔点后精度提升，atlas_v33.html 未偏离目标。'
  const jargon = 'imu、chrono、vibe math、momenta、e7x 这些术语我都清楚，answer-me-with-html 也记住了。'
  const onTask = plan([user(task), answer(business)], config, null)
  const offTask = plan([user(task), answer(jargon)], config, null)
  assert.equal(onTask.reminder, null, 'an answer that did the work is not a drift')
  assert.ok(onTask.coverage >= config.minCoverage, `on-task coverage ${onTask.coverage} clears the threshold`)
  assert.ok(offTask.coverage < config.minCoverage, `jargon-only coverage ${offTask.coverage} stays below it`)
  assert.ok(onTask.anchors.some((anchor) => anchor.includes('超定')), 'a business term survives the slot limit')
  assert.ok(onTask.anchors.some((anchor) => /^[a-z]/.test(anchor)), 'latin anchors survive')
  assert.ok(onTask.anchors.some((anchor) => /[\u4e00-\u9fff]/.test(anchor)), 'chinese anchors survive')
  assert.ok(onTask.anchors.length <= config.maxAnchors, 'the anchor list stays within the slot limit')
  assert.deepEqual(onTask.anchorMissed, onTask.anchors.filter((anchor) => !onTask.anchorHits.includes(anchor)), 'missed list is the complement of the hits')
}

// 65. One script cannot take every slot: the per-script floor keeps the other
// script's vocabulary in the anchor list.
{
  const config = { ...planConfig, anchorMinLength: 2, maxAnchors: 12, anchorMinScriptShare: 0.25 }
  const task = 'atlas_v33.html momenta e7x chrono imu sigma_solver n_rot cos sin tan lambda_ref '
    + 'kappa_0 pitch_roll y_ms_plus z_ms_plus grade_slope cross_section 曲面 横断面 超定'
  const result = plan([user(task), answer('nothing relevant has happened in this turn at all, sorry.')], config, null)
  const chinese = result.anchors.filter((anchor) => /[\u4e00-\u9fff]/.test(anchor))
  assert.ok(chinese.length >= 3, `the floor keeps chinese vocabulary: ${result.anchors.join(', ')}`)
  assert.ok(result.anchors.length <= 12, 'slot limit respected')
  assert.ok(result.anchors.some((anchor) => /^[a-z]/.test(anchor)), 'latin identifiers are still present')
}

// 66. A configured domain term outranks everything else, so a deployment can
// pin the vocabulary its answers are measured against.
{
  const config = { ...planConfig, anchorMinLength: 2, domainTerms: ['超定方程组'] }
  const task = '请按论文式三维公路曲面方程建立超定方程组求解，并核对 atlas_v33.html。'
  const result = plan([user(task), answer('nothing relevant has happened in this turn at all, sorry.')], config, null)
  assert.equal(result.anchors[0], '超定方程组', 'the configured domain term leads the anchors')
}

// 67. Status reports which anchors the window kept, and setting a goal stays
// out of the session log, so pasting a task paragraph does not write it back.
{
  const definition = (() => {
    const { definitions } = harness({}, [goal, drift1], { commands: true })
    return definitions
  })()
  assert.equal(definition.get('drift-guard-goal').recordInput, false, 'setting a goal records no input')
  const quiet = await definition.get('drift-guard-goal').handler({ agent: { session: { deriveMessages: () => [goal], id: 'session-1' } }, rawInput: 'a pasted task paragraph', signal: new AbortController().signal })
  assert.equal(quiet.text, 'goal set (23 chars)', 'the reply does not echo the pasted text')
  const { step, runCommand } = harness({}, [goal, drift1], { commands: true })
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.ok(Array.isArray(status.anchors.anchors), 'status reports the anchor list')
  assert.ok(Array.isArray(status.anchors.hits), 'status reports the hits')
  assert.ok(Array.isArray(status.anchors.missed), 'status reports the misses')
  assert.equal(typeof status.anchors.coverage, 'number', 'status reports the coverage it measured')
  // Before any answer is read against a fresh task book the coverage is unknown,
  // not zero: the panel draws a struck-out chip for every anchor on a zero score.
  const fresh = harness({ anchorMinLength: 2 }, [goal], { commands: true })
  await fresh.runCommand('drift-guard-goal', '把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试')
  const previewed = JSON.parse((await fresh.runCommand('drift-guard-status')).text)
  assert.equal(previewed.anchors.anchors.length > 0, true, 'a fresh task book already lists its anchors')
  assert.deepEqual(previewed.anchors.hits, [], 'and nothing has hit them yet')
  assert.equal(previewed.anchors.coverage, null, 'nothing read means no coverage, not zero coverage')
}


// 68. A numbered brief splits into its own sub-goals, in source order, each
// with anchors of its own, and the count stays under the configured cap.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、C线只做离面异常检测剔点，不算主拟合真值。',
  ].join('\n')
  const items = decomposeGoalForTests(brief, readConfigForTests({ anchorMinLength: 2 }))
  assert.equal(items.length, 3, 'one sub-goal per numbered item')
  assert.match(items[0].text, /前视视频连续帧输入/, 'source order is kept')
  assert.match(items[1].text, /超定方程组/, 'the middle item keeps its own words')
  assert.ok(items.every((item) => item.anchors.length > 0), 'every sub-goal carries anchors')
  assert.deepEqual(items.map((item) => item.id), ['g1', 'g2', 'g3'], 'ids follow the order')
  const capped = decomposeGoalForTests(brief, readConfigForTests({ anchorMinLength: 2, subgoalMaxCount: 2 }))
  assert.equal(capped.length, 2, 'the cap limits how many sub-goals are kept')
  const inline = '1、跑通数据流水线。2、整理交付文档的第二小节。3、复核数据流水线的错误处理。'
  const inlineItems = decomposeGoalForTests(inline, readConfigForTests({ anchorMinLength: 2 }))
  assert.equal(inlineItems.length, 3, 'a numbered brief written on one line still splits')
  assert.ok(
    inlineItems.every((item) => !/[。；]$/u.test(item.text)),
    'the boundary character itself does not survive into the item',
  )
  const sentence =
    'A线按论文式三维公路曲面方程建立超定方程组并求解，C线只做离面异常检测与剔点，最后核对图集与代码是否偏离目标，并给出相机参数反推建议与纬地平纵横文件对照结果'
  const sentenceItems = decomposeGoalForTests(sentence, readConfigForTests({ anchorMinLength: 2 }))
  assert.ok(sentenceItems.length > 1, 'a single long sentence splits on its commas')
  const twoSentences = decomposeGoalForTests(
    '输出一段 30 秒仿真视频。画面中要框出路面区域。',
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.equal(twoSentences.length, 2, 'two sentences are two requirements, not one')
  const longSentence = decomposeGoalForTests(
    '画面右侧要同时给出平面图、纵断面图与横断面图三种视图，路面区域用醒目的边框标出来并注明起止桩号，最后标注每个断面所对应的里程桩号、相机型号与安装角度参数',
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.ok(longSentence.length > 1, 'a sentence over the length limit is cut at its commas')
  assert.ok(
    longSentence.every((item) => item.text.length <= 60),
    'a fragment repacked from one sentence stays inside the length limit',
  )
  const report = decomposeGoalReportForTests(
    ['1、跑通数据流水线的第一步。', '2、整理交付文档的第二节。', '3、复核错误处理与重试。'].join('\n'),
    readConfigForTests({ anchorMinLength: 2, subgoalMaxCount: 2 }),
  )
  assert.equal(report.items.length, 2, 'the count limit still bounds the list')
  assert.equal(report.omitted, 1, 'what the limit dropped is counted, not lost')
  const bullets = decomposeGoalForTests(
    ['- 不许用追车相机拍摄', '- 跑通数据流水线', '- 整理交付文档'].join('\n'),
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.equal(bullets.length, 3, 'a dashed list is three requirements')
  assert.ok(
    bullets.every((item) => !/^\s*[-*•·]/u.test(item.text)),
    'the list marker does not become part of the requirement',
  )
  assert.equal(bullets[0].polarity, 'forbid', 'a prohibition behind a list marker is still a prohibition')
  const lone = decomposeGoalForTests('把报告写完。', readConfigForTests({ anchorMinLength: 2 }))
  assert.equal(lone.length, 1, 'a one-line brief still measures something instead of nothing')
  const paren = decomposeGoalForTests(
    '（1）跑通数据流水线（2）整理交付文档的第二节（3）复核错误处理与重试',
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.equal(paren.length, 3, 'full-width parenthesised numbering inside one line still splits')
  assert.ok(
    paren.every((item) => !/[（(]\s*\d/u.test(item.text)),
    'the next marker does not survive into the item before it',
  )
  const labelled = decomposeGoalForTests(
    [
      '## 本次任务书',
      '1、跑通数据流水线。',
      '2、整理交付文档的第二节。',
      '## 交付要求',
      '3、复核错误处理与重试。',
      '任务书：',
    ].join('\n'),
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.equal(labelled.length, 3, 'a heading or a label line is not a requirement')
  assert.ok(
    labelled.every((item) => !/交付要求|本次任务书|任务书/u.test(item.text)),
    'the section labels do not become sub-goals nothing can ever reach',
  )
  const named = decomposeGoalForTests(
    '## 前视视频连续帧输入与时间戳对齐\n1、跑通数据流水线。',
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.equal(named.length, 2, 'a heading long enough to state work is one of the requirements')
  assert.match(named[0].text, /^前视视频连续帧输入/u, 'the heading marks are not part of the requirement')
  const reference = decomposeGoalForTests(
    '1、跑通数据流水线（见图3）。\n2、整理交付文档的第二节。',
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.equal(reference.length, 2, 'one parenthesised number is a reference, not a list marker')
  assert.match(reference[0].text, /见图3/u, 'a reference stays inside its requirement')
}

// 69. Each sub-goal is scored on its own: reaching one does not reach the rest,
// and the frontier is the first unreached item in source order, not the worst.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、C线只做离面异常检测剔点，不算主拟合真值。',
  ].join('\n')
  const config = readConfigForTests({ anchorMinLength: 2 })
  const items = decomposeGoalForTests(brief, config)
  const onlyFirst = assessSubgoalsForTests(items, items[0].text, config.subgoalMinCoverage)
  assert.equal(onlyFirst.items[0].reached, true, 'the answered sub-goal is reached')
  assert.equal(onlyFirst.items[1].reached, false, 'an untouched sub-goal is not reached by association')
  assert.equal(onlyFirst.reached, 1, 'exactly one sub-goal counts as reached')
  assert.equal(onlyFirst.frontier.index, 2, 'the frontier is the first unreached item in source order')
  assert.ok(onlyFirst.items[2].missed.length > 0, 'an unreached item names the anchors it missed')
}

// 70. A round that leaves sub-goals untouched gets one correction, carrying its
// own derivation, and a second step in the same round does not repeat it.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、C线只做离面异常检测剔点，不算主拟合真值。',
  ].join('\n')
  const messages = [user(brief, 'h1'), answer(driftText, 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2, recovery: 'remind' }, messages, { commands: true })
  const corrections = (decision) => decision.messages.filter((message) => message.source?.kind === 'drift-guard' && /自动纠偏/.test(message.content[0].text))
  const first = await step()
  assert.equal(corrections(first).length, 1, 'one correction is injected')
  const body = corrections(first)[0].content[0].text
  assert.match(body, /没做到/, 'the correction names what the round did not reach')
  assert.match(body, /判定依据/, 'the correction states how it was measured')
  assert.match(body, /覆盖度/, 'the correction spells out the ratio')
  assert.match(body, /下一轮先做/, 'the correction names the next thing to do')
  // The panel names what it shows: a correction line must not read as the raw
  // action key, and it must carry how far the round got.
  const acted = JSON.parse((await runCommand('drift-guard-status')).text).log
  assert.equal(acted[acted.length - 1].finalAction, 'correct', 'the process line names the correction it reports')
  assert.equal(acted[acted.length - 1].subgoals, '0/3', 'the process line says how many sub-goals the round reached')
  // The carry mark is the panel's only way to tell a correction written at a
  // round's end from one written and read inside the same round: the second
  // one's clock is also its delivery time, and it must not claim a delay.
  const inStep = JSON.parse((await runCommand('drift-guard-status')).text).corrections.at(-1)
  assert.equal(inStep.carried, undefined, 'a correction sent inside its own round claims no carry')
  const second = await step()
  assert.equal(corrections(second).length, 0, 'the same round is not corrected twice')
  // The hook runs before every model call, so a line per call would bury the
  // corrections in the ring buffer the panel reads. One line per round.
  const sameRound = JSON.parse((await runCommand('drift-guard-status')).text).log
  assert.equal(sameRound.length, acted.length, 'a later step in the same round adds no line')
  const sameRoundStats = JSON.parse((await runCommand('drift-guard-status')).text).stats
  assert.equal(sameRoundStats.correctionAnswered, 0, 'the round that received a correction does not measure it')
  // A round that reached everything gets no correction, but still leaves a line:
  // otherwise the process view would only ever show the rounds that acted.
  messages.push(user(brief, 'h2'), answer(brief, 'a2'))
  const calm = await step()
  assert.equal(corrections(calm).length, 0, 'a round that reached every sub-goal is not corrected')
  const calmLog = JSON.parse((await runCommand('drift-guard-status')).text).log
  assert.equal(calmLog[calmLog.length - 1].finalAction, 'assess', 'a judged round that needed nothing still leaves a line')
  assert.equal(calmLog[calmLog.length - 1].subgoals, '3/3', 'that line carries the sub-goal count too')
  await step()
  assert.equal(JSON.parse((await runCommand('drift-guard-status')).text).log.length, calmLog.length, 'the calm round is logged once, not once per call')
  // A new round earns its own correction, and the history keeps both, so the
  // panel can show the process rather than only the last step.
  messages.push(user(brief, 'h3'), answer(driftText, 'a3'))
  const third = await step()
  assert.equal(corrections(third).length, 1, 'a new round is corrected again')
  const history = JSON.parse((await runCommand('drift-guard-status')).text).corrections
  assert.equal(history.length, 2, 'every correction this session stays readable')
  assert.ok(history[1].at >= history[0].at, 'the newest correction is last')
  assert.equal(history[1].total, 3, 'each entry keeps the counts it reported')
  // A round that already took its correction through a step must not queue a
  // second copy at its own end: the model has read that text in this round.
  const endedTwice = harness({ anchorMinLength: 2, recovery: 'remind' }, [user(brief, 'h1'), answer(driftText, 'a1')], { commands: true })
  await endedTwice.step()
  endedTwice.turnEnd(4)
  const twice = JSON.parse((await endedTwice.runCommand('drift-guard-status')).text)
  assert.equal(twice.corrections.length, 1, 'one round sends one correction')
  assert.equal(twice.pending, null, 'a round that was already corrected queues nothing at its end')
  const capped = harness({ anchorMinLength: 2, recovery: 'remind', subgoalMaxCount: 2 }, [user(brief, 'h1'), answer(driftText, 'a1')])
  const cappedBody = corrections(await capped.step())[0].content[0].text
  assert.match(cappedBody, /其余 1 段未纳入检查/, 'the correction says how much the count limit dropped')
  // The dropped tail is counted on the brief, not on the measurable remainder: a
  // kept block with no usable anchors is still kept, so folding it into the
  // dropped tail makes the piece count disagree with the item count beside it.
  const cutBrief = [
    '1、不许。',
    '2、禁止。',
    ...Array.from({ length: 18 }, (_, i) => `${i + 3}、把图层 ${i + 3} 核对一遍并输出清单。`),
  ].join('\n')
  const cutReport = decomposeGoalReportForTests(cutBrief, readConfigForTests({ anchorMinLength: 2 }))
  assert.equal(cutReport.omitted, 4, 'the limit drops the tail of this brief')
  const cutBody = corrections(await harness({ anchorMinLength: 2, recovery: 'remind' }, [user(cutBrief, 'h1'), answer(driftText, 'a1')]).step())[0].content[0].text
  const cutKept = cutReport.items.length
  assert.match(
    cutBody,
    new RegExp(`任务书切出 ${cutKept + cutReport.omitted} 段，上限 16 段，所以只评估前 ${cutKept} 段，其余 ${cutReport.omitted} 段未纳入检查`),
    'the piece count is the brief, and the kept count is every block that was measured or found unmeasurable',
  )
  // A brief long enough to fill the length limit must lose item lines, never the
  // derivation: the audit trail is the part the model is asked to accept.
  const longBrief = Array.from({ length: 16 }, (_, i) => `${i + 1}、核对第 ${i + 1} 段前视视频连续帧的时间戳与相机坐标是否一致，并按里程桩号归档到对应的纵断面与横断面文件里备查。`).join('\n')
  const longBody = corrections(await harness({ anchorMinLength: 2, recovery: 'remind' }, [user(longBrief, 'h1'), answer(driftText, 'a1')]).step())[0].content[0].text
  // The marker has to count sub-goals: a reader reconciles it with the item list,
  // and counting printed lines makes one dropped item read as two.
  const listedItems = longBody.split('\n').filter((line) => /^\d+\. /.test(line)).length
  const droppedMarker = /另有 (\d+) 条小目标未列出/.exec(longBody)
  assert.ok(droppedMarker, 'the length limit says how many sub-goals it dropped')
  assert.equal(Number(droppedMarker[1]), 16 - listedItems, 'and it counts sub-goals, not the lines they printed on')
  // anchors under it did not fit. Counting lines would report it twice.
  const snugBrief = [
    '1、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '2、C线只做离面异常检测剔点。',
    '3、把报告写成 markdown 并附上参数表。',
    '4、导出 atlas 面板并核对编号。',
    '5、把里程桩号编码整理成表。',
    '6、写一段结论并说明误差来源。',
  ].join('\n')
  const snug = harness({ anchorMinLength: 2, recovery: 'remind', maxCorrectionChars: 685 }, [user(snugBrief, 'h1'), answer(driftText, 'a1')])
  const snugBody = corrections(await snug.step())[0].content[0].text
  const snugTitles = snugBody.split('\n').filter((line) => /^\d+\. /.test(line)).length
  const snugMarker = /另有 (\d+) 条小目标未列出/.exec(snugBody)
  assert.ok(snugMarker, 'a snug limit still says what it dropped')
  assert.equal(Number(snugMarker[1]), 6 - snugTitles, 'and a sub-goal cut in half counts once')
  assert.match(longBody, /判定依据/, 'the derivation survives the length limit')
  assert.match(longBody, /这是一条自动纠偏，不是人类的新指令/, 'the footer survives the length limit')
  assert.ok(longBody.length <= 1600, 'the correction stays inside its own length limit')
  // When the cut lands between an item's line and the anchors under it, the item
  // itself was still listed: counting its dropped anchor line would report one
  // sub-goal twice.
  const midItems = [
    '1、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '2、C线只做离面异常检测剔点。',
    '3、把报告写成 markdown 并附上参数表。',
    '4、导出 atlas 面板并核对编号。',
    '5、把里程桩号编码整理成表。',
    '6、写一段结论并说明误差来源。',
  ].join('\n')
  // The budget is found rather than fixed: what this checks is the accounting of
  // a cut that lands between an item and its anchors, not one magic length, and
  // another line added to the head would otherwise move the cut off that spot.
  let midConfig = null
  let midText = ''
  for (let budget = 680; budget <= 800; budget += 20) {
    const probeConfig = readConfigForTests({ anchorMinLength: 2, maxCorrectionChars: budget })
    const probeText = correctionTextForTests(
      assessSubgoalsForTests(decomposeGoalForTests(midItems, probeConfig), driftText, probeConfig.subgoalMinCoverage),
      probeConfig,
      1,
      0,
      0,
    )
    const titles = probeText.split('\n').filter((line) => /^\d+\. /.test(line)).length
    const anchors = probeText.split('\n').filter((line) => line.includes('缺：')).length
    if (titles >= 2 && titles <= 4 && anchors === titles - 1 && /另有 1 条小目标的锚点未列出/.test(probeText)) {
      midConfig = probeConfig
      midText = probeText
      break
    }
  }
  assert.ok(midConfig !== null, 'a limit can cut between an item line and its anchors')
  const midTitles = midText.split('\n').filter((line) => /^\d+\. /.test(line)).length
  const midAnchors = midText.split('\n').filter((line) => line.includes('缺：')).length
  const midMarker = /另有 (\d+) 条小目标未列出/.exec(midText)
  assert.equal(midAnchors, midTitles - 1, 'the fixture drops one anchor line under a listed item')
  assert.equal(Number(midMarker?.[1]), 6 - midTitles, 'a listed item whose anchors were cut still counts as listed')
  assert.match(midText, /另有 1 条小目标的锚点未列出/, 'and the anchors it lost are named as anchors, not as an unlisted item')
  // A `/goal` run that stops leaves its last round unjudged under deferred
  // timing: no step follows it. The round-end pass scores that round where it
  // ends, and a step that reads the same state does not log it twice.
  const endedMessages = [user('把这条数据线跑完并交付。', 'h1'), answer(driftText, 'a1')]
  const ended = harness({ anchorMinLength: 2, recovery: 'remind' }, endedMessages, { commands: true })
  // A running `/goal` keeps its constraint in the panel, so the round that ends
  // is measured against the task rather than against its own instruction.
  await ended.runCommand('drift-guard-goal', brief)
  const beforeEnd = JSON.parse((await ended.runCommand('drift-guard-status')).text)
  assert.equal(beforeEnd.stats.totalCheck, 0, 'a round that never stepped has no score yet')
  ended.turnEnd(7)
  const afterEnd = JSON.parse((await ended.runCommand('drift-guard-status')).text)
  assert.equal(afterEnd.stats.totalCheck, 1, 'the ended round is scored without a following step')
  assert.equal(afterEnd.subgoals.reached, 0, 'the round-end pass measured the round it ended')
  assert.equal(afterEnd.subgoals.total, 3, 'and keeps the items a correction would name')
  assert.equal(afterEnd.subgoals.preview, undefined, 'round-end scoring replaces the preview')
  const endLog = afterEnd.log[afterEnd.log.length - 1]
  assert.equal(endLog.finalAction, 'queued', 'a drifting round that ends queues its correction')
  assert.equal(endLog.timing, 'turn-end', 'the line says where the state was scored')
  assert.equal(endLog.subgoals, '0/3', 'the line carries what that pass measured')
  assert.equal(afterEnd.pending.total, 3, 'the queued correction is readable before it is sent')
  // The history row prints "0/3 要求" for the same round; the queued row sits
  // above it in the same panel, so it has to say which count it prints too.
  assert.equal(afterEnd.pending.kind, 'requirements', 'the queued ratio names what it counted')
  // The correction body opens with its round, and the queued line sits above the
  // history row of the same round: the number has to travel or the two read as
  // separate events that merely happened close together.
  assert.equal(typeof afterEnd.pending.roundNumber, 'number', 'the queued correction names its round')
  assert.equal(afterEnd.pending.roundNumber, afterEnd.subgoals.round, 'the round its own ratio was measured in')
  // The panel can only show the process if the queued text travels with it: a
  // record that says "something is queued" hides the reasoning.
  assert.equal(typeof afterEnd.pending.text, 'string', 'the queued correction carries its text')
  assert.equal(afterEnd.pending.text.includes('偏离守卫 · 自动纠偏'), true, 'and it is the text the model will read')
  assert.equal(afterEnd.pending.text.includes(afterEnd.subgoals.frontier), true, 'naming the item it asks for')
  // The queue is delivered by the first request of the next round: it is the
  // first request the model can still read the correction in.
  endedMessages.push(user('第二轮开始，继续按约束推进。', 'h2'))
  const queuedStep = await ended.step()
  assert.equal(corrections(queuedStep).length, 1, 'the queued correction reaches the next round')
  const afterStep = JSON.parse((await ended.runCommand('drift-guard-status')).text)
  assert.equal(afterStep.pending, null, 'the queue is drained once sent')
  assert.equal(afterStep.corrections[afterStep.corrections.length - 1].carried, true, 'the history marks where it came from')
  // The body opens with the round and the sent record keeps the same number, so
  // the queued line, the record and the text cannot name three different rounds.
  assert.equal(afterStep.corrections[afterStep.corrections.length - 1].roundNumber, afterEnd.pending.roundNumber,
    'the sent record keeps the round the queued one named')
  assert.equal(
    afterStep.corrections[afterStep.corrections.length - 1].book,
    brief,
    'a correction carried from a turn end still knows its brief',
  )
  assert.equal(
    afterStep.corrections[afterStep.corrections.length - 1].text,
    afterEnd.pending.text,
    'what the panel showed queued is exactly what the round received',
  )
  assert.equal(afterStep.log.filter((row) => row.timing === 'turn-end').length, 1, 'the ended state is logged once')
  // A correction is measured against the round that follows it, so the panel can
  // show whether it did anything rather than only that it was sent.
  assert.equal(afterStep.stats.correctionAnswered, 0, 'the round that carried the correction is not evidence yet')
  endedMessages.push(user('第三轮按约束继续推进。', 'h3'), answer(brief, 'a3'))
  await ended.step()
  const afterSettle = JSON.parse((await ended.runCommand('drift-guard-status')).text)
  const settled = afterSettle.corrections[afterSettle.corrections.length - 1]
  assert.equal(settled?.outcome?.total, 3, 'the next round is what measures the correction')
  assert.equal(settled?.outcome?.delta, 3, 'the correction is credited with the recovery that followed it')
  assert.equal(afterSettle.stats.correctionAnswered, 1, 'one correction answered by one later round')
  assert.equal(afterSettle.stats.correctionRecovered, 1, 'a correction whose round recovered is counted')
}

// 70b. A correction that changed nothing twice has to stop repeating itself:
// the next one narrows to the single sub-goal that is still unfinished.
{
  const escalateBrief = [
    '不许用追车相机拍摄。',
    'A线按论文式三维公路曲面方程建立超定方程组求解。',
    'C线只做离面异常检测剔点。',
  ].join('\n')
  const messages = [user('把这条数据线跑完并交付。', 'h1'), answer(driftText, 'a1')]
  const escalating = harness({ anchorMinLength: 2, recovery: 'remind' }, messages, { commands: true })
  await escalating.runCommand('drift-guard-goal', escalateBrief)
  const statusAfter = async () => JSON.parse((await escalating.runCommand('drift-guard-status')).text)
  const narrowed = /前 2 条纠偏之后结果没有变化/
  await escalating.step()
  const firstRound = await statusAfter()
  assert.equal(firstRound.corrections.length, 1, 'the first drifting round sends one correction')
  assert.equal(narrowed.test(firstRound.corrections[0].text), false, 'a first correction still lays out the whole list')
  messages.push(user('第二轮继续推进。', 'h2'), answer(driftText, 'a2'))
  await escalating.step()
  const secondRound = await statusAfter()
  assert.equal(secondRound.corrections.length, 2, 'a second drifting round is corrected again')
  // The panel holds a lifetime count of corrections that went flat, and the
  // narrowing decision reads a run of them that resets. Without the run the
  // panel cannot say how close the next correction is to naming one item.
  assert.equal(secondRound.correctionMisses, 1, 'one correction has gone flat since the last one moved something')
  assert.equal(secondRound.config.correctEscalateAfter, 2, 'and the limit it is measured against travels with it')
  assert.equal(narrowed.test(secondRound.corrections[1].text), false, 'one ineffective correction is not yet a pattern')
  messages.push(user('第三轮继续推进。', 'h3'), answer(driftText, 'a3'))
  await escalating.step()
  const thirdRound = await statusAfter()
  assert.equal(thirdRound.corrections.length, 3, 'a third drifting round is corrected again')
  assert.equal(thirdRound.correctionMisses, 2, 'a second flat settlement reaches the limit the next correction narrows at')
  assert.equal(narrowed.test(thirdRound.corrections[2].text), true, 'two flat outcomes narrow the next correction')
  // The panel states sent, settled and moved separately, so a settlement that
  // changed nothing has to be counted as settled and not as progress.
  assert.equal(thirdRound.stats.correctionAnswered, 2, 'a flat settlement still counts as answered')
  assert.equal(thirdRound.stats.correctionRecovered, 0, 'a flat settlement is not progress')
  assert.ok(thirdRound.corrections[2].text.includes('不许用追车相机'), 'the narrowed correction names the first unfinished sub-goal')
  // A round that recovers clears the count, so the next drift starts wide again.
  messages.push(user('第四轮继续推进。', 'h4'), answer(escalateBrief, 'a4'))
  await escalating.step()
  const recovered = await statusAfter()
  assert.equal(recovered.stats.correctionRecovered >= 1, true, 'a recovering round is credited')
  assert.equal(recovered.correctionMisses, 0, 'and it resets the run, so the next correction starts wide again')
  messages.push(user('第五轮继续推进。', 'h5'), answer(driftText, 'a5'))
  await escalating.step()
  const afterRecovery = await statusAfter()
  const lastBody = afterRecovery.corrections[afterRecovery.corrections.length - 1].text
  assert.equal(narrowed.test(lastBody), false, 'a recovery resets the escalation')
}

// 70c. A new task book starts clean: it does not inherit the previous book's
// escalation count, and a correction earned under the previous book is not
// measured against the new one.
{
  const staleBrief = [
    '不许用追车相机拍摄。',
    'A线按论文式三维公路曲面方程建立超定方程组求解。',
    'C线只做离面异常检测剔点。',
  ].join('\n')
  const freshBrief = ['1、把交付文档的第二、三节补齐。', '2、复核表号与图注是否一致。'].join('\n')
  const messages = [user('把这条数据线跑完并交付。', 'g1'), answer(driftText, 'g2')]
  const switching = harness({ anchorMinLength: 2, recovery: 'remind' }, messages, { commands: true })
  await switching.runCommand('drift-guard-goal', staleBrief)
  const statusOf = async () => JSON.parse((await switching.runCommand('drift-guard-status')).text)
  const narrowed = /前 2 条纠偏之后结果没有变化/
  await switching.step()
  messages.push(user('第二轮继续推进。', 'g3'), answer(driftText, 'g4'))
  await switching.step()
  messages.push(user('第三轮继续推进。', 'g5'), answer(driftText, 'g6'))
  await switching.step()
  const stale = await statusOf()
  assert.equal(stale.corrections.length, 3, 'three flat rounds send three corrections')
  assert.equal(narrowed.test(stale.corrections[2].text), true, 'the third correction is narrowed under the old book')
  await switching.runCommand('drift-guard-goal', freshBrief)
  messages.push(user('新任务开始。', 'g7'), answer(driftText, 'g8'))
  await switching.step()
  const fresh = await statusOf()
  const freshBody = fresh.corrections[fresh.corrections.length - 1].text
  assert.equal(narrowed.test(freshBody), false, 'a new task book does not inherit the old escalation')
  assert.equal(
    fresh.corrections[2].outcome ?? null,
    null,
    'a correction earned under the previous goal is not measured against the new one',
  )
  // The list outlives the book on purpose, so each entry says which book it was
  // written for; otherwise old advice reads as a comment on the current brief.
  const last = fresh.corrections[fresh.corrections.length - 1]
  assert.equal(last.book, freshBrief, 'a correction carries the brief it was written for')
  assert.equal(fresh.corrections[0].book, staleBrief, 'the earlier ones still carry the old brief')
  assert.equal(
    fresh.corrections.slice(0, 3).every((entry) => entry.book === staleBrief),
    true,
    'every correction from the old book keeps its own brief',
  )
}

// 70d. Each sub-goal carries how many scored rounds in a row missed it, and the
// correction names the one missed longest rather than the earliest in the brief.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const firstOnly = '前视视频连续帧输入与时间戳对齐已经核对完毕，时间戳没有缺口。'
  const messages = [user(brief, 'q1'), answer(firstOnly, 'q2')]
  const streaks = harness({ anchorMinLength: 2 }, messages, { commands: true })
  // Pinned, so the next human message does not become the goal: the streak is
  // about one task book, and the shortest human text would otherwise replace it.
  await streaks.runCommand('drift-guard-goal', brief)
  const statusOf = async () => JSON.parse((await streaks.runCommand('drift-guard-status')).text)
  await streaks.step()
  const firstRound = await statusOf()
  assert.equal(firstRound.subgoals.items[0].missStreak, 0, 'a reached item starts the streak at zero')
  assert.equal(firstRound.subgoals.items[1].missStreak, 1, 'a missed item counts the round that missed it')
  messages.push(user('第二轮继续推进。', 'q3'), answer(driftText, 'q4'))
  await streaks.step()
  messages.push(user('第三轮继续推进。', 'q5'), answer(driftText, 'q6'))
  await streaks.step()
  const stuck = await statusOf()
  assert.equal(stuck.subgoals.items[1].missStreak, 3, 'the streak counts scored rounds, not steps')
  // Finished in the first round, so the two drifting rounds do not count as
  // misses: the session did that work and owes nothing there.
  assert.equal(stuck.subgoals.items[0].missStreak, 0, 'an item finished earlier does not accumulate misses')
  assert.equal(stuck.subgoals.done, 1, 'the finished item still counts toward the brief')
  assert.equal(
    stuck.correction.text.includes('累计做完 1/2'),
    true,
    'the correction reports the goal total next to this round',
  )
  // Filed under its own heading: the same item under "not reached" would read as
  // an order to do work the session already did.
  const repeatedAt = stuck.correction.text.indexOf('之前已经做过：')
  const missedAt = stuck.correction.text.indexOf('没做到：')
  assert.equal(repeatedAt > 0 && missedAt > repeatedAt, true, 'the finished item gets its own heading')
  const repeatedPart = stuck.correction.text.slice(repeatedAt, missedAt)
  assert.equal(repeatedPart.includes('前视视频连续帧'), true, 'the finished item is listed there')
  // This round measured nothing for it, so a ratio there would read as a failure
  // of work the session already finished.
  assert.equal(
    /锚点\s*\d+\/\d+/.test(repeatedPart),
    false,
    'and it carries no ratio for the round that skipped it',
  )
  assert.equal(
    stuck.correction.text.slice(missedAt).includes('前视视频连续帧'),
    false,
    'and it is not filed as unfinished work',
  )
  // Anchors overlap by construction, so the list names the longest form of each
  // miss: three nested fragments would repeat one fact three times.
  const missingLine = /缺：([^\n]+)/.exec(stuck.correction.text)
  assert.equal(missingLine !== null, true, 'the unreached item lists the anchors it missed')
  const missingTerms = missingLine[1].split('、')
  assert.equal(
    missingTerms.some((one) => missingTerms.some((other) => one !== other && other.includes(one))),
    false,
    'the missing list leaves out anchors a longer miss already covers',
  )
  assert.equal(
    stuck.subgoals.items[1].text.includes('超定方程组'),
    true,
    'the second item is the one the session keeps missing',
  )
  assert.equal(
    stuck.subgoals.frontier,
    stuck.subgoals.items[1].text,
    'the item named first is the one missed longest, not the earliest in the brief',
  )
  assert.equal(stuck.correction.text.includes(stuck.subgoals.frontier), true, 'the correction names that item')
  messages.push(user('第四轮继续推进。', 'q7'), answer(brief, 'q8'))
  await streaks.step()
  const recovered = await statusOf()
  assert.equal(recovered.subgoals.items[1].missStreak, 0, 'reaching the item clears its streak')
}

// 70e. The correction says what the previous one changed: the model cannot see
// whether its last attempt moved anything, and a nudge that never reports a
// result reads the same as one that worked.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const messages = [user(brief, 'e1'), answer(driftText, 'e2')]
  const run = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await run.runCommand('drift-guard-goal', brief)
  await run.step()
  const statusOf = async () => JSON.parse((await run.runCommand('drift-guard-status')).text)
  const first = await statusOf()
  assert.equal(first.corrections.length, 1, 'the first round leaves one correction')
  assert.equal(first.corrections[0].outcome, undefined, 'a correction no round followed has no outcome')
  assert.equal(
    first.correction.text.includes('上一条纠偏之后'),
    false,
    'the first correction has nothing to compare with',
  )
  messages.push(user('第二轮继续推进。', 'e3'), answer(driftText, 'e4'))
  await run.step()
  const second = await statusOf()
  assert.equal(second.corrections[0].outcome.delta, 0, 'the first correction is measured by the round after it')
  assert.equal(
    second.correction.text.includes('上一条纠偏之后这一轮做到 0/2，与那一次一样。'),
    true,
    'the next correction reports what the last one changed',
  )
  assert.equal(
    second.correction.named,
    '前视视频连续帧输入与时间戳对齐',
    'the correction records the item it asked for',
  )
  assert.equal(
    second.corrections[0].outcome.named.reached,
    false,
    'a settlement of a round that skipped the item says it did not move',
  )
  assert.equal(
    second.correction.text.includes('它点名的是「前视视频连续帧输入与时间戳对齐」：这一轮仍然没做到。'),
    true,
    'and the next one reports whether that item moved',
  )
  messages.push(user('第三轮继续推进。', 'e5'), answer(driftText, 'e6'))
  await run.step()
  const third = await statusOf()
  assert.equal(
    third.correction.text.includes('前 2 条纠偏之后结果没有变化'),
    true,
    'two flat corrections narrow the ask',
  )
  assert.equal(
    third.correction.text.includes('上一条纠偏之后'),
    false,
    'and the narrowed ask replaces the per-correction line',
  )
  // A round that finally does the item it was asked for says so, which is the
  // one case where the aggregate total and the instruction agree.
  messages.push(user('第四轮先做第一条。', 'e7'), answer('前视视频连续帧输入与时间戳对齐已经逐帧核对完毕，时间戳没有缺口。', 'e8'))
  await run.step()
  const fourth = await statusOf()
  assert.equal(fourth.corrections[2].outcome.named.reached, true, 'the settlement follows the item it named')
  assert.equal(fourth.corrections.length, 3, 'a round that made progress adds no correction')
  assert.equal(fourth.correctionTotal, 3, 'the count matches what the session sent')
  assert.equal(
    fourth.corrections[2].outcome.named.reached,
    true,
    'the settlement follows the item it named, not just the total',
  )
  // The wording for the reached case cannot come out of this session: a round
  // that reaches an item is not drifting, so it earns no correction. Built
  // directly instead.
  const named = (reached) => correctionTextForTests(
    { items: [], total: 0, forbids: 0, reached: 0, unmeasurable: 0, frontier: null },
    { locale: 'zh', correctEscalateAfter: 2, maxCorrectionChars: 4000 },
    1,
    0,
    0,
    { reached: 1, total: 2, delta: 1, named: { text: '前视视频连续帧输入与时间戳对齐', reached } },
  )
  assert.equal(
    named(true).includes('它点名的是「前视视频连续帧输入与时间戳对齐」：这一轮做到了。'),
    true,
    'and the correction says the asked-for item was reached',
  )
  assert.equal(
    named(false).includes('它点名的是「前视视频连续帧输入与时间戳对齐」：这一轮仍然没做到。'),
    true,
    'while an item that did not move says so',
  )
}


// 70f. The correction history is capped, and the count survives the cap: a
// truncated list that does not say how many were sent reads as the whole story.
{
  const brief = '1、前视视频连续帧输入与时间戳对齐。\n2、A线按论文式三维公路曲面方程建立超定方程组求解。'
  const messages = [user(brief, 'f1'), answer(driftText, 'f2')]
  const run = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await run.runCommand('drift-guard-goal', brief)
  await run.step()
  for (let round = 2; round <= 9; round += 1) {
    messages.push(user(`第 ${round} 轮继续推进。`, `f${round}a`), answer(driftText, `f${round}b`))
    await run.step()
  }
  const status = JSON.parse((await run.runCommand('drift-guard-status')).text)
  assert.equal(status.correctionTotal, 9, 'every correction the session sent is counted')
  assert.equal(status.corrections.length, 8, 'while the history keeps the last eight')
  assert.equal(
    status.corrections[status.corrections.length - 1].at >= status.corrections[0].at,
    true,
    'and the kept entries are the newest ones',
  )
}

// 70g. The decision ring keeps the last forty rows; the count keeps the run, so
// the process view can say how much of it the list shows.
{
  const brief = '1、前视视频连续帧输入与时间戳对齐。'
  const messages = [user(brief, 'g1'), answer(driftText, 'g2')]
  const run = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await run.runCommand('drift-guard-goal', brief)
  await run.step()
  const statusOf = async () => JSON.parse((await run.runCommand('drift-guard-status')).text)
  const short = await statusOf()
  assert.equal(short.logTotal, short.log.length, 'before the ring fills, the count matches the rows')
  for (let round = 2; round <= 45; round += 1) {
    messages.push(user(`第 ${round} 轮继续推进。`, `g${round}a`), answer(driftText, `g${round}b`))
    await run.step()
  }
  const long = await statusOf()
  assert.equal(long.log.length, 40, 'the ring keeps forty rows')
  assert.equal(long.logTotal >= 45, true, 'while the count keeps every decision the session wrote')
}

// 71. Status exposes the per-sub-goal result and the last correction, so the
// panel can show the same items the correction was built from.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、C线只做离面异常检测剔点，不算主拟合真值。',
  ].join('\n')
  const { step, runCommand } = harness({ anchorMinLength: 2 }, [user(brief, 'h1'), answer(driftText, 'a1')], { commands: true })
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.items.length, 3, 'status lists every sub-goal')
  const item = status.subgoals.items[1]
  assert.equal(typeof item.coverage, 'number', 'each sub-goal reports its ratio')
  assert.ok(Array.isArray(item.hits) && Array.isArray(item.missed), 'each sub-goal reports hits and misses')
  assert.equal(typeof item.reached, 'boolean', 'each sub-goal reports whether it was reached')
  assert.equal(status.subgoals.total, 3, 'status reports the total')
  assert.equal(status.correction.total, 3, 'status keeps the correction it sent')
  assert.match(status.correction.text, /自动纠偏/, 'the correction text is retained for the panel')
  const replacement = ['1、整理交付文档的第二节。', '2、复核表号与图注是否一致。'].join('\n')
  await runCommand('drift-guard-goal', replacement)
  const previewed = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(previewed.subgoals.goal, replacement, 'a new goal replaces the reported one')
  assert.equal(previewed.subgoals.items.length, 2, 'the new goal is split at once, before any round is scored')
  assert.equal(previewed.subgoals.preview, true, 'the list is marked as not yet measured')
  assert.equal(previewed.subgoals.items[0].coverage, null, 'no ratio is invented before the first answer')
  assert.equal(previewed.subgoals.cleared, null, 'no prohibition is reported as kept before anything is read')
  assert.equal(previewed.subgoals.items[0].reached, false, 'nothing counts as reached before it is measured')
  // Nothing has been read, so nothing is known to be missing. The count still
  // says how many anchors the first answer will be tested against; listing them
  // as missing reported a miss the session never made.
  assert.deepEqual(previewed.subgoals.items[0].missed, [], 'no anchor is called missing before it was tested')
  assert.ok(previewed.subgoals.items[0].anchors > 0, 'the count of anchors it will test is kept')
  // A long round of tool calls pushes its early answers out of the word window.
  // The round is still what gets scored, so work done at its start stays counted.
  const busyRound = [
    user(['1、前视视频连续帧输入与时间戳对齐。', '2、A线按论文式三维公路曲面方程建立超定方程组求解。'].join('\n'), 'h2'),
    answer('前视视频连续帧输入与时间戳对齐，逐帧时间戳已经全部核对完毕。', 'a2'),
    ...Array.from({ length: 12 }, (_, index) => ({
      role: 'assistant',
      source: { kind: 'model' },
      content: [{ type: 'tool-call', toolCallId: `call-${index}`, toolName: 'probe', input: '{}' }],
      id: `tool-${index}`,
    })),
  ]
  const busy = harness({ anchorMinLength: 2 }, busyRound, { commands: true })
  await busy.step()
  const busyStatus = JSON.parse((await busy.runCommand('drift-guard-status')).text)
  assert.equal(busyStatus.subgoals.items[0].reached, true, 'an answer from the start of a long round still counts')
  assert.equal(busyStatus.subgoals.items[1].reached, false, 'the item the round never touched stays unreached')
}

// 72. Correcting is configurable: with it off the sub-goals are still measured
// and reported, only the injection stops.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const { step, runCommand } = harness({ anchorMinLength: 2, correct: false }, [user(brief, 'h1'), answer(driftText, 'a1')], { commands: true })
  const decision = await step()
  assert.equal(decision.messages.filter((message) => /自动纠偏/.test(message.content[0].text)).length, 0, 'no correction is injected')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.items.length, 2, 'the sub-goals are still measured')
  assert.equal(status.correction, null, 'no correction is recorded')
}


// 73. A running `/goal` is not the constraint: its objective is that round's
// instruction, so reusing it as the ruler would measure the instruction against
// itself. Only a human-entered constraint produces sub-goals.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、C线只做离面异常检测剔点，不算主拟合真值。',
  ].join('\n')
  const { step, runCommand } = harness({ anchorMinLength: 2 }, [answer(driftText, 'a1')], {
    commands: true,
    goal: { id: 'goal-1', phase: 'active', objective: brief },
  })
  const decision = await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.goal, null, 'a running /goal is not the constraint')
  assert.equal(status.subgoals.items.length, 0, 'no constraint means no sub-goals')
  assert.equal(decision.messages.length, 0, 'no correction without a constraint')
}

// 74. A borderline sub-goal is decided by one grouped semantic call, and its
// verdict reaches both the correction and the status document.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const partial = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  const { step, calls, runCommand } = harness(
    { anchorMinLength: 2 },
    [user(brief, 'h1'), answer(partial, 'a1')],
    { commands: true, stream: 'g1 done — 前视视频已经导入并核对了时间戳' },
  )
  const decision = await step()
  assert.equal(calls.length, 1, 'one grouped call covers every borderline sub-goal')
  assert.match(calls[0].messages[0].content[0].text, /g1/, 'the borderline id is named in the prompt')
  assert.doesNotMatch(calls[0].messages[0].content[0].text, /- g2:/, 'a clearly undone sub-goal is not sent')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.items[0].reached, true, 'the judge can promote a sub-goal the words missed')
  assert.equal(status.subgoals.items[0].judged.verdict, 'done')
  assert.match(status.subgoals.items[0].judged.reason, /时间戳/)
  assert.equal(status.stats.subgoalJudgeCalled, 1, 'called counts the real request')
  assert.equal(status.stats.subgoalJudgeFlipped, 1, 'flipped counts the state change')
  const text = decision.messages.map((message) => message.content[0].text).join('\n')
  assert.match(text, /语义复核：做到/, 'the correction carries the verdict')
  assert.match(text, /阈值 ±15%/, 'the derivation says why a check ran')
}

// 75. An unusable verdict keeps the word score and is counted as a fallback.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const partial = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  const { step, runCommand } = harness(
    { anchorMinLength: 2 },
    [user(brief, 'h1'), answer(partial, 'a1')],
    { commands: true, stream: 'no idea' },
  )
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.items[0].reached, false, 'the ratio keeps its verdict')
  assert.equal(status.subgoals.items[0].judged, undefined, 'no verdict is invented')
  assert.equal(status.stats.subgoalJudgeFallback, 1)
  assert.equal(status.stats.subgoalJudgeCalled, 1)
}

// 76. Sub-goals far from the threshold never buy a call: a verdict could not
// change what the correction says.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const { step, calls } = harness(
    { anchorMinLength: 2 },
    [user(brief, 'h1'), answer('随便说点什么别的事情吧，今天的天气确实还不错，适合出去走走散散步。', 'a1')],
    { stream: 'g1 done — x' },
  )
  await step()
  assert.equal(calls.length, 0, 'nothing lands near the threshold')
  // The cap keeps one brief from buying an unbounded number of items. What it
  // drops keeps the word score, so the guard has to say how many were left out:
  // an item with no verdict must not read as one the check cleared.
  const nearBoth = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、前视视频的时间戳对齐。',
  ].join('\n')
  const capped = harness(
    { anchorMinLength: 2, subgoalJudgeMax: 1 },
    [user(nearBoth, 'h1'), answer('前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。', 'a1')],
    { commands: true, stream: 'g3 done — 前视视频已经导入' },
  )
  const cappedDecision = await capped.step()
  assert.equal(capped.calls.length, 1, 'one grouped call covers the cap, not both items')
  // The two borderline items here sit 9 and 6 points from the threshold. The cap
  // sends one, and it has to be the closer one: that is where the word score is
  // least decisive, so a second opinion buys the most.
  assert.match(capped.calls[0].messages[0].content[0].text, /g3/, 'the item closest to the threshold is sent')
  assert.doesNotMatch(capped.calls[0].messages[0].content[0].text, /g1/, 'the farther borderline item waits for another round')
  const cappedStatus = JSON.parse((await capped.runCommand('drift-guard-status')).text)
  assert.equal(cappedStatus.subgoals.judgeSkipped, 1, 'the item past the cap is reported as not reviewed')
  assert.equal(cappedStatus.subgoals.items[2].judged?.verdict, 'done', 'and the item the check covered carries its verdict')
  assert.equal(cappedStatus.subgoals.items[0].judged, undefined, 'the uncovered item keeps the word score and no verdict')
  // The panel refreshes when a turn ends, and that pass writes the report it
  // reads. Losing the check here would show a word score the correction already
  // overruled, so the pass reuses the round's verdicts instead.
  capped.turnEnd(1)
  const ended = JSON.parse((await capped.runCommand('drift-guard-status')).text)
  assert.equal(ended.subgoals.judgeSkipped, 1, 'a turn end keeps the count of items the check never covered')
  assert.equal(ended.subgoals.items[2].judged?.verdict, 'done', 'a turn end keeps the verdict the round already bought')
  // The answer that ends a round is read nowhere else: no step follows it, so a
  // pass that only reuses cached verdicts would leave these items word-scored
  // while the report counts them as covered by the cap. The round-end pass buys
  // the check itself, after storing the report so the ended turn does not wait.
  // Two items, so the closer one (g1, nine points from the threshold) is the one
  // the cap sends, and its word score has a miss to take back once cleared.
  const finalBrief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const finalMessages = [user(finalBrief, 'h1')]
  const finalRound = harness(
    { anchorMinLength: 2, subgoalJudgeMax: 1 },
    finalMessages,
    { commands: true, stream: 'g1 done — 前视视频已经导入' },
  )
  // One step before the answer exists, as a real round has: the turn-end pass
  // reads the route from the agent the session was last seen stepping with.
  await finalRound.step()
  finalMessages.push(answer('前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。', 'a1'))
  finalRound.turnEnd(3)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const finalStatus = JSON.parse((await finalRound.runCommand('drift-guard-status')).text)
  assert.equal(finalRound.calls.length, 1, 'the answer that ends a round still gets its borderline check')
  assert.equal(finalStatus.subgoals.items[0].judged?.verdict, 'done', 'and the report carries that verdict')
  assert.match(finalStatus.pending?.text ?? '', /语义复核/, 'and the queued correction says what the check found')
  assert.equal(finalStatus.subgoals.items[0].missStreak, 0, 'a verdict that clears an item takes back the miss it was charged')
  // What the guard reports after a correction is a verdict on this round, and
  // this round's verdicts arrive after the report is written. Settling on the
  // word score would log a stretch of useless corrections that never happened.
  // Neither item of this brief is reached by the word score, so any recovery
  // the tally reports can only come from the check that arrives after the report.
  const settleBrief = ['1、前视视频连续帧输入与时间戳对齐。', '2、A线按论文式三维公路曲面方程建立超定方程组求解。'].join('\n')
  const settleMessages = [user(settleBrief, 'h1'), answer(driftText, 'a1')]
  const settleRound = harness(
    { anchorMinLength: 2, subgoalJudgeMax: 1 },
    settleMessages,
    { commands: true, stream: 'g1 done — 前视视频已经导入' },
  )
  // The brief is pinned, so the next human message starts a round of the same
  // book instead of becoming the goal itself.
  await settleRound.runCommand('drift-guard-goal', settleBrief)
  await settleRound.step()
  settleMessages.push(user('第二轮按约束继续推进。', 'h2'), answer('前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。', 'a2'))
  settleRound.turnEnd(2)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const settledStatus = JSON.parse((await settleRound.runCommand('drift-guard-status')).text)
  assert.equal(settledStatus.stats.correctionAnswered, 1, 'a round with no step still settles the correction it answers')
  assert.equal(settledStatus.subgoals.reached, 1, 'the check cleared the item the word score could not read')
  assert.equal(settledStatus.stats.correctionRecovered, 1, 'and it settles on the verdicts, not on the word score they overrule')
  assert.equal(settledStatus.subgoals.items[0].missStreak, 0, 'the item the check cleared carries no miss into the next round')
  assert.equal(settledStatus.pending?.reached, 1, 'the queued correction reports the same count as its own body')
  assert.equal(settledStatus.subgoals.frontier?.includes('A线按论文式三维公路曲面方程'), true, 'the item named next comes from the streaks the verdicts changed')
  // The process line is written before the check returns, so it has to be
  // corrected with the verdicts: a line saying `0/2` beside a panel saying
  // `1/2` is two counts of the same round.
  const turnLines = (settledStatus.log ?? []).filter((entry) => entry.timing === 'turn-end')
  const lastTurnLine = turnLines[turnLines.length - 1]
  assert.equal(lastTurnLine?.subgoals, '1/2', 'the process line reports the verdicts, not the word score they overruled')
  assert.equal(lastTurnLine?.judgeInvoked, true, 'and it owns the check it asked for')
  assert.equal(lastTurnLine?.judgeResult, 'judged', 'and it says that check came back')
  // A run of a hundred rounds reads as a sequence only if each line says which
  // round it belongs to: timestamps alone leave the reader counting rows.
  assert.equal(lastTurnLine?.round, 2, 'the process line names the round it belongs to')
  assert.match(settledStatus.pending?.text ?? '', /第 2 轮：/, 'and the correction says which round it is written for')
  // The list the panel shows is the state of one round. Without its number a
  // reader cannot tell fresh numbers from ones an earlier round left behind.
  assert.equal(settledStatus.subgoals.round, 2, 'the scored list carries the round it was taken from')
  assert.match(settledStatus.pending?.text ?? '', /下一轮先做：A线按论文式三维公路曲面方程/, 'the item named next comes from the streaks the verdicts changed')
  assert.ok(
    (settledStatus.pending?.text ?? '').includes('下一轮先做：A线'),
    'and the queued correction asks for the item the verdicts left open',
  )
  // A round can end without writing a line: the model only ran tools. Nothing was
  // said, so nothing was missed, and a correction cannot be measured against it.
  const silentMessages = [user(settleBrief, 'h1'), answer(driftText, 'a1')]
  const silentRound = harness({ anchorMinLength: 2 }, silentMessages, { commands: true })
  await silentRound.runCommand('drift-guard-goal', settleBrief)
  await silentRound.step()
  const spokeStatus = JSON.parse((await silentRound.runCommand('drift-guard-status')).text)
  assert.equal(spokeStatus.subgoals.answers, 1, 'the first round wrote an answer')
  silentMessages.push(user('这一轮只跑脚本，不写说明。', 'h2'))
  silentRound.turnEnd(2)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const silentStatus = JSON.parse((await silentRound.runCommand('drift-guard-status')).text)
  assert.equal(silentStatus.subgoals.answers, 0, 'the silent round read no answers')
  assert.deepEqual(
    silentStatus.subgoals.items.map((item) => item.missStreak),
    [1, 1],
    'a round that wrote nothing charges no miss',
  )
  assert.equal(silentStatus.stats.correctionAnswered, 0, 'and it settles no correction against silence')

  // That answer is too close to the brief to be counted as drift, so no
  // correction comes out of this session; the wording is built directly.
  const capConfig = readConfigForTests({ anchorMinLength: 2, subgoalJudgeMax: 1 })
  const capAssessment = assessSubgoalsForTests(
    decomposeGoalForTests(nearBoth, capConfig),
    '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。',
    capConfig.subgoalMinCoverage,
  )
  capAssessment.judgeSkipped = 1
  const capText = correctionTextForTests(capAssessment, capConfig, 1, 0, 1)
  assert.ok(capText.includes('另有 1 条贴着阈值'), 'the correction says what the cap left out')
  assert.ok(capText.includes('仍按词面分判定'), 'and that those items keep the word score')
  // A prohibition the check clears is not broken, whatever words the round
  // contained. Leaving `violated` set shows a red row and a strike under a
  // header that counts the same item as kept — one item, two answers.
  const banBrief = ['1、前视视频连续帧输入与时间戳对齐。', '2、不许使用追车相机拍摄。'].join('\n')
  const chaseText = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，这一轮用了追车相机。'
  const banConfig = { anchorMinLength: 2, subgoalJudgeBand: 0.5, subgoalJudgeMax: 2 }
  const banVerdicts = 'g1 missing — 只说拿到视频，没提时间戳\ng2 done — 这一轮说的是别的相机，没有用追车相机'
  const banMessages = [user(banBrief, 'h1'), answer(chaseText, 'a1')]
  // The first round leaves the prohibition broken, which is what puts a strike
  // on the board; the second round's turn end buys the check that clears it
  // after the strike was already charged.
  let banCalls = 0
  const banStream = () => ((banCalls += 1) === 1 ? 'g1 missing — 只说拿到视频' : banVerdicts)
  const banRound = harness(banConfig, banMessages, { commands: true, stream: banStream })
  await banRound.runCommand('drift-guard-goal', banBrief)
  await banRound.step()
  banMessages.push(user('第二轮按约束继续推进。', 'h2'), answer(chaseText, 'a2'))
  banRound.turnEnd(5)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const banStatus = JSON.parse((await banRound.runCommand('drift-guard-status')).text)
  assert.equal(banStatus.subgoals.forbids, 1, 'the brief holds one prohibition')
  assert.equal(banStatus.subgoals.items[1].judged?.verdict, 'done', 'and the check cleared it')
  assert.equal(banStatus.subgoals.items[1].violated, false, 'a prohibition the check clears stops counting as broken')
  assert.equal(banStatus.subgoals.cleared, 1, 'and the kept count follows the verdict, not the words')
  assert.equal(banStatus.subgoals.items[1].missStreak, 0, 'the strike the word score charged is taken back')
  // The same verdict word means opposite things on the two polarities, so the
  // instruction has to say which item is which before the judge answers.
  const banPrompt = banRound.calls[0].messages[0].content[0].text
  assert.match(banPrompt, /\[prohibition\] 不许使用追车相机拍摄/, 'a judged prohibition is marked as one')
  assert.doesNotMatch(banPrompt, /\[prohibition\] 前视视频/, 'and a requirement is not marked as one')
  assert.match(banPrompt, /done means the answer does not do it/, 'the prompt says which way a prohibition verdict reads')
}

// 77. The same round is judged once: the hook runs before every model call.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const partial = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  const { step, calls, runCommand } = harness(
    { anchorMinLength: 2 },
    [user(brief, 'h1'), answer(partial, 'a1')],
    { commands: true, stream: 'g1 done — 前视视频已经导入' },
  )
  await step()
  await step()
  assert.equal(calls.length, 1, 'the second entry of the round reuses the verdict')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.stats.subgoalJudgeTriggered, 2, 'two entries reached the borderline tier')
  assert.equal(status.stats.subgoalJudgeCalled, 1, 'one request was made')
  // The verdicts are cached against the brief they judged. Positional ids (`g1`
  // onward) mean nothing on their own: a new constraint re-uses the same ids
  // for different work, so a cache keyed by the round alone would hand the new
  // items the old ones' verdicts without ever reading the answer for them.
  const otherBrief = [
    '1、前视视频的时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  await runCommand('drift-guard-goal', otherBrief)
  await step()
  const renewed = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(renewed.subgoals.goal, otherBrief, 'the panel reports the new brief')
  assert.equal(renewed.subgoals.items[0].text, '前视视频的时间戳对齐', 'the new brief has its own items')
  assert.equal(renewed.stats.subgoalJudgeCalled, 2, 'a new brief is judged for itself')
  assert.equal(calls.length, 2, 'the second brief buys its own call')
}

// 78. The check is configurable: off means the ratio alone decides.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const partial = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  const { step, calls, runCommand } = harness(
    { anchorMinLength: 2, subgoalJudge: false },
    [user(brief, 'h1'), answer(partial, 'a1')],
    { commands: true, stream: 'g1 done — 前视视频已经导入' },
  )
  await step()
  assert.equal(calls.length, 0, 'no call is made with subgoalJudge off')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.items[0].reached, false)
  assert.equal(status.stats.subgoalJudgeCalled, 0)
}

// 79. A sub-goal that starts with a forbid word is a prohibition; every other
// sub-goal stays a requirement.
{
  const brief = [
    '不许用追车相机拍摄。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '整理数据时不要再引入临时脚本，输出写到结果目录。',
  ].join('\n')
  const config = readConfigForTests({ anchorMinLength: 2 })
  const items = decomposeGoalForTests(brief, config)
  assert.equal(items.length, 3)
  assert.equal(items[0].polarity, 'forbid', 'a leading forbid word marks a prohibition')
  assert.equal(items[1].polarity, 'require', 'a plain sub-goal stays a requirement')
  assert.equal(items[2].polarity, 'require', 'a forbid word inside the sentence is not leading')
}

// 80. The same words read opposite ways: denied in the sentence is compliance,
// asserted without a negation is a violation.
{
  const config = readConfigForTests({ anchorMinLength: 2 })
  const items = decomposeGoalForTests('不许用追车相机拍摄。', config)
  const clean = assessSubgoalsForTests(items, '本次没有使用追车相机，画面来自主前视，全部帧都保留。', config.subgoalMinCoverage)
  assert.equal(clean.items[0].reached, true, 'a denied mention is compliance')
  assert.equal(clean.items[0].violated, false)
  assert.equal(clean.forbids, 1, 'the assessment reports how many prohibitions it holds')
  const broken = assessSubgoalsForTests(items, '已经用了追车相机拍摄，画面来自车后的机位。', config.subgoalMinCoverage)
  assert.equal(broken.items[0].reached, false, 'an asserted mention breaks the prohibition')
  assert.equal(broken.items[0].violated, true)
  assert.ok(broken.items[0].hits.length > 0, 'the violating anchors are named')
}

// 80b. A prohibition keeps no miss streak, but it does count consecutive breaks:
// a rule broken three rounds running has to show that on its own row, not only
// inside a correction.
{
  const config = readConfigForTests({ anchorMinLength: 2 })
  const brief = '1、前视视频连续帧输入与时间戳对齐。\n2、不许使用追车相机拍摄。'
  const items = decomposeGoalForTests(brief, config)
  const record = {}
  const broken = '这一轮已经用了追车相机拍摄，前视视频的帧还没处理。'
  const kept = '这一轮没有使用追车相机，前视视频的帧已经全部核对。'
  const run = (round, text) => {
    const assessment = assessSubgoalsForTests(items.map((item) => ({ ...item })), text, config.subgoalMinCoverage)
    noteMissesForTests(record, assessment, round)
    return assessment
  }
  assert.equal(run(1, broken).items[1].missStreak, 1, 'a broken prohibition counts the round it was broken in')
  assert.equal(run(2, broken).items[1].missStreak, 2, 'and the next one adds to it')
  assert.equal(run(3, broken).items[1].missStreak, 3, 'so a rule broken again is visible on its own row')
  assert.equal(run(4, kept).items[1].missStreak, 0, 'keeping it resets the count')
}

// 80c. A prohibition keeps no miss streak, but it counts consecutive breaks: a
// rule broken four rounds running has to show that on its own row, and a new
// brief has to start from zero. It extends 80b with the row that outlives a
// reset, which is why it sits under its own number.
{
  const config = readConfigForTests({ anchorMinLength: 2 })
  const items = decomposeGoalForTests('1、前视视频连续帧输入与时间戳对齐。\n2、不许使用追车相机拍摄。', config)
  const record = {}
  const broken = '这一轮已经用了追车相机拍摄，前视视频的帧还没处理。'
  const kept = '这一轮没有使用追车相机，前视视频的帧已经全部核对完毕。'
  const run = (round, text) => {
    const assessment = assessSubgoalsForTests(items.map((item) => ({ ...item })), text, config.subgoalMinCoverage)
    noteMissesForTests(record, assessment, round)
    return assessment
  }
  assert.equal(run(1, broken).items[1].missStreak, 1, 'a broken prohibition counts the round it was broken in')
  assert.equal(run(2, broken).items[1].missStreak, 2, 'and the row can say how many rounds in a row')
  assert.equal(run(3, broken).items[1].missStreak, 3, 'so a repeated break is visible without opening a correction')
  assert.equal(run(4, kept).items[1].missStreak, 0, 'keeping it resets the count')
  assert.equal(run(5, broken).items[1].missStreak, 1, 'and a later break starts again at one')
  assert.equal(record.itemStrikes instanceof Map ? record.itemStrikes.size : 0, 1, 'the record keeps one strike entry per prohibition')
  dropGoalStateForTests(record)
  assert.equal(record.itemStrikes instanceof Map ? record.itemStrikes.size : 0, 0, 'a new brief starts with no strikes')
}

// 81. A violated prohibition reaches the correction under its own label, with
// the polarity rule stated as part of the derivation.
{
  const brief = [
    '不许用追车相机拍摄。',
    'A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const messages = [user('先按任务书开工。', 'h1'), answer('先把当前能确认的部分写出来，内容足够长以便进入统计窗口，再说下一步。', 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await runCommand('drift-guard-goal', brief)
  messages.push(answer('已经用了追车相机拍摄，其余部分稍后再看，先把这一段的结论写下来，然后继续做下一件事。', 'a2'))
  const decision = await step()
  const text = decision.messages.map((message) => message.content[0].text).join('\n')
  assert.match(text, /违反：/, 'a violation is named as one, not as a missing anchor')
  assert.match(text, /禁止性约束/, 'the correction says how many items are prohibitions')
  assert.match(text, /否定词/, 'the polarity rule is part of the derivation')
}

// 82. The status document carries the prohibition counts the correction was
// built from.
{
  const brief = [
    '不许用追车相机拍摄。',
    'A线按论文式三维公路曲面方程建立超定方程组求解。',
  ].join('\n')
  const messages = [user('先按任务书开工。', 'h1'), answer('先把当前能确认的部分写出来，内容足够长以便进入统计窗口，再说下一步。', 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await runCommand('drift-guard-goal', brief)
  messages.push(answer('已经用了追车相机拍摄，其余部分稍后再看，先把这一段的结论写下来，然后继续做下一件事。', 'a2'))
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.forbids, 1, 'the report counts the prohibitions')
  assert.equal(status.subgoals.items[0].polarity, 'forbid')
  assert.equal(status.subgoals.items[0].violated, true)
  assert.equal(status.stats.forbidViolations, 1, 'the tally counts violated items per step')
  const command = (await runCommand('drift-guard-stats')).text
  assert.match(command, /forbidViolations=1/, 'the tallies command names the same count')
  assert.equal(status.subgoals.requires, 1, 'the report counts the requirement apart from the prohibition')
  assert.equal(status.subgoals.requireReached, 0, 'the requirement is not reached just because the prohibition was read')
  // A kept prohibition is not work done: the round that does the requirement
  // reports 1 of 1, not 2 of 2, and the panel shows the two kinds apart.
  messages.push(user('按要求继续。', 'h3'), answer('按论文式三维公路曲面方程建立超定方程组并完成求解，这一轮没有使用追车相机。', 'a3'))
  await step()
  const after = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(after.subgoals.requireReached, 1, 'the requirement is reached when the answer does it')
  assert.equal(after.subgoals.requires, 1, 'and the requirement total does not grow with the prohibition')
  assert.equal(after.subgoals.cleared, 1, 'the unbroken prohibition is counted on its own')
  assert.equal(after.subgoals.forbids, 1, 'the prohibition total stays one')
  assert.equal(after.log[after.log.length - 1].subgoals, '1/1', 'the process line reports requirements, not requirements plus prohibitions')
  // The history summary and the settlement read the same two numbers as the
  // process line: a record that counted the kept prohibition would credit this
  // correction with a recovery that never happened.
  const first = after.corrections[0]
  assert.equal(first.reached, 0, 'the correction is recorded against the requirement it did not get')
  assert.equal(first.total, 1, 'and its total is the requirement total, not the item count')
  assert.equal(first.outcome?.reached, 1, 'the round that answered the requirement settles it')
  assert.equal(first.outcome?.total, 1, 'the settlement divides by the same total')
  assert.equal(first.outcome?.delta, 1, 'the recovery is the requirement it gained')
  // The correction named one item, and the panel's row repeats that name: the
  // round total can move while the asked-for item stays open, so the name and
  // its verdict are the only evidence that the instruction itself worked.
  assert.equal(typeof first.outcome?.named?.text, 'string', 'the settlement carries the item the correction named')
  assert.equal(first.outcome?.named?.reached, true, 'and whether that item landed')
  // A broken prohibition is not a half-finished task, so the narrowed ask says
  // to stop violating it instead of to finish it.
  const banConfig = readConfigForTests({ anchorMinLength: 2, correctEscalateAfter: 2 })
  const banItems = decomposeGoalForTests('不许使用追车相机拍摄。', banConfig)
  const banAssessment = assessSubgoalsForTests(banItems, '这一轮用了追车相机拍摄。', banConfig.subgoalMinCoverage)
  const banText = correctionTextForTests(banAssessment, banConfig, 1, 0, 2)
  assert.ok(banText.includes('只守一件事：不再违反'), 'a broken prohibition is asked to stop, not to be finished')
  assert.ok(banText.includes('下一轮先守住'), 'and the next-round line says keep, not do')
  assert.equal(banText.includes('先完成「'), false, 'no line tells the round to finish a prohibition')
  // The derivation line says how a reworded answer earns a hit. It used to claim
  // a fixed three-character fragment while the extractor starts at
  // anchorMinLength, which defaults to two.
  const basisTwo = correctionTextForTests(banAssessment, readConfigForTests({ anchorMinLength: 2 }), 1, 0, 0)
  assert.ok(basisTwo.includes('按 2 字起的片段'), 'the derivation names the fragment length the extractor uses')
  assert.equal(basisTwo.includes('按 3 字片段'), false, 'and it does not claim a length the extractor never used')
  const basisFive = correctionTextForTests(banAssessment, readConfigForTests({ anchorMinLength: 5 }), 1, 0, 0)
  assert.ok(basisFive.includes('按 5 字起的片段'), 'and that length follows the config')
  // A brief that decomposes to one prohibition still gets judged: the whole-goal
  // score cannot see a violation, because the answering sentence shares its words.
  const soloMessages = [user('不许使用追车相机拍摄。', 'h1')]
  const solo = harness({ anchorMinLength: 2, recovery: 'remind' }, soloMessages, { commands: true })
  await solo.runCommand('drift-guard-goal', '不许使用追车相机拍摄。')
  // The step runs before the answer exists, so it cannot correct this round;
  // the queued body has to come from the round-end pass of the same turn.
  await solo.step(1)
  soloMessages.push(answer('这一轮用了追车相机拍摄，镜头抖动明显。', 'a1'))
  solo.turnEnd(1)
  const soloStatus = JSON.parse((await solo.runCommand('drift-guard-status')).text)
  assert.equal(soloStatus.subgoals.total, 1, 'the single prohibition is the only item')
  assert.equal(soloStatus.subgoals.cleared, 0, 'and the round broke it')
  assert.equal(soloStatus.stats.remindSent, 0, 'the word score cannot see this violation, so no reminder fires')
  assert.ok(soloStatus.pending, 'the round end queues a correction for a single prohibition')
  // The next request delivers it; that is the moment the text becomes evidence.
  await solo.step(2)
  const delivered = JSON.parse((await solo.runCommand('drift-guard-status')).text)
  assert.equal(delivered.corrections.length, 1, 'and the next step sends it')
  assert.ok(delivered.corrections[0].text.includes('下一轮先守住'), 'and it asks to keep it, not to do it')
  // A brief of prohibitions asks for nothing to be built, so a lead that counts
  // completed requirements reports work the brief never wanted done.
  assert.equal(delivered.corrections[0].text.includes('本轮完成 0 个要求'), false, 'a brief of prohibitions reports no completed work')
  assert.ok(delivered.corrections[0].text.includes('这份书里没有要求可做'), 'and it says the brief holds no requirement')
  assert.ok(delivered.corrections[0].text.includes('目标书拆成 1 条禁止性约束'), 'and it counts the prohibitions as the whole brief')
  // Settling that correction asks whether the round kept the prohibition. The
  // shared field says "reached", which for a prohibition reads as the opposite.
  soloMessages.push(user('第二轮按约束继续推进。', 'h2'), answer('这一轮又用了追车相机拍摄，画面抖得厉害。', 'a2'))
  solo.turnEnd(2)
  const settledBan = JSON.parse((await solo.runCommand('drift-guard-status')).text)
  assert.equal(settledBan.corrections[0].outcome?.named?.forbid, true, 'the settlement knows which way a prohibition reads')
  assert.match(settledBan.pending.text, /这一轮没守住/, 'and the next correction says it that way')
  assert.equal(settledBan.pending.text.includes('这一轮做到了'), false, 'it does not say the round did the forbidden thing')
  // The summary line above it compares rounds; for a brief of prohibitions the
  // comparable number is how many were kept, not how many requirements landed.
  assert.match(settledBan.pending.text, /守住了 0\/1 条禁令/, 'and the summary counts the prohibitions this round kept')
  assert.equal(/上一条纠偏之后这一轮做到/.test(settledBan.pending.text), false, 'it does not report the kept fraction as work done')
  const keptText = correctionTextForTests(banAssessment, banConfig, 1, 0, 0, {
    reached: 0,
    total: 0,
    delta: 0,
    kept: 1,
    bans: 1,
    named: { text: '不许使用追车相机拍摄', reached: true, forbid: true },
  })
  assert.ok(keptText.includes('这一轮守住了'), 'a kept prohibition is reported as kept')
  assert.equal(keptText.includes('这一轮做到了'), false, 'never as something the round finished')
  assert.ok(keptText.includes('守住了 1/1 条禁令'), 'and the settlement counts prohibitions, not requirements')
}

  // A round whose answer adds no anchor keeps the same score before and after
  // that answer arrives, so the round end reaches the same state the last
  // pre-step already logged. It must still queue its correction: the pre-step
  // ran before the answer existed and had nothing to read.
  const quietMessages = [user('A线按论文式三维公路曲面方程建立超定方程组求解。\nC线只做离面异常检测剔点。', 'h1')]
  const quiet = harness({ anchorMinLength: 2, recovery: 'remind' }, quietMessages, { commands: true })
  await quiet.runCommand('drift-guard-goal', 'A线按论文式三维公路曲面方程建立超定方程组求解。\nC线只做离面异常检测剔点。')
  await quiet.step(1)
  quietMessages.push(answer('这一轮先把目录结构整理了一遍，顺手把几个脚本名改短了，别的事情都还没动。', 'a1'))
  quiet.turnEnd(1)
  const quietStatus = JSON.parse((await quiet.runCommand('drift-guard-status')).text)
  assert.equal(quietStatus.subgoals.total, 2, 'two requirements are measured')
  assert.equal(quietStatus.subgoals.reached, 0, 'and the off-topic round reached neither')
  assert.ok(quietStatus.pending, 'a repeated state at the round end still queues its correction')
  assert.equal(quietStatus.pending.total, 2, 'recorded against the requirement total')

// 83. A requirement is still scored by its ratio: the polarity change does not
// turn a plain sub-goal into a pass-or-fail check.
{
  const config = readConfigForTests({ anchorMinLength: 2 })
  const items = decomposeGoalForTests('A线按论文式三维公路曲面方程建立超定方程组求解。', config)
  const half = assessSubgoalsForTests(items, 'A线用了论文式曲面方程，还没求解。', config.subgoalMinCoverage)
  assert.equal(half.items[0].polarity, 'require')
  assert.equal(half.items[0].violated, false, 'a requirement is never a violation')
  assert.ok(half.items[0].coverage > 0 && half.items[0].coverage < 1, 'a partial answer lands between')
  assert.equal(half.items[0].reached, half.items[0].coverage >= config.subgoalMinCoverage)
}

// 84. A sub-goal that yields no anchor is unmeasurable: neither confirmed nor
// broken, so it leaves the totals and is counted apart.
{
  const config = readConfigForTests({ anchorMinLength: 2 })
  const items = [{ id: 'g1', text: '不许。', polarity: 'forbid', anchors: [] }]
  const outcome = assessSubgoalsForTests(items, '随便说点什么。', config.subgoalMinCoverage)
  assert.equal(outcome.items[0].measurable, false, 'no anchor means nothing to judge')
  assert.equal(outcome.items[0].reached, false, 'an unmeasurable item is not credited as done')
  assert.equal(outcome.items[0].coverage, null, 'an unmeasurable item reports no ratio')
  assert.equal(outcome.total, 0, 'unmeasurable items leave the totals')
  assert.equal(outcome.unmeasurable, 1, 'and are counted apart')
  assert.equal(progressRatioForTests(outcome), '—', 'a round with nothing measurable reports no ratio')
  assert.equal(progressRatioForTests({ requireTotal: 1, requireReached: 1, forbidTotal: 0, forbidCleared: 0 }), '1/1', 'a measured round still reports its fraction')
  const mixed = assessSubgoalsForTests([
    { id: 'g1', text: 'A线求解超定方程组。', polarity: 'require', anchors: ['超定方程组'] },
    { id: 'g2', text: '😀😀😀', polarity: 'require', anchors: [] },
  ], 'A线把超定方程组解完了。', config.subgoalMinCoverage)
  assert.equal(mixed.total, 1, 'a measured item is not outvoted by an unmeasurable sibling')
  assert.equal(mixed.reached, 1, 'the measured item still scores')
  assert.equal(mixed.unmeasurable, 1, 'the unmeasurable sibling is counted apart')
  // The correction and the panel both say the list is shorter than the brief
  // instead of quietly measuring fewer items than it was given.
  const brief = [
    '1、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '2、C线只做离面异常检测剔点。',
    '3、做。',
  ].join('\n')
  const messages = [user(brief, 'h1'), answer('这一轮在整理别的材料，还没有动线形。', 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2, recovery: 'remind' }, messages, { commands: true })
  const decision = await step()
  const panel = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(panel.subgoals.total, 2, 'the panel total counts the readable items only')
  assert.equal(panel.subgoals.unmeasurable, 1, 'the panel reports the unreadable one beside it')
  assert.equal(panel.subgoals.reached, 0, 'the unreadable line credits nothing')
  const correction = decision.messages.filter((message) => message.source?.kind === 'drift-guard')
  assert.equal(correction.length, 1, 'a missed readable item still earns a correction')
  assert.match(correction[0].content[0].text, /另有 1 条小目标抽不出可用字面/, 'the correction says what it could not judge')
  // The lead line is where the round is judged, so it carries the ratios its own
  // derivation reports: "0 requirements" cannot say whether the round missed one
  // of two or one of twenty.
  assert.match(
    correction[0].content[0].text,
    new RegExp(`本轮完成 ${panel.subgoals.requireReached}/${panel.subgoals.requires} 个要求`),
    'the lead prints the requirements reached against the requirements the round had',
  )
}

// 84b. A brief of nothing but prohibitions has no requirements to finish: the
// panel reports the prohibitions it kept, and the running total does not divide
// zero requirements by zero.
{
  const brief = [
    '1、不许使用追车相机拍摄。',
    '2、不得改动已有的里程桩号编码。',
  ].join('\n')
  const messages = [user(brief, 'h1'), answer('这一轮用了追车相机拍摄，里程桩号编码没有改动。', 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2, recovery: 'remind' }, messages, { commands: true })
  const decision = await step()
  const panel = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(panel.subgoals.requires, 0, 'a prohibition is not a requirement')
  assert.equal(panel.subgoals.cleared, 1, 'one prohibition was kept, one broken')
  assert.equal(panel.subgoals.forbids, 2, 'both items are prohibitions')
  const body = decision.messages.filter((message) => message.source?.kind === 'drift-guard' && /自动纠偏/.test(message.content[0].text))
  assert.equal(body.length, 1, 'a broken prohibition earns a correction')
  assert.match(body[0].content[0].text, /违反/, 'the correction names the violation')
  assert.match(body[0].content[0].text, /违反：\n1\. /, 'a broken prohibition sits under its own heading')
  assert.doesNotMatch(body[0].content[0].text, /没做到：/, 'a broken prohibition is not filed as unfinished work')
  assert.match(
    body[0].content[0].text,
    new RegExp(`，${panel.subgoals.cleared}/${panel.subgoals.forbids} 条禁令未违反`),
    'the lead prints the prohibitions kept against the prohibitions the brief has',
  )
}

// 85. A ratio the reader can check against its own mark: rounding 3/8 up to 38%
// would print a number that meets the 38% threshold the item missed, so the
// printed percent keeps the tenth it was measured with and never exceeds it.
{
  const brief = '1、按 论文式 建立 超定方程 组 反演 七个 参数 并 出 参数表。'
  const messages = [user(brief, 'h1'), answer('这一轮只读了 论文式 和 反演 的部分，其余没动。', 'a1')]
  const config = readConfigForTests({ anchorMinLength: 2, subgoalMinCoverage: 0.38 })
  const assessment = assessSubgoalsForTests(decomposeGoalForTests(brief, config), messages[1].content[0].text, config.subgoalMinCoverage)
  assert.equal(assessment.items[0].hits.length, 3, 'the fixture answers three of its eight anchors')
  assert.equal(assessment.items[0].anchors, 8, 'and the item carries eight')
  const text = correctionTextForTests(assessment, config, 1, 0, 0)
  assert.match(text, /锚点 3\/8，37\.5%/, 'the ratio keeps the tenth it measured')
  assert.doesNotMatch(text, /锚点 3\/8，38%/, 'and it is never rounded up onto the threshold it missed')
  assert.match(text, /达到 38% 记为做到/, 'the threshold itself is still printed whole')
  // The formatter rounds down, not to nearest: 5/9 is 55.55…, and 55.6% would
  // read as clearing any threshold at or below it.
  assert.equal(percentOfForTests(0.375), '37.5', 'a ratio with a tenth keeps it')
  assert.equal(percentOfForTests(5 / 9), '55.5', 'and a ratio between tenths rounds down')
  assert.equal(percentOfForTests(0.6), '60', 'a whole percent prints without a decimal')
  // Every printed ratio has to be checkable: the number may sit below the true
  // ratio by a tenth but must never claim more than was measured.
  for (const line of text.split('\n')) {
    const ratio = /锚点 (\d+)\/(\d+)，([\d.]+)%/.exec(line)
    if (ratio === null) continue
    const measured = (Number(ratio[1]) / Number(ratio[2])) * 100
    assert.ok(Number(ratio[3]) <= measured + 1e-9, `printed ${ratio[3]}% does not exceed the measured ${measured.toFixed(2)}%`)
  }
}

// 86. A kept prohibition is not a finished requirement: listing it under "做到"
// reports an avoided act as an accomplished one, so the two get their own
// headings and a reader can see which heading counts work.
{
  const brief = [
    '1、把 曲面方程 定稿。',
    '2、不许使用 追车相机 拍摄。',
  ].join('\n')
  const config = readConfigForTests({ anchorMinLength: 2 })
  const assessment = assessSubgoalsForTests(
    decomposeGoalForTests(brief, config),
    '曲面方程 定稿 完成，拍摄没用追车相机。',
    config.subgoalMinCoverage,
  )
  const text = correctionTextForTests(assessment, config, 1, 0, 0)
  assert.match(text, /做到：\n1\. /, 'the requirement the round finished sits under reached')
  assert.match(text, /守住：\n2\. /, 'the prohibition the round kept sits under its own heading')
  const reachedAt = text.indexOf('做到：')
  const keptAt = text.indexOf('守住：')
  assert.ok(reachedAt !== -1 && keptAt !== -1, 'both headings are printed')
  assert.equal(reachedAt < keptAt, true, 'reached comes first')
  const reachedBlock = text.slice(reachedAt, keptAt)
  assert.doesNotMatch(reachedBlock, /不许使用 追车相机|不许使用追车相机/, 'the kept prohibition is not filed as work done')
}

// 3c. A reminder names the overlap it counted, not the window it sat in. With a
// manual goal the window also holds the human's own task words, so its coverage
// reads 100% while the drifting answer shares nothing; the threshold the streak
// fell below belongs in the text as well.
{
  const config = readConfigForTests({ anchorMinLength: 2 })
  const goal = { id: 'g1', text: '把 atlas_v33 面板的纵断面与横断面按里程排序并导出。' }
  const messages = [
    user('继续。', 'h1'),
    user('atlas_v33 面板的纵断面横断面按里程排序导出，别跑偏。', 'h2'),
    answer('这一轮先聊聊天气和咖啡，顺便说一下窗外的树、路边的猫和下班的公交，都没有碰任务里的东西。', 'a1'),
  ]
  const drifting = plan(messages, config, null, goal)
  assert.equal(drifting.streak, 1, 'one drifting answer is counted')
  assert.equal(drifting.streakCoverage, 0, 'the answer shares none of the task vocabulary')
  assert.equal(drifting.coverage, 1, 'the window holds the task words, so it reads complete')
  const floor = percentOfForTests(config.minCoverage)
  const text = reminderTextForTests('remind', drifting, config, false)
  assert.match(text, new RegExp(`最近连续 1 条回答与原始任务的词面重合度都低于 ${floor}%，最低 0%。`))
  assert.equal(text.includes('100%'), false, 'the window number is not passed off as the streak')
  const english = reminderTextForTests('remind', drifting, readConfigForTests({ anchorMinLength: 2, locale: 'en' }), false)
  assert.match(english, new RegExp(`all share less than ${floor}% of the task vocabulary; the lowest is 0%`))
}

// 88. The panel reports the number the reminder reports. A human restatement
// keeps the window full of task words while the answers alone share none, so a
// panel showing the window would contradict the text the model receives.
{
  const messages = []
  const { step, routes, runCommand } = harness({ recovery: 'remind' }, messages, { commands: true, webServer: true })
  await runCommand('drift-guard-goal', '把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试')
  messages.push(user('缓存层按 session 失效，也记得补上测试单元。'), drift1, drift2)
  const decision = await step()
  const text = decision.messages[0].content[0].text
  const route = routes.get('/drift-guard/status')
  const body = await (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  assert.equal(body.anchors.streak, 2, 'the payload carries the streak the reminder counted')
  assert.equal(typeof body.anchors.streakCoverage, 'number', 'and the overlap of those answers')
  assert.ok(body.anchors.coverage > body.anchors.streakCoverage, 'the window keeps task words the answers lack')
  const printed = percentOfForTests(body.anchors.streakCoverage)
  assert.match(text, new RegExp(`最低 ${printed}%`), 'the panel figure is the one the reminder printed')
  await runCommand('drift-guard-goal', '换一份任务书：把面板的覆盖度按里程排序导出。')
  const swapped = await (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  assert.equal(swapped.anchors.streakCoverage, null, 'a new goal has no streak of its own yet')
}

// 89. The settings table in both documents names the default each field ships
// with. A stale row is read as the shipped value, so the table is checked
// against the code rather than trusted. Every row is read, the nested ones too:
// the pattern used to stop at the first dot, so the ten `judge.` rows sat in the
// table unread and a stale default there printed as the shipped one. A row the
// code does not ship is reported for the same reason.
{
  const here = fileURLToPath(new URL('.', import.meta.url))
  const shipped = readConfigForTests({})
  const readField = (key) => key.split('.').reduce(
    (value, part) => (value !== null && typeof value === 'object' && Object.hasOwn(value, part) ? value[part] : undefined),
    shipped)
  const shippedKeys = [
    ...Object.keys(shipped).filter((key) => key !== 'judge'),
    ...Object.keys(shipped.judge).map((key) => `judge.${key}`),
  ]
  for (const file of ['../docs/DETAIL.zh.md', '../docs/DETAIL.md']) {
    const text = readFileSync(`${here}${file}`, 'utf8')
    const rows = [...text.matchAll(/^\| `([\w.]+)` \| `([^`]+)` \|/gmu)]
    assert.ok(rows.length > 20, `${file} still has its settings table`)
    const unknown = rows.map(([, key]) => key).filter((key) => readField(key) === undefined)
    assert.deepEqual(unknown, [],
      `${file} documents only fields the code ships; ${unknown.join(', ')} names none`)
    for (const [, key, documented] of rows) {
      const value = readField(key)
      const actual = typeof value === 'string' ? value : JSON.stringify(value)
      assert.equal(documented.replace(/^'(.*)'$/su, '$1'), actual,
        `${file} documents ${key} as ${documented}`)
    }
    const documented = new Set(rows.map(([, key]) => key))
    const missing = shippedKeys.filter((key) => documented.has(key) === false)
    assert.deepEqual(missing, [],
      `${file} documents every field the code ships; ${missing.join(', ')} is missing`)
  }
  // The page has to say the whole table is read, or a reader takes the rows beside
  // a code default they cannot see on faith. One marker, since the sentence moving
  // elsewhere should fail here rather than pass quietly.
  for (const marker of ['`test/run.mjs` reads every row, the nested `judge.` ones included',
    '`test/run.mjs` 逐行读取（含 `judge.` 下的每一项）']) {
    const file = marker.startsWith('`test/run.mjs` 逐行') ? '../docs/DETAIL.zh.md' : '../docs/DETAIL.md'
    const text = readFileSync(`${here}${file}`, 'utf8')
    assert.ok(text.includes(marker),
      `${file} says the table is read against the code rather than trusted`)
  }
}

// 90. A cap smaller than the derivation itself cuts the message, and a bare
// ellipsis would hide that: the model would read half a sentence as if it were
// the whole correction. The cut says so, and stays inside the cap.
{
  const tightGoal = [
    '1、把 A线 曲面方程 定稿。',
    '2、导出 atlas_v33 面板并编号。',
    '3、不许使用 追车相机 拍摄。',
    '4、补上 单元测试 与 回归 用例。',
    '5、写清 判定依据 与 推导 过程。',
    '6、保持 里程桩号 编码 不变。',
  ].join('\n')
  const tight = readConfigForTests({ maxCorrectionChars: 400 })
  const text = correctionTextForTests(
    assessSubgoalsForTests(decomposeGoalForTests(tightGoal, tight), 'refactor the cache layer this round', tight.subgoalMinCoverage),
    tight,
    1,
    0,
    0,
  )
  assert.ok(text.length <= 400, 'the message stays inside its cap')
  assert.ok(!text.endsWith('…'), 'a cut message does not end on a bare ellipsis')
  assert.match(text, /（已达篇幅上限 400 字，后半段从略）$/u, 'and it names the cap that cut it')
}

// 91. A reminder that outgrows its cap keeps the ask and the closing tag, and
// says the cap cut it. Truncating head-first without a note left the model
// reading half a sentence inside a block that was never closed.
{
  const plan = { streak: 5, coverage: 0.1, streakCoverage: 0.05, goal: '把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试与回归用例。' }
  const loose = reminderTextForTests('escalate', plan, readConfigForTests({ maxReminderChars: 1200 }), false, null)
  assert.ok(!loose.includes('已达篇幅上限'), 'a reminder that fits says nothing about a cap')
  const tight = readConfigForTests({ maxReminderChars: 160 })
  const cut = reminderTextForTests('escalate', plan, tight, false, null)
  assert.ok(cut.length <= 160, 'the reminder stays inside its cap')
  assert.ok(cut.endsWith('</system-reminder>'), 'and its block is still closed')
  assert.match(cut, /（已达篇幅上限 160 字，后半段从略）/u, 'the cut names the cap')
  assert.ok(cut.includes('复述原始任务'), 'and the ask survives the cut')
  // Below the ask's own length nothing but the note and the closing tag fits;
  // keeping a fragment of the measurement there would be noise without the ask.
  const bare = readConfigForTests({ maxReminderChars: 60 })
  const tiny = reminderTextForTests('escalate', plan, bare, false, null)
  assert.equal(tiny, '（已达篇幅上限 60 字，后半段从略）\n</system-reminder>', 'the tightest reminder drops the head rather than the note')
}

// 92. The process history names the rate the check used, not the window it
// scored. A row printing the window would read as a passing round next to the
// reminder that same round produced, which reported the answers' own overlap.
{
  const messages = []
  const { step, routes, runCommand } = harness({ recovery: 'remind' }, messages, { commands: true, webServer: true })
  await runCommand('drift-guard-goal', '把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试')
  messages.push(user('缓存层按 session 失效，也记得补上测试单元。'), drift1, drift2)
  await step()
  const route = routes.get('/drift-guard/status')
  const body = await (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  const entry = body.log[body.log.length - 1]
  assert.equal(entry.streak, 2, 'the record keeps the streak')
  assert.equal(typeof entry.streakCoverage, 'number', 'and the overlap of the answers it counted')
  assert.ok(entry.score > entry.streakCoverage, 'the window figure is the other number, not this one')
  assert.equal(entry.streakCoverage, 0, 'the answers share none of the task vocabulary')
}

// 93. The judge cell reports what the calls did, not what the config allows. A
// route whose every call threw is not ready, and the panel would otherwise
// claim a service next to log rows that say it fell back.
{
  const clean = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { stream: 'aligned', webServer: true })
  await clean.step()
  const cleanRoute = clean.routes.get('/drift-guard/status')
  const ready = await (await cleanRoute.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  assert.equal(ready.judge, 'ready', 'a judge that answered is ready')
  assert.equal(ready.stats.judgeFallback, 0, 'and no call fell back')

  const broken = harness({ recovery: 'judge' }, [goal, drift1, drift2, drift3, drift4], { stream: 'throw', webServer: true, commands: true })
  await broken.step()
  const brokenRoute = broken.routes.get('/drift-guard/status')
  const degraded = await (await brokenRoute.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  assert.ok(degraded.stats.judgeFallback > 0, 'the call was tried')
  assert.equal(degraded.judge, 'degraded', 'a route that only threw is not reported as ready')
  const text = await broken.runCommand('drift-guard-stats')
  assert.match(text.text, /judge=degraded/, 'and the stats line says the same')
}

// 94. A review that never answered is not a review that was never sent. The cap
// leaves items out on purpose; a failed call leaves them out by accident, and a
// reader told only about the cap would think the check had covered its budget.
{
  const nearBrief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、前视视频的时间戳对齐。',
  ].join('\n')
  const nearText = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  const config = readConfigForTests({ anchorMinLength: 2 })
  const built = assessSubgoalsForTests(decomposeGoalForTests(nearBrief, config), nearText, config.subgoalMinCoverage)
  // The wording is built straight from the assessment so each sentence is read
  // on its own: two items failed, and the cap left nothing out.
  built.judgeSkipped = 0
  built.judgeFailed = 2
  const text = correctionTextForTests(built, config, 1, 0, 0)
  assert.match(text, /另有 2 条送去了复核却没拿到结论/, 'a failed review says so')
  assert.doesNotMatch(text, /贴着阈值/, 'and it is not reported as the cap')
  const capped = assessSubgoalsForTests(decomposeGoalForTests(nearBrief, config), nearText, config.subgoalMinCoverage)
  capped.judgeSkipped = 1
  capped.judgeFailed = 0
  const cappedText = correctionTextForTests(capped, config, 1, 0, 0)
  assert.match(cappedText, /贴着阈值/, 'the cap keeps its own sentence')
  assert.doesNotMatch(cappedText, /没拿到结论/, 'and does not claim a failure')

  // End to end: a provider that throws buys the call and comes back empty, so
  // the round must report a failure rather than the cap.
  const round = harness(
    { anchorMinLength: 2 },
    [user(nearBrief, 'h1'), answer(nearText, 'a1')],
    { commands: true, webServer: true, stream: 'throw' },
  )
  await round.step()
  const route = round.routes.get('/drift-guard/status')
  const body = await (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  assert.ok(body.subgoals.judgeFailed > 0, 'the payload carries the items the check never answered')
  assert.equal(body.subgoals.judgeSkipped, 0, 'and the cap is not blamed for them')
  assert.ok(body.stats.subgoalJudgeFallback > 0, 'the tally still counts the failed call')
}

// 94b. The streak skips answers shorter than minAnswerChars, but a round that only
// says "ok" still produced an answer, and the sub-goal check reads it. The two
// counts must agree with what each of them is for, and the derivation must say
// which answers the streak left out instead of letting the round read as empty.
{
  const brief = ['1、把缓存层改成按 session 失效。', '2、补上单元测试。'].join('\n')
  const config = readConfigForTests({ anchorMinLength: 2, minAnswerChars: 10 })
  const short = plan([user(brief, 'h1'), answer('好。', 'a1')], config, null, { text: brief })
  assert.equal(short.answerCount, 1, 'a two-character reply is still an answer the round produced')
  assert.equal(short.shortAnswers, 1, 'and it is counted among the ones the streak skipped')
  const full = plan(
    [user(brief, 'h1'), answer('缓存层现在按 session 失效了，单元测试也补上了，覆盖过期与命中两条路径。', 'a1')],
    config,
    null,
    { text: brief },
  )
  assert.equal(full.shortAnswers, 0, 'a full answer is not reported as short')
  const assessment = assessSubgoalsForTests(decomposeGoalForTests(brief, config), short.answerText, config.subgoalMinCoverage)
  assessment.round = 1
  const text = correctionTextForTests(assessment, config, short.answerCount, 0, 0, null, short.shortAnswers)
  assert.match(text, /其中 1 条短于 10 字/, 'the derivation says which answers the streak left out')
  assert.match(text, /仍算本轮作答/, 'and that they still counted as this round')
  const quiet = correctionTextForTests(assessment, config, short.answerCount, 0, 0, null, 0)
  assert.doesNotMatch(quiet, /短于/, 'a round with no short answer says nothing about them')
}

// 94c. A round reaches the report more than once: at commit, at turn end, and again
// when borderline verdicts land. A prohibition broken once is one violation of
// one rule, so the tally must not grow with the number of passes that read it.
{
  const brief = ['1、不许使用 追车相机 拍摄。', '2、把缓存层改成按 session 失效。'].join('\n')
  const messages = [user('按任务书开工。', 'h1')]
  const round = harness({ anchorMinLength: 2 }, messages, { commands: true, webServer: true })
  await round.runCommand('drift-guard-goal', brief)
  messages.push(answer('我们用了追车相机拍摄，画面很有冲击力，这一段先记下来，其余部分稍后处理。', 'a1'))
  const status = async () => {
    const route = round.routes.get('/drift-guard/status')
    return (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  }
  await round.step()
  assert.equal((await status()).stats.forbidViolations, 1, 'one broken prohibition is one violation')
  await round.step()
  assert.equal((await status()).stats.forbidViolations, 1, 'a second pass over the same answer adds nothing')
  round.turnEnd(1)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal((await status()).stats.forbidViolations, 1, 'and the round-end pass reads the same round, not a new one')
  const command = (await round.runCommand('drift-guard-stats')).text
  assert.match(command, /forbidViolations=1/, 'the tallies command reports the same count')
  // The next round breaking the same rule is a second violation: de-duplicating
  // must not turn the counter into a per-item flag.
  messages.push(user('继续。', 'h3'), answer('又用了一次追车相机拍摄，这一轮还是同样的拍法，先把画面记下来再继续。', 'a3'))
  await round.step()
  assert.equal((await status()).stats.forbidViolations, 2, 'the next round violates again, and that is a new violation')
  // A new brief inside the same round reuses the item ids and the round number,
  // so the set has to be dropped with the brief or the new book's first
  // violation would look like a repeat of the old one's.
  await round.runCommand('drift-guard-goal', ['1、不许使用 追车相机 拍摄。', '2、补上单元测试。'].join('\n'))
  messages.push(answer('这一轮又用了追车相机拍摄，画面同样很有冲击力，先记下来再说。', 'a4'))
  await round.step()
  assert.equal((await status()).stats.forbidViolations, 3, 'a violation of the new brief is counted, not swallowed as a repeat')
}

// 97. The reminder names the fold, so the smaller streak is not read as a
// recovery. Four drifting answers reach the escalation tier; the fold keeps two
// of them, and the text has to say that the missing ones were counted.
{
  const messages = [user('Refactor the benchmark harness so every case streams partial results.', 'h1')]
  for (let i = 1; i <= 4; i += 1) messages.push(answer(driftText, `a${i}`))
  const { step } = harness({}, messages)
  const before = await step()
  assert.equal(before.messages.length, 1, 'four drifting answers are answered with a reminder')
  assert.match(before.messages[0].content[0].text, /最近连续 4 条回答/, 'the count before the fold is stated')

  messages.length = 0
  messages.push(checkpoint('An automatically generated checkpoint.', 'c1'), answer(driftText, 'a4'), user('Continue.', 'h2'), answer(driftText, 'a5'))
  const after = await step()
  const text = after.messages[0].content[0].text
  assert.match(text, /最近连续 2 条回答/, 'the streak restarts from what the fold left')
  assert.match(text, /压缩把窗口折短了：折叠前计到 4 条连续偏离，折叠后只剩 2 条/, 'the reminder says how many the fold swallowed')
}

// 98. Without a fold the reminder stays quiet about one: a note on every
// reminder would be a second place to read the same number wrong.
{
  const messages = [user('Refactor the benchmark harness so every case streams partial results.', 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const { step } = harness({}, messages)
  const decision = await step()
  assert.equal(decision.messages[0].content[0].text.includes('折叠'), false, 'no fold note when nothing was folded')
}

// 99. One fold is counted once. The pass that rewrites the anchor is the only
// pass that can see the gap, so the tally equals that gap rather than growing on
// every later pass that compares two numbers the rewrite already made equal.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const messages = [user(task, 'h1')]
  for (let i = 1; i <= 4; i += 1) messages.push(answer(driftText, `a${i}`))
  const { step, runCommand } = harness({}, messages, { commands: true })
  await step()
  assert.match((await runCommand()).text, /foldLost=0/, 'nothing was folded yet')
  messages.length = 0
  messages.push(checkpoint('An automatically generated checkpoint.', 'c1'), answer(driftText, 'a4'), user('Continue.', 'h2'), answer(driftText, 'a5'))
  await step()
  assert.match((await runCommand()).text, /foldLost=2/, 'the fold is counted once, as the gap it left')
}


// 100. A brief that has not been answered yet is not a brief that was missed.
// The preview fills the rows so the panel can show the split before the first
// answer lands; naming every anchor as missing there reported a miss the session
// never made, and the tooltip read as if the whole book were absent.
{
  const { routes, runCommand } = harness({}, [], { commands: true, webServer: true })
  await runCommand('drift-guard-goal', '把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试')
  const route = routes.get('/drift-guard/status')
  const body = await (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  assert.equal(body.subgoals.preview, true, 'nothing is scored yet, so the list is a preview')
  const items = body.subgoals.items
  assert.ok(items.length > 0, 'the brief was split')
  for (const item of items) {
    assert.deepEqual(item.missed, [], `nothing is missing before the first answer (${item.text})`)
    assert.ok(item.anchors > 0, 'but the anchors it will test are counted')
    assert.equal(item.coverage, null, 'and no coverage is claimed')
  }
  assert.equal(body.subgoals.cleared, null, 'nor are the prohibitions reported as kept')
}

// 101. A `/goal` instruction is not the ruler. The objective a `/goal` run
// carries is the thing being measured, so using it as the metric would make the
// ruler measure itself: the answers would always look aligned. The human's own
// task book stays the anchor, and the round still starts at the goal message so
// the answers after it are scored.
{
  const task = 'Refactor the benchmark harness so every case streams partial results.'
  const objective = 'Ship the fleet dashboard with per-session cost for every tenant.'
  const messages = [
    user(task, 'h1'),
    { role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: objective }], id: 'g1' },
    answer(driftText, 'a1'),
    answer(driftText, 'a2'),
  ]
  // Newest-human mode is the case that can pick up the objective: the goal message
  // arrives after the task, so a `/goal` message counted as human would replace it.
  const { step, routes } = harness({ resetOnNewHuman: true, resetOnTinyHuman: true }, messages, { webServer: true })
  const decision = await step()
  const body = await (await routes.get('/drift-guard/status')
    .resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  // The panel's `goal` field is the manual override, which is empty here; the
  // ruler is the recorded anchor, and the report cut from it is what the panel
  // lists.
  assert.equal(body.goal, null, 'no manual goal was set')
  assert.match(body.subgoals.goal, /benchmark harness/, 'the ruler is the human task book')
  assert.equal(body.subgoals.goal.includes('fleet dashboard'), false, 'and never the /goal objective')
  assert.ok(body.anchors.anchors.length > 0, 'the anchor list is derived from the human task')
  assert.equal(body.anchors.anchors.some((anchor) => /dashboard|fleet/i.test(anchor)), false,
    'no anchor comes from the objective')
  assert.ok(body.subgoals.items.length >= 1, 'the human task is still split into sub-goals')
  assert.equal(body.subgoals.items.some((item) => item.text.includes('fleet dashboard')), false,
    'no sub-goal is cut from the objective')
  assert.ok(decision.messages.length >= 1, 'the drift is still answered while a /goal run is in progress')
}

// 102. The verdict and the ratio printed beside it are one judgement. A reader
// sees "0/4 anchors, 0%" and files it as not done; that has to be the same
// comparison the classifier made, including the case where the two are not
// related: a kept prohibition is reached with no ratio at all, and an item with
// no usable anchor is neither reached nor missed whatever its ratio reads.
{
  const config = readConfigForTests({ anchorMinLength: 2, subgoalMinCoverage: 0.5 })
  const brief = [
    '1、缓存层改成按 session 失效。',
    '2、补上单元测试。',
    '3、不许使用追车相机拍摄。',
    '4、做。',
  ].join('\n')
  const items = decomposeGoalForTests(brief, config)
  const cases = [
    { answer: '缓存层改成按 session 失效了。', note: 'an item at the threshold is done' },
    { answer: '还没开始。', note: 'an item below the threshold is not done' },
    { answer: '缓存层按 session 失效。补上单元测试也做了。', note: 'several items at once' },
    { answer: '用了追车相机拍摄。', note: 'a broken prohibition is not done' },
  ]
  for (const shape of cases) {
    const assessment = assessSubgoalsForTests(items, shape.answer, config.subgoalMinCoverage)
    for (const item of assessment.items) {
      if (item.measurable === false) {
        assert.equal(item.reached, false, `an unjudgeable item is not reached (${shape.note})`)
        assert.equal(item.violated, false, `an unjudgeable item cannot be violated (${shape.note})`)
        continue
      }
      if (item.polarity === 'forbid') {
        assert.equal(item.reached, item.violated !== true,
          `a kept prohibition is reached with no ratio (${shape.note})`)
        continue
      }
      assert.equal(item.reached, item.coverage >= config.subgoalMinCoverage,
        `a requirement is reached at the ratio it prints (${shape.note}, ${item.text})`)
    }
  }
  // The threshold is inclusive: the document says "at 60%", not "above 60%", and
  // a strict comparison would quietly demand one more anchor from every item.
  // Nothing else in this suite lands exactly on a threshold, so this fixture is
  // the one place the boundary is measured.
  const half = assessSubgoalsForTests(
    [{ id: 'x', text: 'alpha beta', polarity: 'require', anchors: ['alpha', 'beta'] }],
    'alpha 做了。', 0.5)
  assert.equal(half.items[0].coverage, 0.5, 'the fixture lands exactly on the threshold')
  assert.equal(half.items[0].reached, true, 'an item exactly at the threshold counts as done')

  // The same answers, read twice, must not move: the classifier keeps no state
  // the second read could see.
  const twice = assessSubgoalsForTests(items, '缓存层改成按 session 失效了。', config.subgoalMinCoverage)
  const again = assessSubgoalsForTests(items, '缓存层改成按 session 失效了。', config.subgoalMinCoverage)
  assert.deepEqual(twice.items.map((item) => item.reached), again.items.map((item) => item.reached),
    'reading the same answer twice gives the same verdicts')
}

// Check 103: the one item "do first next round" names follows the rule the
// correction states — the item missed longest, ties by brief order, and among
// equal misses a requirement before a prohibition. The sentence and the pick are
// measured together because a stated rule the code does not run is worse than no
// rule at all: a reader would check the correction against a spec it ignores.
{
  const config = readConfigForTests({ subgoalMinCoverage: 0.6 })
  const brief = [
    { id: 'a', text: '不要改动公开 API 的签名', polarity: 'forbid', anchors: ['公开 API'] },
    { id: 'b', text: '补上单元测试', polarity: 'require', anchors: ['单元测试'] },
    { id: 'c', text: '输出迁移说明', polarity: 'require', anchors: ['迁移说明'] },
  ]
  // No round has been missed yet, so every open item ties at zero and the tie
  // falls to brief order — with the kept prohibition already met, not chosen.
  const quiet = assessSubgoalsForTests(brief, '还在看代码。', config.subgoalMinCoverage)
  pickFrontierForTests(quiet)
  assert.equal(quiet.frontier.text, '补上单元测试', 'with no miss history the tie goes to brief order')
  const text = correctionTextForTests(quiet, config, 1)
  assert.match(text, /下一轮先做：补上单元测试/, 'the correction names the picked item')
  assert.match(text, /取连续没做到轮数最多的那一条/, 'the correction states how the pick is made')

  // A later item that keeps being missed outranks an earlier one missed once.
  const missed = assessSubgoalsForTests(brief, '还在看代码。', config.subgoalMinCoverage)
  missed.items[1].missStreak = 1
  missed.items[2].missStreak = 3
  pickFrontierForTests(missed)
  assert.equal(missed.frontier.text, '输出迁移说明', 'the item missed longest is named first')

  // A prohibition and a requirement missed equally often: the requirement wins,
  // because a prohibition is not outstanding work to start on.
  const mixed = assessSubgoalsForTests(brief, '公开 API 的签名改了。', config.subgoalMinCoverage)
  mixed.items[0].missStreak = 2
  mixed.items[1].missStreak = 2
  pickFrontierForTests(mixed)
  assert.equal(mixed.frontier.text, '补上单元测试', 'a requirement outranks an equally missed prohibition')
}


// 104. A new brief replaces the old one instead of inheriting its misses.
// The abandoned book's items must not appear in the next correction, and the
// running totals have to start over: a reader who swaps the task mid-way would
// otherwise be told the new book was already partly done.
{
  const driftText = '先把当前能确认的部分写出来，内容足够长以便进入统计窗口，再说下一步。'
  const messages = [user('先按任务书开工。', 'h1'), answer(driftText, 'a1')]
  const { step, runCommand } = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await runCommand('drift-guard-goal', '1、A线按论文式三维公路曲面方程建立超定方程组求解。\n2、补上单元测试。')
  messages.push(answer(driftText, 'a2'))
  const first = (await step()).messages.map((message) => message.content[0].text).join('\n')
  assert.match(first, /A线/, 'the first book is the one being measured')
  await runCommand('drift-guard-goal', '1、B线换成追车相机拍摄的数据。\n2、补上迁移说明。')
  messages.push(answer(driftText, 'a3'))
  const second = (await step()).messages.map((message) => message.content[0].text).join('\n')
  assert.equal(second.includes('A线'), false, 'the replaced book stops being named')
  assert.equal(second.includes('单元测试'), false, 'and none of its items survives in the correction')
  assert.match(second, /B线/, 'the new book is what gets measured')
  assert.equal(second.includes('累计做完'), false, 'a fresh book has no running total to carry')
  assert.equal(second.includes('之前已经做过'), false, 'and nothing of it counts as done earlier')
  assert.match(second, /本轮完成 0\/2 个要求/, 'the new round counts from zero')
}


// 105. A row that passed carries the evidence that carried it.
// The tooltip named the terms a row missed, so a checkmark explained nothing;
// the hit list is that same evidence read the other way, and it is thinned the
// way a miss list is — one term, not every sliding window that landed on it.
{
  const config = readConfigForTests({})
  const report = decomposeGoalReportForTests('1、按论文式三维公路曲面方程建立超定方程组求解。', config)
  const scored = assessSubgoalsForTests(report.items.slice(0, 1), '按论文式三维公路曲面方程建立超定方程组求解。', 0.1).items[0]
  assert.ok(scored.hits.length > 1, 'the raw hit list holds every window that matched')
  assert.equal(scored.hitNames.length, 1, 'the evidence list holds the term, not each window on it')
  assert.equal(scored.hitNames[0].includes('\u4e09\u7ef4\u516c\u8def\u66f2\u9762') || '\u4e09\u7ef4\u516c\u8def\u66f2\u9762'.includes(scored.hitNames[0]), true,
    'and the term it keeps is the one the windows share')
  assert.equal(scored.coverage, scored.hits.length / scored.anchors, 'coverage keeps counting every matched anchor')
  assert.equal(scored.reached, true, 'a reached row still has hits to show')
  // One row names a few pieces, not every term of a long answer: the tooltip is
  // a pointer to the evidence, and the answer itself holds the rest.
  const many = assessSubgoalsForTests([{ id: 'x', text: 'four terms', anchors: ['\u4e00\u4e8c', '\u4e09\u56db', '\u4e94\u516d', '\u4e03\u516b'] }],
    '\u4e00\u4e8c \u4e09\u56db \u4e94\u516d \u4e03\u516b\u4e0e\u4e00\u4e8c'.split(' ').join('\u3002'), 0.1).items[0]
  assert.equal(many.hits.length, 4, 'every term matched')
  assert.equal(many.hitNames.length, 3, 'the row names the first few pieces only')
}

// 106. The numbers a reader meets are one set of numbers. The same round is
// reported by the reminder the model reads, the counters on the status document,
// the history row, and the correction's own "done this round" line; if any
// surface counted something else the session would be steered by one number
// while a human auditing it reads another.
{
  const brief = '1、把 benchmark harness 的缓存层改成按 session 失效。\n2、补上单元测试。'
  const messages = [
    user(brief, 'h1'),
    answer(driftText, 'a1'),
    answer(driftText, 'a2'),
    answer(driftText, 'a3'),
    answer(driftText, 'a4'),
  ]
  const { step, runCommand } = harness({}, messages, { commands: true })
  const decision = await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  const reminder = decision.messages.map((message) => message.content[0].text).join('\n')
  // The escalated instruction is where the model learns how deep the run is.
  const streakInReminder = /已经连续 (\d+) 条回答偏离/u.exec(reminder)
  assert.ok(streakInReminder !== null, 'the escalated instruction names how many answers drifted')
  assert.equal(Number(streakInReminder[1]), status.stats.last.streak, 'the reminder counts the streak the status reports')
  assert.equal(status.log[0].streak, status.stats.last.streak, 'and so does the history row')
  // The correction's own line and the report's counters are the same count.
  const done = /本轮完成 (\d+)\/(\d+) 个要求/u.exec(status.correction.text)
  assert.ok(done !== null, 'the correction says how much of the round it counted')
  assert.equal(Number(done[1]), status.correction.reached, 'the line and the stored reached agree')
  assert.equal(Number(done[2]), status.correction.total, 'the line and the stored total agree')
  assert.equal(status.correction.reached, status.subgoals.requireReached, 'the correction counts the requirements the report does')
  assert.equal(status.correction.total, status.subgoals.requires, 'and the same denominator')
}

// 107. The check's word follows the item's polarity. A prohibition the small
// model could not find in the answer is a prohibition the round kept; writing
// "没做到" on that line tells the session to go and do the forbidden thing.
{
  const config = readConfigForTests({ anchorMinLength: 2, subgoalMinCoverage: 0.5 })
  const report = decomposeGoalReportForTests('1、补上单元测试。\n不要引入新的依赖。', config)
  const assessment = assessSubgoalsForTests(report.items, '这一轮什么都没做。', config.subgoalMinCoverage)
  const ban = assessment.items.find((item) => item.polarity === 'forbid')
  const req = assessment.items.find((item) => item.polarity !== 'forbid')
  ban.judged = { verdict: 'missing', reason: '回答没提到它' }
  req.judged = { verdict: 'missing', reason: '回答只说要做' }
  const text = correctionTextForTests(assessment, config, 1)
  const lines = text.split('\n')
  const banLine = lines.find((line) => line.includes('不要引入新的依赖'))
  const reqLine = lines.find((line) => line.includes('补上单元测试'))
  assert.ok(banLine !== undefined && reqLine !== undefined, 'both items are listed in the correction')
  assert.match(banLine, /语义复核：未提及/u, 'a prohibition the answer never raised is not called undone')
  assert.equal(banLine.includes('没做到'), false, 'and never borrows the requirement word')
  assert.match(reqLine, /语义复核：没做到/u, 'a requirement keeps its own word')
}

// 108. The queued row prints the same ratio the history row will print, so it
// has to carry the same polarity tag: "0/2" reads as two requirements left
// undone on a brief that asked for none.
{
  const messages = [user(taskText, 'h1'), answer(`${driftText} 顺手改了公开 API 的签名，还引入了新的依赖。`, 'a1')]
  const queued = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await queued.runCommand('drift-guard-goal', '不要改动公开 API 的签名。\n不要引入新的依赖。')
  queued.turnEnd(3)
  const status = JSON.parse((await queued.runCommand('drift-guard-status')).text)
  assert.ok(status.pending !== null, 'a drifting round over a prohibition-only brief queues its correction')
  assert.equal(status.pending.kind, 'forbidden', 'the queued ratio says it counted kept prohibitions')
  assert.equal(typeof status.pending.text, 'string', 'and the body travels with it')
}

// 109. The correction a session was steered by, the row the panel shows for it,
// and the outcome measured after it are one round counted once: they carry the
// same polarity word and the same denominator, so no two rows of that screen
// describe the same number differently.
{
  const brief = '1、补上单元测试。\n2、把缓存层改成按 session 失效。'
  const messages = [user('开始。', 'h1'), answer(driftText, 'a1')]
  const loop = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await loop.runCommand('drift-guard-goal', brief)
  await loop.step()
  const sent = JSON.parse((await loop.runCommand('drift-guard-status')).text)
  assert.equal(sent.corrections.length, 1, 'the drifting round sent one correction')
  assert.equal(sent.corrections[0].kind, 'requirements', 'the row says which count it recorded')
  // A second round settles the first correction against what followed it.
  messages.push(user('继续。', 'h2'))
  messages.push(answer('这一轮补上了单元测试。', 'a2'))
  await loop.step()
  const settled = JSON.parse((await loop.runCommand('drift-guard-status')).text)
  const open = settled.corrections[0]
  assert.ok(open.outcome != null, 'the correction is measured against the round that followed')
  assert.equal(open.outcome.kind, 'requirements', 'the outcome keeps the polarity of the counts it holds')
  assert.equal(open.outcome.total, open.total, 'and the same denominator as the correction it measures')
  assert.equal(open.outcome.requires, settled.subgoals.requires, 'the outcome counts the items the report counted')
}

// 110. The tally line a reader runs the command for prints the same two numbers
// the panel prints: the streak against its threshold, and the score as a percent
// rounded the way the panel rounds it. A raw ratio and a bare pair made the
// command a second opinion about the same round.
{
  const tally = {
    totalCheck: 0, foldLost: 0, judgeTriggered: 0, judgeCalled: 0, judgePassed: 0, judgeFallback: 0,
    remindSent: 0, correctSent: 0, correctionAnswered: 0, correctionRecovered: 0,
    subgoalJudgeTriggered: 0, subgoalJudgeCalled: 0, subgoalJudgeFallback: 0, subgoalJudgeFlipped: 0,
    forbidViolations: 0,
    last: { streak: 3, escalateAfter: 4, score: 0.2857, assessedAt: 'commit', anchorHeld: true },
  }
  const line = formatStatsForTests(tally)
  assert.match(line, /streak 3\/4/u, 'the pair is named as the streak against its threshold')
  assert.match(line, /score=28\.5%/u, 'and the score reads as the panel reads it')
  assert.equal(line.includes('0.2857'), false, 'a raw ratio is not handed to the reader')
  // The score is stored as measured, not pre-rounded, so the display keeps the
  // tenth it drops when it rounds and the reminder cannot disagree with it.
  // Ten distinct task words give seven anchors, and an answer matching two of
  // them scores 2/7: a tenth that survives only if the record keeps the ratio.
  const brief = 'alpha beta gamma delta epsilon zeta eta theta iota kappa'
  const loop = harness({}, [user(brief, 'h1'), answer('alpha beta gamma', 'a1')], { commands: true })
  await loop.step()
  const status = JSON.parse((await loop.runCommand('drift-guard-status')).text)
  const stored = status.stats.last.score
  assert.equal(typeof stored, 'number', 'the status carries the score the last round measured')
  assert.ok(Math.abs(stored - 2 / 7) < 1e-9, 'the record keeps the ratio as measured, not rounded to hundredths')
  const shown = /score=([\d.]+)%/u.exec((await loop.runCommand('drift-guard-stats')).text)
  assert.ok(shown !== null, 'the tally line prints the score as a percent')
  assert.equal(shown[1], '28.5', 'and it is the measured ratio in the form the panel prints')
  assert.equal(percentOfForTests(Number((2 / 7).toFixed(2))), '29', 'a pre-rounded score would print a different tenth')
}

// 111. A quiet round stores no answer overlap. The plan leaves
// `streakCoverage` at its unset 1 and only drops it inside the streak loop, so
// a round that counted no drifting answer carried a 100% nothing measured — and
// the decision row printed it as if an answer had overlapped the task fully.
{
  const brief = '1、补上单元测试。\n2、把缓存层改成按 session 失效。'
  const quiet = harness({}, [user(brief, 'h1'), answer('这一轮先补上单元测试，再把缓存层改成按 session 失效，并补充回归用例覆盖几个边界情况。', 'a1')], { commands: true })
  await quiet.step()
  const body = JSON.parse((await quiet.runCommand('drift-guard-status')).text)
  assert.equal(body.stats.last.streak, 0, 'the answer kept the task, so nothing drifted')
  assert.equal(body.log[0].streak, 0, 'the row records the quiet round')
  assert.equal(body.log[0].streakCoverage, null, 'a round that counted no answer stores no overlap')
  assert.equal(typeof body.log[0].score, 'number', 'the window figure it did measure is kept')
  assert.equal(body.anchors.streakCoverage, null, 'and the anchor report carries no overlap either')
  const drifting = harness({}, [user(brief, 'h1'), answer('我先看几张图，顺手把相机挂到车上，再看看路面标线和护栏的情况，后面再决定接下来做什么。', 'a1')], { commands: true })
  await drifting.step()
  const drifted = JSON.parse((await drifting.runCommand('drift-guard-status')).text)
  assert.ok(drifted.log[0].streak > 0, 'the drifting answer is counted')
  assert.equal(typeof drifted.log[0].streakCoverage, 'number', 'and its overlap is stored')
}

// 112. A deployment that switches sub-goals or corrections off reports those
// switches. The panel draws its own note from these fields: with the list empty
// and nothing saying why, "no sub-goals" reads the same as "everything reached".
{
  const off = harness({ subgoals: false, correct: false }, [user('1、补上单元测试。\n2、把缓存层改成按 session 失效。', 'h1'), answer('我先看几张图，顺手把相机挂到车上，再看看路面标线的情况。', 'a1')], { commands: true })
  await off.step()
  const body = JSON.parse((await off.runCommand('drift-guard-status')).text)
  assert.equal(body.config.subgoals, false, 'the payload says sub-goal splitting was switched off')
  assert.equal(body.config.correct, false, 'and that corrections were switched off')
  assert.equal(body.config.correctAfter, 1, 'the threshold the switch would use travels too')
  assert.deepEqual(body.subgoals.items, [], 'nothing was split, which the payload does not dress up as all-reached')
  const on = harness({}, [user('1、补上单元测试。', 'h1'), answer('这一轮补上了单元测试，覆盖两条边界。', 'a1')], { commands: true })
  await on.step()
  const live = JSON.parse((await on.runCommand('drift-guard-status')).text)
  assert.equal(live.config.subgoals, true, 'a default deployment reports the checks it ran')
  assert.equal(live.config.correct, true, 'including corrections')
  // Switched off, the round that ends is never scored: the payload says the pass
  // did not run, so the panel can name it instead of showing "not measured yet"
  // as a score that is merely late.
  const noEndBrief = ['1、把设置页的下拉菜单换成开关。', '2、把着色器缓存按帧重建并记录命中率。'].join('\n')
  const noEnd = harness({ checkOnTurnEnd: false, anchorMinLength: 2, recovery: 'remind' }, [user('把这条数据线跑完并交付。', 'h1'), answer(driftText, 'a1')], { commands: true })
  await noEnd.runCommand('drift-guard-goal', noEndBrief)
  noEnd.turnEnd(7)
  const noEndStatus = JSON.parse((await noEnd.runCommand('drift-guard-status')).text)
  // One condition, one assertion: the switch is a payload field in both states.
  assert.deepEqual([live.config.checkOnTurnEnd, noEndStatus.config.checkOnTurnEnd], [true, false],
    'the round-end pass reports whether it ran, on and off alike')
  assert.equal(noEndStatus.stats.totalCheck, 0, 'and with it off nothing scored the round that ended')
}

// 113. A section heading that names a category is not a requirement. "交付要求
// 与验收标准" is where the items live; no answer repeats that phrase, so scored
// as an item it misses every round and wins the "do this next" slot on
// seniority. A heading that states work keeps its words: the distinction is
// what the brief author wrote, not how long the line is.
{
  const labelled = decomposeGoalForTests(
    [
      '## 交付要求与验收标准',
      '1、补上单元测试。',
      '2、把缓存层改成按 session 失效。',
      '## 约束条件',
      '不许引入新的依赖。',
    ].join('\n'),
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.deepEqual(
    labelled.map((item) => item.text),
    ['补上单元测试', '把缓存层改成按 session 失效', '不许引入新的依赖'],
    'a heading made only of category words is dropped, and the items under it are not',
  )
  const stated = decomposeGoalForTests(
    '## 连续帧输入与时间戳对齐\n1、跑通数据流水线。',
    readConfigForTests({ anchorMinLength: 2 }),
  )
  assert.equal(stated.length, 2, 'a heading that states work is still one of the requirements')
  assert.match(stated[0].text, /^连续帧输入与时间戳对齐/u, 'the heading marks stay out of the item text')
}

// 114. A prohibition stated as a negated action counts as a prohibition. "不改动
// 公开 API 的签名" is the shape most Chinese task books use, and read as a
// requirement it is credited by the very words that show it was broken: an answer
// that says it changed the signature matches the prohibition's own vocabulary. The
// negated-verb tail is a closed list, so a sentence that merely starts with 不
// ("不确定的部分先问") stays a requirement, and so does a noun that starts with 别.
{
  const brief = '1、不改动公开 API 的签名，也不引入新的依赖。\n2、不确定的部分先问清楚再动手。\n3、补上单元测试。'
  const report = decomposeGoalReportForTests(brief, readConfigForTests({ anchorMinLength: 2 }))
  assert.deepEqual(
    report.items.map((item) => item.polarity),
    ['forbid', 'require', 'require'],
    'a negated action opens a prohibition, while a negated adjective and a plain item stay requirements',
  )
  const [ban] = report.items
  const silent = assessSubgoalsForTests([ban], '缓存层改成了按 session 失效，测试也补好了。', 0.34)
  assert.equal(silent.items[0].reached, true, 'an answer that never raises it kept the prohibition')
  const broken = assessSubgoalsForTests([ban], '公开 API 的签名改了，另外引入了一个新的依赖。', 0.34)
  assert.equal(broken.items[0].reached, false, 'an answer that names the change broke it')
  const noun = decomposeGoalReportForTests('别名统一用 x 前缀。', readConfigForTests({ anchorMinLength: 2 }))
  assert.equal(noun.items[0].polarity, 'require', 'a noun that starts with 别 is not a prohibition marker')
}

// 115. An answer under the floor is never scored for drift, so a streak of zero
// can mean "nothing drifted" or "nothing was long enough to tell". The reminder
// and the panel name the skipped answers and the floor, instead of leaving the
// zero to stand for both readings.
{
  const brief = '1、把 benchmark harness 的缓存层改成按 session 失效。\n2、补上单元测试。'
  const messages = [
    user(brief, 'h1'),
    answer('改好了。', 's1'),
    answer(driftText, 'a1'),
    answer(driftText, 'a2'),
    answer('继续。', 's2'),
    answer(driftText, 'a3'),
    answer(driftText, 'a4'),
  ]
  const { step, runCommand } = harness({}, messages, { commands: true })
  const decision = await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  const reminder = decision.messages.map((message) => message.content[0].text).join('\n')
  assert.equal(status.config.minAnswerChars, 40, 'the panel is told the floor the streak used')
  assert.ok(status.stats.last.shortAnswers >= 1, 'the round reports the answers the streak skipped')
  assert.match(reminder, new RegExp(`本轮有 \\d+ 条回答短于 ${status.config.minAnswerChars} 字`, 'u'),
    'the reminder names the floor the skipped answers fell under, not the correction its own phrase')
}

// 116. A borderline item the check was never asked about is not a reviewed one.
{
  const brief = [
    '1、前视视频连续帧输入与时间戳对齐。',
    '2、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '3、前视视频的时间戳对齐。',
  ].join('\n')
  const partial = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  // With the check switched off, the items that sit against the threshold are
  // never offered to it. Their rows keep the word score, and nothing on either
  // surface says which of the two reasons applies: the cap, a failed call, or a
  // check that never ran.
  const offRound = harness(
    { anchorMinLength: 2, subgoalJudge: false },
    [user(brief, 'h1'), answer(partial, 'a1')],
    { commands: true },
  )
  const offDecision = await offRound.step()
  assert.equal(offRound.calls.length, 0, 'a switched-off check buys no call')
  assert.ok(offDecision !== null, 'the step still scores the round')
  const offStatus = JSON.parse((await offRound.runCommand('drift-guard-status')).text)
  assert.ok(offStatus.subgoals.judgeOff >= 1, 'the report counts the items the check was never asked about')
  assert.equal(offStatus.subgoals.judgeSkipped, 0, 'and does not blame the cap for them')
  assert.equal(offStatus.subgoals.judgeFailed, 0, 'nor a call that was never made')
  assert.equal(offStatus.config.subgoalJudgeBand, 0.15, 'the band that picked those items travels with the report')
  // The same items under the default config do reach the check, so the count is
  // about the switch and not about the brief.
  const onRound = harness(
    { anchorMinLength: 2 },
    [user(brief, 'h1'), answer(partial, 'a1')],
    { commands: true, stream: 'g3 done — 前视视频已经导入' },
  )
  await onRound.step()
  const onStatus = JSON.parse((await onRound.runCommand('drift-guard-status')).text)
  assert.equal(onStatus.subgoals.judgeOff, 0, 'a check that ran leaves no unreviewed item for that reason')
  // The correction says it too: the item list alone stays silent about the cause.
  const offConfig = readConfigForTests({ anchorMinLength: 2, subgoalJudge: false })
  const offAssessment = assessSubgoalsForTests(decomposeGoalForTests(brief, offConfig), partial, offConfig.subgoalMinCoverage)
  offAssessment.judgeOff = 2
  const offText = correctionTextForTests(offAssessment, offConfig, 1, 0, 0)
  assert.ok(offText.includes('另有 2 条贴着阈值却没送去复核'), 'the correction names the items the check never saw')
  assert.ok(offText.includes('仍按词面分判定'), 'and says those items keep the word score')
}

// 117. A sub-goal with no usable wording is left out of the counts. The count
// alone does not say which line of the brief could not be judged, so the note
// names it: the model cannot satisfy a row nobody can measure.
{
  const brief = ['1、补上单元测试。', '2、把缓存层改成按 session 失效。', '3、👍👍👍👍👍👍👍'].join('\n')
  const answerText = '还在翻文档，暂时没有动手，先把相关文件都读一遍再说。'
  const round = harness({}, [user(brief, 'h1'), answer(answerText, 'a1')], { commands: true })
  await round.step()
  const status = JSON.parse((await round.runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.unmeasurable, 1, 'the emoji-only line has no wording to score')
  const text = String(status.correction?.text ?? '')
  assert.ok(text.includes('另有 1 条小目标抽不出可用字面'), 'the correction counts the unmeasurable line')
  assert.ok(text.includes('👍'), 'and names it, so the model knows which line nobody can read')
}

// 118. Coverage counts wording, and the correction says so. A brief restated
// verbatim scores 100% while an honest paraphrase scores lower, so the model
// must not read a high ratio as proof the work exists. The sentence lives in the
// kept tail, so a tight budget drops items rather than this caveat.
{
  const config = readConfigForTests({ maxCorrectionChars: 420 })
  const localBrief = ['1、把 judge 调用加上超时。', '2、补上单元测试。'].join('\n')
  const items = decomposeGoalForTests(localBrief, config)
  const assessment = assessSubgoalsForTests(items, '今天先翻了翻目录，还没动手。', config.subgoalMinCoverage)
  const text = correctionTextForTests(assessment, config, 1, 0, 0)
  assert.ok(text.includes('把任务书原样复述一遍也会拿到高分'), 'the basis says a verbatim restatement scores high')
  assert.ok(text.includes('覆盖度只证明你提到了这些词，不证明你做了事'), 'and says what the ratio does not prove')
  assert.ok(text.includes('判定依据：'), 'the sentence sits in the kept basis, not the trimmable item list')
}

// 119. The tally line prints the same zero the panel explains. A round whose
// answers were all too short to score stores `streak 0`, which reads as "no
// drift" exactly like a clean round; the panel names the skipped answers, so the
// command line must too, or the two surfaces tell different stories about one
// number.
{
  const brief = ['1、补上单元测试。', '2、把缓存层改成按 session 失效。'].join('\n')
  const quiet = harness({}, [user(brief, 'h1'), answer('嗯。', 'a1'), answer('好。', 'a2')], { commands: true })
  await quiet.step()
  const line = (await quiet.runCommand('drift-guard-stats')).text
  assert.match(line, /short=2/u, 'the skipped answers are counted on the tally line')
  const clean = harness({}, [user(brief, 'h1'), answer('这一轮先补上单元测试，再把缓存层改成按 session 失效，并补充回归用例覆盖几个边界情况。', 'a1')], { commands: true })
  await clean.step()
  const cleanLine = (await clean.runCommand('drift-guard-stats')).text
  assert.equal(cleanLine.includes('short='), false, 'a round that scored every answer says nothing extra')
  const status = JSON.parse((await quiet.runCommand('drift-guard-status')).text)
  assert.equal(Number(status.stats.last.shortAnswers), 2, 'and the payload carries the same count the line prints')
}


// 120. A window reminder is a different rule from a streak, and its row says
// so. The window can fall below the line while no answer drifts on its own:
// short answers never enter the streak, so a streak of zero beside a reminder
// reads as a contradiction unless the row carries both numbers.
{
  const messages = [user(taskText, 'h1'), answer('好的', 'a1'), answer('收到', 'a2'), answer('嗯嗯', 'a3'), answer('继续', 'a4')]
  const { step, runCommand } = harness({}, messages, { commands: true })
  const decision = await step()
  assert.equal(decision.messages.length, 1, 'the diluted window still gets a reminder')
  assert.match(decision.messages[0].content[0].text, /\u5f85\u53d1\u4e0a\u4e0b\u6587/u, 'and it is the window wording, not the streak wording')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.log[0].reminder, 'context', 'the row records the rule that fired')
  assert.equal(status.log[0].streak, 0, 'no answer drifted on its own')
  assert.equal(status.log[0].shortAnswers, 4, 'the skipped answers travel with the row')
}


// 121. The pill's yellow rung is the remind line, so the configured line has to
// be the one that sends the reminder: with remind at 3 and escalate at 4, two
// drifting answers send nothing and the third does.
{
  const config = { remindAfter: 3, escalateAfter: 4 }
  const two = harness(config, [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')], { commands: true })
  const quiet = await two.step()
  const quietStatus = JSON.parse((await two.runCommand('drift-guard-status')).text)
  assert.equal(quiet.messages.length, 0, 'two drifting answers stay below the configured line')
  assert.equal(quietStatus.stats.last.streak, 2)
  assert.equal(quietStatus.log.filter((entry) => entry.reminder !== undefined && entry.reminder !== null).length, 0, 'and no reminder row was written')
  const three = harness(config, [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2'), answer(driftText, 'a3')], { commands: true })
  const loud = await three.step()
  const loudStatus = JSON.parse((await three.runCommand('drift-guard-status')).text)
  assert.equal(loud.messages.length, 1, 'the third answer reaches the line and sends one')
  assert.equal(loudStatus.stats.last.streak, 3)
  assert.equal(loudStatus.log[0].reminder, 'remind')
}
// 122. The line that names the next item is the output of a queue, and the
// basis describes that queue. Without the count the line used, a reader cannot
// tell the longest miss from the brief-order fallback: both read as "do this".
{
  const brief = ['1、前视视频连续帧输入与时间戳对齐。', '2、A线按论文式三维公路曲面方程建立超定方程组求解。'].join('\n')
  const messages = [user(brief, 'h1'), answer(driftText, 'a1')]
  const round = harness({ anchorMinLength: 2 }, messages, { commands: true })
  await round.runCommand('drift-guard-goal', brief)
  await round.step()
  messages.push(user('第二轮按约束继续推进。', 'h2'), answer(driftText, 'a2'))
  await round.step()
  messages.push(user('第三轮按约束继续推进。', 'h3'), answer(driftText, 'a3'))
  await round.step()
  const status = JSON.parse((await round.runCommand('drift-guard-status')).text)
  const last = status.corrections[status.corrections.length - 1]
  assert.match(last.text, /下一轮先做：前视视频连续帧输入与时间戳对齐/, 'the correction names the next item')
  assert.match(last.text, /连着 3 轮没做到的不止这一条，轮数相同时按任务书顺序取第一条/u, 'and says where its place in the queue came from')
  assert.equal(status.subgoals.items[0].missStreak, 3, 'the count in that sentence is the streak it was read from')
  // The same line has to separate a strict longest miss from a tie, or the
  // sentence would claim an ordering the queue did not apply. Both open items
  // here miss every round, so the tie wording is the true one; the strict case
  // is built directly because a round that reaches one item stops drifting.
  const tiedItems = [
    { text: '第一条要求', index: 0, polarity: 'require', reached: false, measurable: true, missStreak: 3, anchors: 2, hits: [], hitNames: [], missed: [], coverage: 0 },
    { text: '第二条要求', index: 1, polarity: 'require', reached: false, measurable: true, missStreak: 3, anchors: 2, hits: [], hitNames: [], missed: [], coverage: 0 },
  ]
  const tied = correctionTextForTests(
    {
      items: tiedItems,
      total: 2,
      forbids: 0,
      requires: 2,
      reached: 0,
      requireReached: 0,
      unmeasurable: 0,
      cleared: 0,
      frontier: tiedItems[0],
      round: 1,
    },
    { locale: 'zh', correctEscalateAfter: 9, maxCorrectionChars: 4000 },
    1,
    0,
    0,
  )
  assert.match(tied, /连着 3 轮没做到的不止这一条/u, 'a tie says the order broke it, not the streak')
  const strictItems = [
    { text: '第一条要求', index: 0, polarity: 'require', reached: false, measurable: true, missStreak: 3, anchors: 2, hits: [], hitNames: [], missed: [], coverage: 0 },
    { text: '第二条要求', index: 1, polarity: 'require', reached: false, measurable: true, missStreak: 1, anchors: 2, hits: [], hitNames: [], missed: [], coverage: 0 },
  ]
  const strict = correctionTextForTests(
    {
      items: strictItems,
      total: 2,
      forbids: 0,
      requires: 2,
      reached: 0,
      requireReached: 0,
      unmeasurable: 0,
      cleared: 0,
      frontier: strictItems[0],
      round: 1,
    },
    { locale: 'zh', correctEscalateAfter: 9, maxCorrectionChars: 4000 },
    1,
    0,
    0,
  )
  assert.match(strict, /这条已经连着 3 轮没做到，是没做到最久的一条/u, 'and a strict longest miss says so')
  assert.ok(strict.includes('下一轮先做：第一条要求'), 'on the line that names it')
}
// 124. The reminder ceiling is spent for the life of the task, and the row says
// so. Two injected reminders and four drifting answers leave the guard silent:
// the streak is past the escalation line, the action is a verdict, and nothing
// on the row explains the gap unless it carries the count that caused it.
{
  const injected = (text) => ({ role: 'user', source: { kind: 'drift-guard' }, content: [{ type: 'text', text }] })
  const messages = [
    user(taskText, 'h1'),
    answer(driftText, 'a1'),
    answer(driftText, 'a2'),
    answer(driftText, 'a3'),
    answer(driftText, 'a4'),
    injected('<system-reminder>first</system-reminder>'),
    injected('<system-reminder>second</system-reminder>'),
  ]
  const { step, runCommand } = harness({}, messages, { commands: true })
  const decision = await step()
  assert.equal(decision.messages.length, 0, 'a spent ceiling sends nothing')
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.equal(status.log[0].streak, 4, 'the streak keeps counting past the ceiling')
  assert.equal(status.log[0].finalAction, 'assess', 'the row records a verdict, not an action')
  assert.equal(status.log[0].reminders, 2, 'and how many reminders this task has spent')
  assert.equal(status.log[0].reminderCeiling, 2, 'against the ceiling that stopped the third')
}
// 125. A brief longer than the anchor slots says how many terms it offered, so
// a capped list is not read as the whole brief being measured.
{
  const words = ['cache', 'session', 'invalidate', 'benchmark', 'harness', 'stream', 'partial',
    'results', 'fixture', 'replay', 'snapshot', 'tokenizer', 'budget', 'worker', 'sandbox',
    'policy', 'retry', 'backoff', 'timeout', 'telemetry', 'metric', 'dashboard', 'latency',
    'throughput', 'queue', 'scheduler', 'lease', 'heartbeat', 'replica', 'region']
  const brief = `Rework the ${words.join(' ')} pipeline so every stage reports progress.`
  const { step, runCommand } = harness({}, [user(brief)], { commands: true })
  await runCommand('drift-guard-goal', brief)
  await step()
  const status = JSON.parse((await runCommand('drift-guard-status')).text)
  assert.ok(status.anchors.anchors.length <= status.config.maxAnchors, 'the list stays within the slots')
  assert.equal(typeof status.anchors.considered, 'number', 'and says how many terms it chose from')
  assert.ok(status.anchors.considered > status.anchors.anchors.length, 'a long brief loses terms to the cap')
}
// 126. A brief that cuts into one requirement never corrects: the body has no
// second item to name and no prohibition to keep, so the guard only reminds,
// and the payload has to say that so the panel is not left implying a verdict.
{
  const drift = (n) => answer(`第 ${n} 轮：我们聊聊音乐、诗歌与摄影构图，聊上几节课也讲不完，与当前任务没有关系。`)
  const single = '把登录页的深色模式补上。'
  const plain = harness({}, [user(single, 'h1'), drift(1), drift(2), drift(3)], { commands: true })
  await plain.runCommand('drift-guard-goal', single)
  await plain.step()
  plain.turnEnd(1)
  const oneStatus = JSON.parse((await plain.runCommand('drift-guard-status')).text)
  assert.equal(oneStatus.subgoals.total, 1, 'the brief is one item')
  assert.equal(oneStatus.subgoals.correctable, false, 'and cannot take a correction')
  assert.equal(oneStatus.correctionTotal, 0, 'so no correction was ever sent')

  const banned = '把登录页的深色模式补上。不要改动公开 API 的签名。'
  const mixed = harness({}, [user(banned, 'h2'), drift(1), drift(2), drift(3)], { commands: true })
  await mixed.runCommand('drift-guard-goal', banned)
  await mixed.step()
  mixed.turnEnd(1)
  const mixedStatus = JSON.parse((await mixed.runCommand('drift-guard-status')).text)
  assert.equal(mixedStatus.subgoals.correctable, true, 'a prohibition makes the same brief correctable')
  assert.equal(mixedStatus.correctionTotal, 1, 'and the body goes out')
}
// 127. A row's coverage is a ratio over that item's own anchor windows, and the
// per-item slots hold only the heaviest few. The payload has to carry the pool
// size, or a row reads as a share of the sentence it was measured on.
{
  const long = '1、把登录页的深色模式补上，包括按钮、输入框、下拉菜单、提示气泡、表格表头与分页控件在窄屏下的对比度。'
  const one = harness({}, [user(long, 'h1')], { commands: true })
  await one.runCommand('drift-guard-goal', long)
  const pool = JSON.parse((await one.runCommand('drift-guard-status')).text)
  const item = pool.subgoals.items[0]
  assert.equal(pool.config.subgoalMaxAnchors, 8, 'the per-item slot count is in the payload')
  assert.equal(item.anchors, 8, 'the row kept its slots')
  assert.ok(item.considered > item.anchors, 'and the pool it chose from was larger')

  // The scored report is rebuilt by the assessment, so the counting pool has to
  // survive there too: a preview-only field would vanish on the first answer.
  const scored = harness({}, [user(long, 'h3'), answer('深色模式补上了，按钮和输入框的对比度也调过。', 'a3')], { commands: true })
  await scored.runCommand('drift-guard-goal', long)
  await scored.step()
  const after = JSON.parse((await scored.runCommand('drift-guard-status')).text)
  const measured = after.subgoals.items[0]
  assert.equal(typeof measured.coverage, 'number', 'the item was scored')
  assert.ok(measured.considered > measured.anchors, 'and the scored row still counts its whole pool')
}
// 128. With nothing pinned the guard measures the latest human message, so the
// payload has to carry that brief: `goal` stays null (it reports the pin), and
// the sub-goal report names the text the ratios belong to.
{
  const brief = '1、补上登录页的深色模式。\n2、把设置页的下拉菜单换成开关。'
  const auto = harness({}, [user(brief, 'h1'), answer('深色模式补上了。', 'a1')], { commands: true })
  await auto.step()
  const seen = JSON.parse((await auto.runCommand('drift-guard-status')).text)
  assert.equal(seen.goal, null, 'nothing is pinned, so the goal cell stays automatic')
  assert.equal(seen.subgoals.goal, brief, 'and the report names the brief it measures')
  await auto.runCommand('drift-guard-goal', '只做深色模式')
  const pinned = JSON.parse((await auto.runCommand('drift-guard-status')).text)
  assert.equal(pinned.goal.text, '只做深色模式', 'a pinned goal is reported as itself')
  assert.equal(pinned.goal.manual, true, 'and the cell can tell it was set by hand')
}
// 129. A correction is fired by a count of unfinished items against
// `correctAfter`, not by the single-item streak that drives reminders. The
// ratio alone cannot say why this round produced one and the last did not.
{
  const brief = '1、补上登录页的深色模式。\n2、把设置页的下拉菜单换成开关。'
  const pick = (decision) => decision.messages.filter((message) => message.source?.kind === 'drift-guard' && /自动纠偏/.test(message.content[0].text))
  const fired = harness({}, [user(brief, 'h1'), answer('这一轮先看一下别的问题。', 'a1')])
  const body = pick(await fired.step())[0].content[0].text
  assert.match(body, /本轮未完成 2 条，达到 correctAfter 1/, 'the gate condition is stated with its numbers')
  const held = harness({ correctAfter: 5, correctEscalateAfter: 5 }, [user(brief, 'h1'), answer('这一轮先看一下别的问题。', 'a1')])
  assert.equal(pick(await held.step()).length, 0, 'below the gate the same round sends nothing')
}
// 130. A reminder carries its own derivation, but only the row of numbers
// reached the reader: the text the model read stayed inside the turn, so the
// comparison it makes could not be checked. The record keeps the text.
{
  const config = { remindAfter: 2, escalateAfter: 4 }
  const run = harness(config, [
    user(taskText, 'h1'),
    answer(driftText, 'a1'),
    answer(driftText, 'a2'),
  ], { commands: true })
  const decision = await run.step()
  assert.equal(decision.messages.length, 1, 'two drifting answers send one reminder')
  const status = JSON.parse((await run.runCommand('drift-guard-status')).text)
  assert.equal(status.reminderTotal, 1, 'the tally counts the reminder it sent')
  assert.equal(status.reminders.length, 1, 'and the text is kept for the reader')
  assert.equal(status.reminders[0].level, 'remind', 'with the level that fired')
  assert.match(status.reminders[0].text, /连续 2 条/u, 'the kept text is the one the model read')
  assert.equal(typeof status.reminders[0].round, 'number', 'the record names the round it belongs to')
  // The panel's clock reader parses strings, so the record it reads has to be
  // one: a raw epoch here printed a row header with a separator and no time.
  assert.equal(typeof status.reminders[0].at, 'string', 'the reminder keeps its time as the other records do')
  assert.ok(!Number.isNaN(new Date(status.reminders[0].at).getTime()), 'and that string is a readable time')
}
// 131. Compaction folds the task message away, and the guard holds the anchor
// it kept. Coverage is then measured against the pre-fold text, so the payload
// has to say so: the chips would otherwise read as scored against what the
// context holds now.
{
  const messages = [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const run = harness({ remindAfter: 3 }, messages, { commands: true })
  await run.step()
  assert.equal(JSON.parse((await run.runCommand('drift-guard-status')).text).stats.last.anchorHeld, false, 'an intact anchor is not held')
  // What a fold leaves behind: the task message is gone and a summary stands in
  // its place, so the anchor can only be carried over.
  messages.splice(0, 1, checkpoint('summary: refactor the benchmark harness', 'c1'))
  messages.push(user('继续。', 'h2'), answer(driftText, 'a3'))
  await run.step()
  const status = JSON.parse((await run.runCommand('drift-guard-status')).text)
  assert.equal(status.stats.last.anchorHeld, true, 'a folded anchor is reported as held')
  assert.equal(status.subgoals.goal, taskText, 'and the text it measures is still the pre-fold brief')
}
// 132. Under the default `checkTiming: 'deferred'` a round is scored at the
// start of the next request, so the row's clock time is not when the round
// ended. The payload has to carry that, or the panel pairs the percentage with
// the wrong round.
{
  const run = harness({}, [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')], { commands: true })
  await run.step()
  const status = JSON.parse((await run.runCommand('drift-guard-status')).text)
  assert.equal(status.config.checkTiming, 'deferred', 'the default scores a step later')
  assert.equal(status.log[0].assessedAt, 'next-step', 'and the row carries the moment it was measured')
  assert.equal(status.stats.last.assessedAt, 'next-step', 'the tally line carries it too')
}
// 133. A round below the correction gate records the comparison that kept it
// there: the body prints `undone` against `correctAfter` when it fires, and a
// row that stayed under the line has to carry the same two numbers.
{
  const brief = '1、补上登录页的深色模式。\n2、把设置页的下拉菜单换成开关。'
  const run = harness({ correctAfter: 2, correctEscalateAfter: 2 }, [user(brief, 'h1'), answer('深色模式已经补上，样式表里加了暗色变量。', 'a1')], { commands: true })
  await run.step()
  const decision = await run.step()
  assert.equal(decision.messages.length, 0, 'one unfinished item stays below a gate of two')
  const status = JSON.parse((await run.runCommand('drift-guard-status')).text)
  const row = status.log[0]
  assert.equal(row.finalAction, 'assess', 'the row reports a verdict, not a correction')
  assert.equal(row.requirements, 2, 'it counts the requirements the brief holds')
  assert.equal(row.undone, 1, 'and how many this round left unfinished')
  assert.equal(row.correctAfter, 2, 'with the gate they fell short of')
}
// 134. A brief longer than `subgoalMaxCount` loses its tail to the count
// limit. The panel named how many pieces were dropped but not the limit they
// fell over, so the count read like a property of the brief rather than a
// setting, and the correction said "the limit" without its number.
{
  const lines = Array.from({ length: 18 }, (_, index) => `${index + 1}、第${index + 1}项要求各自补一个界面元素。`)
  const brief = lines.join('\n')
  const run = harness({}, [user(brief, 'h1'), answer('这一轮先看一下别的问题。', 'a1')], { commands: true })
  const decision = await run.step()
  const status = JSON.parse((await run.runCommand('drift-guard-status')).text)
  assert.equal(status.subgoals.items.length, 16, 'the limit keeps sixteen pieces')
  assert.equal(status.subgoals.omitted, 2, 'and the report counts the two it dropped')
  assert.equal(status.config.subgoalMaxCount, 16, 'the limit itself travels with the report')
  const body = decision.messages.filter((message) => message.source?.kind === 'drift-guard' && /自动纠偏/.test(message.content[0].text))[0].content[0].text
  assert.match(body, /上限 16 段/, 'and the correction states the limit it applied')
}
// 135. The judge cell read only the answer-level fallback. The sub-goal recheck
// has its own counters, so a run whose every group call failed still showed
// "ready": the panel claimed a working semantic check while the one that feeds
// the sub-goal verdicts had answered nothing.
{
  const nearBrief = ['1、前视视频连续帧输入与时间戳对齐。', '2、前视视频的时间戳对齐。'].join('\n')
  const nearText = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  const round = harness(
    { anchorMinLength: 2 },
    [user(nearBrief, 'h1'), answer(nearText, 'a1')],
    { commands: true, webServer: true, stream: 'throw' },
  )
  await round.step()
  const route = round.routes.get('/drift-guard/status')
  const body = await (await route.resource(new Request('http://host/drift-guard/status?session=session-1'))).json()
  assert.equal(body.stats.judgeFallback, 0, 'the answer-level judge never ran, so it has nothing to blame')
  assert.ok(body.stats.subgoalJudgeFallback > 0, 'while the group recheck answered nothing')
  assert.equal(body.judge, 'degraded', 'so the cell does not call the check ready')
  assert.ok(body.judgeChecks.groupFallback > 0, 'and the payload names which check fell back')
  assert.ok(body.judgeChecks.groupCalled > 0, 'with the calls it did make, so the failure is not a check that never ran')
  // The stats command reads the same route and has to answer the same way. It
  // counted only the answer-level fallback, so this round printed `ready` on a
  // line whose document said `degraded` one call earlier.
  const line = await round.runCommand('drift-guard-stats')
  assert.match(line.text, /judge=degraded/, 'and the stats line does not call it ready either')
}
// 136. A rejected step never reaches the model, so the reminder it would have
// carried was not sent. The tally was bumped and the text kept before the step
// had run, so the panel counted a delivery that never happened.
{
  const messages = [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2')]
  const refused = harness({ remindAfter: 2, escalateAfter: 4 }, messages, { commands: true, next: { kind: 'reject' } })
  const decision = await refused.step()
  assert.deepEqual(decision, { kind: 'reject' }, 'the rejection passes through untouched')
  const status = JSON.parse((await refused.runCommand('drift-guard-status')).text)
  assert.equal(status.reminderTotal, 0, 'a reminder the step never carried is not counted')
  assert.equal(status.reminders.length, 0, 'and its text is not kept')
  assert.equal(status.stats.remindSent, 0, 'nor does the tally move')
  // The same round, allowed to run, is what makes those zeros mean something.
  const ran = harness({ remindAfter: 2, escalateAfter: 4 }, messages, { commands: true })
  assert.equal((await ran.step()).messages.length, 1, 'the same round does send a reminder when it runs')
  assert.equal(JSON.parse((await ran.runCommand('drift-guard-status')).text).reminderTotal, 1, 'and that one is counted')
}
// 137. The same for a correction: it was written into the history and counted
// as sent before the step ran, so a rejected step left a correction in the list
// the model had never read.
{
  const brief = '1、补上登录页的深色模式。\n2、把设置页的下拉菜单换成开关。'
  const messages = [user(brief, 'h1'), answer('这一轮先看一下别的问题。', 'a1')]
  const refused = harness({}, messages, { commands: true, next: { kind: 'reject' } })
  assert.deepEqual(await refused.step(), { kind: 'reject' })
  const status = JSON.parse((await refused.runCommand('drift-guard-status')).text)
  assert.equal(status.correctionTotal, 0, 'a correction the step never carried is not counted')
  assert.equal(status.corrections.length, 0, 'and it is not in the history')
  assert.equal(status.correction, null, 'nothing is left standing as the open correction')
  assert.equal(status.pending, null, 'and nothing is left queued for the next round')
  assert.equal(status.stats.correctSent, 0, 'nor does the tally move')
  const ran = harness({}, messages, { commands: true })
  await ran.step()
  const sent = JSON.parse((await ran.runCommand('drift-guard-status')).text)
  assert.equal(sent.correctionTotal, 1, 'the same round does count its correction when it runs')
  assert.equal(sent.corrections.length, 1, 'and keeps the text')
}

// 138. A scoring outage that ends must stop being reported. The panel reads
// `status.scoring`, so the host has to clear it on the next good read: the
// log-once latch is what keeps a repeating outage from spamming the log, but
// leaving it (and the stored failure) set would keep the panel calling a
// recovered guard dead.
{
  let fail = true
  const messages = [goal, drift1]
  const session = {
    id: 'session-outage',
    deriveMessages() {
      if (fail) throw new Error('history unavailable')
      return messages
    },
  }
  let handler
  let statusHandler
  const commandsByName = new Map()
  const logs = { warn: [], error: [], info: [] }
  const ctx = {
    on(event, fn) {
      if (event === 'agent/pre-step') handler = fn
      return () => {}
    },
    effect(fn) { fn(); return () => {} },
    inject(names, callback) {
      if (names[0] === 'commands') {
        callback({ commands: { register(def) { commandsByName.set(def.name, def); return () => {} } } })
      }
    },
    get() { return undefined },
    logger: {
      warn(message) { logs.warn.push(message) },
      error(message) { logs.error.push(message) },
      info(message) { logs.info.push(message) },
    },
  }
  apply(ctx, planConfig)
  const agent = { session, options: { provider: 'deepseek', model: 'deepseek-chat' } }
  const run = async () => handler({ agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  const status = async () => JSON.parse((await commandsByName.get('drift-guard-status').handler({ agent, rawInput: '', signal: new AbortController().signal })).text)
  await run()
  const broken = await status()
  assert.ok(broken.scoring !== null && typeof broken.scoring === 'object',
    'a guard whose reads fail reports the outage in the status')
  assert.match(broken.scoring.message, /history unavailable/, 'the outage names its cause')
  fail = false
  await run()
  const healed = await status()
  assert.equal(healed.scoring, null, 'a read that succeeds clears the outage the panel reads')
  assert.equal(logs.warn.filter((line) => /the guard is inactive/.test(line)).length, 1,
    'the log-once latch still only warns once across the outage')
}

// The number this file prints and the counts the README and the acceptance
// page restate are one fact with several exits. They are defined here once and
// every restatement is read back, so a stale copy fails a check instead of
// shipping. The acceptance page is the page a reader uses to check a promise
// against its evidence; a count there that no test reads is a claim that can
// drift for as long as nobody reruns it.
// The count is derived from this file's own text rather than written by hand:
// a hand-written number drifts every time a block is added (it had drifted by
// sixteen before this was written). A check block is a top-level brace block
// that contains at least one assertion; the derivation itself lives in such a
// block, so it counts itself, which keeps "the number of check blocks" and "the
// number this file runs" the same fact.
const SELF_SOURCE = readFileSync(fileURLToPath(import.meta.url), 'utf8')
const countCheckBlocks = (source) => {
  let depth = 0
  let open = null
  let found = 0
  for (const line of source.split('\n')) {
    if (line === '{' && depth === 0) open = { asserts: 0 }
    if (open !== null && /\bassert\.(ok|equal|match|deepEqual|throws|notEqual)\b/.test(line)) open.asserts += 1
    depth += (line.match(/{/g) || []).length - (line.match(/}/g) || []).length
    if (open !== null && line === '}' && depth === 0) {
      if (open.asserts > 0) found += 1
      open = null
    }
  }
  return found
}
const CHECK_COUNT = countCheckBlocks(SELF_SOURCE)
// A block that runs zero assertions would be invisible to the derivation, so
// the file states the other half of the same fact: every block it opens has to
// assert something, or the count it prints is not the count of checks it runs.
const emptyBlocks = (() => {
  let depth = 0
  let open = null
  const empty = []
  const lines = SELF_SOURCE.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '{' && depth === 0) open = { start: index + 1, asserts: 0 }
    if (open !== null && /\bassert\.(ok|equal|match|deepEqual|throws|notEqual)\b/.test(line)) open.asserts += 1
    depth += (line.match(/{/g) || []).length - (line.match(/}/g) || []).length
    if (open !== null && line === '}' && depth === 0) {
      if (open.asserts === 0) empty.push(open.start)
      open = null
    }
  }
  return empty
})()
assert.deepEqual(emptyBlocks, [],
  `every check block asserts something; blocks at lines ${emptyBlocks.join(', ')} would be counted as no check at all`)
// The count is only a count of checks if each block can be cited. A block whose
// number is missing, or whose number another block already took, makes "Check N"
// a reference a reader cannot resolve: it can point at two claims or at none, and
// a page citing it would be resting on whichever block a grep happened to print
// first. Both are derived here from the same source the count is derived from.
const numberedBlocks = (() => {
  let depth = 0
  let open = null
  const found = []
  const lines = SELF_SOURCE.split('\n')
  const header = /^\/\/\s*(?:Check\s+)?(\d+)([a-z]?)[.:]/
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '{' && depth === 0) open = { start: index + 1, asserts: 0, header: null }
    if (open !== null && /\bassert\.(ok|equal|match|deepEqual|throws|notEqual)\b/.test(line)) open.asserts += 1
    depth += (line.match(/{/g) || []).length - (line.match(/}/g) || []).length
    if (open !== null && line === '}' && depth === 0) {
      if (open.asserts > 0) {
        for (let back = open.start - 2; back >= 0 && /^\/\//.test(lines[back]); back -= 1) {
          const match = header.exec(lines[back])
          if (match !== null) open.header = { id: `${Number(match[1])}${match[2]}`, base: Number(match[1]), suffix: match[2], line: back + 1 }
        }
        open.blockLine = open.start
        found.push(open)
      }
      open = null
    }
  }
  return found
})()
const unnumbered = numberedBlocks.filter((block) => block.header === null).map((block) => block.blockLine)
assert.deepEqual(unnumbered, [],
  `every counted block carries a number a page can cite; blocks at lines ${unnumbered.join(', ')} have none`)
const idOwners = new Map()
for (const block of numberedBlocks) {
  const owners = idOwners.get(block.header.id) || []
  owners.push(block.header.line)
  idOwners.set(block.header.id, owners)
}
const sharedIds = [...idOwners].filter(([, lines]) => lines.length > 1)
  .map(([id, lines]) => `${id} at lines ${lines.join(', ')}`)
assert.deepEqual(sharedIds, [],
  `each number names one block; ${sharedIds.join('; ')} name more than one, so a citation to them is ambiguous`)
const plainIds = new Set(numberedBlocks.filter((block) => block.header.suffix === '').map((block) => block.header.base))
const orphanSuffixes = numberedBlocks.filter((block) => block.header.suffix !== '' && plainIds.has(block.header.base) === false)
  .map((block) => `${block.header.id} at line ${block.header.line} without its base ${block.header.base}`)
assert.deepEqual(orphanSuffixes, [],
  `a lettered number keeps its base block; ${orphanSuffixes.join('; ')} lost it`)
const COUNT_WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven',
  'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve']

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
assert.match(readme, new RegExp(`syntax \\+ ${CHECK_COUNT} unit checks`),
  'the README states the check count this file prints')
const layerCommands = readme
  .split('\n')
  .filter((line) => /^(cd plugins\/dsh-drift-guard && (npm run check|node test\/)|node --import tsx\/esm plugins\/dsh-drift-guard\/)/.test(line))
assert.match(readme, new RegExp(`${COUNT_WORDS[layerCommands.length]}\\b`),
  'the README counts the layers it lists')

// The two notes split that list: the ones needing nothing carry no `tsx` and no
// repository-root `cd`, the rest run from the root. Both counts are derived from
// the same list the headline is derived from, so a layer moving between the two
// notes cannot leave an old number behind. The notes write their numbers in
// lower case inside a sentence, which is why the words are matched case-blind.
const localLayers = layerCommands.filter((line) => !/tsx\/esm|git rev-parse/.test(line))
const rootLayers = layerCommands.length - localLayers.length
const noteCount = (marker, count, what) => {
  const line = readme.split('\n').find((it) => it.includes(marker))
  assert.ok(line !== undefined, `the README states how many layers ${what}`)
  assert.match(line, new RegExp(`\\b${COUNT_WORDS[count]}\\b`, 'i'),
    `the README's note on the layers ${what} counts the layers it lists`)
}
noteCount('need nothing;', localLayers.length, 'need nothing')
noteCount('below them run from the repository root', rootLayers, 'below them run from the repository root')
noteCount('below need the repository root', rootLayers, 'below need the repository root')

// The number a page cites is only a citation if the block it names is the only
// block with that number. That rule holds in this file (asserted above), and the
// README has to say it holds, or the next reader is left assuming a number is
// unique without anything having checked it. Kept as one marker so the sentence
// moving elsewhere fails here instead of passing silently.
assert.ok(readme.includes('each number names exactly one block'),
  'the README states that a check number identifies one block')

// The acceptance page restates the same run output on every row. It is read
// back here for the reason above: six rows were still printing the old count.
for (const file of ['../docs/ACCEPTANCE.md', '../docs/ACCEPTANCE.zh.md']) {
  const page = readFileSync(new URL(file, import.meta.url), 'utf8')
  for (const match of page.matchAll(/drift-guard: (\d+) checks passed/g)) {
    assert.equal(Number(match[1]), CHECK_COUNT,
      `${file} restates the check count this file prints`)
  }
  assert.ok(page.includes(`drift-guard: ${CHECK_COUNT} checks passed`),
    `${file} carries at least one run of it`)
}

// 138b. The same page used to hand three settled questions to a human reader: it
// said only a browser could show the badge number, the struck and solid anchors,
// and the dash before anything was measured. `test/panel.mjs` decides all three
// without a browser, so that paragraph understated what a machine proves and
// told the reader to check work that is already checked. What is left for a
// person is layout, and the page has to say so while naming the test that
// settles the rest; otherwise the same stale list comes back, because nothing
// reads that paragraph.
{
  for (const [file, layout, panelTest] of [
    ['../docs/ACCEPTANCE.md', ['wrapping', 'scroll'], 'test/panel.mjs'],
    ['../docs/ACCEPTANCE.zh.md', ['折行', '滚'], 'test/panel.mjs'],
  ]) {
    const page = readFileSync(new URL(file, import.meta.url), 'utf8')
    const marker = page.includes('What no machine here can prove')
      ? 'What no machine here can prove'
      : '没被机器证明的部分'
    assert.ok(page.includes(marker), `${file} has a section for what no machine proves`)
    // Only the section itself: the rerun list below it names every test, so a
    // slice to the end of the page would satisfy the check by accident.
    const from = page.indexOf(marker)
    const end = page.indexOf('\n## ', from + marker.length)
    assert.ok(end > from, `${file} closes that section with another heading`)
    const section = page.slice(from, end)
    assert.ok(section.includes(panelTest),
      `${file} names the test that settles the panel decisions a reader acts on`)
    for (const word of layout) {
      assert.ok(section.includes(word),
        `${file} keeps the layout question, which is what a person still has to look at`)
    }
    assert.equal(/four things|四项/.test(section), false,
      `${file} does not claim four things need a person when three of them are asserted without a browser`)
  }
}

// 139. A page that cites a check by number cites a block that exists. The
// uniqueness rule above keeps two blocks from sharing a number, but it says
// nothing about the numbers a page actually prints: a page citing "Check 101"
// when no block carries 101 reads as a citation and resolves to nothing. The
// ids are read from the same map the count comes from, so a renumbered block
// fails here instead of leaving its citations pointing at empty space.
{
  const cited = []
  for (const file of ['../README.md', '../docs/ACCEPTANCE.md', '../docs/ACCEPTANCE.zh.md',
    '../docs/DETAIL.md', '../docs/DETAIL.zh.md']) {
    const page = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const match of page.matchAll(/(?:Check|\u68c0\u67e5)\s+(\d+[a-z]?)/g)) {
      cited.push({ file, id: match[1] })
    }
  }
  const known = new Set(idOwners.keys())
  const dangling = cited.filter((it) => known.has(it.id) === false)
    .map((it) => `${it.id} cited by ${it.file} names no block`)
  assert.deepEqual(dangling, [],
    `every number a page cites names a block; ${dangling.join('; ')}`)
  assert.ok(cited.length > 0,
    'the pages cite at least one check by number, so this rule has something to hold')
}

// 140. The acceptance page described the status route's reachability, and the
// sentence had gone stale: it said an anonymous request in a development
// session is still 404, so the route layer was unobservable from this side.
// `test/host-check.mts` mounts the plugin on a real WebServer and shows the
// opposite — the route answers 401 (a host with an admission provider) or 503
// (one without), and only an unknown path answers 404. Nothing read that
// sentence, so it drifted while every other claim on the page stayed pinned.
// Asserted here so the old wording fails instead of reading as current.
{
  for (const [file, stale, needs] of [
    ['../docs/ACCEPTANCE.md', ['is still 404', 'so the route layer is not observable'],
      ['test/host-check.mts', '401', '503', 'not 404']],
    ['../docs/ACCEPTANCE.zh.md', ['仍是 404', '路由这一层在开发侧看不到'],
      ['test/host-check.mts', '401', '503', '不是 404']],
  ]) {
    const page = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const word of stale) {
      assert.equal(page.includes(word), false,
        `${file} does not still say the status route answers 404 in a development session`)
    }
    for (const word of needs) {
      assert.ok(page.includes(word),
        `${file} names ${word}, which is what the host check observed`)
    }
  }
}

// 141. The acceptance page opens by naming the moment its last column was
// observed, and nothing read that moment: it stayed at a run from before the
// code it reports on, so the page claimed a freshness it no longer had. A
// timestamp alone cannot say which code it saw, so the moment is recorded
// beside the two source digests it belongs to: `scripts/observe.mjs` writes
// both, and this check holds the page, the record and the files together. A
// digest is used instead of a modification time because restoring a backup
// touches a file without changing it, and a check that goes red for that is
// reporting the clock, not the code.
{
  const record = JSON.parse(readFileSync(new URL('../docs/observed.json', import.meta.url), 'utf8'))
  assert.equal(typeof record.at, 'string', 'the observation record names its moment')
  assert.equal(Number.isNaN(Date.parse(record.at)), false, 'the recorded moment parses')
  const lines = []
  for (const file of ['../docs/ACCEPTANCE.md', '../docs/ACCEPTANCE.zh.md']) {
    const page = readFileSync(new URL(file, import.meta.url), 'utf8')
    const found = [...page.matchAll(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00)\b/g)]
    assert.equal(found.length, 1, `${file} names the moment of its last run, exactly once`)
    assert.equal(found[0][1], record.at,
      `${file} prints the moment the observation record holds`)
    lines.push(file)
  }
  for (const source of ['../index.js', '../client.js']) {
    const name = source.slice(3)
    const digest = createHash('sha256').update(readFileSync(new URL(source, import.meta.url))).digest('hex')
    assert.equal(record.files?.[name], digest,
      `${source} is the file this page was observed against; run node scripts/observe.mjs after changing it`)
  }
  // The page has to say the moment is read back. Otherwise the next reader
  // treats the timestamp as a note nobody checks and stops updating it, which is
  // how the run it named went stale in the first place.
  for (const [file, said] of [
    ['../docs/ACCEPTANCE.md', 'together with the moment above it'],
    ['../docs/ACCEPTANCE.zh.md', '上面这个时刻'],
  ]) {
    const page = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.ok(page.includes(said),
      `${file} says the moment is read back too, not just the check counts`)
  }
  assert.equal(lines.length, 2, 'both languages of the acceptance page carry the moment')
  // A rule a reader cannot act on is a rule that lasts one round: the page names
  // a moment, so the README has to name the command that writes it. Written as
  // one marker each so moving the sentence out of the README fails here.
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  for (const said of ['scripts/observe.mjs', 'docs/observed.json']) {
    assert.ok(readme.includes(said),
      `the README names ${said}, so a reader can refresh the moment the page reports`)
  }
}


// 142. The README lists the layers; the acceptance page lists the commands that
// rerun them. The page's block had drifted: it left out the deployment
// diagnostic, so a reader who reran from the page ran every layer but that one
// and had no way to notice. Both lists are read here and compared as the set of
// test files they name, derived from the same regex the layer headline uses.
{
  const testFiles = (lines) => {
    const found = []
    for (const line of lines) {
      // `npm test` is the first layer, and the README names it by its script.
      if (/\bnpm test\b/.test(line)) found.push('test/run.mjs')
      for (const match of line.matchAll(/test\/([A-Za-z0-9._-]+)/g)) found.push(`test/${match[1]}`)
    }
    return found
  }
  const listed = new Set(testFiles(readme.split('\n')
    .filter((line) => /^(cd plugins\/dsh-drift-guard && (npm run check|node test\/)|node --import tsx\/esm plugins\/dsh-drift-guard\/)/.test(line))))
  assert.ok(listed.size > 5, 'the README names more than five layers, so this comparison has a subject')
  for (const file of ['../docs/ACCEPTANCE.md', '../docs/ACCEPTANCE.zh.md']) {
    const page = readFileSync(new URL(file, import.meta.url), 'utf8')
    const block = /```sh\n([\s\S]*?)```/.exec(page)
    assert.ok(block !== null, `${file} carries the block that reruns the layers`)
    const rerun = new Set(testFiles(block[1].split('\n')))
    const leftOut = [...listed].filter((name) => rerun.has(name) === false)
    const extra = [...rerun].filter((name) => listed.has(name) === false)
    assert.deepEqual(leftOut, [],
      `${file} reruns every layer the README lists; ${leftOut.join(', ')} is left out`)
    assert.deepEqual(extra, [],
      `${file} reruns only layers the README lists; ${extra.join(', ')} is not one of them`)
  }
}

// 143. The panel is a second reader of one object. Nothing held the two sides
// together: `statusPayload()` could rename or drop a field and every panel cell
// that read it would print an empty string or a dash, which is also what a field
// with no data prints. The reads below are taken from `client.js` itself, so a
// key added to the panel and never produced fails here instead of rendering
// blank in a live host.
{
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const panel = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const readmeSource = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  // The payload is one object literal inside `statusPayload`; its top-level keys
  // sit at six spaces and the config block's own keys at eight.
  const start = index.indexOf('const statusPayload = (session) => {')
  assert.ok(start !== -1, 'the status payload is still built in one place')
  const end = index.indexOf('\n  }\n', start)
  assert.ok(end > start, 'the status payload still closes at its own indent')
  const body = index.slice(start, end)
  const topLevel = new Set()
  for (const match of body.matchAll(/^      ([A-Za-z_]\w*):/gm)) topLevel.add(match[1])
  const configStart = body.indexOf('      config: {')
  const configEnd = body.indexOf('\n      },', configStart)
  assert.ok(configStart !== -1 && configEnd > configStart, 'the payload still carries one config block')
  const configKeys = new Set()
  for (const match of body.slice(configStart, configEnd).matchAll(/^        ([A-Za-z_]\w*):/gm)) configKeys.add(match[1])
  assert.ok(topLevel.size > 10 && configKeys.size > 10,
    'both levels of the payload are large enough for this comparison to mean something')
  // What the panel asks for: `status.X`, `status?.X`, and the same under
  // `.config`. A read the payload does not produce is an undefined cell.
  const reads = (pattern) => {
    const found = new Set()
    for (const match of panel.matchAll(pattern)) found.add(match[1])
    return [...found].sort()
  }
  const wantsTop = reads(/\bstatus\??\.([A-Za-z_]\w*)/g).filter((key) => key !== 'config')
  const wantsConfig = reads(/\bstatus\??\.config\??\.([A-Za-z_]\w*)/g)
  assert.ok(wantsTop.length > 10 && wantsConfig.length > 5,
    'the panel reads enough of the payload for the comparison to have a subject')
  const missingTop = wantsTop.filter((key) => topLevel.has(key) === false)
  const missingConfig = wantsConfig.filter((key) => configKeys.has(key) === false)
  assert.deepEqual(missingTop, [],
    `every field the panel reads is one the payload produces; ${missingTop.join(', ')} is read and never sent, so its cell renders as data that is missing`)
  assert.deepEqual(missingConfig, [],
    `every config field the panel reads is one the payload produces; ${missingConfig.join(', ')} is read and never sent`)
  // The config block itself has to travel, because the panel reaches through it.
  assert.ok(topLevel.has('config'), 'the payload sends the config block the panel reads through')
  // A rule nobody can find is a rule that lasts one round: the README says the
  // panel is held to the payload, so a reader knows the contract is checked.
  assert.ok(readmeSource.includes('every field `client.js` reads'),
    'the README says the panel is held to the payload it reads from')
}

// 144. A brief that grows mid-run keeps the ledger of what was already
// finished. Replacing the text starts a new book and drops it, which is why the
// command's other form exists: `+ ...` appends to the book that is already set.
// Without it, adding one requirement halfway through would restart the list and
// report every finished requirement as outstanding again. The round after the
// change deliberately does not redo the finished work: that is what tells a
// carried ledger from one re-earned by the answer that happens to be scored.
{
  const brief = [
    '1、A线按论文式三维公路曲面方程建立超定方程组求解。',
    '2、C线只做离面异常检测剔点。',
  ].join('\n')
  const finished = 'A线按论文式三维公路曲面方程建立超定方程组求解，方程组已按论文公式建立并求解完成。'
  // The scored answer is deliberately unrelated to every item: an answer that
  // happened to repeat the finished sentence would re-earn it and hide whether
  // the ledger survived, which is the only question this check asks.
  const laterRound = driftText
  for (const [form, label] of [['+ 3、补上单元测试。', 'appending'], [`${brief}\n3、补上单元测试。`, 'replacing']]) {
    const messages = [user(brief, 'h1'), answer(finished, 'a1')]
    const { step, runCommand } = harness({ anchorMinLength: 2 }, messages, { commands: true })
    await runCommand('drift-guard-goal', brief)
    await step()
    const before = JSON.parse((await runCommand('drift-guard-status')).text)
    assert.equal(before.subgoals.items[0].done, true, `${label}: the first requirement is on the ledger before the book changes`)
    await runCommand('drift-guard-goal', form)
    // A new human message starts the next round: without it every answer still
    // belongs to the round that began before the book changed, and its text is
    // read again — which would credit the old sentence regardless of the ledger.
    messages.push(user('继续推进下一段。', 'h2'), answer(laterRound, 'a2'))
    await step()
    const after = JSON.parse((await runCommand('drift-guard-status')).text)
    assert.equal(after.subgoals.total, 3, `${label}: the list grows by the added requirement`)
    // The one fact that separates the two forms: the ledger. Appending keeps the
    // key the finished item was written under, replacing drops the whole map.
    assert.equal(after.subgoals.items[0].done, form.startsWith('+'),
      form.startsWith('+')
        ? 'an appended book keeps the requirement finished that was finished before it grew'
        : 'a replaced book carries no ledger from the old one')
    assert.equal(after.subgoals.items[2].done, false, `${label}: the added requirement starts unfinished`)
    // The round that arrives after the change genuinely did not do the added
    // line, so one miss is the honest count for it in both forms. What the form
    // decides is the item that was finished before: carrying it keeps its count
    // at zero, dropping the ledger makes this round its first miss.
    assert.equal(after.subgoals.items[2].missStreak, 1, `${label}: the added requirement counts this round's miss`)
    assert.equal(after.subgoals.items[0].missStreak, form.startsWith('+') ? 0 : 1,
      form.startsWith('+')
        ? 'the carried ledger keeps the finished item off the miss count'
        : 'the dropped ledger makes the finished item a miss again')
    // The carried item keeps the round it was finished in, which is the fact the
    // correction reads when it files a finished requirement as already done.
    assert.equal(typeof after.subgoals.items[0].done, 'boolean', `${label}: the row still reports whether it is done`)
  }
  // The reply names which form ran, so the panel can say `appended` rather than
  // `saved` for a book that only grew.
  const texts = harness({ anchorMinLength: 2 }, [user(brief, 'h1')], { commands: true })
  assert.match((await texts.runCommand('drift-guard-goal', brief)).text, /goal set \(\d+ chars\)/)
  assert.match((await texts.runCommand('drift-guard-goal', '+ 补上单元测试。')).text, /goal extended \(\d+ chars\)/)
  // A bare `+` says what to type instead of appending nothing to the book.
  assert.match((await texts.runCommand('drift-guard-goal', '+')).text, /to extend the goal/,
    'the empty append names the form that would work')
  assert.equal(JSON.parse((await texts.runCommand('drift-guard-status')).text).goal.text,
    `${brief}\n补上单元测试。`, 'and it leaves the book alone')
  // With no book set there is nothing to extend, so `+` is just the first line.
  const fresh = harness({ anchorMinLength: 2 }, [user(brief, 'h1')], { commands: true })
  assert.match((await fresh.runCommand('drift-guard-goal', '+ 补上单元测试。')).text, /goal set \(\d+ chars\)/,
    'an append with no book sets the first one')
  assert.equal(JSON.parse((await fresh.runCommand('drift-guard-status')).text).goal.text, '补上单元测试。',
    'and the leading plus is not part of the text')
}

// 145. The stored form of a session record carries data only: the live Agent is
// dropped, Maps become pairs and Sets become lists, and reading the record back
// restores the same ledger. A stored Agent would keep a disposed one reachable,
// and a Map written as JSON would come back as an empty object.
{
  const record = {
    agent: { session: { id: 's' } },
    goalOverride: { id: 'manual:1', text: 'brief', markId: 'h1' },
    tally: { totalCheck: 2, correctSent: 1 },
    itemDone: new Map([['0|first', 'h1'], ['1|second', 'h1']]),
    itemMisses: new Map([['third', 2]]),
    itemStrikes: new Map([['forbid|keep deps', 1]]),
    violatedSeen: new Set(['2|keep deps']),
    subgoalVerdicts: new Map([['g1|0', { verdict: 'reached' }]]),
    correction: { text: 'body', at: 'now' },
    corrections: [{ text: 'body', at: 'now' }],
    correctionCount: 1,
    debounce: { correction: { fingerprint: 'abc', answerCount: 1, at: 1, round: 'h1' } },
  }
  const stored = serializeRecordForTests('s1', record)
  assert.equal(stored.fields.sessionId, 's1', 'the record is stored under its session id')
  assert.equal('agent' in stored.fields, false, 'the live Agent is not stored')
  assert.deepEqual(stored.maps.itemDone, [['0|first', 'h1'], ['1|second', 'h1']], 'a Map is stored as pairs')
  assert.deepEqual(stored.sets.violatedSeen, ['2|keep deps'], 'a Set is stored as a list')
  const back = deserializeRecordForTests('s1', JSON.parse(JSON.stringify(stored)))
  assert.equal(back.agent, undefined, 'nothing restores an Agent')
  assert.equal(back.itemDone instanceof Map, true, 'the pairs come back as a Map')
  assert.equal(back.itemDone.get('1|second'), 'h1', 'and hold the same round')
  assert.equal(back.violatedSeen instanceof Set, true, 'the list comes back as a Set')
  assert.equal(back.goalOverride.text, 'brief', 'the goal is restored')
  assert.equal(back.tally.totalCheck, 2, 'the tallies are restored')
  assert.equal(back.debounce.correction.round, 'h1', 'and so is the debounce mark')
  assert.equal(deserializeRecordForTests('s1', { version: 99, fields: {} }), null,
    'a record from another format is dropped instead of read as this one')
  assert.equal(deserializeRecordForTests('s1', null), null, 'and so is a missing one')
}

// 146. One judgement is sent once per round. The reading it was keyed to is
// what counts, not the words: nine corrections of one drifting round in the
// session this rule was measured on had nine distinct bodies and one reading.
{
  const record = {}
  const now = 1_000_000
  const book = '把守卫的三个尺度分开'
  assert.equal(debounceVerdictForTests(record, 'correction', 'reading', book, now, 'r1'), 'new',
    'nothing sent yet, so nothing to suppress')
  noteDebounceForTests(record, 'correction', 'reading', book, 1, now, 'r1')
  assert.equal(debounceVerdictForTests(record, 'correction', 'reading', book, now + 1000, 'r1'), 'repeat',
    'the same reading is the message the model already read')
  assert.equal(debounceVerdictForTests(record, 'correction', 'reading', book, now + 600_000, 'r1'), 'repeat',
    'and one answer that leaves the reading where it was does not reopen the gate')
  assert.equal(debounceVerdictForTests(record, 'correction', 'reading', book, now + 1000, 'r2'), 'new',
    'a new round is not a repeat, even when the reading matches')
  assert.equal(debounceVerdictForTests(record, 'correction', 'moved', book, now + 1000, 'r1'), 'cooling',
    'a reading that moved inside the window waits its turn')
  assert.equal(debounceVerdictForTests(record, 'correction', 'moved', book, now + debounceCooldownForTests, 'r1'), 'new',
    'past the window it goes out')
  assert.equal(debounceVerdictForTests(record, 'correction', 'reading', '换了一本书', now + 1000, 'r1'), 'new',
    'a different book is a different subject, not a repetition')
  assert.equal(debounceVerdictForTests(record, 'reminder', 'reading', book, now + 1000, 'r1'), 'new',
    'the reminder keeps a mark of its own')
}

// 146b. Two bodies written from the same reading carry the same signature, and
// a body that names different numbers carries a different one. This is the
// difference the rule rests on: the words move every step, the reading does not.
{
  const book = '把守卫的尺度分开'
  const reading = { reached: 0, total: 10, items: [], frontier: { text: '检查此会话' } }
  const sameReading = { reached: 0, total: 10, items: [], frontier: { text: '检查此会话' } }
  const moved = { reached: 1, total: 10, items: [], frontier: { text: '检查此会话' } }
  assert.equal(
    judgementPrintForTests(book, reading, reading.frontier, 'correction'),
    judgementPrintForTests(book, sameReading, sameReading.frontier, 'correction'),
    'the same reading signs the same however the body is phrased',
  )
  assert.notEqual(
    judgementPrintForTests(book, reading, reading.frontier, 'correction'),
    judgementPrintForTests(book, moved, moved.frontier, 'correction'),
    'a reading that moved signs differently',
  )
  assert.notEqual(
    judgementPrintForTests(book, reading, reading.frontier, 'correction'),
    judgementPrintForTests(book, reading, { text: '只做这一条' }, 'correction'),
    'pointing at a different item signs differently',
  )
  assert.notEqual(
    judgementPrintForTests(book, reading, reading.frontier, 'correction'),
    judgementPrintForTests('换了一本书', reading, reading.frontier, 'correction'),
    'another book signs differently at the same counts',
  )
  assert.notEqual(
    judgementPrintForTests(book, reading, reading.frontier, 'reminder:escalate'),
    judgementPrintForTests(book, reading, reading.frontier, 'reminder:remind'),
    'an escalation is not swallowed by the reminder it escalated from',
  )
}

// 147. A finished requirement survives a re-order: the ledger is looked up by
// text as well as by position, so a round that moved the same requirement to
// another index does not read it as never done.
{
  const record = { itemDone: new Map([['0|first requirement', 'h1']]) }
  const assessment = {
    items: [
      { index: 0, text: 'second requirement', polarity: 'require', measurable: true, reached: false },
      { index: 1, text: 'first requirement', polarity: 'require', measurable: true, reached: true },
    ],
  }
  noteProgressForTests(record, assessment, 'h2')
  assert.equal(assessment.items[1].done, true, 'the moved requirement is still on the ledger')
  assert.equal(assessment.items[0].done, false, 'and the one never reached is not')
  assert.equal(assessment.done, 1, 'the global count follows the ledger, not the round')
  assert.equal(record.itemDone.get('1|first requirement'), 'h2', 'the new position is recorded too')
  const forbidding = { items: [{ index: 0, text: 'first requirement', polarity: 'forbid', measurable: true, reached: false, violated: true }] }
  noteProgressForTests({ itemDone: new Map([['0|first requirement', 'h1']]) }, forbidding, 'h2')
  assert.equal(forbidding.items[0].done, false, 'a kept prohibition is never work done')
}

// 148. The storage domain is the durable copy: one instance writes the record it
// scored, and the next instance reads that state back before it scores anything.
// A plugin that only kept the map would answer the second instance with a fresh
// record and report a session that never ran.
{
  const store = { records: new Map(), puts: [], specs: [] }
  const first = harness({ correct: false }, [goal, drift1, drift2, drift3], { storageDomain: true, storage: store })
  await first.step()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(store.puts.length > 0, true, 'the step wrote the session record to the domain')
  assert.equal(store.specs[0].name, 'drift_guard', 'the domain is the one this plugin declares')
  const stored = store.puts.at(-1)[1]
  assert.equal(stored.fields.sessionId, 'session-1', 'the record is stored under the session id')
  assert.equal('agent' in stored.fields, false, 'the live Agent stays out of storage')
  assert.equal(stored.fields.tally.totalCheck >= 1, true, 'the tally travels with the record')

  const second = harness({ correct: false }, [goal, drift1, drift2, drift3], { storageDomain: true, storage: store, commands: true })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const status = JSON.parse((await second.runCommand('drift-guard-status')).text)
  assert.equal(status.stats.totalCheck, 1, 'the next instance starts from the stored tally, not from zero')
}

// 149. The status document carries both readings even when the brief is the
// anchor rather than a manual goal, which is the common case: a session that
// never set one still renders the panel from a scored report.
{
  const first = harness({ recovery: 'remind', correct: false }, [goal, drift1, drift2, drift3], { commands: true })
  await first.step()
  const status = JSON.parse((await first.runCommand('drift-guard-status')).text)
  assert.equal('roundReached' in status.subgoals, true, 'the round reading is always present')
  assert.equal('globalDone' in status.subgoals, true, 'the ledger reading is always present')
  assert.equal(status.subgoals.globalDone, status.subgoals.done, 'the ledger reading is the stored ledger')
}

// 150. A stored record this version cannot read is rejected on the way in, so
// the backend moves the file aside and the domain still opens. Accepting it
// would mean hydrating a session from a record whose fields mean something else.
{
  const good = serializeRecordForTests('session-good', { tally: { totalCheck: 1 } })
  assert.equal(persistRecordSchemaForTests.parse(good).version, 1, 'a record this version wrote is accepted')
  assert.throws(() => persistRecordSchemaForTests.parse('nope'), /not an object/, 'a bare string is rejected')
  assert.throws(() => persistRecordSchemaForTests.parse(null), /not an object/, 'null is rejected')
  assert.throws(() => persistRecordSchemaForTests.parse({ version: 2, fields: {} }), /not 1/, 'another version is rejected')
  assert.throws(() => persistRecordSchemaForTests.parse({ version: 1, fields: null }), /no fields object/, 'a record without fields is rejected')
}

// 151. Two sessions in one process share nothing: a goal, a tally and a decision
// log belong to the session that produced them. A plugin keyed by anything but
// the session id would let one conversation's numbers answer another's panel.
{
  const first = harness({ recovery: 'remind', correct: false }, [goal, drift1, drift2], { commands: true })
  await first.step()
  const own = JSON.parse((await first.runCommand('drift-guard-status')).text)
  assert.equal(own.stats.totalCheck, 1, 'the first session scored its own round')

  const elsewhere = { id: 'session-elsewhere', deriveMessages: () => [user(taskText, 'z1')] }
  const other = { session: elsewhere, options: { provider: 'deepseek', model: 'deepseek-chat' } }
  const before = JSON.parse((await first.runCommand('drift-guard-status', '', other)).text)
  assert.equal(before.stats.totalCheck, 0, 'a second session starts at zero')
  assert.equal(before.goal, null, 'and inherits no goal')
  assert.deepEqual(before.log, [], 'and no decision log')
  assert.equal(before.subgoals.total, 0, 'and no sub-goal list of the first session')

  // A goal typed for one session is invisible to the other.
  await first.runCommand('drift-guard-goal', '只推进 A 线的方程核对。')
  assert.match((await first.runCommand('drift-guard-goal', '', other)).text, /no manual goal/,
    'the second session has no goal of its own')
  assert.match((await first.runCommand('drift-guard-goal')).text, /A 线的方程核对/,
    'and the first keeps the one it set')

  // Scoring the second session leaves the first's counters untouched.
  await first.handler({ agent: other, turn: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [] }))
  const second = JSON.parse((await first.runCommand('drift-guard-status', '', other)).text)
  assert.equal(second.stats.totalCheck, 1, 'the second session counted its own round')
  const again = JSON.parse((await first.runCommand('drift-guard-status')).text)
  assert.equal(again.stats.totalCheck, 1, 'the first session still reports only its own')
  assert.equal(again.goal.text, '只推进 A 线的方程核对。', 'and keeps its own goal')

  await first.runCommand('drift-guard-switch', 'off')
  assert.equal((await first.runCommand('drift-guard-switch', '', other)).text, 'on')
  assert.deepEqual((await first.step()).messages, [])
  first.turnEnd(2)
  const paused = JSON.parse((await first.runCommand('drift-guard-status')).text)
  assert.equal(paused.config.sessionEnabled, false)
  assert.deepEqual(paused.stats, again.stats)
  assert.deepEqual(paused.goal, again.goal)
  assert.deepEqual(paused.log, again.log)
  await first.runCommand('drift-guard-switch', 'on')
  await first.step()
  assert.equal(JSON.parse((await first.runCommand('drift-guard-status')).text).stats.totalCheck, 2)

  const store = { records: new Map(), puts: [], specs: [] }
  const boot = () => harness({ checkTiming: 'immediate', recovery: 'remind', correct: false },
    [goal, drift1, drift2], { commands: true, storageDomain: true, storage: store })
  const live = boot()
  await live.handler({ agent: live.agent, turn: 1, signal: new AbortController().signal }, async () => {
    await live.runCommand('drift-guard-switch', 'off')
    return { kind: 'enter', messages: [] }
  }).then(result => assert.deepEqual(result.messages, []))
  await new Promise(resolve => setImmediate(resolve))
  const reopened = boot()
  await new Promise(resolve => setImmediate(resolve))
  const read = async () => JSON.parse((await reopened.runCommand('drift-guard-status')).text)
  const saved = await read()
  assert.equal(saved.config.sessionEnabled, false)
  reopened.commit(drift2)
  reopened.turnEnd(1)
  assert.deepEqual((await reopened.step()).messages, [])
  assert.deepEqual(await read(), saved)
  await reopened.runCommand('drift-guard-switch', 'on')
  assert.equal((await reopened.step()).messages.length, 1)
}

// 152. Reasoning is its own drift signal. An answer can still echo the task
// words while the working text behind it has left the task; the two texts are
// never mixed, because reasoning quotes task words and would raise the
// coverage the answer is measured by.
{
  const brief = '把缓存层改成按 session 失效，并补上单元测试。'
  const said = '缓存层现在按 session 失效，单元测试覆盖了失效和命中两条路径。'
  const watched = (thinking, id) => ({
    role: 'assistant', source: { kind: 'model' }, id,
    content: [{ type: 'reasoning', text: thinking }, { type: 'text', text: said }],
  })
  const away = '今天天气不错，来聊聊音乐与诗歌的韵律，也可以聊聊摄影构图；节奏与调式从古典到现代都值得展开，每一种都能写成一本书。'
  const drifted = harness({}, [user(brief, 'h1'), watched(away, 'a1'), watched(away, 'a2')], { commands: true })
  const decision = await drifted.step()
  assert.equal(decision.messages.length, 1, 'two low-overlap reasoning texts send one reminder')
  assert.match(decision.messages[0].content[0].text, /思考过程/u, 'the wording names the reasoning text, not the answers')
  const status = JSON.parse((await drifted.runCommand('drift-guard-status')).text)
  assert.equal(status.log[0].reminder, 'reasoning', 'the decision row records the rule that fired')
  assert.equal(status.log[0].streak, 0, 'the answers themselves did not drift')
  const calm = harness({}, [user(brief, 'h1'), watched('把缓存层改成按 session 失效，再补上单元测试。', 'a1'), watched('把缓存层改成按 session 失效，再补上单元测试。', 'a2')], { commands: true })
  assert.equal((await calm.step()).messages.length, 0, 'reasoning about the task sends nothing')
  const muted = harness({ reasoningSignal: false }, [user(brief, 'h1'), watched(away, 'a1'), watched(away, 'a2')], { commands: true })
  assert.equal((await muted.step()).messages.length, 0, 'the signal is a setting the deployment can turn off')
}

// 153. `recovery: 'gate'` is the hard stop: after the escalation streak the
// tools outside gateAllow are denied until the model has written or asked. The
// gate waits for gateMinStep, because a short turn is still warming counters.
{
  const config = { recovery: 'gate', gateAfter: 4, gateMinStep: 8 }
  const messages = [user(taskText, 'h1'), answer(driftText, 'a1'), answer(driftText, 'a2'), answer(driftText, 'a3'), answer(driftText, 'a4')]
  const gated = harness(config, messages, { tools: true })
  await gated.step(1, 3)
  assert.equal((await gated.preExecute('bash')).kind, 'allow', 'a turn below gateMinStep is never gated')
  await gated.step(1, 9)
  const denied = await gated.preExecute('bash')
  assert.equal(denied.kind, 'deny', 'a tool outside the whitelist is denied once the gate is armed')
  assert.match(denied.reason, /收口闸/u, 'the denial names the gate')
  assert.equal((await gated.preExecute('ask_user_question')).kind, 'allow', 'asking the human is still allowed')
  assert.equal((await gated.preExecute('write')).kind, 'allow', 'writing the conclusion is still allowed')
  messages.push(answer(taskText, 'a5'))
  await gated.step(2, 10)
  assert.equal((await gated.preExecute('bash')).kind, 'allow', 'an answer back on task releases the gate')
  const plain = harness({}, messages, { tools: true })
  await plain.step(1, 9)
  assert.equal((await plain.preExecute('bash')).kind, 'allow', 'the gate is off unless recovery says gate')
}

// 154. The reminder ceiling bounds reminders, not the gate. Two reminders are
// already spent in this anchor segment, so the streak is past `escalateAfter`
// and the reminder is withheld; the gate still arms from the streak and the
// step, or a deployment would lose both reminders and the gate at once.
{
  const injected = (text) => ({ role: 'user', source: { kind: 'drift-guard' }, content: [{ type: 'text', text }] })
  const config = { recovery: 'gate', gateAfter: 4, gateMinStep: 8 }
  const messages = [
    user(taskText, 'h1'),
    answer(driftText, 'a1'),
    answer(driftText, 'a2'),
    answer(driftText, 'a3'),
    answer(driftText, 'a4'),
    injected('<system-reminder>first</system-reminder>'),
    injected('<system-reminder>second</system-reminder>'),
  ]
  const capped = harness(config, messages, { tools: true })
  const decision = await capped.step(1, 9)
  assert.equal(decision.messages.length, 0, 'a spent ceiling still sends no reminder')
  const denied = await capped.preExecute('bash')
  assert.equal(denied.kind, 'deny', 'the gate arms on streak and step even after the ceiling is spent')
  assert.match(denied.reason, /收口闸/u, 'and the denial names the gate')
  assert.equal((await capped.preExecute('ask_user_question')).kind, 'allow', 'asking is still allowed')
  assert.equal((await capped.preExecute('write')).kind, 'allow', 'writing is still allowed')

  const unbounded = harness({ recovery: 'gate' }, messages, { tools: true })
  messages.push(answer(taskText, 'a5'))
  await unbounded.step(1, 9)
  assert.equal((await unbounded.preExecute('bash')).kind, 'allow', 'an answer back on task releases the gate')
}

// 155. The judge route is read from the agent the session runs on, and a pass
// that has no live agent still reaches the judge when the config names a
// provider and a model: the turn-end pass scores from the session log and the
// route comes from the config. Without a route every borderline item keeps the
// word score and says so.
{
  const nearBrief = ['1、前视视频连续帧输入与时间戳对齐。', '2、前视视频的时间戳对齐。'].join('\n')
  const nearText = '前视摄像头拍到的视频已经拿到，接下来先处理其余的部分，然后再看别的。'
  const configured = harness(
    { anchorMinLength: 2, subgoalJudgeMax: 1, judge: { provider: 'deepseek', model: 'deepseek-chat', enabled: true } },
    [user(nearBrief, 'h1'), answer(nearText, 'a1')],
    { commands: true, stream: 'g2 done — 前视视频的时间戳对齐' },
  )
  await configured.step()
  assert.equal(configured.calls.length, 1, 'the configured pair is the route the judge call takes')
  assert.equal(configured.calls[0].provider, 'deepseek', 'the caller names the provider')
  assert.equal(configured.calls[0].model, 'deepseek-chat', 'and the model')
  assert.equal(configured.calls[0].sessionId, 'session-1', 'and the request carries the session id')
  const status = JSON.parse((await configured.runCommand('drift-guard-status')).text)
  assert.equal(status.stats.subgoalJudgeCalled, 1, 'the grouped check ran once')
  assert.equal(status.stats.subgoalJudgeFallback ?? 0, 0, 'and came back as a verdict')
}

// 156. A peer that is not the owner is refused the status route, and a request
// without one keeps working: the route's caller sends no peer, while a
// signed-in browser sends the owner principal the host built for it.
{
  const route = harness({}, [user(taskText, 'h1'), answer(driftText, 'a1')], { webServer: true }).routes.get('/drift-guard/status')
  assert.ok(route !== undefined, 'the status route is registered')
  const refused = await route.resource(
    new Request('http://host/drift-guard/status?session=session-1'),
    { principal: { kind: 'other' } },
  )
  assert.equal(refused.status, 403, 'a peer that is not the owner is refused')
  assert.match(await refused.text(), /forbidden/, 'and the body says why')
  const accepted = await route.resource(
    new Request('http://host/drift-guard/status?session=session-1'),
    { principal: { kind: 'owner' } },
  )
  assert.equal(accepted.status, 200, 'the owner peer reads the status')
  const unpeered = await route.resource(new Request('http://host/drift-guard/status?session=session-1'))
  assert.equal(unpeered.status, 200, 'a caller without a peer still reads the status')
}

// 157. The config checks that keep a threshold from sitting below the one it
// follows: a judge, compaction or gate line below `escalateAfter` never fires,
// `correctEscalateAfter` below `correctAfter` is the same inversion for the
// correction, and a judge count or timeout that is not a positive integer is a
// setting that cannot be spent.
{
  const bare = { on() {}, get() {}, logger: { warn() {} } }
  assert.throws(() => apply(bare, { judgeAfter: 1 }), /judgeAfter/)
  assert.throws(() => apply(bare, { compactAfter: 1 }), /compactAfter/)
  assert.throws(() => apply(bare, { gateAfter: 1 }), /gateAfter/)
  assert.throws(() => apply(bare, { correctEscalateAfter: 0, correctAfter: 1 }), /correctEscalateAfter/)
  assert.throws(() => apply(bare, { judge: { groupMaxTokens: 0 } }), /judge\.groupMaxTokens/)
  assert.throws(() => apply(bare, { judge: { timeoutMs: 1.5 } }), /judge\.timeoutMs/)
}

console.log(`drift-guard: ${CHECK_COUNT} checks passed`)
