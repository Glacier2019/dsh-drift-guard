#!/usr/bin/env node
/**
 * One-command acceptance gate for the drift guard's frozen build.
 *
 * Three checks, in the order the owner has to care about them:
 *
 *   1. the three frozen files still hash to the values in
 *      `output/chk-freeze-20261213.json`;
 *   2. the host that is running wrote session records to disk (this is the
 *      restart evidence: no directory means the running build is still the
 *      memory-only one);
 *   3. optionally, the status route answers for one session — pass a session id
 *      and the Cookie header the browser sends while logged in.
 *
 * Usage:
 *   node scripts/acceptance-check.mjs
 *   node scripts/acceptance-check.mjs --session <session-id> --cookie '<cookie header>'
 *   node scripts/acceptance-check.mjs --url http://127.0.0.1:3080 --session <id> --cookie '<cookie>'
 *
 * Exit codes: 0 every check that ran passed; 1 a check failed; 2 usage error.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const freezePath = join(root, 'output', 'chk-freeze-20261213.json')

const clip = (value, width = 40) => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > width ? `${text.slice(0, width)}…` : text
}

const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}
const sessionId = option('session') ?? ''
const cookie = option('cookie') ?? ''
const baseUrl = (option('url') ?? 'http://127.0.0.1:3080').replace(/\/+$/, '')
const home = process.env.DSH_HOME?.trim().length ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh')
const sessionsDir = option('sessions-dir') ?? join(home, 'storages', 'drift_guard', 'sessions')

let freeze
try {
  freeze = JSON.parse(await readFile(freezePath, 'utf8'))
} catch (error) {
  console.error(`用法错误：读不到 ${freezePath}（${error.code ?? error.message}）`)
  process.exit(2)
}

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  for (const line of String(detail).split('\n')) console.log(`      ${line}`)
  console.log('')
}

// 1 — frozen hashes
const hashRows = []
for (const [file, expected] of Object.entries(freeze.frozen ?? {})) {
  const bytes = await readFile(join(root, file))
  const actual = createHash('sha256').update(bytes).digest('hex')
  hashRows.push({ file, ok: actual === expected.sha256, actual, expected: expected.sha256 })
}
const hashOk = hashRows.length > 0 && hashRows.every((row) => row.ok)
record(
  '冻结哈希',
  hashOk,
  hashRows.map((row) => `${row.file.padEnd(14)} ${row.ok ? 'ok  ' : 'diff'} ${row.actual.slice(0, 16)}… / 期望 ${row.expected.slice(0, 16)}…`).join('\n'),
)

// 2 — on-disk session records
let names = []
try {
  names = (await readdir(sessionsDir)).filter((each) => each.endsWith('.json')).sort()
} catch (error) {
  record('落盘记录', false, `读不到 ${sessionsDir}\n原因：${error.code ?? error.message}\n判据：重启后这个目录应当存在；不存在说明运行中的宿主仍是纯内存旧构建。`)
}
if (names.length > 0) {
  const rows = []
  for (const name of names) {
    const raw = JSON.parse(await readFile(join(sessionsDir, name), 'utf8'))
    const fields = raw?.record?.fields ?? raw?.fields ?? {}
    const report = fields.subgoalReport ?? null
    rows.push({
      session: fields.sessionId ?? name.replace(/\.json$/, ''),
      goal: clip(fields.goalOverride?.text ?? fields.anchor?.text ?? '', 60),
      subgoals: Array.isArray(report?.items) ? report.items.length : 0,
      roundReached: Number(report?.requireReached ?? 0),
      globalDone: Number(report?.done ?? 0),
      totalCheck: Number(fields.tally?.totalCheck ?? 0),
      corrections: Number(fields.correctionCount ?? 0),
      streak: Number(fields.tally?.last?.streak ?? 0),
      debounce: fields.debounce === undefined ? 'none' : Object.keys(fields.debounce).join('+'),
      agentField: Object.hasOwn(fields, 'agent'),
    })
  }
  const empty = rows.filter((row) => row.goal === '' && row.subgoals === 0)
  const polluted = rows.filter((row) => row.agentField)
  const detail = rows
    .map(
      (row) =>
        `${row.session}\n  目标 ${row.goal || '(空)'}\n  子目标 ${row.subgoals} 条，本轮 ${row.roundReached}，全局 ${row.globalDone}\n  totalCheck=${row.totalCheck} 纠偏=${row.corrections} streak=${row.streak} 去抖=${row.debounce} agent=${row.agentField ? '有（不合规）' : '无'}`,
    )
    .join('\n')
  const ok = polluted.length === 0 && empty.length < rows.length
  record('落盘记录', ok, `${sessionsDir}\n${rows.length} 条\n\n${detail}`)
}

// 3 — status route (only when asked; needs a logged-in cookie)
if (sessionId !== '') {
  const url = `${baseUrl}/drift-guard/status?session=${encodeURIComponent(sessionId)}`
  try {
    const response = await fetch(url, { headers: cookie === '' ? {} : { cookie } })
    const body = await response.text()
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {
      parsed = null
    }
    const keys = [
      'config',
      'goal',
      'anchors',
      'subgoals',
      'corrections',
      'reminders',
      'stats',
      'judge',
      'compaction',
      'log',
    ]
    const missing = parsed === null ? keys : keys.filter((key) => !Object.hasOwn(parsed, key))
    const ok = response.status === 200 && parsed !== null && missing.length === 0
    const goalText = clip(parsed?.goal?.text ?? '', 70)
    const subgoals = Array.isArray(parsed?.subgoals?.items) ? parsed.subgoals.items.length : 0
    record(
      '状态路由',
      ok,
      `GET ${url}\nHTTP ${response.status}\n目标 ${goalText || '(空)'}\n子目标 ${subgoals} 条，本轮 ${Number(parsed?.subgoals?.requireReached ?? 0)}，全局 ${Number(parsed?.subgoals?.done ?? 0)}\n判定 ${parsed?.judge ?? '?'}  存储 ${parsed?.compaction ?? '?'}\n${
        parsed === null ? `正文不是 JSON：${body.slice(0, 200)}` : missing.length > 0 ? `缺字段：${missing.join(',')}` : '字段齐全'
      }`,
    )
    if (response.status === 401) {
      console.log('      提示：401 是鉴权栏，不是路由缺失；带上登录态 Cookie 再跑（--cookie）。')
      console.log('')
    }
  } catch (error) {
    record('状态路由', false, `GET ${url} 失败：${error.code ?? error.message}\n提示：需要登录态（--cookie）且宿主已加载当前构建。`)
  }
}

const failed = results.filter((row) => !row.ok)
console.log(`${results.length - failed.length}/${results.length} 项通过`)
if (failed.length > 0) {
  console.log(`未通过：${failed.map((row) => row.name).join('、')}`)
  process.exit(1)
}
console.log('通过：冻结哈希与落盘记录均符合验收判据。')