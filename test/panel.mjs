/**
 * Panel decisions under Node.
 *
 * The browser half renders the process a reader acts on: the pill's streak, the
 * coverage cell, the anchor chips. Those are one-line decisions, and they are
 * where a wrong answer reads as a measurement — a chip struck out before any
 * answer was scored claims a string is missing, a coverage of 0% beside "not
 * measured yet" claims a failure. There is no browser in this suite, so the
 * module is loaded with a stand-in for the browser module table and React, and
 * the decisions are called directly.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let exported = null
globalThis.window = {
  __ModuleLoader__: {
    load({ factory }) {
      // `createElement` is the only React surface the decisions touch; build a
      // tree-shaped object so a future decision that renders can still run.
      exported = factory(() => ({ createElement: (type, props, ...children) => ({ type, props, children }) }))
    },
  },
}
new Function('window', source)(globalThis.window)
assert.notEqual(exported, null, 'the panel module loads through the module table')
const { anchorsConsideredNote, anchorState, coverageText, streakBadge, percentOf, floorSuffix, streakNote, streakTone, statusFailureText, kindTag, hitEvidence, judgeTag, judgeWord, countedRatio, outcomeOf, namedOutcome, roundPrefix, contextDriftNote, budgetNote, streakText, historyRate, historySummary, offNotes, shortAnswersNote, judgeOffNote, unmeasuredNames, singleItemNote, omittedNote, judgeDetail, judgeFlipNote, judgeRunNote, narrowingNote, itemAnchorNote, goalTextOf, reminderHead, heldAnchorNote, timingNote, gateNote, judgeGateNote, judgeBandNote, judgeSwitchNote, groupRunNote, compactGateNote, streakResetNote, itemMove, hitRatio, nextTargetNote } = exported.__test

// A correction longer than the box scrolls inside it, and wraps even when the
// text has no spaces to break at. Without both, the tail of a long body is
// clipped rather than read.
{
  const rule = source.match(/\.dg-correctBody\{([^}]*)\}/)?.[1] ?? ''
  for (const decl of ['max-height:170px', 'overflow:auto', 'white-space:pre-wrap', 'overflow-wrap:anywhere']) {
    assert.ok(rule.includes(decl), `the correction body carries ${decl}`)
  }
}

// The panel reads once as soon as it opens, even mid-turn. Guarded on `running`
// alone, a session that was already running when the dock opened stayed blank
// until the reader pressed refresh, which read as "the panel has no data".
{
  const effect = source.match(/const firstRead = React\.useRef\(true\)[\s\S]*?\}, \[running, load\]\)/)?.[0] ?? ''
  assert.ok(effect.includes('firstRead.current'), 'the first read is tracked across renders')
  assert.ok(effect.includes('void load()'), 'the mount reads the status without waiting for a turn to end')
  assert.ok(!/if \(running === true\) return\s*\n/.test(effect),
    'the mount is not gated on `running` alone, which is what left the panel blank')
}

// The clear button stays enabled while the goal is derived. A derived goal leaves
// `status.goal` null, so a `goal === null` guard disabled the button exactly when
// there was nothing manual to clear — it looked broken. Running it is a safe
// no-op that re-derives the anchor.
{
  const clear = source.match(/key: 'clear',[\s\S]*?\}, t\('clear'\)\)/)?.[0] ?? ''
  assert.ok(clear.includes('disabled: busy'), 'the clear button is disabled only while a request is in flight')
  assert.ok(!clear.includes('goal === null'),
    'the clear button is not disabled by a null goal, which is the state a derived goal is in')
}

// The primary button's label tracks the theme's own paired reading colour. A
// fixed white label on a theme-token fill vanished on the dark theme, where the
// primary fill is near-white; reading both from tokens keeps them paired, and
// the focus ring keeps the button usable from the keyboard.
{
  const rule = source.match(/\.dg-btn\[data-primary\]\{([^}]*)\}/)?.[1] ?? ''
  assert.ok(rule.includes('var(--dsw-alias-label-primary-foreground'),
    'the primary label colour is a theme token, not a fixed white that vanishes on the dark theme')
  assert.ok(!/#fff\b/.test(rule.split('label-primary-foreground')[0] ?? ''),
    'the label is not pinned to a literal white outside the token fallback')
  const focus = source.match(/\.dg-btn:focus-visible\{([^}]*)\}/)?.[1] ?? ''
  assert.ok(focus.includes('outline'), 'the button keeps a visible focus ring')
}

// A chip before anything was scored is neither a hit nor a miss.
assert.equal(anchorState(false, new Set(['alpha']), 'beta'), 'none', 'an unscored anchor is not struck out')
assert.equal(anchorState(true, new Set(['alpha']), 'alpha'), '1', 'a hit is solid')
assert.equal(anchorState(true, new Set(['alpha']), 'beta'), '0', 'a miss is struck out')

// Coverage before the first score, and after a goal replaced the scored one.
assert.equal(coverageText(null, null), '\u2014', 'an unmeasured coverage prints the dash')
assert.equal(coverageText(null, 0.71), '71%', 'before any report the last score is the best reading')
assert.equal(coverageText({ coverage: null }, 0.71), '\u2014',
  'a goal set since the last score has no ratio, and the old one is not shown')
assert.equal(coverageText({ coverage: 0.714285714 }, null), '71.4%', 'a measured ratio prints once, rounded down')

// The header names the line each requirement was judged against. The rows print
// a percentage and a mark; without the threshold, a row at 34% that stayed a dot
// is a contradiction the reader has to guess about.
const floorDict = { floorTag: '\u505a\u5230\u7ebf {pct}%' }
const floorT = (key) => floorDict[key] ?? key
assert.equal(floorSuffix({ requires: 2 }, { subgoalMinCoverage: 0.35 }, floorT), ' \u00b7 \u505a\u5230\u7ebf 35%',
  'the requirement header names the threshold it used')
assert.equal(floorSuffix({ requires: 3 }, { subgoalMinCoverage: 0.5 }, floorT), ' \u00b7 \u505a\u5230\u7ebf 50%',
  'and the number follows the configured threshold, not a baked-in one')
assert.equal(floorSuffix({ requires: 0, forbids: 2 }, { subgoalMinCoverage: 0.35 }, floorT), '',
  'a brief of prohibitions has no ratio to divide, so no line is claimed')
assert.equal(floorSuffix({ requires: 2 }, {}, floorT), '',
  'a payload without the threshold prints no fabricated one')
assert.equal(coverageText({ coverage: 0 }, null), '0%', 'a measured zero is a zero, not a dash')

// The pill: no badge until something drifted, and none without a threshold.
assert.equal(streakBadge(0, 4), '', 'a clean session carries no number')
assert.equal(streakBadge(2, 4), ' 2/4', 'the badge is the streak against the threshold')
assert.equal(streakBadge(2, 0), '', 'a threshold of zero cannot be compared against')

// One form for one number: 3/8 is 37.5%, and printing 38% would contradict the
// threshold the item missed.
assert.equal(percentOf(0.375), '37.5', 'a fractional percent keeps one decimal')
assert.equal(percentOf(0.5), '50', 'a whole percent prints without decimals')


// The streak note reports the lowest overlap of the answers the check counted.
// The reminder names the line that overlap fell below; the panel printed only
// the number, so a reader could not tell a drift from a pass.
const streakDict = { streakOverlap: '\u8fde\u7eed\u504f\u79bb {streak} \u6761\uff0c\u6700\u4f4e {pct}%\uff0c\u7ebf\u5728 {floor}' }
const streakT = (key) => streakDict[key] ?? key
assert.equal(streakNote(3, 0.34, { minCoverage: 0.2 }, streakT),
  '\u8fde\u7eed\u504f\u79bb 3 \u6761\uff0c\u6700\u4f4e 34%\uff0c\u7ebf\u5728 20%',
  'the streak note names the line it fell below')
assert.equal(streakNote(2, 0.34, { minCoverage: 0.45 }, streakT),
  '\u8fde\u7eed\u504f\u79bb 2 \u6761\uff0c\u6700\u4f4e 34%\uff0c\u7ebf\u5728 45%',
  'and the line follows the configured threshold, not a baked-in one')
assert.equal(streakNote(0, 0.34, { minCoverage: 0.2 }, streakT), '', 'nothing drifted, so no note is printed')
assert.equal(streakNote(3, null, { minCoverage: 0.2 }, streakT), '', 'an overlap that was never measured carries no note')
assert.ok(streakNote(3, 0.34, {}, streakT).includes('\u2014'), 'a payload without the threshold prints a dash, not a guess')

// A host that never loaded the plugin answers 404 on the status route, and an
// empty panel looks exactly like a host with nothing to show. The panel is the
// only place that can tell the two apart, so the missing route gets its own line.
const plainT = (key) => ({
  failed: 'Read failed',
  routeMissing: 'This host has no drift-guard status route — restart dsh web',
}[key] ?? key)
const missing = Object.assign(new Error('status 404'), { status: 404 })
assert.equal(statusFailureText(missing, plainT), 'This host has no drift-guard status route — restart dsh web',
  'a missing route says the plugin is not loaded, not that the read failed')
const broken = Object.assign(new Error('status 500'), { status: 500 })
assert.equal(statusFailureText(broken, plainT), 'Read failed: status 500',
  'any other code keeps the failure and the code it carried')
assert.equal(statusFailureText(new Error('network down'), plainT), 'Read failed: network down',
  'an error without a status still prints its message')

// The history column prints `2/3` for two different questions. The tag is what
// keeps a reader from comparing a requirement ratio with a prohibition one.
const tagged = (key) => ({ reqTag: 'required', banTag: 'bans' }[key] ?? key)
assert.equal(kindTag('requirements', tagged), ' required',
  'a requirement ratio is tagged as the one it counted')
assert.equal(kindTag('forbidden', tagged), ' bans',
  'a prohibition ratio gets its own tag rather than borrowing the first')
assert.equal(kindTag(null, tagged), '',
  'a run with nothing measurable carries no tag at all')
assert.equal(kindTag(undefined, tagged), '',
  'a log line written before the tag existed still renders')

// The history row pasted the raw judge token, which mixes a verdict with the
// state of a call that never happened, and left English words in a Chinese row.
const judgeT = (key) => ({
  tagAligned: 'semantic \u00b7 aligned',
  tagDrifted: 'semantic \u00b7 drifted',
  tagSkipped: 'semantic \u00b7 not sent',
  tagError: 'semantic \u00b7 failed',
  tagRaw: 'judge',
}[key] ?? key)
assert.equal(judgeTag('drifted', judgeT), 'semantic \u00b7 drifted',
  'a verdict reads as the verdict it was')
assert.equal(judgeTag('skipped', judgeT), 'semantic \u00b7 not sent',
  'a call that never ran says so instead of naming a verdict')
assert.equal(judgeTag('nonsense', judgeT), 'judge\u00b7nonsense',
  'an unknown token is shown with its own name rather than mapped to a guess')

// A key added to one dictionary and forgotten in the other prints its own name
// to the reader. Parity is the only thing that keeps a locale from going quiet.
const dict = exported.__test.dict
const missingKeys = (from, into) => Object.keys(from).filter((key) => into[key] === undefined)
assert.deepEqual(missingKeys(dict.zh, dict.en), [], 'every Chinese key has an English one')
assert.deepEqual(missingKeys(dict.en, dict.zh), [], 'every English key has a Chinese one')
// Parity says the key exists; only the shipped dictionary says what it reads as.
const shipped = (key) => dict.zh[key] ?? key
assert.equal(judgeTag('drifted', shipped), '\u8bed\u4e49\u00b7\u504f\u79bb', 'the shipped Chinese row names the verdict in Chinese')
assert.equal(judgeTag('skipped', shipped), '\u8bed\u4e49\u00b7\u672a\u9001\u5224', 'and a missing call is not called a verdict in Chinese either')

// The header badge reports the streak against its threshold; a log row used to
// report the numerator alone, so the same number read differently in one panel.
assert.equal(streakText({ streak: 3, escalateAfter: 4 }), 's3/4',
  'a log row prints the streak against the threshold the host recorded with it')
assert.equal(streakText({ streak: 2 }), 's2',
  'an entry written before the threshold was recorded still prints its streak')
assert.equal(streakText({ streak: 1, escalateAfter: 0 }), 's1',
  'a zero threshold is not a denominator')
assert.equal(streakText(undefined), 's0',
  'a missing entry prints the empty streak rather than NaN')

// A passed row used to carry no evidence: the tooltip named the terms a row
// missed, so a checkmark had nothing behind it. The same list read the other way
// is what the row did, and for a prohibition it is what broke it.
const zh = (key) => dict.zh[key] ?? key
assert.equal(hitEvidence({ polarity: 'require', hitNames: ['\u7f13\u5b58\u5c42', '\u5355\u5143\u6d4b\u8bd5'], hits: ['\u7f13\u5b58\u5c42'] }, zh), '\u547d\u4e2d: \u7f13\u5b58\u5c42\u3001\u5355\u5143\u6d4b\u8bd5',
  'a reached requirement names the terms that carried it, thinned the way a miss is')
assert.equal(hitEvidence({ polarity: 'forbid', hits: ['\u516c\u5f00 API'] }, zh), '\u8fdd\u53cd: \u516c\u5f00 API',
  'a broken prohibition names the terms that broke it')
assert.equal(hitEvidence({ polarity: 'require', hitNames: [] }, zh), '',
  'a row that hit nothing prints no line at all')
assert.equal(hitEvidence({ polarity: 'require', hits: ['a', 'b'] }, zh), '\u547d\u4e2d: a\u3001b',
  'a record written before the thinned list existed still names its hits')

// The check's word for a prohibition is not the requirement's word. A
// prohibition the small model could not find in the answer is one the round
// kept, so printing “没做到” beside 未违反 reads as a failure the ruling never made.
assert.equal(judgeWord('done', 'require', zh), '做到', 'a reviewed requirement says it was done')
assert.equal(judgeWord('missing', 'require', zh), '没做到', 'and one it could not find says so')
assert.equal(judgeWord('done', 'forbid', zh), '守住', 'a reviewed prohibition says it was kept')
assert.equal(judgeWord('missing', 'forbid', zh), '未提及',
  'a prohibition the answer never raised is kept, not missed')
assert.equal(judgeWord('missing', 'forbid', zh) === judgeWord('missing', 'require', zh), false,
  'the two polarities never borrow each other\u2019s word')

// Every row that prints a fraction prints it the same way: the queued row, the
// history row of the same correction, and the outcome it settled into sit on one
// screen, so "0/2" above "0/2 禁令" would be one round read two ways.
assert.equal(countedRatio({ reached: 2, total: 3, kind: 'requirements' }, zh), '2/3 要求',
  'the queued ratio names the requirements it counted')
assert.equal(countedRatio({ reached: 1, total: 1, kind: 'forbidden' }, zh), '1/1 禁令',
  'and a prohibition-only ratio says so too')
assert.equal(countedRatio({ reached: 0, total: 2 }, zh), '0/2',
  'a record queued before the kind was stored prints the bare ratio instead of guessing')
// The settled row reads the correction it was built from, and the tooltip reads
// the outcome measured after it; both were written by the same round, so both
// carry the polarity the round was counted in.
assert.equal(countedRatio({ reached: 3, total: 3, kind: 'requirements' }, zh), '3/3 要求',
  'a settled correction keeps the tag of the counts it recorded')
assert.equal(countedRatio({ reached: 2, total: 2, kind: 'forbidden' }, zh), '2/2 禁令',
  'and a brief of prohibitions settles under its own word')
// The arrow beside the settled row is the same round total, so it needs the
// same word: an untagged arrow next to a tagged line reads as another question.
assert.equal(outcomeOf({ outcome: { reached: 3, total: 3, delta: 2, kind: 'requirements' } }, zh),
  ' → 3/3 要求 (+2)',
  'the settled arrow names the requirements it counted')
assert.equal(outcomeOf({ outcome: { reached: 2, total: 2, delta: 1, kind: 'forbidden' } }, zh),
  ' → 2/2 禁令 (+1)',
  'and a settled prohibition keeps its own word')
assert.equal(outcomeOf({ outcome: { reached: 1, total: 3, delta: -2, kind: 'requirements' } }, zh),
  ' → 1/3 要求 (-2)',
  'a drop keeps its sign beside the tagged ratio')
assert.equal(outcomeOf({ outcome: { reached: 2, total: 3, delta: 1 } }, zh), ' → 2/3 (+1)',
  'a record settled before the kind was stored prints the bare arrow instead of guessing')
assert.equal(outcomeOf({}, zh), '', 'a row that never settled has no arrow')

// A deployment can switch a check off, and the empty list that follows looks
// the same as "nothing drifted". The panel has to name the switch instead.
assert.deepEqual(offNotes({ config: { subgoals: false, correct: false } }, zh),
  [dict.zh.subgoalsOff, dict.zh.correctOff],
  'a switched-off check says so rather than leaving an empty list to be read as a clean round')
assert.deepEqual(offNotes({ config: { subgoals: true, correct: true } }, zh), [],
  'a running check produces no note')
assert.deepEqual(offNotes({ config: { correct: false } }, zh), [dict.zh.correctOff],
  'only the switched-off feature is named')
assert.deepEqual(offNotes(null, zh), [], 'a missing status says nothing')
// The round-end pass is the only thing that scores a round which stops. Switched
// off, "not measured yet" never resolves, and the panel promising the next round
// would be wrong: the next round does not exist for a run that already ended.
assert.deepEqual(offNotes({ config: { checkOnTurnEnd: false } }, zh), [dict.zh.turnEndOff],
  'a switched-off round-end pass says so instead of promising a score that never comes')
assert.deepEqual(offNotes({ config: { checkOnTurnEnd: true } }, zh), [],
  'the default round-end pass produces no note')

// A borderline item the check never saw is not one the check reviewed. The cap
// and the failed call each get a line already; a check that was never asked is a
// third reason, and the row it leaves word-scored has to say so.
assert.equal(judgeOffNote({ judgeOff: 2 }, zh), `${dict.zh.judgeOffNote} 2`,
  'a check that never ran says how many items kept the word score')
assert.equal(judgeOffNote({ judgeOff: 0 }, zh), '',
  'a round that asked the check prints nothing')
assert.equal(judgeOffNote(null, zh), '',
  'a missing report says nothing')

// A decision row prints the overlap of the answers it counted. A round that
// counted none has no such number: the plan leaves the field at its unset 1,
// so the row must not print a 100% nothing measured.
assert.equal(historyRate({ streak: 0, streakCoverage: 1, score: 0.42 }), '\u2014',
  'a quiet round prints no overlap rather than the unset 100%')
assert.equal(historyRate({ streak: 2, streakCoverage: 0.2857 }), '28.5%', 'a counted round prints the overlap it measured')
assert.equal(historyRate({ streak: 2, score: 0.5 }), '50%', 'a row stored before the field existed falls back to its score')

// An answer too short to be scored for drift is not in the streak. A zero streak
// reads as "nothing drifted" whether or not any answer was long enough to tell,
// so the panel names the answers it left out and the floor that skipped them.
assert.match(shortAnswersNote({ shortAnswers: 2 }, { minAnswerChars: 40 }, zh), /2 条回答短于 40 字/u,
  'an answer the streak skipped is reported with the floor that skipped it')
assert.equal(shortAnswersNote({ shortAnswers: 0 }, { minAnswerChars: 40 }, zh), '',
  'a round with no skipped answers prints nothing')
assert.equal(shortAnswersNote({ shortAnswers: 3 }, {}, zh), '',
  'without the floor the note cannot name one, so it says nothing')

// A count of unmeasurable sub-goals says the list is shorter than the brief
// without saying which line could not be judged. The names ride along, capped.
assert.equal(unmeasuredNames([{ text: '补上单元测试', measurable: true }, { text: '👍👍👍', measurable: false }]), '（👍👍👍）',
  'the note names the line it could not judge')
assert.equal(unmeasuredNames([{ text: 'a', measurable: false }, { text: 'b', measurable: false }, { text: 'c', measurable: false }, { text: 'd', measurable: false }, { text: 'e', measurable: false }]),
  '（a；b；c；d…共5条）', 'five names are capped at four with the total still stated')
assert.equal(unmeasuredNames([{ text: '补上单元测试', measurable: true }]), '',
  'every line measurable prints no names')

// A correction names one item, and the round total can move without that item
// moving. The settlement stores which item it was; the row has to say whether
// that one landed, or the tally beside it is the only evidence a reader has.
assert.equal(namedOutcome({ named: { text: '补上单元测试', reached: true, forbid: false } }, zh),
  ' · 点名「补上单元测试」：这一轮做到了', 'the row repeats the item the correction named')
assert.equal(namedOutcome({ named: { text: '补上单元测试', reached: false, forbid: false } }, zh),
  ' · 点名「补上单元测试」：这一轮仍然没做到', 'a named requirement that stayed open says so')
assert.equal(namedOutcome({ named: { text: '不要改动公开 API 的签名', reached: true, forbid: true } }, zh),
  ' · 点名「不要改动公开 API 的签名」：这一轮守住了', 'a named prohibition is kept, not reached')
assert.equal(namedOutcome({ named: { text: '不要改动公开 API 的签名', reached: false, forbid: true } }, zh),
  ' · 点名「不要改动公开 API 的签名」：这一轮没守住', 'a broken prohibition says it was broken')
assert.equal(namedOutcome({ delta: 1, reached: 2, total: 3 }, zh), '',
  'a correction that named nothing adds no line')
assert.equal(outcomeOf({ outcome: { reached: 2, total: 3, delta: 1, kind: 'requirements', named: { text: '补上单元测试', reached: true, forbid: false } } }, zh),
  ' → 2/3 要求 (+1) · 点名「补上单元测试」：这一轮做到了', 'the settlement line carries the item it asked for')

// The flow rows and the correction body open with a round number, so the
// header of the record they produced has to carry the same one. Matching them by
// clock time leaves a stopped round and its correction unlinked on one screen.
const en = (key) => dict.en[key] ?? key
// The stored mark of an old record is an id, not an ordinal, and is not printed
// as one: "msg_17" in a round label reads as a round number that never existed.
assert.equal(roundPrefix({ roundNumber: 3 }, zh), '第3轮 · ', 'a correction header names its round')
assert.equal(roundPrefix({ roundNumber: 3 }, en), 'round 3 · ',
  'and the English header uses its own word order')
assert.equal(roundPrefix({}, zh), '', 'a record written before the field prints no round')
assert.equal(roundPrefix(null, zh), '', 'a missing record prints nothing rather than a guess')
assert.equal(roundPrefix({ round: 'msg_17' }, zh), '',
  'a stored round mark is not printed as an ordinal')


// A window reminder lands on a row whose streak is zero. The row has to carry
// the rule that fired and the numbers it fired on, or it reads as a reminder
// nothing asked for.
const cfg = { minCoverage: 0.2, windowSteps: 8, minAnswerChars: 40 }
const windowNote = contextDriftNote({ reminder: 'context', score: 0, shortAnswers: 4 }, cfg, zh)
assert.ok(windowNote.includes('累计提醒'), 'the window rule is named')
assert.ok(windowNote.includes('4 条以上消息'), 'and the window it looked at')
assert.ok(windowNote.includes('0%') && windowNote.includes('20%'), 'with the score and the line')
assert.ok(windowNote.includes('4 条回答短于 40 字'), 'and why the streak counted nothing')
assert.equal(contextDriftNote({ reminder: 'remind', score: 0 }, cfg, zh), '',
  'a streak reminder needs no window explanation')
assert.ok(contextDriftNote({ reminder: 'context', score: 0.12 }, {}, zh).includes('12%'),
  'a payload without the thresholds still prints the score it has')
assert.ok(contextDriftNote({ reminder: 'context', score: 0.12 }, {}, zh).includes('—'),
  'and a threshold it lacks prints a dash rather than a fabricated 20%')
assert.ok(contextDriftNote({ reminder: 'context', score: 0, shortAnswers: 2 }, { ...cfg }, en).includes('Window reminder'),
  'the English row says it in its own words')

// The pill's colour rung is the count that actually sends a reminder. Half of
// the escalation threshold is a different line: with remind at 3 and escalate
// at 4 it paints the pill at 2, one answer before anything was sent.
assert.equal(streakTone(2, 4, 3), 'muted', 'one answer below the remind line is not yellow')
assert.equal(streakTone(3, 4, 3), 'warn', 'the remind line itself is')
assert.equal(streakTone(4, 4, 3), 'danger', 'the escalation line is red')
assert.equal(streakTone(2, 4), 'warn', 'a payload without the remind line keeps the old guess')

// A decision row names its round from the entry's own ordinal. Log entries
// carry `round` and no `roundNumber` — that field belongs to queued and sent
// corrections — so reading it printed `\u7b2cundefined\u8f6e` on every row.
const row = { round: 3, streak: 1, escalateAfter: 2, score: 0.08, finalAction: 'remind' }
assert.ok(historySummary(row, zh).startsWith('\u7b2c3\u8f6e \u00b7 '), 'a decision row names its round')
assert.ok(!historySummary(row, zh).includes('undefined'), 'and never prints a field the entry lacks')
assert.deepEqual(historySummary({ ...row, round: 'msg_17' }, zh), 's1/2 \u00b7 8%',
  'a mark in the round field is not printed as an ordinal')
assert.deepEqual(historySummary({ streak: 0, escalateAfter: 4, score: 0 }, zh), 's0/4 \u00b7 \u2014',
  'a row without a round starts at the streak, and an uncounted round has no rate')
const full = historySummary({ ...row, subgoals: '1/3', subgoalsKind: 'requirements', judgeInvoked: true, judgeResult: 'judged' }, zh)
assert.ok(full.includes('1/3') && full.includes(judgeTag('judged', zh)),
  'the sub-goal ratio and the judge token keep their places after the fix')

// A row past the reminder ceiling shows a streak above both lines and no
// action. It has to say the guard's two reminders for this task are gone, or it
// reads as drift too small to act on.
const spent = { finalAction: 'assess', streak: 4, escalateAfter: 4, reminders: 2, reminderCeiling: 2 }
assert.ok(budgetNote(spent, { remindAfter: 2 }, zh).includes('已发过 2 条'),
  'a silent row past the ceiling says how many reminders went out')
assert.ok(budgetNote(spent, { remindAfter: 2 }, zh).includes('最多发 2 条'),
  'and the ceiling it reached')
assert.equal(budgetNote({ ...spent, reminders: 1 }, { remindAfter: 2 }, zh), '',
  'one reminder below the ceiling is not a spent budget')
assert.equal(budgetNote({ ...spent, finalAction: 'correct' }, { remindAfter: 2 }, zh), '',
  'a row that acted needs no excuse')
assert.equal(budgetNote({ ...spent, streak: 1 }, { remindAfter: 2 }, zh), '',
  'a quiet row below the reminder line is just quiet')
assert.ok(budgetNote(spent, { remindAfter: 2 }, en).includes('No reminder this round'),
  'the English row says it in its own words')

// The anchor list is capped, and coverage is computed on whatever survived the
// cap. A page that lists the survivors without the count claims the whole brief
// was measured.
const capped = { anchors: ['cache', 'session', 'invalidate'], considered: 36 }
assert.ok(anchorsConsideredNote(capped, { maxAnchors: 24 }, zh).includes('36 个目标词'),
  'a capped anchor list says how many terms it chose from')
assert.ok(anchorsConsideredNote(capped, { maxAnchors: 24 }, zh).includes('前 3 个'),
  'and how many it kept')
assert.ok(anchorsConsideredNote(capped, { maxAnchors: 24 }, zh).includes('其余 33 个'),
  'and how many were left out')
assert.ok(anchorsConsideredNote(capped, { maxAnchors: 24 }, zh).includes('上限 24'),
  'the cap itself is on the page')
assert.equal(anchorsConsideredNote({ anchors: ['cache'], considered: 1 }, { maxAnchors: 24 }, zh), '',
  'a brief that fit the cap needs no note')
assert.equal(anchorsConsideredNote({ anchors: ['cache'] }, { maxAnchors: 24 }, zh), '',
  'an older report without the count prints nothing rather than a guess')
assert.ok(anchorsConsideredNote(capped, { maxAnchors: 24 }, en).includes('3 heaviest of 36'),
  'the English note says it in its own words')

// A brief that cuts into one requirement can only be reminded: a correction
// needs a second item or a prohibition. The panel says so where the list is,
// or the plateau of no-action rows reads as a verdict the guard never acted on.
const oneItem = { total: 1, forbids: 0, correctable: false }
assert.ok(singleItemNote(oneItem, zh).includes('只切出 1 条可判条目'),
  'a one-item brief says the list cannot produce a correction')
assert.ok(singleItemNote(oneItem, zh).includes('只发提醒'), 'and what it does instead')
assert.equal(singleItemNote({ total: 2, forbids: 0, correctable: true }, zh), '',
  'a two-item brief is correctable and needs no line')
assert.equal(singleItemNote({ total: 1, forbids: 1, correctable: true }, zh), '',
  'one requirement plus a prohibition is correctable too')
assert.equal(singleItemNote({ total: 0, correctable: false }, zh), '',
  'a brief with no scorable item is silent for another reason')
assert.equal(singleItemNote(null, zh), '', 'no report yet means no claim')
assert.ok(singleItemNote(oneItem, en).includes('one scorable item'), 'the English line says it too')

// A row's coverage is a ratio over that item's own windows, and the per-item
// slots keep only the heaviest few. The list says so, or `8/50` reads as 8/8.
const itemPool = { items: [{ anchors: 8, considered: 50 }, { anchors: 3, considered: 3 }] }
assert.ok(itemAnchorNote(itemPool, { subgoalMaxAnchors: 8 }, zh).includes('1 条要求被名额截断'),
  'a capped item says how many items lost windows')
assert.ok(itemAnchorNote(itemPool, { subgoalMaxAnchors: 8 }, zh).includes('从 50 个里取了 8 个'),
  'and names the widest pool it cut')
assert.equal(itemAnchorNote({ items: [{ anchors: 3, considered: 3 }] }, { subgoalMaxAnchors: 8 }, zh), '',
  'an item that kept its whole pool needs no line')
assert.equal(itemAnchorNote(null, { subgoalMaxAnchors: 8 }, zh), '', 'no report means no claim')
assert.ok(itemAnchorNote(itemPool, { subgoalMaxAnchors: 8 }, en).includes('kept 8'), 'the English line says it too')

// The guard measures the latest human message when nothing is pinned, and the
// cell used to say only "automatic" — the reader could not check which brief
// the percentages belonged to. The derived text now travels into the cell.
const pinnedGoal = { goal: { text: '补上深色模式', manual: true }, subgoals: { goal: '别的任务书' } }
assert.equal(goalTextOf(pinnedGoal, zh), '补上深色模式', 'a pinned goal prints as itself')
const derivedGoal = { goal: null, subgoals: { goal: '1、补上深色模式。\n2、换掉下拉菜单。' } }
assert.ok(goalTextOf(derivedGoal, zh).startsWith('自动：'), 'an automatic goal says it is automatic')
assert.ok(goalTextOf(derivedGoal, zh).includes('换掉下拉菜单'), 'and prints the brief it measures')
const anchorOnly = { goal: null, anchors: { goal: '只从锚点报告里来' } }
assert.ok(goalTextOf(anchorOnly, zh).includes('只从锚点报告里来'), 'the anchor report is the second source')
assert.equal(goalTextOf({ goal: null, subgoals: { goal: null } }, zh), zh ? '自动（最新人类消息）' : '', 'no text anywhere keeps the label')
assert.ok(goalTextOf(derivedGoal, en).startsWith('Automatic: '), 'the English cell says it too')

// A reminder's text is what the model read, so its header has to name the round
// and the streak that text was written for.
assert.equal(reminderHead({ round: 3, streak: 4 }, zh), '第3轮 · 连续 4', 'a reminder record names its round and streak')
assert.equal(reminderHead({ round: 3, streak: 4 }, en), 'round 3 · streak 4', 'the English header says it too')
assert.ok(reminderHead({ round: null, streak: 2 }, zh).includes('第—轮'), 'a record without a round does not invent one')
assert.ok(!reminderHead({ round: null, streak: 2 }, zh).includes('undefined'), 'and never prints undefined')

// A fold removes the task message, and the guard keeps measuring the text it
// held; the chips above would otherwise read as scored against what is on
// screen now.
assert.ok(heldAnchorNote({ stats: { last: { anchorHeld: true } } }, zh).includes('折叠前'), 'a held anchor says it is the pre-fold one')
assert.equal(heldAnchorNote({ stats: { last: { anchorHeld: false } } }, zh), '', 'a current anchor says nothing')
assert.equal(heldAnchorNote({}, zh), '', 'a payload without the flag stays quiet')
assert.ok(heldAnchorNote({ stats: { last: { anchorHeld: true } } }, en).includes('pre-fold'), 'the English note says it too')

// Deferred scoring moves the measurement to the next request, so the row's
// clock time is not the moment the round ended; both the row and the list say so.
const deferredRow = { round: 3, streak: 2, score: 0.1, anchorHeld: false, shortAnswers: 0, assessedAt: 'next-step' }
assert.ok(historySummary(deferredRow, zh).includes('下一步量'), 'a deferred row says it was measured later')
assert.ok(!historySummary({ ...deferredRow, assessedAt: 'commit' }, zh).includes('下一步量'), 'a commit-scored row does not')
assert.ok(timingNote({ config: { checkTiming: 'deferred' } }, zh).includes('下一个请求'), 'the list says scoring is deferred')
assert.equal(timingNote({ config: { checkTiming: 'immediate' } }, zh), '', 'immediate scoring says nothing')
assert.equal(timingNote({}, zh), '', 'a payload without the setting stays quiet')
assert.ok(timingNote({ config: { checkTiming: 'deferred' } }, en).includes('deferred'), 'the English note says it too')

// The gate that decides a correction is a number; a drifting round under it
// reads as one the guard decided not to act on unless the comparison is shown.
const heldRow = { finalAction: 'assess', requirements: 2, undone: 1, correctAfter: 2 }
assert.ok(gateNote(heldRow, zh).includes('未完成 1 条'), 'a round under the gate says so')
assert.ok(gateNote(heldRow, zh).includes('correctAfter 2'), 'and names the line it fell short of')
assert.equal(gateNote({ ...heldRow, undone: 2 }, zh), '', 'a round at the gate stays quiet')
assert.equal(gateNote({ ...heldRow, requirements: 1 }, zh), '', 'a one-item brief keeps its own note')
assert.equal(gateNote({ ...heldRow, finalAction: 'correct' }, zh), '', 'a corrected round needs no explanation')
assert.equal(gateNote({}, zh), '', 'an older row without the counts stays quiet')
assert.ok(gateNote(heldRow, en).includes('below the correctAfter line'), 'the English note says it too')

// A dropped tail names the limit it fell over, not just how many pieces went
// missing: the count alone reads like a property of that brief.
assert.ok(omittedNote({ omitted: 4 }, { subgoalMaxCount: 16 }, zh).includes('未纳入 4 条'), 'the note counts the dropped pieces')
assert.ok(omittedNote({ omitted: 4 }, { subgoalMaxCount: 16 }, zh).includes('上限 16 条'), 'and names the limit they fell over')
assert.ok(omittedNote({ omitted: 2 }, {}, zh).includes('上限 \u2014 条'), 'a missing limit prints the dash instead of a guess')
assert.equal(omittedNote({ omitted: 0 }, { subgoalMaxCount: 16 }, zh), '', 'a brief that fit the limit gets no note')
assert.equal(omittedNote({}, { subgoalMaxCount: 16 }, zh), '', 'an older report without the count stays quiet')
assert.ok(omittedNote({ omitted: 3 }, { subgoalMaxCount: 16 }, en).includes('over the limit of 16'), 'the English note says it too')

// Two semantic checks share one cell. A bare count could say neither which
// one failed nor that the other had turned items into done.
const bothFell = { judgeChecks: { answerFallback: 2, groupFallback: 3, groupCalled: 4, groupFlipped: 1 } }
assert.ok(judgeDetail(bothFell, zh).includes('回答判分回落 2 次'), 'the cell names the answers that went unjudged')
assert.ok(judgeDetail(bothFell, zh).includes('小目标复核回落 3 次'), 'and the recheck that answered nothing')
assert.ok(judgeDetail({ judgeChecks: { groupFallback: 3 } }, zh).includes('小目标复核回落 3 次'), 'one failing check is named alone')
assert.ok(judgeDetail({ judgeChecks: { groupFallback: 3 } }, zh).indexOf('回答判分') < 0, 'and the check that worked is not blamed')
assert.equal(judgeDetail({ judgeChecks: { answerFallback: 0, groupFallback: 0 } }, zh), '', 'a run with no fallback stays quiet')
assert.equal(judgeDetail({}, zh), '', 'an older payload without the counts stays quiet')
assert.ok(judgeDetail(bothFell, en).includes('item recheck fell back 3'), 'the English cell says it too')
assert.ok(judgeFlipNote(bothFell, zh).includes('把 1 条从词面分改成了做到'), 'the note counts the items the recheck turned')
assert.equal(judgeFlipNote({ judgeChecks: { groupFlipped: 0 } }, zh), '', 'a check that changed nothing says nothing')
assert.equal(judgeFlipNote({}, zh), '', 'an older payload has no flip count to report')

// The panel shows a lifetime count of corrections that went flat; the count the
// next correction narrows from is a run of them, and it resets.
{
  const near = { correctionMisses: 1, config: { correctEscalateAfter: 2 } }
  assert.ok(narrowingNote(near, zh).includes('已连续 1 条纠偏没有改变结果'), 'the note counts the run that is still failing')
  assert.ok(narrowingNote(near, zh).includes('再累计到 2 条'), 'and names the limit that run is measured against')
  assert.equal(narrowingNote({ correctionMisses: 2, config: { correctEscalateAfter: 2 } }, zh).includes('下一条纠偏只点名一条子目标'), true, 'at the limit the note says the next correction narrows')
  assert.equal(narrowingNote({ correctionMisses: 0, config: { correctEscalateAfter: 2 } }, zh), '', 'a run of zero is silent: the last correction moved something')
  assert.equal(narrowingNote({}, zh), '', 'an old payload without the run says nothing rather than guessing zero')
  assert.equal(narrowingNote({ correctionMisses: 1 }, zh), '', 'and a payload without the limit does not invent one')
  assert.ok(narrowingNote(near, en).includes('The last 1 correction'), 'the English note counts the run too')
  assert.ok(narrowingNote({ correctionMisses: 3, config: { correctEscalateAfter: 2 } }, en).includes('the next one names one sub-goal only'), 'past the limit the note says the next correction narrows')
}
console.log('drift-guard panel: all checks passed')

// An escalation below the judge line was never checked, and the row has to say
// so: without it a reader cannot tell "the check said nothing" from "the check
// was not due yet".
const gatedRow = { judgeGate: 'below', streak: 3, reminder: 'escalate' }
assert.ok(judgeGateNote(gatedRow, { judgeAfter: 9 }, zh).includes('连续 3 条'), 'a gated escalation names the streak it reached')
assert.ok(judgeGateNote(gatedRow, { judgeAfter: 9 }, zh).includes('校验线在 9 条'), 'and the line the check waits for')
assert.equal(judgeGateNote({ ...gatedRow, judgeGate: null }, { judgeAfter: 9 }, zh), '', 'a checked round needs no gate line')
assert.equal(judgeGateNote({ streak: 3 }, { judgeAfter: 9 }, zh), '', 'an older row without the gate stays quiet')
assert.equal(judgeGateNote(gatedRow, {}, zh), '', 'a payload without the line does not guess one')
assert.equal(judgeGateNote({ judgeGate: 'below', streak: 0 }, { judgeAfter: 9 }, zh), '', 'no streak means nothing was gated')
assert.ok(judgeGateNote(gatedRow, { judgeAfter: 9 }, en).includes('the check runs from 9'), 'the English note says it too')

// The notes that count items left on the word score say "against the threshold"
// without saying how near that is; the band is the rule that picked them.
const offReport = { judgeOff: 2, judgeSkipped: 0, judgeFailed: 0, items: [] }
const bandConfig = { subgoalMinCoverage: 0.2, subgoalJudgeBand: 0.15 }
assert.ok(judgeBandNote(offReport, bandConfig, zh).includes('20%'), 'the band note names the threshold it is measured from')
assert.ok(judgeBandNote(offReport, bandConfig, zh).includes('±15%'), 'and the band that picked the items')
assert.ok(judgeBandNote({ judgeOff: 0, items: [{ judged: { verdict: 'reached' } }] }, bandConfig, zh).includes('±15%'),
  'a written verdict prints the band that let the item in')
assert.equal(judgeBandNote({ judgeOff: 0, judgeSkipped: 0, judgeFailed: 0, items: [] }, bandConfig, zh), '',
  'nothing near the threshold says nothing')
assert.equal(judgeBandNote(offReport, { subgoalMinCoverage: 0.2 }, zh), '', 'a payload without the band does not guess one')
assert.equal(judgeBandNote(offReport, { subgoalJudgeBand: 0.15 }, zh), '', 'nor one without the threshold')
assert.ok(judgeBandNote(offReport, bandConfig, en).includes('±15% of the 20% line'), 'the English note says it too')

// An escalation under recovery=compact folds nothing in three different ways,
// and a row that said nothing read as one that did.
assert.ok(compactGateNote({ compactGate: 'below', streak: 4 }, { compactAfter: 9 }, zh).includes('压缩线在 9 条'),
  'a fold skipped for being below its line names the line')
assert.ok(compactGateNote({ compactGate: 'missing' }, { compactAfter: 4 }, zh).includes('没有压缩服务'),
  'a deployment with no compaction service says so')
assert.ok(compactGateNote({ compactGate: 'failed', compactError: 'boom' }, { compactAfter: 4 }, zh).includes('boom'),
  'a fold that threw carries the message')
assert.ok(compactGateNote({ compactGate: 'failed' }, { compactAfter: 4 }, zh).includes('没有给出原因'),
  'and a throw with no message still says the call failed')
assert.equal(compactGateNote({ compactGate: null, streak: 4 }, { compactAfter: 4 }, zh), '',
  'a fold that ran says nothing')
assert.equal(compactGateNote({ compactGate: 'below', streak: 4 }, {}, zh), '', 'a payload without the line does not guess one')
assert.equal(compactGateNote(undefined, { compactAfter: 4 }, zh), '', 'an old row without the field says nothing')
assert.ok(compactGateNote({ compactGate: 'below', streak: 4 }, { compactAfter: 9 }, en).includes('the fold runs from 9'),
  'the English note names the line too')

// A zero on the streak reads as "every answer met the task" unless the cut a
// new task made is on the page.
assert.ok(streakResetNote({ streakReset: { from: 4, streak: 0 } }, zh).includes('从 4 条归零'),
  'a restarted run names the count it replaced')
assert.equal(streakResetNote({ streakReset: null }, zh), '', 'no cut says nothing')
assert.equal(streakResetNote({}, zh), '', 'an old status without the field says nothing')
assert.equal(streakResetNote({ streakReset: { from: 0 } }, zh), '', 'a cut to nothing is not a cut')
assert.ok(streakResetNote({ streakReset: { from: 4, streak: 0 } }, en).includes('run of 4 drifting answers'),
  'the English note says it too')

// A coverage percentage with no direction is a snapshot: the row says which way
// the requirement moved since the round before it.
assert.ok(itemMove({ coverage: 0.43, previousCoverage: 0.25 }, zh).includes('+18%'),
  'a row says how far its coverage rose')
assert.ok(itemMove({ coverage: 0.25, previousCoverage: 0.43 }, zh).includes('-18%'),
  'and how far it fell')
assert.equal(itemMove({ coverage: 0.43, previousCoverage: 0.43 }, zh).includes('±0%'), true,
  'a flat round reads as no change rather than nothing')
assert.equal(itemMove({ coverage: 0.43, previousCoverage: null }, zh), '',
  'a requirement the earlier reading did not have says nothing')
assert.equal(itemMove({ coverage: 0.43, previousCoverage: 0.25, polarity: 'forbid' }, zh), '',
  'a prohibition is kept or broken, not a percentage')
assert.ok(itemMove({ coverage: 0.43, previousCoverage: 0.25 }, en).includes('since the last round'),
  'the English note says it too')

// The list shows each row's own streak; which row the next correction names is
// the guard's pick, and the rows alone cannot show it.
{
  const items = [
    { text: 'first', missStreak: 3, reached: false },
    { text: 'second', missStreak: 1, reached: false },
  ]
  const long = nextTargetNote({ frontier: 'first', items }, zh)
  assert.ok(long.includes('first') && long.includes('连续 3 条偏离'), 'the note names the row the next correction picks')
  assert.ok(nextTargetNote({ frontier: 'second', items }, zh).includes('第一次偏离'),
    'a first miss reads as a first miss, not as a run')
  const tiedItems = [{ text: 'a', missStreak: 2, reached: false }, { text: 'b', missStreak: 2, reached: false }]
  assert.ok(nextTargetNote({ frontier: 'a', items: tiedItems }, zh).includes('2 条并列最久'),
    'a tie names how many rows share the longest miss')
  assert.equal(nextTargetNote({ frontier: null, items }, zh), '', 'nothing pending says nothing')
  assert.equal(nextTargetNote({ frontier: '', items }, zh), '', 'an empty pick says nothing')
  assert.ok(nextTargetNote({ frontier: 'gone', items }, zh).includes('gone'),
    'a pick the rows no longer hold still names itself')
  assert.ok(nextTargetNote({ frontier: 'first', items }, en).includes('will name'),
    'the English note says it too')
}

// The judge cell reports whether a route exists, not whether the check has been
// asked: zero triggers and three cleared answers print the same word there.
assert.ok(judgeRunNote({ judge: 'ready', stats: { judgeTriggered: 3, judgeCalled: 2, judgePassed: 1 } }, zh)
  .includes('\u89e6\u53d1 3 \u6b21'), 'a check that ran says how often it was asked')
assert.ok(judgeRunNote({ judge: 'ready', stats: { judgeTriggered: 3, judgeCalled: 2, judgePassed: 1 } }, zh)
  .includes('2 \u6b21\u771f\u7684\u95ee\u4e86\u670d\u52a1'), 'and how often it asked a service rather than a cache')
assert.ok(judgeRunNote({ judge: 'ready', stats: { judgeTriggered: 3, judgeCalled: 2, judgePassed: 1 } }, zh)
  .includes('\u5224\u5b9a\u901a\u8fc7 1 \u6b21'), 'and how often the answer was cleared')
assert.ok(judgeRunNote({ judge: 'ready', stats: { judgeTriggered: 0 }, config: { escalateAfter: 4, judgeAfter: 4 } }, zh)
  .includes('\u6821\u9a8c\u7ebf 4 \u6761'), 'a check that never ran names the line it waits for')
assert.equal(judgeRunNote({ judge: 'word-score', stats: { judgeTriggered: 3 } }, zh), '',
  'without a route there is no check to count')
assert.equal(judgeRunNote({ judge: 'ready', stats: {} }, zh), '',
  'a status from before the counts says nothing rather than zero')
assert.equal(judgeRunNote({ judge: 'ready', stats: { judgeTriggered: 0 }, config: {} }, zh), '',
  'without the lines to compare against, the idle note guesses nothing')
assert.ok(judgeRunNote({ judge: 'ready', stats: { judgeTriggered: 2, judgeCalled: 1, judgePassed: 1 } }, en)
  .includes('The check was triggered 2 time(s)'), 'the English note says it too')

// A row printed one percentage and neither integer it divides, so the score
// could be read but not checked.
assert.equal(hitRatio({ coverage: 3 / 7, hits: ['a', 'b', 'c'], anchors: 7, measurable: true }), '3/7',
  'a scored row prints the matches over the anchors')
assert.equal(hitRatio({ coverage: null, hits: [], anchors: 7, measurable: true }), '',
  'a preview has anchors but no reading, so it prints no zero')
assert.equal(hitRatio({ coverage: 0.5, hits: ['a'], anchors: 2, measurable: false }), '',
  'an item with no anchor has no ratio to print')
assert.equal(hitRatio({ coverage: 0.5, hits: ['a'], anchors: 0 }), '',
  'a zero anchor total is not a denominator')
assert.equal(hitRatio({ coverage: 0.5, anchors: 2 }), '',
  'a row from before the matches travelled says nothing')

// The recheck can be switched off, and then nothing is sent at all: the band
// rule describes a selection that never happens.
assert.ok(judgeSwitchNote({ subgoalJudge: false }, zh).includes('语义复核这一步关着'),
  'a switched-off recheck says so instead of reading as an empty check')
assert.equal(judgeSwitchNote({ subgoalJudge: true }, zh), '',
  'a recheck that runs says nothing extra')
assert.equal(judgeSwitchNote({}, zh), '', 'a payload without the switch does not claim it is off')
assert.equal(judgeBandNote({ judgeOff: 2, items: [] }, { ...bandConfig, subgoalJudge: false }, zh), '',
  'with the recheck off the band is not the reason any item stayed home')
assert.ok(judgeBandNote({ judgeOff: 2, items: [] }, { ...bandConfig, subgoalJudge: true }, zh).includes('±15%'),
  'and with it on the band still names itself')
assert.ok(judgeSwitchNote({ subgoalJudge: false }, en).includes('switched off'),
  'the English note says it too')

// "Fell back N times" says nothing about a check that never ran at all.
const runConfig = { subgoalJudge: true, subgoalMinCoverage: 0.2, subgoalJudgeBand: 0.15 }
assert.ok(groupRunNote({ judge: 'ready', judgeChecks: { groupTriggered: 2, groupCalled: 1 } }, runConfig, zh)
  .includes('触发 2 次'), 'the grouped recheck says how often it was scheduled')
assert.ok(groupRunNote({ judge: 'ready', judgeChecks: { groupTriggered: 2, groupCalled: 1 } }, runConfig, zh)
  .includes('其中 1 次真的问了服务'), 'and how many of those reached a service')
assert.ok(groupRunNote({ judge: 'ready', judgeChecks: { groupTriggered: 0, groupCalled: 0 } }, runConfig, zh)
  .includes('一次没跑'), 'a check that never started says so instead of staying silent')
assert.ok(groupRunNote({ judge: 'ready', judgeChecks: { groupTriggered: 0, groupCalled: 0 } }, runConfig, zh)
  .includes('±15%'), 'and names the band nothing has landed in yet')
assert.equal(groupRunNote({ judge: 'ready', judgeChecks: { groupTriggered: 2 } }, { ...runConfig, subgoalJudge: false }, zh), '',
  'a switched-off recheck is not reported twice')
assert.equal(groupRunNote({ judge: 'word-score', judgeChecks: { groupTriggered: 2 } }, runConfig, zh), '',
  'a report with no route says nothing about a check it cannot make')
assert.equal(groupRunNote({ judge: 'ready', judgeChecks: {} }, runConfig, zh), '',
  'a report from before the trigger count says nothing')
assert.ok(groupRunNote({ judge: 'ready', judgeChecks: { groupTriggered: 3, groupCalled: 3 } }, runConfig, en)
  .includes('triggered 3 time(s)'), 'the English note says it too')

// The top cell divides by the window and each row divides by its round: two
// percentages, two denominators, and only one of them was named.
const denom = exported.__test.windowNote
assert.ok(denom({ coverage: 0.43 }, { windowSteps: 8 }, zh).includes('最近 8 条消息'),
  'the note names how many messages the top cell counts')
assert.ok(denom({ coverage: 0.43 }, { windowSteps: 8 }, zh).includes('只算本轮作答'),
  'and says the rows below divide by the round instead')
assert.equal(denom({ coverage: null }, { windowSteps: 8 }, zh), '',
  'a goal with no score yet gets no denominator')
assert.equal(denom({ coverage: 0.43 }, {}, zh), '',
  'a status without a window width does not invent one')
assert.equal(denom({ coverage: 0.43 }, { windowSteps: 0 }, zh), '',
  'a zero window is not a window')
assert.ok(denom({ coverage: 0.43 }, { windowSteps: 8 }, en).includes('the last 8 messages'),
  'the English note names the width too')

// The check does not read what the ratio reads: it is handed fewer messages, so
// a verdict it returns rests on less context than the number beside it.
const judgeWinNote = exported.__test.judgeWindowNote
assert.ok(judgeWinNote({ judge: 'ready', stats: { judgeCalled: 1 }, config: { judgeMaxContext: 6, windowSteps: 8 } }, zh)
  .includes('最近 6 条消息'), 'the note names the window the check was given')
assert.ok(judgeWinNote({ judge: 'ready', stats: { judgeCalled: 1 }, config: { judgeMaxContext: 6, windowSteps: 8 } }, zh)
  .includes('词面分看 8 条'), 'and the wider one it is compared against')
assert.equal(judgeWinNote({ judge: 'ready', stats: { judgeCalled: 0 }, config: { judgeMaxContext: 6, windowSteps: 8 } }, zh), '',
  'a check that was never asked describes no window')
assert.equal(judgeWinNote({ judge: 'word-score', stats: { judgeCalled: 1 }, config: { judgeMaxContext: 6, windowSteps: 8 } }, zh), '',
  'a report with no route says nothing about what a check would read')
assert.equal(judgeWinNote({ judge: 'ready', stats: { judgeCalled: 1 }, config: { windowSteps: 8 } }, zh), '',
  'a status without the check window does not invent one')
assert.equal(judgeWinNote({ judge: 'ready', stats: { judgeCalled: 1 }, config: { judgeMaxContext: 8, windowSteps: 8 } }, zh), '',
  'equal windows are not a narrower one')
assert.ok(judgeWinNote({ judge: 'ready', stats: { judgeCalled: 2 }, config: { judgeMaxContext: 6, windowSteps: 8 } }, en)
  .includes('the last 6 messages'), 'the English note names it too')

// A correction written at a round's end is delivered by the next round's first
// request. Its row prints the time it was written, so the mark has to say which
// of the two moments that clock belongs to.
const carriedMark = exported.__test.carriedTag
assert.equal(carriedMark({ carried: true }, zh), '上一轮收尾写好，下一轮才送达', 'a carried correction says so on its row')
assert.equal(carriedMark({}, zh), '', 'a correction written and read in the same round claims no delay')
assert.equal(carriedMark({ carried: false }, zh), '', 'a false mark is not a delay either')
assert.equal(carriedMark(null, zh), '', 'an empty row prints nothing')
assert.ok(carriedMark({ carried: true }, en).includes('delivered on the next request'), 'the English row says it too')

// Every record in the panel is read by one clock reader, so it has to read the
// one time format the host writes. A reminder row once stored an epoch and the
// row printed a separator with no time after it.
const clock = exported.__test.clockOf
assert.match(clock('2026-12-09T15:04:05.000Z'), /^\d{1,2}:\d{2}:\d{2}$/u, 'an ISO time prints as a clock')
assert.doesNotMatch(clock('2026-12-09T15:04:05.000Z'), /T/u, 'not as the stored string')
assert.match(clock(Date.UTC(2026, 11, 9, 15, 4, 5)), /^\d{1,2}:\d{2}:\d{2}$/u, 'a recorded epoch reads as a clock too')
assert.equal(clock(null), '', 'and neither is a missing one')

// One word covers two histories: a check turned off in the config, and a check
// turned on with only half a route. The second is a misconfiguration the reader
// can fix, so the panel has to name it.
const routeNote = exported.__test.judgeRouteNote
assert.ok(routeNote({ judge: 'word-score', config: { judgeEnabled: true, judgeHalfRoute: true } }, zh)
  .includes('只填了一个'), 'an unpaired route is named as the reason the check is off')
assert.equal(routeNote({ judge: 'word-score', config: { judgeEnabled: false, judgeHalfRoute: false } }, zh), '',
  'a check switched off in the config is not called a broken route')
assert.equal(routeNote({ judge: 'word-score', config: { judgeEnabled: false, judgeHalfRoute: true } }, zh), '',
  'a check switched off with a half-typed route is still switched off, not broken')
assert.equal(routeNote({ judge: 'ready', config: { judgeEnabled: true, judgeHalfRoute: false } }, zh), '',
  'a complete route says nothing')
assert.equal(routeNote({ judge: 'word-score', config: { judgeEnabled: true } }, zh), '',
  'a status without the half-route fact does not invent one')
assert.ok(routeNote({ judge: 'word-score', config: { judgeEnabled: true, judgeHalfRoute: true } }, en)
  .includes('only one of judge.provider and judge.model'), 'the English note names it too')

// The rows above a brief say whether a ban is broken *now*; each round
// overwrites them, so a violation that clears leaves the panel with no trace
// that the session ever broke one. The lifetime tally is the only outlet, and
// the stats line printed it while the panel had no line for it.
{
  const note = exported.__test.forbidViolationNote
  assert.ok(note({ stats: { forbidViolations: 2 } }, zh).includes('累计 2 次踩到禁止项'),
    'the panel counts the prohibitions the session broke, across rounds')
  assert.ok(note({ stats: { forbidViolations: 2 } }, en).includes('2 prohibition violation(s) this session'),
    'the English note counts them too')
  assert.equal(note({ stats: { forbidViolations: 0 } }, zh), '',
    'a session that broke none says nothing rather than printing a zero')
  assert.equal(note({}, zh), '', 'an old payload without the tally does not invent one')
  assert.equal(note({ stats: { forbidViolations: 'x' } }, zh), '',
    'a non-numeric tally is not turned into a sentence')
}

// Every other line on the panel counts drift, corrections or violations; none
// says whether the guard has judged a single round. A session whose scoring
// stopped and one with nothing to report read the same until this count has a
// line. The slash command printed it and the page did not.
{
  const note = exported.__test.totalCheckNote
  assert.ok(note({ stats: { totalCheck: 5 } }, zh).includes('已判定 5 轮'),
    'the panel says how many rounds the guard judged')
  assert.ok(note({ stats: { totalCheck: 5 } }, en).includes('5 round(s) judged this session'),
    'the English note counts them too')
  assert.equal(note({ stats: { totalCheck: 0 } }, zh), '',
    'a session not yet judged says nothing rather than printing a zero')
  assert.equal(note({}, zh), '', 'an old payload without the tally does not invent one')
  assert.equal(note({ stats: { totalCheck: 'x' } }, zh), '',
    'a non-numeric tally is not turned into a sentence')
}

// A scoring outage freezes every count at its last good value, so a guard whose
// reads are throwing and a clean session print the same zeros. The line says so
// only while a failure is live; a recovered session (`scoring: null`) and an
// old payload without the field both stay silent.
{
  const note = exported.__test.scoringBrokenNote
  const broken = { scoring: { at: '2026-12-09T15:04:05Z', message: 'provider down' } }
  assert.ok(note(broken, zh).includes('评分已中断'), 'the panel says scoring has stopped')
  assert.ok(note(broken, zh).includes('provider down'), 'the outage names its cause')
  assert.ok(note(broken, en).includes('Scoring has stopped'), 'the English note says it too')
  assert.equal(note({ scoring: null }, zh), '', 'a recovered guard (null) says nothing')
  assert.equal(note({}, zh), '', 'an old payload without the field does not invent an outage')
  assert.equal(note({ scoring: {} }, zh), '', 'an outage without a cause does not print a bare token')
}
