#!/usr/bin/env node
/**
 * Post-restart check for the drift guard's on-disk session records.
 *
 * Run this after stopping and restarting DSH. It reads only the JSON files the
 * plugin wrote, so it needs no session, no login and no running host: if the
 * directory is missing, the host that is running is still the in-memory build.
 *
 * Usage:
 *   node scripts/verify-restart.mjs                 # ~/.dsh/storages/drift_guard/sessions
 *   node scripts/verify-restart.mjs <sessions-dir>  # any explicit directory
 */
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const home = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0 ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh')
const dir = process.argv[2] ?? join(home, 'storages', 'drift_guard', 'sessions')

const clip = (value, width = 34) => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > width ? `${text.slice(0, width)}…` : text
}

let names
try {
  names = (await readdir(dir)).filter((each) => each.endsWith('.json'))
} catch (error) {
  console.error(`不通过：读不到 ${dir}`)
  console.error(`原因：${error.code ?? error.message}`)
  console.error('判据：重启后这个目录应当存在。没有它说明运行中的宿主仍是纯内存旧构建。')
  console.error('处理：确认 profile 加载的是当前插件，重启 DSH，再产生一次提醒或纠偏。')
  process.exit(1)
}

if (names.length === 0) {
  console.error(`不通过：${dir} 存在但没有记录文件。`)
  console.error('处理：在新会话里录入目标并触发一次提醒或纠偏，再复查。')
  process.exit(1)
}

const rows = []
for (const name of names.sort()) {
  const raw = JSON.parse(await readFile(join(dir, name), 'utf8'))
  const fields = raw?.record?.fields ?? raw?.fields ?? {}
  const report = fields.subgoalReport ?? null
  rows.push({
    session: fields.sessionId ?? name.replace(/\.json$/, ''),
    goal: clip(fields.goalOverride?.text ?? fields.anchor?.text ?? ''),
    subgoals: Array.isArray(report?.items) ? report.items.length : 0,
    roundReached: Number(report?.requireReached ?? 0),
    globalDone: Number(report?.done ?? 0),
    totalCheck: Number(fields.tally?.totalCheck ?? 0),
    corrections: Number(fields.correctionCount ?? 0),
    streak: Number(fields.tally?.last?.streak ?? 0),
    debounce: fields.debounce === undefined ? 'none' : Object.keys(fields.debounce).join('+'),
    agentField: Object.hasOwn(fields, 'agent') ? '有（不合规）' : '无',
  })
}

console.log(`目录：${dir}`)
console.log(`记录：${rows.length} 条\n`)
for (const row of rows) {
  console.log(`会话 ${row.session}`)
  console.log(`  目标        ${row.goal || '(空)'}`)
  console.log(`  子目标      ${row.subgoals} 条，本轮完成 ${row.roundReached}，全局完成 ${row.globalDone}`)
  console.log(`  统计        totalCheck=${row.totalCheck} 纠偏=${row.corrections} streak=${row.streak}`)
  console.log(`  去抖记录    ${row.debounce}`)
  console.log(`  agent 字段  ${row.agentField}`)
  console.log('')
}

const empty = rows.filter((row) => row.goal === '' && row.subgoals === 0)
const polluted = rows.filter((row) => row.agentField !== '无')
if (polluted.length > 0) {
  console.error(`不通过：${polluted.length} 条记录写了 agent 字段。`)
  process.exit(1)
}
if (empty.length === rows.length) {
  console.error('不通过：记录存在，但目标与子目标都是空的。')
  process.exit(1)
}
console.log(`通过：${rows.length - empty.length} 条记录带回了目标与子目标，且不含 agent 字段。`)
