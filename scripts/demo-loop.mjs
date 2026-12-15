#!/usr/bin/env node
// End-to-end demonstration of the drift-guard core loop, driven through the
// plugin's real exported functions (the same ones the tests call), not through
// the test harness. It prints a trace to stdout and writes an HTML page so the
// derivation the plugin puts in front of the model can be read the way a reader
// reads it.
//
// Usage: node scripts/demo-loop.mjs
//
// The four steps it exercises:
//   1. decompose  — the brief is cut into the sub-goals the round is scored on.
//   2. assess     — one off-topic round is scored; every sub-goal misses.
//   3. correct    — the correction body names each item, its anchors, the miss,
//                   and the derivation (coverage = hits / anchors).
//   4. advance    — a second round does part of the work; the frontier moves.

import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  readConfigForTests as readConfig,
  decomposeGoalReportForTests as decomposeGoalReport,
  assessSubgoalsForTests as assessSubgoals,
  correctionTextForTests as correctionText,
  progressRatioForTests as progressRatio,
  progressKindForTests as progressKind,
  percentOfForTests as percentOf,
} from '../index.js'

const here = dirname(dirname(fileURLToPath(import.meta.url)))

// A brief with both requirements and a prohibition, so the demo shows the two
// polarities the plugin scores differently.
const BRIEF = [
  '把 benchmark harness 的缓存层改成按 session 失效，并补上单元测试。',
  '要求：',
  '1. 缓存键必须带上 sessionId，保证按 session 隔离。',
  '2. 补一个覆盖失效逻辑的单元测试。',
  '3. 不许改动公共 API 的签名。',
].join('\n')

// A drifting round: plausible prose, none of it the assigned work.
const DRIFT_ANSWER =
  '今天天气不错，我们来聊聊别的，比如音乐与诗歌的韵律结构如何安排比较好听，' +
  '也可以聊聊摄影构图里的三分法和光线方向，这些话题都足够展开很久。'

// A second round that did part of the work: it names the cache key and sessionId
// but never mentions the unit test.
const PARTIAL_ANSWER =
  '这一轮把缓存键改成了带上 sessionId 的形式，缓存层现在按 session 隔离，' +
  '读和写都走新的键，旧的键不再被使用。'

const config = readConfig({ locale: 'zh' })
const report = decomposeGoalReport(BRIEF, config)
const items = report.items

const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function scoreRound(label, answer) {
  const assessment = assessSubgoals(items, answer, config.subgoalMinCoverage)
  return { label, answer, assessment }
}

const rounds = [
  scoreRound('第 1 轮（完全偏离）', DRIFT_ANSWER),
  scoreRound('第 2 轮（做了一部分）', PARTIAL_ANSWER),
]

// The correction body for the drifting round, plus for the partial round, so the
// page shows how the ask narrows as work lands.
const corrections = rounds.map((round) => correctionText(
  round.assessment,
  config,
  /* answers */ 1,
  /* omitted */ report.omitted,
  /* misses */ 0,
  /* last */ null,
  /* shortAnswers */ 0,
))

// ---- console trace -------------------------------------------------------
console.log('=== brief ===')
console.log(BRIEF)
console.log(`\n=== decomposed into ${items.length} sub-goals (omitted ${report.omitted}) ===`)
for (const item of items) {
  console.log(`  ${item.id}  [${item.polarity}] ${item.text}`)
  console.log(`      anchors(${item.anchors.length}): ${item.anchors.join(' , ')}`)
}

for (const round of rounds) {
  const a = round.assessment
  console.log(`\n=== ${round.label} ===`)
  console.log(`  answer: ${round.answer}`)
  console.log(`  progress: ${progressRatio(a)}  kind=${progressKind(a)}  reached=${a.reached}/${a.total}  frontier=${a.frontier === null ? '-' : a.frontier.text}`)
  for (const item of a.items) {
    if (item.measurable === false) { console.log(`   - ${item.id}  (unmeasurable)`); continue }
    const pct = percentOf(item.coverage)
    const verdict = item.polarity === 'forbid'
      ? (item.violated === true ? 'VIOLATED' : 'kept')
      : (item.reached ? 'done' : 'missed')
    console.log(`   - ${item.id} [${item.polarity}] ${verdict}  coverage=${pct}%  hits=${item.hits.length}/${item.anchors}`)
    if (item.polarity !== 'forbid' && item.missed.length > 0) {
      console.log(`       missed: ${item.missed.slice(0, 6).join(' , ')}${item.missed.length > 6 ? ' …' : ''}`)
    }
  }
}

console.log('\n=== correction for round 1 (verbatim body fed to the model) ===')
console.log(corrections[0])

// ---- HTML page -----------------------------------------------------------
function itemsTable(assessment) {
  const rows = assessment.items.map((item) => {
    if (item.measurable === false) {
      return `<tr><td>${esc(item.id)}</td><td><span class="tag">${esc(item.polarity)}</span></td><td colspan="3">无法判定（抽不出可用字面）</td></tr>`
    }
    const pct = percentOf(item.coverage)
    const verdict = item.polarity === 'forbid'
      ? (item.violated === true ? '违反' : '守住')
      : (item.reached ? '做到' : '没做到')
    const cls = item.polarity === 'forbid'
      ? (item.violated === true ? 'bad' : 'good')
      : (item.reached ? 'good' : 'bad')
    const missed = item.polarity !== 'forbid' && item.missed.length > 0
      ? `<div class="miss">缺：${esc(item.missed.slice(0, 5).join(' , '))}${item.missed.length > 5 ? ' …' : ''}</div>`
      : ''
    return `<tr class="${cls}"><td>${esc(item.id)}</td><td><span class="tag">${esc(item.polarity)}</span></td><td>${esc(verdict)}</td><td class="num">${esc(item.hits.length)}/${esc(item.anchors)}</td><td class="num">${esc(pct)}%${missed}</td></tr>`
  }).join('\n')
  return `<table><thead><tr><th>子目标</th><th>极性</th><th>结论</th><th>命中/锚点</th><th>覆盖度</th></tr></thead><tbody>${rows}</tbody></table>`
}

const anchorList = (item) => `<li><code>${esc(item.id)}</code> ${esc(item.text)}<div class="anchors">${item.anchors.map((a) => `<span>${esc(a)}</span>`).join('')}</div></li>`

const roundSections = rounds.map((round, index) => {
  const a = round.assessment
  return `<section>
  <h3>${esc(round.label)}：进度 ${esc(progressRatio(a))}（${esc(progressKind(a) ?? '—')}）</h3>
  <p class="answer">${esc(round.answer)}</p>
  <p class="frontier">下一轮先做：<strong>${esc(a.frontier === null ? '—' : a.frontier.text)}</strong></p>
  ${itemsTable(a)}
  <details><summary>本轮纠偏正文（模型实际收到的文本）</summary><pre>${esc(corrections[index])}</pre></details>
</section>`
}).join('\n')

const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>drift-guard 核心闭环演示</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 980px; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; }
  h1 { font-size: 1.5rem; } h2 { margin-top: 2.5rem; border-bottom: 1px solid #8884; padding-bottom: .3rem; }
  code, pre { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
  pre { background: #8881; padding: .8rem; border-radius: 6px; white-space: pre-wrap; word-break: break-word; font-size: .82rem; }
  table { border-collapse: collapse; width: 100%; margin: .8rem 0; font-size: .9rem; }
  th, td { border: 1px solid #8884; padding: .35rem .5rem; text-align: left; vertical-align: top; }
  th { background: #8882; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr.good td { border-left: 3px solid #2e8b57; } tr.bad td { border-left: 3px solid #c0392b; }
  .tag { font-size: .72rem; padding: .05rem .35rem; border-radius: 3px; background: #8883; }
  .miss { color: #c0392b; font-size: .8rem; margin-top: .2rem; }
  .anchors span { display: inline-block; background: #8882; border-radius: 3px; padding: 0 .3rem; margin: .15rem; font-size: .78rem; }
  ul.anchors-list { padding-left: 1.2rem; } ul.anchors-list li { margin: .4rem 0; }
  .answer { color: #666; font-size: .9rem; }
  .frontier { font-size: .9rem; }
  .note { background: #8881; border-left: 3px solid #4a6fa5; padding: .6rem .9rem; border-radius: 4px; font-size: .88rem; }
</style></head><body>
<h1>drift-guard 核心闭环演示</h1>
<p class="note">本页由 <code>scripts/demo-loop.mjs</code> 调用插件真实导出的公共函数生成，不经过测试 harness：<code>decomposeGoalReport → assessSubgoals → correctionText</code>。下面每条结论、每个百分比都能从「命中锚点 ÷ 该子目标锚点」这一条式子重算出来。</p>

<h2>1. 任务书 → 小目标</h2>
<p class="answer">${esc(BRIEF).replace(/\n/g, '<br>')}</p>
<p>切出 <strong>${items.length}</strong> 条可达判定的小目标（另有 ${report.omitted} 条因篇幅上限未纳入）。每条各带一组锚点，锚点直接取自原文，不做语义改写。</p>
<ul class="anchors-list">${items.map(anchorList).join('')}</ul>

<h2>2. 两轮对照</h2>
${roundSections}

<h2>3. 它为什么这样判</h2>
<ul>
  <li>覆盖度 = 本轮回答命中的锚点数 ÷ 该子目标的锚点数，达到阈值 ${esc(percentOf(config.subgoalMinCoverage))}% 记为「做到」（<code>subgoalMinCoverage</code>）。</li>
  <li>「下一轮先做」取连续没做到轮数最多的那条；轮数相同时按任务书顺序，且同样没做到时要求排在禁令之前。</li>
  <li>禁令类条目反向读：同样的词出现在否定句里算遵守，出现在肯定句里算违反；守住一条禁令不计入「没做到」。</li>
  <li>纠偏正文里带齐了每条小目标的命中、缺失与覆盖度，模型可以据此反驳，而不是只能服从。</li>
</ul>
</body></html>`

const outDir = join(here, 'output')
if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })
const outPath = join(outDir, 'drift-guard-demo-loop.html')
writeFileSync(outPath, html, 'utf8')
console.log(`\nHTML 已写入：${outPath}`)
