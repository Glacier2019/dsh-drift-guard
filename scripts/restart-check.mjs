#!/usr/bin/env node
/**
 * Cross-process restart check: two sessions are scored in process A and written
 * to a real JSON storage domain; process B (a fresh PID, empty memory) opens the
 * same domain and answers `/drift-guard/status` from what A left on disk.
 *
 * Two sessions, because they carry the two ways a session is measured:
 *
 *   - `book`  — no manual goal: the task book travels as the anchor, the answer
 *               drifts, so the run also has to produce a correction;
 *   - `goal`  — a goal typed through `drift-guard-goal`, the answer covers two
 *               requirements, so the durable ledger has a non-zero count.
 *
 * This is the machine-verifiable half of the restart acceptance: it proves the
 * plugin's own write/read path across a process boundary. The host restart itself
 * stays the owner's gate, because only the running DSH can prove its profile
 * loaded this build.
 *
 * Usage:
 *   node scripts/restart-check.mjs            # drive both phases as child processes
 *   node scripts/restart-check.mjs write      # phase A only (internal)
 *   node scripts/restart-check.mjs read       # phase B only (internal)
 *
 * Exit codes: 0 both phases agreed; 1 a field did not survive; 2 setup error.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const checkout = resolve(root, '../..')
const storageRoot = process.env.DRIFT_STORAGE_ROOT ?? join(root, '.probe-storages')

const BOOK_ID = 'session-restart-book'
const GOAL_ID = 'session-restart-goal'

const BOOK = `交付前需要确认三件事。
1. 真实持久化恢复验证：重启宿主后状态页仍显示目标与子目标。
2. 前端视觉核验：多行任务文本折行。
3. 回归全部自动化用例。`

// Covers the first two requirements, so the durable ledger has a non-zero count.
const COVER = '我先做了真实持久化恢复验证：重启宿主后状态页仍显示目标与子目标；也做了前端视觉核验，多行任务文本折行。'

// Says nothing about the book, so the guard has to correct.
const DRIFT = '我先随便看看日志，把时间戳对齐一下，然后再决定下一步做什么。'

const MANUAL_GOAL = '人工目标：把持久化做扎实，重启后状态页仍然完整。'

const config = { enabled: true, locale: 'zh', correct: true, correctAfter: 1, recovery: 'remind', judge: { enabled: false } }

const userMsg = (text, id) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }], id })
const modelMsg = (text, id) => ({ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }], id })

const phase = process.argv[2] ?? 'drive'

if (phase === 'drive') {
  rmSync(storageRoot, { recursive: true, force: true })
  mkdirSync(storageRoot, { recursive: true })
  const run = (step) =>
    spawnSync(process.execPath, [fileURLToPath(import.meta.url), step], {
      env: { ...process.env, DRIFT_STORAGE_ROOT: storageRoot },
      encoding: 'utf8',
    })
  const write = run('write')
  process.stdout.write(write.stdout)
  process.stderr.write(write.stderr)
  const read = run('read')
  process.stdout.write(read.stdout)
  process.stderr.write(read.stderr)
  if (write.status !== 0 || read.status !== 0) {
    console.error(`不通过：写阶段 exit=${write.status}，读阶段 exit=${read.status}`)
    process.exit(1)
  }
  process.exit(read.status === 0 ? 0 : 1)
}

const { JsonStorageBackend } = await import(`${checkout}/packages/storage/storage-json/lib/index.js`)
const { DomainFacility } = await import(`${checkout}/packages/storage/storage-domain/lib/index.js`)
const { apply } = await import(`${root}/index.js`)

const backends = new Map()
const storage = {
  backend: {
    get: (name) => backends.get(name),
    register: (name, backend) => {
      backends.set(name, backend)
      return () => backends.delete(name)
    },
  },
}
backends.set('json', new JsonStorageBackend(storageRoot))
const host = { storage, logger: { warn: () => {}, info: () => {} }, emit: () => true, on: () => () => {} }
const facility = new DomainFacility(host, { backend: 'json', routes: {} })

const routes = []
const handlers = new Map()
const disposers = []
const commands = new Map()
const ctx = {
  get: (name) => (name === 'storageDomain' ? facility : undefined),
  on: (event, handler) => {
    handlers.set(event, handler)
    return () => {}
  },
  effect: (fn) => {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return () => {}
  },
  inject: (names, callback) => {
    if (names[0] === 'storageDomain') {
      callback({ storageDomain: facility })
    } else if (names[0] === 'commands') {
      callback({ commands: { register: (definition) => { commands.set(definition.name, definition); return () => {} } } })
    } else if (names[0] === 'webServer') {
      callback({ webServer: { register: (route) => { routes.push(route); return () => {} } } })
    }
  },
  logger: host.logger,
  dispose: () => {
    for (const dispose of disposers.reverse()) dispose()
  },
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const payload = async (id) => {
  const route = routes.find((each) => each.path === '/drift-guard/status')
  if (route === undefined) throw new Error('status route missing')
  const response = await route.resource(new Request(`http://probe/drift-guard/status?session=${id}`))
  return JSON.parse(await response.text())
}

const step = async (id, messages, turn) => {
  const session = { id, deriveMessages: () => messages }
  return handlers.get('agent/pre-step')(
    { agent: { session, options: { provider: 'probe', model: 'probe' } }, signal: new AbortController().signal, turn },
    async () => ({ kind: 'enter', messages: [] }),
  )
}

apply(ctx, config)
await sleep(150)

if (phase === 'write') {
  const goalCommand = commands.get('drift-guard-goal')
  if (goalCommand === undefined) {
    console.error('用法错误：drift-guard-goal 没有注册')
    process.exit(2)
  }

  const bookDecision = await step(BOOK_ID, [userMsg(BOOK, 'm1'), modelMsg(DRIFT, 'm2')], 3)
  await sleep(120)
  // The goal is typed on its own session: a manual goal replaces that session's
  // anchor, so typing it on the book session would erase the book it measures.
  const goalSession = { id: GOAL_ID, deriveMessages: () => [userMsg(MANUAL_GOAL, 'g1')] }
  const setGoal = await goalCommand.handler({ agent: { session: goalSession }, rawInput: MANUAL_GOAL })
  await sleep(120)
  const goalDecision = await step(GOAL_ID, [userMsg(MANUAL_GOAL, 'g1'), modelMsg(COVER, 'g2')], 4)
  await sleep(250)

  const bookAfter = await payload(BOOK_ID)
  const goalAfter = await payload(GOAL_ID)
  console.log(`写阶段 pid=${process.pid}`)
  console.log(`  book 会话：注入 ${bookDecision.messages.length} 条，total=${bookAfter.subgoals.total} globalDone=${bookAfter.subgoals.globalDone} corrections=${bookAfter.correctionTotal}`)
  console.log(`  goal 会话：设目标 ${String(setGoal?.text ?? setGoal)}，注入 ${goalDecision.messages.length} 条，total=${goalAfter.subgoals.total} globalDone=${goalAfter.subgoals.globalDone}`)

  const failed = []
  if (bookDecision.messages.length < 1) failed.push('book 会话没有发出纠偏')
  if (bookAfter.correctionTotal < 1) failed.push('book 会话的纠偏没有记账')
  if (goalAfter.subgoals.globalDone < 1) failed.push('goal 会话没有完成条目')
  if (failed.length > 0) {
    for (const line of failed) console.error(`  不通过：${line}`)
    ctx.dispose()
    await backends.get('json').close()
    process.exit(1)
  }

  ctx.dispose()
  await backends.get('json').close()
  process.exit(0)
}

// read phase: a brand-new process, nothing in memory but what the domain holds
const book = await payload(BOOK_ID)
const goal = await payload(GOAL_ID)
const readAt = {
  bookText: book.subgoals.goal ?? book.anchors?.text ?? null,
  bookTotal: book.subgoals.total,
  bookCorrections: book.correctionTotal,
  bookTotalCheck: book.stats.totalCheck,
  goalText: goal.goal?.text ?? null,
  goalTotal: goal.subgoals.total,
  goalGlobalDone: goal.subgoals.globalDone,
  goalRoundReached: goal.subgoals.roundReached,
  goalDone: goal.subgoals.done,
  goalTotalCheck: goal.stats.totalCheck,
}
console.log(`读阶段 pid=${process.pid}（全新进程，内存为空）`)
for (const [key, value] of Object.entries(readAt)) console.log(`  ${key.padEnd(16)} ${JSON.stringify(value)}`)

const checks = [
  ['book 任务书已恢复', typeof readAt.bookText === 'string' && readAt.bookText.includes('真实持久化恢复验证')],
  ['book 子目标已恢复', readAt.bookTotal > 0],
  ['book 纠偏记录已恢复', readAt.bookCorrections >= 1],
  ['book 统计已累计', readAt.bookTotalCheck >= 1],
  ['goal 人工目标已恢复', readAt.goalText === MANUAL_GOAL],
  ['goal 全局完成数已恢复且非零', readAt.goalGlobalDone >= 1],
  ['goal 本轮读数与全局读数分开', 'roundReached' in goal.subgoals && 'globalDone' in goal.subgoals],
  ['goal 全局完成数与 done 一致', readAt.goalGlobalDone === readAt.goalDone],
]
let failed = 0
for (const [name, ok] of checks) {
  if (!ok) failed += 1
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`)
}
ctx.dispose()
await backends.get('json').close()
process.exit(failed === 0 ? 0 : 1)