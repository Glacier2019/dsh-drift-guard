/**
 * drift-guard keeps an agent's work anchored to the human's task.
 *
 * It watches two signals:
 * - after generation: does the newest answer still share vocabulary with the
 *   human's most recent task message?
 * - before generation: has the pending message window drifted away from that
 *   task?
 *
 * Consecutive drifting answers escalate: one reminder, then a second stronger
 * re-alignment note. At the escalation level `recovery` decides what happens:
 * `'remind'` injects the stronger note, `'compact'` runs the DSH compaction
 * service when it is installed, and `'judge'` asks a small model to confirm the
 * drift before the note is injected, so paraphrases and deliberate topic
 * changes are not punished.
 *
 * The plugin adds a message. It never deletes or reverts session history: DSH
 * has no rollback API, and compaction rewrites history rather than undoing it.
 */

import { createHash } from 'node:crypto'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'drift-guard'

/** Plan scoring, exported so tests can exercise anchor retention directly. */
export {
  plan as planForTests,
  decomposeGoal as decomposeGoalForTests,
  decomposeGoalReport as decomposeGoalReportForTests,
  assessSubgoals as assessSubgoalsForTests,
  pickFrontier as pickFrontierForTests,
  readConfig as readConfigForTests,
  correctionText as correctionTextForTests,
  progressRatio as progressRatioForTests,
  progressKind as progressKindForTests,
  reminderText as reminderTextForTests,
  percentOf as percentOfForTests,
  formatStats as formatStatsForTests,
  noteMisses as noteMissesForTests,
  noteProgress as noteProgressForTests,
  dropGoalState as dropGoalStateForTests,
  serializeRecord as serializeRecordForTests,
  deserializeRecord as deserializeRecordForTests,
  debounceVerdict as debounceVerdictForTests,
  noteDebounce as noteDebounceForTests,
  fingerprintOf as fingerprintOfForTests,
  judgementPrintOf as judgementPrintForTests,
  DEBOUNCE_COOLDOWN_MS as debounceCooldownForTests,
  persistRecordSchema as persistRecordSchemaForTests,
}

const SOURCE_KIND = 'drift-guard'

/**
 * Reminders this plugin will send for one task, as counted by the messages it
 * has already injected after the anchor. Past this the guard keeps judging and
 * correcting but stops reminding: a parser that keeps nagging is a parser the
 * model learns to skip. The number is a ceiling on speech, not on work.
 */
const REMINDER_CEILING = 2

/**
 * Storage domain that keeps a session's record across a plugin reload or a
 * restart. The name is the on-disk directory under the storage root.
 */
const PERSIST_DOMAIN = 'drift_guard'
/**
 * Record format version. A stored record of another version is dropped rather
 * than read as this one: the field set changed, and a half-read record reports
 * counts the guard never made.
 */
const PERSIST_VERSION = 1
const PERSIST_TABLE = 'sessions'
/**
 * Shortest interval between two judgements of the same book. The same reading
 * is dropped for the whole round on its own, so this only stops two different
 * readings from landing in the same breath.
 */
const DEBOUNCE_COOLDOWN_MS = 20_000

/**
 * Record fields stored as they are. `agent` is left out on purpose: it is a
 * live Agent object, not data, and a stored copy would keep a disposed one
 * reachable.
 */
const PERSIST_PLAIN_FIELDS = [
  'verdicts', 'tally', 'assessed', 'anchor', 'goalOverride', 'decisions', 'paused',
  'scoringBroken', 'scoringHealth', 'anchorReport',
  'correction', 'corrections', 'correctionCount', 'correctionMisses', 'correctedKey', 'openCorrection',
  'pendingCorrection', 'reminders', 'reminderTotal', 'streakReset',
  'round', 'roundMark', 'loggedLine', 'missRound', 'violationRound',
  'subgoalGoal', 'subgoalItems', 'subgoalOmitted', 'subgoalReport', 'subgoalVerdictsKey',
  'foldLoss', 'debounce', 'gateArmed',
]
/** Record fields that are a Map in memory; stored as `[key, value]` pairs. */
const PERSIST_MAP_FIELDS = ['itemDone', 'itemMisses', 'itemStrikes', 'subgoalVerdicts']
/** Record fields that are a Set in memory; stored as an array. */
const PERSIST_SET_FIELDS = ['violatedSeen']

/**
 * Project one session record onto the plain object the storage domain accepts.
 *
 * Only data crosses: the Agent, functions, Maps and Sets are dropped or
 * converted, because the backend writes JSON and a Map would arrive back as an
 * empty object.
 *
 * @param {string} id Session id the record belongs to.
 * @param {object} record The in-memory record.
 * @returns {object} The stored form.
 */
function serializeRecord(id, record) {
  const fields = { sessionId: id }
  for (const field of PERSIST_PLAIN_FIELDS) {
    const value = record?.[field]
    if (value === undefined || typeof value === 'function') continue
    fields[field] = value
  }
  const maps = {}
  for (const field of PERSIST_MAP_FIELDS) {
    const value = record?.[field]
    if (!(value instanceof Map)) continue
    maps[field] = [...value.entries()]
  }
  const sets = {}
  for (const field of PERSIST_SET_FIELDS) {
    const value = record?.[field]
    if (!(value instanceof Set)) continue
    sets[field] = [...value]
  }
  return { version: PERSIST_VERSION, fields, maps, sets }
}

/**
 * Rebuild one in-memory record from its stored form.
 *
 * @param {string} id Session id the record was stored under.
 * @param {unknown} stored The stored form, as read back from the domain.
 * @returns {object | null} The record, or `null` when the stored form is not one.
 */
function deserializeRecord(id, stored) {
  if (stored === null || typeof stored !== 'object') return null
  if (stored.version !== PERSIST_VERSION) return null
  const fields = stored.fields !== null && typeof stored.fields === 'object' ? stored.fields : {}
  const record = {
    verdicts: null,
    tally: null,
    assessed: null,
    anchor: null,
    goalOverride: null,
    decisions: null,
    scoringBroken: false,
    scoringHealth: null,
    sessionId: id,
  }
  for (const field of PERSIST_PLAIN_FIELDS) {
    if (fields[field] !== undefined) record[field] = fields[field]
  }
  for (const field of PERSIST_MAP_FIELDS) {
    const rows = stored.maps?.[field]
    if (!Array.isArray(rows)) continue
    const map = new Map()
    for (const row of rows) {
      if (Array.isArray(row) && row.length === 2) map.set(row[0], row[1])
    }
    record[field] = map
  }
  for (const field of PERSIST_SET_FIELDS) {
    const rows = stored.sets?.[field]
    if (Array.isArray(rows)) record[field] = new Set(rows)
  }
  return record
}

/**
 * Short identity of one injected body, used to tell a repeat from a new
 * judgement without keeping the text twice.
 *
 * @param {string} text The body that would be injected.
 * @returns {string} The fingerprint.
 */
function fingerprintOf(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 16)
}

/**
 * Identity of a judgement, as opposed to the words it is written in.
 *
 * A body names the numbers it read: progress, misses, the item it points at.
 * Those numbers move between steps while the reading the reader acts on does
 * not, so a fingerprint of the body cannot recognise the repeat it exists to
 * catch. Measured on one drifting session: nine corrections inside a single
 * round had nine distinct bodies and one unchanged reading of 0/10.
 *
 * The book is part of it: a reader who swaps the task mid-way gets a new
 * reading at the same counts, and that reading has to reach them.
 *
 * @param {string} book The task text being measured.
 * @param {object|null} assessment The scored assessment.
 * @param {object|null} frontier The item the body points at.
 * @param {string} kind What the body is, plus any level it escalated to.
 * @returns {string} The signature.
 */
function judgementPrintOf(book, assessment, frontier, kind) {
  const reached = assessment === null ? 'na' : `${assessment.reached}/${assessment.total}`
  const needs = assessment === null ? 'na' : `${assessment.requireReached ?? 0}/${assessment.requires ?? 0}`
  return fingerprintOf([kind, String(book ?? ''), reached, needs, frontier?.text ?? ''].join('\u0000'))
}

/**
 * The item the injected text points at, or null when nothing is scored.
 *
 * Read, not picked: scoring already chose the item the body names, and picking
 * again here would move the choice after the text was built from it.
 *
 * @param {object|null} assessment The scored assessment.
 * @returns {object|null} The frontier item, once one has been picked.
 */
const presentationFrontier = (assessment) =>
  assessment === null || typeof assessment !== 'object' ? null : assessment.frontier ?? null

/**
 * Classify one candidate judgement against the last one sent in this round.
 *
 * `'repeat'` is the same reading again, which is the noise that turned one
 * drifting round into a wall of corrections: a new answer that leaves the
 * reading where it was is not news. `'cooling'` is a different reading that
 * arrived too soon after the last one, and `'new'` is everything else. A new
 * round is always a new judgement — a fold cuts the answers the count was
 * taken over, so carrying the silence across it would hide the first reminder
 * of the round that follows.
 *
 * @param {object} sessionRecord The per-session record.
 * @param {'correction'|'reminder'} kind Which body.
 * @param {string} fingerprint Identity of the judgement.
 * @param {number} now Current epoch milliseconds.
 * @param {number|undefined} round The round the judgement belongs to.
 * @returns {'new'|'repeat'|'cooling'} The verdict.
 */
const debounceVerdict = (sessionRecord, kind, fingerprint, book, now, round) => {
  const state = sessionRecord.debounce !== null && typeof sessionRecord.debounce === 'object' ? sessionRecord.debounce : {}
  const last = state[kind] ?? null
  if (last === null) return 'new'
  // A different book is a different subject, not a repetition. Silence carried
  // across it would hide the first word about the task the reader just set.
  if (String(last.book ?? '') !== String(book ?? '')) return 'new'
  if (last.round !== round) return 'new'
  if (last.fingerprint === fingerprint) return 'repeat'
  if (now - Number(last.at ?? 0) < DEBOUNCE_COOLDOWN_MS) return 'cooling'
  return 'new'
}

/**
 * Remember the body that just went out.
 * @param {object} sessionRecord The per-session record.
 * @param {'correction'|'reminder'} kind Which body.
 * @param {string} fingerprint Identity of the body.
 * @param {number} answerCount Answers written in this round.
 * @param {number} now Current epoch milliseconds.
 */
const noteDebounce = (sessionRecord, kind, fingerprint, book, answerCount, now, round) => {
  const state = sessionRecord.debounce !== null && typeof sessionRecord.debounce === 'object' ? sessionRecord.debounce : {}
  state[kind] = { fingerprint, book: String(book ?? ''), answerCount, at: now, round }
  sessionRecord.debounce = state
}


const DEFAULT_CONFIG = {
  enabled: true,
  locale: 'zh',
  /** How many recent human/agent messages form the pending-context window. */
  windowSteps: 8,
  /** Upper bound on task anchor terms used for scoring. */
  maxAnchors: 24,
  /** Shortest term that becomes an anchor, in characters. */
  anchorMinLength: 2,
  /**
   * Share of anchor slots reserved for each script. Keeps one script's
   * identifiers from taking every slot in a bilingual task description.
   */
  anchorMinScriptShare: 0.25,
  /**
   * Terms the deployment treats as domain-specific. They outrank everything
   * else, so a project's own vocabulary survives a long goal text.
   */
  domainTerms: [],
  /** Split the goal text into the sub-goals the session is scored against. */
  subgoals: true,
  /** Upper bound on sub-goals kept from one goal text; consecutive pieces pack first. */
  subgoalMaxCount: 16,
  /** Anchor slots per sub-goal; fewer than the whole goal needs, more than a phrase. */
  subgoalMaxAnchors: 8,
  /** Sub-goal text longer than this is cut at a clause boundary instead. */
  subgoalMaxChars: 60,
  /** Pieces shorter than this are fragments, not sub-goals. */
  subgoalMinChars: 6,
  /** Sub-goal anchor ratio at or above which the sub-goal counts as reached. */
  subgoalMinCoverage: 0.34,
  /**
   * Re-check sub-goals whose ratio landed near the threshold with one semantic
   * call. An item far from the threshold keeps the word score: a call that
   * cannot change the outcome spends tokens without adding evidence.
   */
  subgoalJudge: true,
  /** Half-width of the borderline band around `subgoalMinCoverage`. */
  subgoalJudgeBand: 0.15,
  /** Most borderline sub-goals sent in that one call. */
  subgoalJudgeMax: 4,
  /** Inject a correction naming the sub-goals the round did not reach. */
  correct: true,
  /** Unreached sub-goals needed before a correction is injected. */
  correctAfter: 1,
  /** Corrections answered without any recovery before the next one narrows to a single sub-goal. */
  correctEscalateAfter: 2,
  /** Upper bound on the injected correction text. */
  maxCorrectionChars: 1600,
  /** Overlap ratio below which text counts as drifted. */
  minCoverage: 0.2,
  /** Answers shorter than this are not scored at all. */
  minAnswerChars: 40,
  /** Drifting answers in a row needed for the first reminder. */
  remindAfter: 2,
  /** Drifting answers in a row needed for the escalation level. */
  escalateAfter: 4,
  /** What the escalation level does: `'remind'`, `'compact'`, `'judge'`, or `'gate'`. */
  recovery: 'compact',
  /**
   * Score the model's own reasoning text as a separate drift signal. It is
   * never added to the answer text: reasoning quotes task words even when the
   * answer has left the task, so mixing the two would raise coverage and hide
   * the drift this signal exists to name.
   */
  reasoningSignal: true,
  /** Consecutive low-overlap reasoning texts needed for the reasoning reminder. */
  reasoningAfter: 2,
  /** Streak needed before `recovery: 'gate'` denies tools outside `gateAllow`. */
  gateAfter: 4,
  /** Turn step before which the gate never arms: a short turn is not gated. */
  gateMinStep: 8,
  /** Tools still allowed while the gate is armed: tools that write or ask. */
  gateAllow: ['ask_user_question', 'write', 'edit', 'todo_write', 'present', 'job_output', 'job_kill', 'job_list'],
  /** When a just-finished answer is scored: at the next step, or on commit. */
  checkTiming: 'deferred',
  /**
   * Score the round again where it ends. `deferred` timing scores a round from
   * the next step, so the last round of a run that stops would never be scored.
   */
  checkOnTurnEnd: true,
  /** Streak needed before the judge call runs under `recovery: 'judge'`. */
  judgeAfter: 4,
  /** Streak needed before compaction runs under `recovery: 'compact'`. */
  compactAfter: 4,
  /** Reset the anchor to a new human message instead of the first one. */
  resetOnNewHuman: true,
  /** Skip a human message shorter than this when it would move the anchor. */
  tinyHumanChars: 3,
  /** Keep the previous anchor when a tiny human message arrives. */
  resetOnTinyHuman: false,
  /** Hard cap on injected reminder length. */
  maxReminderChars: 1200,
}

const DEFAULT_JUDGE = {
  /** Turn the semantic confirmation on or off without changing `recovery`. */
  enabled: true,
  /** Empty provider/model reuse the agent's own route. */
  provider: '',
  model: '',
  /** The verdict is one word, so a few tokens are enough. */
  maxTokens: 8,
  /** A slow verdict is worse than no verdict: fall back to the word score. */
  timeoutMs: 2000,
  /** Per-section cap for the three prompt sections. */
  maxSectionChars: 1200,
  /** Most recent messages handed to the judge; the main history is untouched. */
  maxContext: 6,
  /** Group verdicts carry an id and a reason, so they need more than one word. */
  groupMaxTokens: 160,
  /** One group verdict covers up to `subgoalJudgeMax` items, so it is slower. */
  groupTimeoutMs: 4000,
  /** Replaces the built-in instruction; `{{goal}}`, `{{context}}`, `{{candidate}}` are substituted. */
  prompt: '',
}

const JUDGE_PROMPT = [
  'You check whether an assistant answer has drifted from the human task.',
  '',
  'Human task:',
  '{{goal}}',
  '',
  'Recent conversation:',
  '{{context}}',
  '',
  'Latest answer:',
  '{{candidate}}',
  '',
  'A paraphrase, an extension, or a legitimate sub-step of the task is aligned.',
  'Leaving the topic, answering something never asked, or switching to an unrelated subject is drifted.',
  'Reply with exactly one word: aligned or drifted.',
].join('\n')

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'you', 'are', 'was', 'have',
  'has', 'had', 'but', 'not', 'can', 'will', 'would', 'should', 'could',
  'from', 'into', 'your', 'our', 'their', 'them', 'then', 'than', 'there',
  'here', 'what', 'when', 'where', 'which', 'while', 'about', 'also', 'just',
  'only', 'more', 'most', 'some', 'such', 'very', 'make', 'made',
])

/**
 * Validate the patch-supplied config. Misconfiguration fails at load.
 * @param {unknown} raw Config object from the profile patch.
 * @returns The complete, validated config.
 */
function readConfig(raw) {
  const input = raw ?? {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(`[${name}] config must be an object`)
  }
  const config = { ...DEFAULT_CONFIG, judge: { ...DEFAULT_JUDGE } }
  for (const [key, value] of Object.entries(input)) {
    if (key === 'judge') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError(`[${name}] config.judge must be an object`)
      }
      for (const [judgeKey, judgeValue] of Object.entries(value)) {
        if (!(judgeKey in DEFAULT_JUDGE)) {
          throw new TypeError(`[${name}] unknown config key: judge.${judgeKey}`)
        }
        config.judge[judgeKey] = judgeValue
      }
      continue
    }
    if (!(key in DEFAULT_CONFIG)) {
      throw new TypeError(`[${name}] unknown config key: ${key}`)
    }
    config[key] = value
  }
  for (const key of [
    'windowSteps', 'maxAnchors', 'anchorMinLength', 'minAnswerChars',
    'remindAfter', 'escalateAfter', 'maxReminderChars', 'tinyHumanChars',
    'judgeAfter', 'compactAfter', 'reasoningAfter', 'gateAfter', 'gateMinStep',
    'subgoalMaxCount', 'subgoalMaxAnchors', 'subgoalMaxChars', 'subgoalMinChars',
    'subgoalJudgeMax',
    'correctAfter', 'correctEscalateAfter', 'maxCorrectionChars',
  ]) {
    const value = config[key]
    if (!Number.isInteger(value) || value < 1) {
      throw new TypeError(`[${name}] config.${key} must be a positive integer`)
    }
  }
  if (typeof config.minCoverage !== 'number' || config.minCoverage < 0 || config.minCoverage > 1) {
    throw new TypeError(`[${name}] config.minCoverage must be a number in [0, 1]`)
  }
  if (typeof config.subgoalMinCoverage !== 'number' || config.subgoalMinCoverage < 0 || config.subgoalMinCoverage > 1) {
    throw new TypeError(`[${name}] config.subgoalMinCoverage must be a number in [0, 1]`)
  }
  if (typeof config.subgoalJudgeBand !== 'number' || config.subgoalJudgeBand < 0 || config.subgoalJudgeBand > 0.5) {
    throw new TypeError(`[${name}] config.subgoalJudgeBand must be a number in [0, 0.5]`)
  }
  for (const key of ['subgoals', 'subgoalJudge', 'correct', 'checkOnTurnEnd', 'reasoningSignal']) {
    if (typeof config[key] !== 'boolean') {
      throw new TypeError(`[${name}] config.${key} must be a boolean`)
    }
  }
  if (typeof config.anchorMinScriptShare !== 'number' || config.anchorMinScriptShare < 0 || config.anchorMinScriptShare > 0.5) {
    throw new TypeError(`[${name}] config.anchorMinScriptShare must be a number in [0, 0.5]`)
  }
  if (!Array.isArray(config.domainTerms) || config.domainTerms.some((term) => typeof term !== 'string')) {
    throw new TypeError(`[${name}] config.domainTerms must be an array of strings`)
  }
  if (!Array.isArray(config.gateAllow) || config.gateAllow.some((tool) => typeof tool !== 'string')) {
    throw new TypeError(`[${name}] config.gateAllow must be an array of strings`)
  }
  if (config.locale !== 'zh' && config.locale !== 'en') {
    throw new TypeError(`[${name}] config.locale must be 'zh' or 'en'`)
  }
  if (config.recovery !== 'compact' && config.recovery !== 'remind' && config.recovery !== 'judge' && config.recovery !== 'gate') {
    throw new TypeError(`[${name}] config.recovery must be 'compact', 'remind', 'judge', or 'gate'`)
  }
  if (config.checkTiming !== 'deferred' && config.checkTiming !== 'immediate') {
    throw new TypeError(`[${name}] config.checkTiming must be 'deferred' or 'immediate'`)
  }
  if (config.escalateAfter < config.remindAfter) {
    throw new TypeError(`[${name}] config.escalateAfter must be >= config.remindAfter`)
  }
  for (const key of ['judgeAfter', 'compactAfter', 'gateAfter']) {
    if (config[key] < config.escalateAfter) {
      throw new TypeError(`[${name}] config.${key} must be >= config.escalateAfter`)
    }
  }
  if (config.correctEscalateAfter < config.correctAfter) {
    throw new TypeError(`[${name}] config.correctEscalateAfter must be >= config.correctAfter`)
  }
  for (const key of ['maxTokens', 'timeoutMs', 'maxSectionChars', 'maxContext', 'groupMaxTokens', 'groupTimeoutMs']) {
    const value = config.judge[key]
    if (!Number.isInteger(value) || value < 1) {
      throw new TypeError(`[${name}] config.judge.${key} must be a positive integer`)
    }
  }
  for (const key of ['provider', 'model', 'prompt']) {
    if (typeof config.judge[key] !== 'string') {
      throw new TypeError(`[${name}] config.judge.${key} must be a string`)
    }
  }
  if (typeof config.judge.enabled !== 'boolean') {
    throw new TypeError(`[${name}] config.judge.enabled must be a boolean`)
  }
  if (typeof config.resetOnNewHuman !== 'boolean') {
    throw new TypeError(`[${name}] config.resetOnNewHuman must be a boolean`)
  }
  if (typeof config.resetOnTinyHuman !== 'boolean') {
    throw new TypeError(`[${name}] config.resetOnTinyHuman must be a boolean`)
  }
  return config
}

/**
 * Concatenate the text blocks of a message.
 * @param {{ content?: unknown }} message A session message.
 * @returns {string} The message's text, blocks joined by newlines.
 */
function textOf(message) {
  if (!Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Concatenate the reasoning blocks of a message.
 *
 * The reasoning text is scored on its own: it is where the model says what it
 * is doing, so an answer can still echo the task words while the working text
 * has already left it. Mixing the two would raise the answer's coverage.
 *
 * @param {{ content?: unknown }} message A session message.
 * @returns {string} The message's reasoning text, blocks joined by newlines.
 */
function reasoningOf(message) {
  if (!Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** True for a code point in the CJK unified ideograph ranges. */
function isCjk(char) {
  const code = char.codePointAt(0) ?? 0
  return (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff)
}

/**
 * Characters that end a term block: particles, function words, and the verbs
 * that glue Chinese clauses together. Cutting on them keeps 「超定方程」 and
 * 「三维公路曲面」 whole, while 「确定我的输入」 leaves nothing worth scoring.
 */
const BLOCK_CUT = new Set([
  ...'的了在和与及或是把被对从到为以就都也还而并等这那其之些后时能要需可应请让给于由按当若如因且但我们你他她它们吗呢吧啊每各该此另再又很更最只才已将要想做用有无不个',
])

/** Task verbs and fillers that name no task of their own. */
const GENERIC_BLOCKS = new Set([
  '分析', '检查', '写出', '生成', '实现', '完成', '确认', '处理', '提供',
  '时候', '这样', '那么', '是否', '就是', '还是', '只是', '一样', '所有',
  '具体', '详细', '对应', '包含', '增加', '使用', '进行', '根据', '要求',
  '可以', '需要', '必须', '直接', '分别', '逐步', '最后', '然后', '现在',
  '不同', '相同', '各种', '相关', '以下', '上面', '下面', '整个', '这个',
])

/** Longest term block kept as one candidate; longer phrases reappear rarely. */
const MAX_BLOCK_CHARS = 6

/**
 * Count candidate scoring terms: latin words and Chinese term blocks.
 *
 * Chinese is cut into blocks on function words instead of into adjacent
 * character pairs, so a technical term stays one anchor. Every 2..6 character
 * window of a block is a candidate, so a term and its prefix compete on their
 * own weights rather than the prefix hiding the whole.
 * @param {string} text Source text.
 * @param {number} minLength Shortest term kept, in characters.
 * @returns {Map<string, { count: number, head: boolean }>} Term to occurrence count, and whether a Chinese term starts a block.
 */
function termsOf(text, minLength) {
  const counts = new Map()
  const add = (term, head) => {
    const seen = counts.get(term)
    if (seen === undefined) counts.set(term, { count: 1, head })
    else seen.count += 1
  }
  const lowered = text.toLowerCase()
  for (const word of lowered.match(/[a-z][a-z0-9_+.-]*/g) ?? []) {
    if (word.length >= Math.max(3, minLength) && !STOP_WORDS.has(word)) add(word, true)
  }
  // Chinese runs are cut into blocks and every window in a block is a
  // candidate. Latin runs stay whole: their interiors are spelling, not
  // vocabulary, and windowing them would flood the anchors with fragments of
  // one identifier.
  const blocks = []
  let run = []
  const flush = () => {
    if (run.length > 0) blocks.push(run)
    run = []
  }
  for (const char of lowered) {
    if (isCjk(char) && !BLOCK_CUT.has(char)) {
      run.push(char)
    } else {
      flush()
    }
  }
  flush()
  for (const block of blocks) {
    for (let start = 0; start < block.length; start += 1) {
      const room = Math.min(MAX_BLOCK_CHARS, block.length - start)
      for (let size = minLength; size <= room; size += 1) add(block.slice(start, start + size).join(''), start === 0)
    }
  }
  return counts
}

/**
 * Weight one candidate term.
 *
 * Length, digits, and identifier punctuation all lift a term above generic
 * fragments, which is what keeps `atlas_v33.html` and 「超定方程」 ahead of
 * 「确定」 in a long goal text.
 * @param {string} term Candidate term.
 * @param {{ count: number, head: boolean }} seen Occurrence count, and whether a Chinese term starts a block.
 * @param {string[]} domainTerms Lowercased deployment-specific terms.
 * @returns {number} Relative weight.
 */
function termWeight(term, seen, domainTerms) {
  const { count, head } = seen
  const length = [...term].length
  const latin = /^[a-z]/.test(term)
  let weight = 1
  weight += latin ? Math.max(0, length - 4) * 0.5 : (length - 2) * 0.6
  if (/[0-9]/.test(term)) weight += 2.5
  if (/[_.+()/-]/.test(term)) weight += 2
  if (!latin && /[a-z0-9]/.test(term)) weight += 1.5
  weight += Math.min(2.4, Math.max(0, count - 1) * 0.8)
  // A Chinese compound names itself from its head, so a window that starts a
  // block is more likely the term than one that starts mid-phrase.
  if (!latin && head) weight += 1.2
  if (!latin && GENERIC_BLOCKS.has(term)) weight -= 3
  if (domainTerms.includes(term)) weight += 12
  return weight
}

/**
 * Task anchors, strongest first, so scoring is stable across steps.
 *
 * Weight decides the order; the per-script floor then tops up whichever script
 * is under-represented, so an English identifier list cannot take every slot
 * from the Chinese business vocabulary.
 * @param {string} goal The human's task text.
 * @param {object} config Plugin config.
 * @returns {{ anchors: string[], considered: number }} Up to `maxAnchors` anchor
 * terms, and how many distinct terms the text offered — the panel names the
 * gap so a capped pick is not read as the whole brief.
 */
function anchorsOf(goal, config) {
  const domain = config.domainTerms.map((term) => term.toLowerCase())
  const ranked = [...termsOf(goal, config.anchorMinLength)]
    .map(([term, seen], order) => ({ term, order, weight: termWeight(term, seen, domain) }))
    .sort((left, right) => right.weight - left.weight || left.order - right.order)
  // A window and its own prefix describe one concept. Keeping the longest one
  // frees the slots for distinct vocabulary instead of rescanning one phrase.
  const shares = (left, right) => {
    const chars = [...left]
    for (let start = 0; start + 3 <= chars.length; start += 1) {
      if (right.includes(chars.slice(start, start + 3).join(''))) return true
    }
    return false
  }
  const picked = []
  for (const candidate of ranked) {
    if (picked.length >= config.maxAnchors) break
    // Two Chinese windows that share three characters describe one phrase.
    // Keeping both would spend two slots on one concept.
    if (picked.some((kept) => shares(kept.term, candidate.term))) continue
    picked.push(candidate)
  }
  const floor = Math.ceil(config.maxAnchors * config.anchorMinScriptShare)
  const isLatin = (candidate) => /^[a-z]/.test(candidate.term)
  for (const wantLatin of [true, false]) {
    const held = picked.filter((candidate) => isLatin(candidate) === wantLatin).length
    const missing = floor - held
    if (missing <= 0) continue
    const spare = ranked.filter((candidate) => isLatin(candidate) === wantLatin && !picked.includes(candidate))
    const weaker = picked.filter((candidate) => isLatin(candidate) !== wantLatin).slice(-missing)
    for (let index = 0; index < Math.min(spare.length, weaker.length); index += 1) {
      picked.splice(picked.indexOf(weaker[index]), 1, spare[index])
    }
  }
  return {
    anchors: picked
      .sort((left, right) => right.weight - left.weight || left.order - right.order)
      .map((candidate) => candidate.term),
    considered: ranked.length,
  }
}

/**
 * Whether an anchor appears in already-lowercased text.
 *
 * Latin anchors match on word edges so `cos` does not match `cost`; Chinese
 * anchors match as substrings, so an anchor survives the answer inflecting it.
 * @param {string} anchor Anchor term.
 * @param {string} loweredText Lowercased text to search.
 * @returns {boolean} Whether the anchor is present.
 */
function matchesAnchor(anchor, loweredText) {
  if (!/^[a-z0-9]/.test(anchor)) {
    if (loweredText.includes(anchor)) return true
    // A long Chinese anchor is a phrase. An answer that keeps its core still
    // engaged the task even when it rephrased the tail.
    const chars = [...anchor]
    for (let start = 0; start + 3 <= chars.length; start += 1) {
      if (loweredText.includes(chars.slice(start, start + 3).join(''))) return true
    }
    return false
  }
  const isEdge = (char) => char === undefined || !/[a-z0-9_]/.test(char)
  for (let from = 0; ; ) {
    const at = loweredText.indexOf(anchor, from)
    if (at < 0) return false
    if (isEdge(loweredText[at - 1]) && isEdge(loweredText[at + anchor.length])) return true
    from = at + 1
  }
}

/**
 * Share of anchors present in the given text.
 * @param {string[]} anchors Task anchors.
 * @param {string} text Text to compare against the anchors.
 * @returns {number} Ratio in [0, 1]; 1 when there is nothing to compare.
 */
function coverageOf(anchors, text) {
  if (anchors.length === 0) return 1
  const lowered = text.toLowerCase()
  let hit = 0
  for (const anchor of anchors) if (matchesAnchor(anchor, lowered)) hit += 1
  return hit / anchors.length
}

/**
 * Words that start a sub-goal forbidding something instead of requiring it.
 *
 * Chinese states a prohibition as often by negating the action ("不改动…",
 * "不引入…") as by a modal marker ("不许…"), and an item read as a requirement
 * is credited by the very words that show it was broken. The negated-verb tail
 * is a closed list, not a bare "不", so "不确定的部分先问" stays a requirement.
 */
const FORBID_START = /^(?:不许|不得|不准|不能|不可以|不要|不用|无需|无须|不必|禁止|严禁|避免|切勿|勿|别(?:再|把|动|改|用|引入|新增|删除|添加)|不(?:改动|修改|变更|调整|删除|移除|引入|新增|添加|使用|采用|依赖|改变|影响|破坏|提交|发布|升级|回退|重构|重写|触及))/u
/** Words whose presence in a sentence means it denies rather than asserts. */
const NEGATORS = ['没', '未', '不', '无']
/** Sentence boundaries that scope a negation to the clause it belongs to. */
const SENTENCE_END = /[。！？!?；;\n]/u
const CLAUSE_END = /[。！？!?；;，,\n]/u
/** Sub-goal polarity: what a hit means for the item. */
const POLARITY_REQUIRE = 'require'
const POLARITY_FORBID = 'forbid'
/** Pieces of evidence one row names; the rest stay in the answer. */
const PHRASE_SHOWN = 3

/** How many unmeasurable sub-goals one note names, and how long each name runs. */
const UNMEASURED_SHOWN = 4
const UNMEASURED_SHOWN_CHARS = 24

/**
 * Anchors a text asserts, ignoring the ones it only denies.
 *
 * A prohibition is measured by the work it names, so "没有用追车相机" and
 * "用了追车相机" contain the same words. The difference is whether the
 * sentence carries a negation, so each anchor is read inside its own sentence.
 * @param {string[]} anchors Anchors to look for.
 * @param {string} text Text to read.
 * @returns {Set<string>} Anchors asserted without a negation in their sentence.
 */
function assertedAnchors(anchors, text) {
  const asserted = new Set()
  // Negation reaches its own clause, not the whole sentence: in "用了追车相机拍摄，
  // 里程桩号编码没有改动" the first clause states a violation while the second
  // carries the only negator. Splitting on commas as well keeps one negated
  // clause from hiding every clause beside it.
  for (const clause of text.split(CLAUSE_END)) {
    const lowered = clause.toLowerCase()
    if (NEGATORS.some((word) => lowered.includes(word))) continue
    for (const anchor of anchors) if (matchesAnchor(anchor, lowered)) asserted.add(anchor)
  }
  return asserted
}

/**
 * Clause and enumerate boundaries a goal text splits on.
 *
 * A pasted brief usually numbers its items on one line — `1、…。2、…。3、…` — where
 * the full stop, not whitespace, sits in front of every marker after the first
 * one. Counting sentence punctuation as a clause boundary keeps such a brief from
 * collapsing into a single sub-goal, which would leave nothing to compare.
 */
const SUBGOAL_MARKER = /(?:^|[\s,，、。！？；）)])\s*(?:\d{1,2}\s*[.、．)）]|[（(]\s*\d{1,2}\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|[一二三四五六七八九十]{1,3}\s*[、.．)）])/gu
const SUBGOAL_LINE = /\r?\n/u
const SUBGOAL_CLAUSE = /[;；。！？!?]/u

// A brief arrives as a list more often than as a paragraph: dashes, bullets,
// circled digits, lettered items, markdown headings. The marker belongs to the
// list, not to the requirement, and a piece that keeps it starts with "- " so
// FORBID_START never sees the prohibition behind it.
const LEAD_MARKER = /^\s*(?:#{1,6}\s*|[-*+•·–—▪●○]+\s*|\d{1,2}\s*[.、．)）]\s*|[（(]\s*\d{1,2}\s*[)）]\s*|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]\s*|[一二三四五六七八九十]{1,3}\s*[、.．)）]\s*|[A-Za-z]\s*[、．)]\s*)/u

// A heading or a line ending in a colon names the section that follows it; a
// brief copied out of an editor carries several of them. Scored as requirements
// they can never be reached - "交付要求" never appears in an answer - so they sit
// in the miss list of every round and take the "do this next" slot.
const LEAD_HEADING = /^#{1,6}[ \t]*/u
const LABEL_TAIL = /[：:]$/u

// A heading that only names a section - "交付要求与验收标准", "约束条件" - is a
// label, not work: no answer ever writes those words, so scoring one as a
// requirement leaves an item no round can reach, dragging the ratio down and
// holding the "do this next" slot. A heading that states work keeps being scored
// ("前视视频连续帧输入与时间戳对齐" is a task, not a label), so the test is the
// words that remain once the section vocabulary is removed.
const SECTION_WORDS = /(?:任务书|交付要求|验收标准|验收|评分标准|检查项|约束条件|约束|要求|背景|范围|注意事项|交付物|成果|目标)/gu
const SECTION_NOISE = /[\s、，,；;：:·\-—+*．.]/gu

// Enumeration with full-width parentheses lands inside one line, where no space
// or sentence mark precedes each marker after the first one.
const PAREN_MARKER = /[（(]\s*\d{1,2}\s*[）)]/gu

/**
 * Break `（1）…（2）…` enumeration out of one line.
 *
 * A brief pasted from a word processor often numbers inside a single line. Two
 * or more of those markers on one line is a list; a single one is a reference
 * such as `（见图 3）`, which must stay inside its sentence.
 *
 * @param {string} line One line of the brief.
 * @returns The line with a line break in front of every marker when it enumerates.
 */
function openParenNumbering(line) {
  const marks = line.match(PAREN_MARKER)
  if (marks === null || marks.length < 2) return line
  return line.replace(PAREN_MARKER, (mark) => `\n${mark}`)
}

// Section headings that name a category rather than a piece of work. A brief
// copied out of an editor carries them ("## 交付要求与验收标准"), and scored as
// requirements they can never be reached: the phrase never appears in an answer,
// so the item sits in the miss list of every round and takes the "do this next"
// slot. A heading that states work ("## 前视视频连续帧输入与时间戳对齐") keeps its
// words, so only a heading made of these terms is dropped.
const LABEL_TERMS = /任务书|交付要求|验收标准|验收|要求|约束条件|约束|背景|范围|检查项|评分标准|注意事项|交付物|成果|目标/gu
/**
 * Whether a heading states no work of its own.
 *
 * @param {string} bare Heading text with its marks and punctuation removed.
 * @returns {boolean} True when nothing but category terms remain.
 */
function labelHeading(bare) {
  const rest = trimPiece(bare.replace(LABEL_TERMS, '').replace(/[与和及、,，:：\s]/gu, ''))
  return rest.length === 0
}
/**
 * Cut one over-long sentence on commas, since a brief written as a single long
 * sentence separates its items with commas rather than full stops.
 *
 * @param text Sentence text already split on sentence punctuation.
 * @param config Resolved plugin config supplying `subgoalMaxChars`.
 * @returns The sentence itself when it fits, otherwise its comma-separated parts.
 */
function clausesOf(text, config) {
  const trimmed = text.trim()
  if (trimmed.length <= config.subgoalMaxChars) return trimmed.length === 0 ? [] : [trimmed]
  const parts = trimmed.split(/[，,]/u).map((part) => part.trim()).filter((part) => part.length > 0)
  return parts.length > 1 ? parts : [trimmed]
}

/** Strip the punctuation a boundary character leaves at the tail of a piece. */
function trimPiece(text) {
  return text.replace(/[。！？；!?;,，、\s]+$/u, '').trim()
}


/**
 * Join comma fragments of one sentence back together while they fit the limit.
 *
 * A sentence too long for the limit is cut at its commas; those fragments belong
 * to the same requirement, so repacking them keeps one requirement from spending
 * several sub-goal slots. Sentence punctuation stays a hard boundary: two
 * sentences of one block are two requirements, not one.
 *
 * @param {string[]} pieces Pieces of a single block, in source order.
 * @param {object} config Resolved plugin config supplying `subgoalMaxChars`.
 * @returns {string[]} Packed pieces, each at most `subgoalMaxChars` long.
 */
function packPieces(pieces, config) {
  const packed = []
  let current = ''
  for (const piece of pieces) {
    const joined = current.length === 0 ? piece : `${current}；${piece}`
    if (joined.length <= config.subgoalMaxChars) {
      current = joined
      continue
    }
    if (current.length > 0) packed.push(current)
    current = piece
  }
  if (current.length > 0) packed.push(current)
  return packed
}

/**
 * Cut a goal text into sub-goals and report anything the count limit left out.
 *
 * @param {string} goal Goal or task brief the session is measured against.
 * @param {object} config Resolved plugin config.
 * @returns {{ items: { id: string, text: string, polarity: string, anchors: string[] }[], omitted: number }} Sub-goals in source order, and how many packed blocks the count limit dropped.
 */
function decomposeGoalReport(goal, config) {
  const text = typeof goal === 'string' ? goal : ''
  const pieces = []
  for (const line of text.split(SUBGOAL_LINE)) {
    const marking = openParenNumbering(line)
    const bare = marking.replace(LEAD_HEADING, '')
    // A heading that only names a category ("## 交付要求与验收标准") is where the
    // requirements live, not one of them: no answer repeats that phrase, so it
    // would miss in every round and win the "do this next" slot on seniority.
    if (LEAD_HEADING.test(line) && labelHeading(bare)) continue
    const named = marking !== bare || LABEL_TAIL.test(bare)
    if (named && trimPiece(bare).length < config.subgoalMinChars) continue
    // A line is the author's own boundary: "复核推导" is a requirement even
    // though a fragment of the same length inside a paragraph is noise, and a
    // one-line brief must still measure something instead of nothing.
    const own = []
    const short = []
    for (const part of bare.replace(LEAD_MARKER, '').replace(SUBGOAL_MARKER, '\n').split(SUBGOAL_LINE)) {
      for (const sentence of part.split(SUBGOAL_CLAUSE)) {
        const fragments = clausesOf(sentence, config)
        for (const packed of packPieces(fragments, config)) {
          const piece = trimPiece(packed)
          if (piece.length >= config.subgoalMinChars) own.push(piece)
          else if (piece.length > 0) short.push(piece)
        }
      }
    }
    if (own.length === 0 && short.length > 0) {
      own.push(short.reduce((longest, piece) => (piece.length > longest.length ? piece : longest), ''))
    }
    pieces.push(...own)
  }
  const taken = pieces.slice(0, config.subgoalMaxCount)
  if (taken.length === 0) return { items: [], omitted: 0 }
  const perItem = { ...config, maxAnchors: config.subgoalMaxAnchors }
  return {
    // The per-item pick is capped too, and its coverage is a ratio over the
    // windows that survived, not over the sentence. `considered` travels with
    // the item so the panel can say how many windows the ratio had to choose from.
    items: taken.map((piece, index) => {
      const pick = anchorsOf(piece, perItem)
      return {
        id: `g${index + 1}`,
        text: piece,
        polarity: FORBID_START.test(piece) ? POLARITY_FORBID : POLARITY_REQUIRE,
        anchors: pick.anchors,
        considered: pick.considered,
      }
    }),
    omitted: pieces.length - taken.length,
  }
}

/**
 * Cut a goal text into its sub-goals, dropping the count-limit report.
 *
 * @param {string} goal Goal or task brief the session is measured against.
 * @param {object} config Resolved plugin config.
 * @returns {{ id: string, text: string, polarity: string, anchors: string[] }[]} Sub-goals in source order.
 */
function decomposeGoal(goal, config) {
  return decomposeGoalReport(goal, config).items
}

/**
 * Anchors an answer missed, without the fragments a longer miss already covers.
 *
 * Anchors overlap by construction: a three-character slide over one sentence
 * yields `三维公路曲面`, `维公` and `公路`, so listing them all repeats one fact
 * three times and buries the terms the reader has not seen yet.
 * @param {string[]} anchors Anchors of one sub-goal.
 * @param {string[]} mentioned Anchors the answer did mention.
 * @returns {string[]} Missing anchors, longest first, minus those inside another.
 */
function missingAnchors(anchors, mentioned) {
  const gone = anchors.filter((anchor) => mentioned.indexOf(anchor) < 0)
  return outermost(gone)
}

/**
 * Fragments minus the ones another fragment already contains, longest first.
 *
 * Both halves of a sub-goal's evidence go through this: a hit list and a miss
 * list built from raw sliding windows repeat one fact three times and bury the
 * terms the reader has not seen.
 * @param {string[]} fragments Fragments to thin out.
 * @returns {string[]} Fragments no other fragment contains, longest first.
 */
function outermost(fragments) {
  const kept = fragments.filter((fragment) => fragments.some((other) => other !== fragment && other.includes(fragment)) === false)
  return kept.sort((left, right) => right.length - left.length)
}

/**
 * The stretches of an answer that a matched anchor list covers.
 *
 * Anchors are sliding windows, so one matched sentence arrives as a dozen
 * overlapping fragments of the same length — none containing another, which is
 * why dropping contained anchors leaves the list as long as before. The spans
 * they cover are what the reader saw, so they are merged into one phrase each.
 * @param {string[]} hits Anchors that matched.
 * @param {string} text Answer the anchors were matched against.
 * @returns {string[]} Covered stretches, in answer order.
 */
function hitPhrases(hits, text) {
  const lowered = text.toLowerCase()
  const spans = []
  for (const hit of hits) {
    const at = lowered.indexOf(hit)
    if (at < 0) continue
    spans.push({ at, end: at + hit.length })
  }
  spans.sort((left, right) => left.at - right.at)
  const merged = []
  for (const span of spans) {
    const last = merged[merged.length - 1]
    if (last !== undefined && span.at < last.end) last.end = Math.max(last.end, span.end)
    else merged.push(span)
  }
  return merged.map((span) => text.slice(span.at, span.end))
}

/**
 * Score every sub-goal against the same window.
 * @param {{ id: string, text: string, anchors: string[] }[]} items Sub-goals to score.
 * @param {string} text Window the round is measured over.
 * @param {number} threshold Sub-goal ratio at or above which it counts as reached.
 * @returns {{ items: object[], reached: number, total: number, frontier: object | null, forbids: number, unmeasurable: number, requireReached: number, requireTotal: number, forbidCleared: number, forbidTotal: number }} Per-sub-goal outcome, the counts per polarity, and the first unreached sub-goal in source order.
 */
function assessSubgoals(items, text, threshold) {
  const lowered = text.toLowerCase()
  const scored = items.map((item, index) => {
    const polarity = item.polarity === POLARITY_FORBID ? POLARITY_FORBID : POLARITY_REQUIRE
    const mentioned = item.anchors.filter((anchor) => matchesAnchor(anchor, lowered))
    // A requirement is met by saying it; a prohibition is broken the same way,
    // so the two polarities read the same words with opposite consequences.
    const asserted = polarity === POLARITY_FORBID ? assertedAnchors(item.anchors, text) : null
    const hits = polarity === POLARITY_FORBID ? item.anchors.filter((anchor) => asserted.has(anchor)) : mentioned
    const missed = polarity === POLARITY_FORBID ? [] : missingAnchors(item.anchors, mentioned)
    // A sub-goal with no anchor cannot be measured at all: nothing in an answer
    // can confirm or refuse it. Counting it as done would credit work nobody read,
    // and counting it as missed would demand it forever, so it leaves the totals
    // and is reported apart as `unmeasurable`.
    const measurable = item.anchors.length > 0
    const coverage = measurable ? hits.length / item.anchors.length : null
    const reached = measurable && (polarity === POLARITY_FORBID ? hits.length === 0 : coverage >= threshold)
    return {
      id: item.id,
      index: index + 1,
      text: item.text,
      polarity,
      hits,
      missed,
      // The anchors that carried the item, thinned the way the miss list is.
      // Coverage keeps counting every matched anchor, so the number on the row
      // does not move with this list.
      hitNames: polarity === POLARITY_FORBID ? hits : hitPhrases(hits, text).slice(0, PHRASE_SHOWN),
      mentioned,
      anchors: item.anchors.length,
      // The window pool the ratio was taken from; equal to `anchors` when the
      // per-item slots held the whole sentence.
      considered: typeof item.considered === 'number' ? item.considered : item.anchors.length,
      measurable,
      coverage,
      reached,
      violated: polarity === POLARITY_FORBID && hits.length > 0,
    }
  })
  const measured = scored.filter((item) => item.measurable)
  const reached = measured.filter((item) => item.reached).length
  const frontier = measured.find((item) => !item.reached) ?? null
  // Requirements and prohibitions are counted apart as well as together: a kept
  // prohibition is not work done, so a ratio that mixed them would report
  // "2/2" for a round that finished one requirement and broke nothing.
  const requirements = measured.filter((item) => item.polarity !== POLARITY_FORBID)
  const prohibitions = measured.filter((item) => item.polarity === POLARITY_FORBID)
  const forbids = prohibitions.length
  return {
    items: scored,
    reached,
    total: measured.length,
    frontier,
    forbids,
    unmeasurable: scored.length - measured.length,
    requireReached: requirements.filter((item) => item.reached).length,
    requireTotal: requirements.length,
    forbidCleared: prohibitions.filter((item) => item.violated !== true).length,
    forbidTotal: forbids,
    // No review has run yet: nothing was left out by the cap, nothing came back
    // without a verdict, and nothing was held back from the check. The check
    // fills the first two in when it runs.
    judgeSkipped: 0,
    judgeFailed: 0,
    // Borderline items the check was never asked about, because it is switched
    // off or no usable route exists. Counted apart from the two above: a row
    // that kept the word score for this reason must not read as reviewed.
    judgeOff: 0,
  }
}

/**
 * The progress a round made, counted inside one polarity.
 *
 * The two are never added: a kept prohibition counts as work done only to a
 * reader who was not told which number they are looking at. A brief of nothing
 * but prohibitions therefore reports the prohibitions it kept.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @returns {{ reached: number, total: number }} Requirements reached, else prohibitions kept.
 */
/**
 * Whether this round is worth a per-item correction.
 *
 * Two items are the usual floor, because scoring one requirement item by item
 * says no more than the whole-goal reminder. A prohibition is the exception: a
 * requirement that goes unmet still shows up as low overlap with the brief,
 * while an answer that breaks a ban quotes it and scores high, so the reminder
 * path never fires and the violation goes unreported.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @returns {boolean} True when the item list can carry a correction.
 */
function worthCorrecting(assessment) {
  return assessment.total > 1 || assessment.forbids > 0
}

function progressCounts(assessment) {
  if (assessment.requireTotal > 0) return { reached: assessment.requireReached, total: assessment.requireTotal }
  return { reached: assessment.forbidCleared, total: assessment.forbidTotal }
}

/**
 * The same counting rule as a `done/total` string.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @returns {string} `done/total` within the polarity the brief is made of.
 */
function progressRatio(assessment) {
  const counts = progressCounts(assessment)
  // Nothing to measure is not the same as measuring zero: a brief whose items
  // all lack anchors has no ratio, and a log line must not claim one.
  if (counts.total === 0) return '—'
  return `${counts.reached}/${counts.total}`
}

/**
 * Which polarity the ratio in {@link progressRatio} counted.
 *
 * A brief with requirements is measured by how many are done; one made only of
 * prohibitions is measured by how many are kept. Both print as `2/3`, so the
 * column needs this tag to say which of the two it is.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @returns {'requirements' | 'forbidden' | null} The kind, or null when nothing is measurable.
 */
function progressKind(assessment) {
  if (assessment.requireTotal > 0) return 'requirements'
  if (assessment.forbidTotal > 0) return 'forbidden'
  return null
}

/**
 * Sub-goals whose ratio sits within the borderline band of the threshold, in
 * source order.
 *
 * Only these are worth a semantic call: an item far below the threshold is
 * clearly undone, and one far above it clearly done, so a verdict on either
 * cannot change what the correction says.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @returns {object[]} Every borderline item, before the per-round cap.
 */
function borderlineItems(assessment, config) {
  return assessment.items
    .filter((item) => item.measurable === true && Math.abs(item.coverage - config.subgoalMinCoverage) <= config.subgoalJudgeBand)
    // Rank by distance to the threshold: the word score is least decisive there, so
    // a capped review spends its budget where a second opinion changes the most.
    // Equal distances keep the brief's order, so the same brief yields the same set.
    .map((item, index) => ({ item, index, gap: Math.abs(item.coverage - config.subgoalMinCoverage) }))
    .sort((left, right) => left.gap - right.gap || left.index - right.index)
    .map((entry) => entry.item)
}

/**
 * The borderline items one grouped call reviews, capped at `subgoalJudgeMax`.
 *
 * A brief with more borderline items than the cap keeps the word score for the
 * rest, so the caller reports how many were left out rather than letting the
 * remaining ones look reviewed.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @returns {object[]} Borderline items to send, nearest the threshold first.
 */
function borderlineSubgoals(assessment, config) {
  return borderlineItems(assessment, config).slice(0, config.subgoalJudgeMax)
}

/** Instruction for the grouped sub-goal check. */
const SUBGOAL_JUDGE_PROMPT = [
  'You check whether one assistant answer did each sub-goal of a task.',
  '',
  'Sub-goals left for review (their keyword ratio landed near the threshold):',
  '{{items}}',
  '',
  'An item marked [prohibition] is a rule the answer must not break, so its verdict reads the other way round: done means the answer does not do it, missing means the answer clearly does it. Words listed for a prohibition only show the subject came up, not that it was done.',
  '',
  'Latest answer:',
  '{{candidate}}',
  '',
  'For each sub-goal write one line: <id> done|partial|missing — <reason, at most 20 words>',
  'A rewording that demonstrably does the work is done. Naming the item, or promising it for later, is partial. An unrelated answer is missing.',
  'Write the lines only.',
].join('\n')

/**
 * Render the grouped sub-goal instruction.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {object[]} items Borderline sub-goals to review.
 * @param {ReturnType<typeof plan>} result Scored plan.
 * @returns {string} The complete user-role instruction.
 */
function subgoalJudgePrompt(config, items, result) {
  const lines = items.map((item) => {
    const percent = Math.round(item.coverage * 100)
    const hit = item.hits.length === 0 ? 'none' : item.hits.join(', ')
    const missed = item.missed.length === 0 ? 'none' : item.missed.join(', ')
    // The verdict reads opposite ways for the two polarities, so the mark travels
    // with the item: a judge told only "did this" answers done for a prohibition
    // whose words appear, which is the one answer that means it was broken.
    const mark = item.polarity === POLARITY_FORBID ? '[prohibition] ' : ''
    return `- ${item.id}: ${mark}${clip(item.text, 120)} (anchors ${item.hits.length}/${item.anchors}, ${percent}%; present: ${clip(hit, 200)}; absent: ${clip(missed, 200)})`
  })
  return SUBGOAL_JUDGE_PROMPT
    .replaceAll('{{items}}', lines.join('\n'))
    .replaceAll('{{candidate}}', clip(result.answerText, config.judge.maxSectionChars))
}

/** One `<id> done|partial|missing` line of a group verdict. */
const SUBGOAL_VERDICT_LINE = /\b(g\d{1,2})\b[^\n]*?\b(done|partial|missing)\b/giu

/**
 * Read a grouped verdict into one entry per known sub-goal id.
 * @param {string} text Judge output.
 * @param {object[]} items Sub-goals that were sent.
 * @returns {Map<string, { verdict: 'done' | 'partial' | 'missing', reason: string }>} Verdicts by id; unknown and repeated ids are ignored.
 */
function parseSubgoalVerdicts(text, items) {
  const known = new Set(items.map((item) => item.id))
  const verdicts = new Map()
  for (const match of text.matchAll(SUBGOAL_VERDICT_LINE)) {
    const id = match[1].toLowerCase()
    if (!known.has(id) || verdicts.has(id)) continue
    const tail = text.slice(match.index + match[0].length).split('\n')[0]
    verdicts.set(id, {
      verdict: match[2].toLowerCase(),
      reason: clip(tail.replace(/^[\s:：—–-]+/u, ''), 160),
    })
  }
  return verdicts
}

/**
 * Write group verdicts onto the assessment and re-derive its totals.
 *
 * Only `done` overrides the ratio. The check exists to catch work the words
 * missed, not to overrule a ratio that already found nothing, so `partial` and
 * `missing` keep the item unreached.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome, mutated in place.
 * @param {Map<string, { verdict: string, reason: string }>} verdicts Verdicts by sub-goal id.
 * @returns {number} How many items changed their reached state.
 */
function applySubgoalVerdicts(assessment, verdicts) {
  let flipped = 0
  for (const item of assessment.items) {
    const judged = verdicts.get(item.id)
    if (judged === undefined) continue
    item.judged = judged
    const reached = judged.verdict === 'done'
    if (reached !== item.reached) flipped += 1
    item.reached = reached
    // A prohibition cleared by the check is not broken, whatever words the round
    // contained. Only `done` moves it: `missing` on a prohibition usually means
    // the answer never raised the subject, which is the state being asked for.
    if (reached && item.polarity === POLARITY_FORBID) item.violated = false
  }
  const measured = assessment.items.filter((item) => item.measurable)
  assessment.reached = measured.filter((item) => item.reached).length
  assessment.frontier = measured.find((item) => !item.reached) ?? null
  // A flip moves an item across the split the counters follow, so the two
  // fractions have to be recounted here: leaving them at the word score makes the
  // report say "1/2" while the tally and the log line still say "0/2".
  const requirements = measured.filter((item) => item.polarity !== POLARITY_FORBID)
  const prohibitions = measured.filter((item) => item.polarity === POLARITY_FORBID)
  assessment.requireTotal = requirements.length
  assessment.requireReached = requirements.filter((item) => item.reached).length
  assessment.forbidTotal = prohibitions.length
  assessment.forbidCleared = prohibitions.filter((item) => item.violated !== true).length
  return flipped
}

/**
 * The question a set of borderline verdicts answers: these answers, judged
 * against this brief, inside this round.
 *
 * The round is the guard's own mark rather than the turn counter, because the
 * step and the turn-end pass both store the same report and must agree on what
 * they cached. The item ids are positional, so a brief replaced inside one round
 * reuses `g1` for different work; without the brief here the new items inherit
 * the old verdicts.
 * @param {object} session The session the round belongs to.
 * @param {ReturnType<typeof plan>} result Scored plan.
 * @returns {string} Cache key.
 */
function judgeKeyOf(session, result) {
  return `${roundMarkOf(session)}|${result.answerCount}|${result.candidateId ?? ''}|${result.goal}`
}

/**
 * Run the borderline check for one pass: reuse the verdicts this round already
 * bought, or buy them now.
 *
 * Both the step and the turn-end pass store the report the panel reads, and the
 * answer that ends a round never passes a step after it: scoring it only there
 * would leave its borderline items word-scored while the report claims the cap
 * covered them. So the pass that finds no cached verdicts buys the call.
 * @param {import('@deepseek-ai/cordis').Context} ctx Plugin context.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {object|null} agent Agent to ask with, or null when this pass has none.
 * @param {object} sessionRecord Per-session record holding the round cache.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @param {ReturnType<typeof plan>} result Scored plan of this pass.
 * @param {object} session The session the round belongs to.
 * @param {object} stats Per-session tallies.
 * @param {AbortSignal} [signal] Step cancellation; a pass without one bounds the
 *   call by the grouped-judge timeout instead.
 * @returns {Promise<{ skipped: number, failed: number }>} Borderline items the cap
 *   left out, and borderline items that were sent for review but came back with
 *   no verdict. Both keep the word score, for different reasons.
 */
async function checkBorderline(ctx, config, agent, sessionRecord, assessment, result, session, stats, signal) {
  const near = borderlineItems(assessment, config)
  const covered = near.slice(0, config.subgoalJudgeMax)
  if (covered.length === 0) return { skipped: 0, failed: 0 }
  const key = judgeKeyOf(session, result)
  if (sessionRecord.subgoalVerdictsKey === key && sessionRecord.subgoalVerdicts instanceof Map) {
    applySubgoalVerdicts(assessment, sessionRecord.subgoalVerdicts)
    return { skipped: near.length - covered.length, failed: 0 }
  }
  // A pass without a live agent (turn end reads the session log, not the step)
  // still has a route when the config names one, so it can ask the judge too.
  // Only with neither does every borderline item keep the word score, and the
  // report must say so rather than count only the cap. These were never sent,
  // which is a third reason, not the cap's.
  if (judgeRoute(config, agent) === undefined) return { skipped: near.length - covered.length, failed: covered.length }
  // A call bought here is a call: these counters describe requests, not passes.
  stats.subgoalJudgeCalled = (stats.subgoalJudgeCalled ?? 0) + 1
  const budget = signal ?? AbortSignal.timeout(config.judge.groupTimeoutMs)
  const judged = await judgeSubgoals(ctx, config, agent, covered, result, session.id ?? null, budget)
  if (judged.judgeResult !== 'judged') stats.subgoalJudgeFallback = (stats.subgoalJudgeFallback ?? 0) + 1
  sessionRecord.subgoalVerdictsKey = key
  sessionRecord.subgoalVerdicts = judged.verdicts
  stats.subgoalJudgeFlipped = (stats.subgoalJudgeFlipped ?? 0) + applySubgoalVerdicts(assessment, judged.verdicts)
  // A call that returned no verdict reviewed nothing: its items keep the word
  // score because the check failed, not because the cap left them out.
  const failed = judged.judgeResult === 'judged' ? 0 : covered.length
  return { skipped: near.length - covered.length, failed }
}

/**
 * Ask a small model which borderline sub-goals the answer really did.
 *
 * One call covers every borderline item, so the cost of the check is one call
 * per round rather than one per sub-goal. Every failure path returns no
 * verdicts and keeps the word score.
 * @param {import('@deepseek-ai/cordis').Context} ctx Plugin context.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {import('@deepseek-ai/dsh-agent').Agent | null | undefined} agent The stepping agent, or null when this pass has none.
 * @param {object[]} items Borderline sub-goals to review.
 * @param {ReturnType<typeof plan>} result Scored plan.
 * @param {string | null} sessionId Session id for the stream request, when no agent is live.
 * @param {AbortSignal} signal The step's cancellation signal.
 * @returns {Promise<{ verdicts: Map<string, object>, judgeResult: string, reason: string, route?: string, text?: string }>} Verdicts and how the call ended.
 */
async function judgeSubgoals(ctx, config, agent, items, result, sessionId, signal) {
  const route = judgeRoute(config, agent)
  if (route === undefined) return { verdicts: new Map(), judgeResult: 'skipped', reason: 'no-route' }
  const label = `${route.provider}/${route.model}`
  const llm = ctx.get('llm')
  if (llm === undefined) return { verdicts: new Map(), judgeResult: 'skipped', reason: 'no-llm', route: label }
  const timeout = AbortSignal.timeout(config.judge.groupTimeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const assembler = new BlockAssembler()
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: subgoalJudgePrompt(config, items, result) }] }],
      maxTokens: config.judge.groupMaxTokens,
      temperature: 0,
      signal: combined,
      sessionId: agent?.session?.id ?? sessionId ?? undefined,
    })
    for await (const chunk of stream) assembler.push(chunk)
  } catch (error) {
    const timedOut = timeout.aborted || (error instanceof Error && error.name === 'AbortError' && signal?.aborted !== true)
    const reason = `call-failed: ${error instanceof Error ? error.message : String(error)}`
    return { verdicts: new Map(), judgeResult: timedOut ? 'timeout' : 'error', reason, route: label }
  }
  const finish = assembler.finish
  if (finish !== undefined && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const judgeResult = finish.kind === 'aborted' && timeout.aborted ? 'timeout' : 'error'
    return { verdicts: new Map(), judgeResult, reason: `finish-${finish.kind}`, route: label }
  }
  const text = assembler.blocks()
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim()
  if (text.length === 0) return { verdicts: new Map(), judgeResult: 'invalid', reason: 'empty-output', route: label }
  const verdicts = parseSubgoalVerdicts(text, items)
  if (verdicts.size === 0) return { verdicts, judgeResult: 'invalid', reason: 'unusable-output', route: label, text }
  return { verdicts, judgeResult: 'judged', reason: 'judged', route: label, text }
}

/** Whether a session message carries human-authored text. */
function isHuman(message) {
  return message.role === 'user' && message.source !== null && typeof message.source === 'object' && message.source.kind === 'user'
}

/** Whether a session message was injected by this plugin. */
function isOwn(message) {
  return message.role === 'user' && message.source !== null && typeof message.source === 'object' && message.source.kind === SOURCE_KIND
}

/**
 * Score the session and decide whether this step needs a reminder.
 *
 * The anchor is normally the first (or, with `resetOnNewHuman`, the latest)
 * human message. Compaction folds old messages into a checkpoint, which can
 * remove the anchor message while the task text survives only inside the
 * checkpoint summary. `previous` carries the anchor recorded on the earlier
 * step so a folded anchor keeps its original task instead of degrading to
 * whatever human message happened to survive.
 * @param {import('@deepseek-ai/dsh-session').Message[]} messages The session's derived messages.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {{ id: string, text: string, humans: number } | null} previous The anchor recorded on the previous step.
 * @param {{ id: string, text: string } | null} [override] A human-set goal that outranks both the derived anchor and `previous`.
 * @returns The scored plan, including the anchor to record for the next step.
 */
function plan(messages, config, previous, override = null) {
  const humans = messages.filter((message) => isHuman(message)).length
  // A human-set goal outranks every derived anchor. It is scored as a held
  // anchor with no message to slice from, because the goal text is not a
  // session message and must not be re-derived from one.
  if (override !== null && typeof override.text === 'string' && override.text.trim().length > 0) {
    return score(messages, config, previous, {
      anchorId: override.id,
      goal: override.text.trim(),
      sticky: true,
      goalIndex: -1,
      // A manual goal has no message to slice from, so it remembers where the
      // session stood when the human set it. Without that mark the next step
      // rescores the whole history and the reset looks like it never happened.
      markId: typeof override.markId === 'string' ? override.markId : null,
      humans,
    })
  }
  let goalIndex = -1
  if (config.resetOnNewHuman) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (!isHuman(message)) continue
      // A bare acknowledgement carries no task, so it must not replace a real
      // anchor and reset the streak.
      if (config.resetOnTinyHuman && textOf(message).trim().length < config.tinyHumanChars) continue
      goalIndex = index
      break
    }
  } else {
    for (let index = 0; index < messages.length; index += 1) {
      if (isHuman(messages[index])) { goalIndex = index; break }
    }
  }
  if (goalIndex < 0) {
    return { reminder: null, compact: false, streak: 0, streakCoverage: 1, coverage: 1, goal: '', candidate: '', candidateId: null, window: '', judgeWindow: '', anchor: previous, anchorHeld: false, carriedStreak: 0, anchors: [], anchorHits: [], anchorMissed: [], answerText: '', answerCount: 0 }
  }

  let anchorId = messages[goalIndex].id
  let goal = textOf(messages[goalIndex]).trim()
  let sticky = false
  // The anchored message can only leave the history by being folded into a
  // checkpoint, and a fold is permanent: the first human message stays the task
  // for the whole session. `previous.held` carries the decision forward so the
  // next step does not fall back to a surviving continuation. Newest-human mode
  // holds too, because the surviving continuation is not a new task; it releases
  // as soon as a human message the hold never saw arrives.
  if (previous !== null && previous.id !== anchorId) {
    const stillPresent = messages.some((message) => message.id === previous.id)
    // Newest-human mode releases the hold only for a human message that grew the
    // population. A fold replaces the surviving messages with new ids, so a new
    // id alone means nothing; a larger human count is what a real new task adds.
    const releases = config.resetOnNewHuman && previous.held === true && humans > previous.humans
    if (!stillPresent && !releases && (previous.held === true || humans <= previous.humans)) {
      goal = previous.text
      anchorId = previous.id
      sticky = true
    }
  }

  return score(messages, config, previous, { anchorId, goal, sticky, goalIndex, humans })
}

/**
 * Cut the anchored history into a scored plan.
 *
 * Every caller reaches this through {@link plan}, which decides where the
 * anchor is; this function owns the scoring itself so the derived anchor and a
 * human-set goal are measured the same way.
 * @param {import('@deepseek-ai/dsh-session').Message[]} messages The session's derived messages.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {{ id: string, text: string, humans: number, streak?: number } | null} previous The anchor recorded on the previous step.
 * @param {{ anchorId: string, goal: string, sticky: boolean, goalIndex: number, humans: number, markId?: string | null }} basis Where the task text came from, and for a manual goal the message it was set after.
 * @returns The scored plan, including the anchor to record for the next step.
 */
function score(messages, config, previous, basis) {
  const { anchorId, goal, sticky, goalIndex, humans } = basis
  const { anchors } = anchorsOf(goal, config)
  // The anchor also remembers the streak it was recorded with, so a fold can
  // report how much accumulated evidence the shortened history no longer holds.
  const carriedStreak = sticky && previous !== null && typeof previous.streak === 'number' ? previous.streak : 0
  // A new task replaces the anchor, and the streak restarts from zero. That zero
  // then means "a different ruler", not "nothing drifted", and the number alone
  // cannot say which — so the pass that saw the drop records how far it fell.
  const resetFrom = sticky || previous === null || typeof previous.streak !== 'number' ? 0 : previous.streak
  const anchorNext = { id: anchorId, text: goal, humans, held: sticky, streak: 0 }
  const anchorHeld = sticky
  if (anchors.length === 0) {
    anchorNext.streak = 0
    return { reminder: null, compact: false, streak: 0, streakCoverage: 1, coverage: 1, goal, candidate: '', candidateId: null, window: '', judgeWindow: '', anchor: anchorNext, anchorHeld: sticky, carriedStreak, resetFrom: 0, anchors, anchorHits: [], anchorMissed: [], answerText: '', answerCount: 0 }
  }

  // A sticky anchor has no message left to slice from: everything the session
  // still holds came after it. A manual goal carries a mark instead, so answers
  // already judged against an earlier task stay out of the new streak. When the
  // mark was folded away, the whole history is the only honest remainder.
  let anchorIndex = sticky ? -1 : goalIndex
  if (sticky && basis.markId !== null && basis.markId !== undefined) {
    anchorIndex = messages.findIndex((message) => message.id === basis.markId)
  }
  const segment = anchorIndex < 0 ? messages : messages.slice(anchorIndex + 1)
  let streak = 0
  // A reminder that names the overlap it acted on has to name the overlap of
  // the answers it counted. The window number is not that number: the window
  // also holds the human's own task words, so it reads as less drift than the
  // streak was counted on.
  let streakCoverage = 1
  let candidate = ''
  let candidateId = null
  for (let index = segment.length - 1; index >= 0; index -= 1) {
    const message = segment[index]
    if (message.role !== 'assistant') continue
    const text = textOf(message)
    if (text.trim().length < config.minAnswerChars) continue
    const answerCoverage = coverageOf(anchors, text)
    if (answerCoverage >= config.minCoverage) break
    streak += 1
    streakCoverage = Math.min(streakCoverage, answerCoverage)
    if (candidateId === null) {
      candidate = text
      candidateId = message.id
    }
  }

  // Reasoning is its own signal: the answer words are never mixed into it.
  // A streak of low-overlap reasoning means the working text has left the task
  // while the answers still quote it.
  let reasoningStreak = 0
  let reasoningCoverage = 1
  if (config.reasoningSignal) {
    for (let index = segment.length - 1; index >= 0; index -= 1) {
      const message = segment[index]
      if (message.role !== 'assistant') continue
      const thinking = reasoningOf(message)
      if (thinking.trim().length < config.minAnswerChars) continue
      const thinkingCoverage = coverageOf(anchors, thinking)
      if (thinkingCoverage >= config.minCoverage) break
      reasoningStreak += 1
      reasoningCoverage = Math.min(reasoningCoverage, thinkingCoverage)
    }
  }
  const reasoningDrift = reasoningStreak >= config.reasoningAfter

  const recent = segment
    .filter((message) => !isOwn(message) && (message.role === 'assistant' || isHuman(message)))
    .slice(-config.windowSteps)
  const formatWindow = (list) => list.map((message) => `${message.role === 'assistant' ? 'assistant' : 'human'}: ${textOf(message)}`).join('\n')
  const window = formatWindow(recent)
  // The judge sees a shorter window than the word score does, so a long
  // conversation cannot inflate its prompt. The session history is untouched.
  const judgeWindow = formatWindow(recent.slice(-config.judge.maxContext))
  const recentText = recent.map((message) => textOf(message)).join('\n')
  // Sub-goals are scored only against the round's answers. The window also
  // holds human and goal messages, and a goal statement quotes its own task
  // vocabulary, so scoring the whole window would mark every sub-goal reached.
  // A round starts after the last human or goal message; without one the whole
  // window is the round, which is what a plain conversation always is.
  // An answer is an assistant message that said something: a tool-call-only
  // message reports no work, so it cannot stand in for one.
  // The boundary is searched in the whole history, not in `segment`: a plain
  // round starts at the human message that opened it, and that message sits
  // before the anchor, so a segment-relative search never finds it.
  const roundStart = (() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (isHuman(message) || message.source?.kind === 'goal') return index
    }
    return -1
  })()
  // Every answer the round produced, not the tail the word window happens to
  // hold: a long round of tool calls pushes its early answers out of the window,
  // and scoring only the tail would report work as not done.
  const roundMessages = roundStart < 0 ? recent : messages.slice(roundStart + 1)
  const answers = roundMessages.filter((message) => message.role === 'assistant' && textOf(message).trim().length > 0)
  const answerText = answers.map((message) => textOf(message)).join('\n')
  // The streak loop skips answers too short to score, but a two-word reply is
  // still a round answered: dropping it here would let a session that only says
  // "ok" slip past the sub-goal check without ever being measured. It is counted,
  // and the derivation says how many the streak left out.
  const shortAnswers = answers.filter((message) => textOf(message).trim().length < config.minAnswerChars).length
  const coverage = coverageOf(anchors, recentText)
  const loweredRecent = recentText.toLowerCase()
  const anchorHits = anchors.filter((anchor) => matchesAnchor(anchor, loweredRecent))
  const anchorMissed = anchors.filter((anchor) => !matchesAnchor(anchor, loweredRecent))
  // A single drifting answer is the answer signal's job; context drift is the
  // cumulative case where the window lost the task without a clear streak.
  const contextDrift = streak === 0 && recent.length >= config.windowSteps / 2 && coverage < config.minCoverage
  const injected = segment.filter(isOwn).length

  let reminder = null
  if (streak >= config.escalateAfter && injected < REMINDER_CEILING) reminder = 'escalate'
  else if (streak >= config.remindAfter && injected < 1) reminder = 'remind'
  else if (contextDrift && injected === 0) reminder = 'context'
  else if (reasoningDrift && injected === 0) reminder = 'reasoning'

  anchorNext.streak = streak
  return { reminder, streak, streakCoverage, coverage, reasoningStreak, reasoningCoverage, goal, candidate, candidateId, window, judgeWindow, answerText, answerCount: answers.length, shortAnswers, injected, reminderCeiling: REMINDER_CEILING, anchor: anchorNext, anchorHeld, carriedStreak, resetFrom, anchors, anchorHits, anchorMissed }
}

const COPY = {
  zh: {
    heading: 'drift-guard 提醒',
    goal: '人类当前的原始任务',
    answer: (streak, pct, floor) => `最近连续 ${streak} 条回答与原始任务的词面重合度都低于 ${floor}%，最低 ${pct}%。`,
    // The streak counts only answers long enough to score; the ones it skipped
    // are named with the floor, so a zero is not read as "nothing drifted".
    reminderShort: (count, floor) => `本轮有 ${count} 条回答短于 ${floor} 字：小目标照常判定，但连续偏离只数长回答，所以这里的条数不含它们。`,
    context: (pct, floor) => `待发上下文与原始任务的词面重合度只有 ${pct}%，低于 ${floor}% 的阈值，可能已被无关内容稀释。`,
    reasoning: (streak, pct, floor) => `最近连续 ${streak} 条回答的思考过程与原始任务的词面重合度都低于 ${floor}%，最低 ${pct}%。`,
    reasoningAsk: '先说清楚这一步在做什么：如果思路已经离开原始任务，回到它；如果任务确实变了，先说明变化点。',
    gateDeny: (streak) => `drift-guard 收口闸：已经连续 ${streak} 条回答偏离原始任务。先写出你已有的结论，或用 ask_user_question 提问；写过之后才能继续调用其它工具。`,
    remind: '先判断任务是否真的已经改变：如果人类没有改变要求，请停止发散，回到原始任务继续；如果你判断任务确实变了，请明确说明变化点再继续。',
    measure: (asked, counts) => {
      const parts = []
      if (counts.requires > 0) parts.push(`${counts.requires} 条要求，本轮做到 ${counts.reached} 条`)
      if (counts.forbids > 0) parts.push(`${counts.forbids} 条禁令，本轮守住 ${counts.cleared} 条`)
      if (parts.length === 0) return asked === null ? '度量：这份任务书里没有可判定的条目。' : `度量：这份任务书里没有可判定的条目；下一轮先看「${asked}」。`
      const body = `度量：这份任务书有 ${parts.join('、')}`
      return asked === null ? `${body}。` : `${body}；下一轮先看「${asked}」。`
    },
    measureUnmeasured: (count) => `另有 ${count} 条抽不出可用字面，未判。`,
    folded: (carried, now) => `压缩把窗口折短了：折叠前计到 ${carried} 条连续偏离，折叠后只剩 ${now} 条，差的那部分不在眼前，不代表已经停止偏离。`,
    escalate: (streak) => `已经连续 ${streak} 条回答偏离原始任务。请按顺序做三件事：一、用一两句话复述原始任务；二、列出已经完成的部分与仍然缺失的部分；三、从缺失处继续，不要再引入新的方向。`,
    verified: '（此判断已由一次语义校验确认，不是仅凭词面重合。）',
    footer: '这是一条自动提醒，不是人类的新指令。',
    cutNote: (limit) => `（已达篇幅上限 ${limit} 字，后半段从略）`,
    correct: {
      heading: '偏离守卫 · 自动纠偏',
      lead: (numbers, round) => {
        const head = `${typeof round === 'number' ? `第 ${round} 轮：` : ''}${numbers.total === numbers.forbids && numbers.forbids > 0
          ? `目标书拆成 ${numbers.total} 条禁止性约束。`
          : `目标书拆成 ${numbers.total} 个小目标，其中 ${numbers.forbids} 条是禁止性约束。`}`
        // The lead is the line a reader uses to judge the round, so it carries the
        // denominator the ratio behind it needs: "0 requirements" alone cannot say
        // whether the round missed one of two or one of twenty.
        const body = numbers.requires > 0
          ? `本轮完成 ${numbers.reached}/${numbers.requires} 个要求`
          : '这份书里没有要求可做，只看禁令'
        const clean = numbers.clean > 0 ? `，${numbers.clean}/${numbers.forbids} 条禁令未违反` : ''
        const violated = numbers.violated > 0 ? `，违反 ${numbers.violated} 条` : ''
        return `${head}${body}${clean}${violated}。`
      },
      omitted: (kept, total, dropped, limit) => `任务书切出 ${total} 段，上限 ${limit} 段，所以只评估前 ${kept} 段，其余 ${dropped} 段未纳入检查。`,
      unmeasured: (count, names) => `另有 ${count} 条小目标抽不出可用字面，无法判定，未计入上面各数${names.length > 0 ? `（${names}）` : ''}。`,
      judgeSkipped: (count, cap) => `另有 ${count} 条贴着阈值，一次复核只送 ${cap} 条，这 ${count} 条仍按词面分判定。`,
      judgeFailed: (count) => `另有 ${count} 条送去了复核却没拿到结论（没有可用的模型路由，或调用失败），仍按词面分判定。`,
      judgeOff: (count) => `另有 ${count} 条贴着阈值却没送去复核（语义复核关着，或没有可用的模型路由），这 ${count} 条仍按词面分判定。`,
      shortAnswers: (count, floor) => `其中 ${count} 条短于 ${floor} 字，不进 streak 的词面计分，但仍算本轮作答，已参与小目标判定。`,
      cumulative: (done, total) => `这一份任务书到现在累计做完 ${done}/${total} 条，本轮只是在本轮回答里又对了一遍。`,
      trigger: (undone, floor) => `本轮未完成 ${undone} 条，达到 correctAfter ${floor} 的设置，所以发了这条纠偏。`,
      escalation: (misses, text) => `前 ${misses} 条纠偏之后结果没有变化，这次只做一件事：先完成「${text}」，其余先放着。`,
      escalationKeep: (misses, text) => `前 ${misses} 条纠偏之后结果没有变化，这次只守一件事：不再违反「${text}」，其余先放着。`,
      lastOutcome: (reached, total, delta) => (delta > 0
        ? `上一条纠偏之后这一轮做到 ${reached}/${total}，比那一次多 ${delta} 条。`
        : `上一条纠偏之后这一轮做到 ${reached}/${total}，与那一次一样。`),
      lastOutcomeKeep: (kept, bans) => `上一条纠偏之后这一轮守住了 ${kept}/${bans} 条禁令。`,
      lastNamed: (text, reached) => (reached
        ? `它点名的是「${text}」：这一轮做到了。`
        : `它点名的是「${text}」：这一轮仍然没做到。`),
      // A prohibition is not a thing to do: saying it was "reached" reads as a
      // confirmation that the round did what the rule forbids.
      lastNamedKeep: (text, kept) => (kept
        ? `它点名的是「${text}」：这一轮守住了。`
        : `它点名的是「${text}」：这一轮没守住。`),
      moreItems: (dropped, limit) => `（篇幅上限 ${limit} 字，另有 ${dropped} 条小目标未列出）`,
      moreAnchors: (dropped, limit) => `（篇幅上限 ${limit} 字，另有 ${dropped} 条小目标的锚点未列出）`,
      moreLines: (dropped, limit) => `（篇幅上限 ${limit} 字，另有 ${dropped} 行未列出）`,
      cutNote: (limit) => `（已达篇幅上限 ${limit} 字，后半段从略）`,
      reachedLabel: '做到：',
      keptLabel: '守住：',
      brokenLabel: '违反：',
      missedLabel: '没做到：',
      repeatedLabel: '之前已经做过：',
      item: (index, text) => `${index}. ${text}`,
      ratio: (hits, total, percent) => `（锚点 ${hits}/${total}，${percent}%）`,
      forbidRatio: (hits, total, percent) => (hits === 0 ? '（无违反）' : `（违反 ${hits}/${total}，${percent}%）`),
      missing: '缺：',
      violated: (terms) => `违反：${terms}`,
      next: (text) => `下一轮先做：${text}`,
      nextKeep: (text) => `下一轮先守住：${text}`,
      nextWhy: (rounds) => `它排在最前有理由：这条已经连着 ${rounds} 轮没做到，是没做到最久的一条。`,
      nextWhyTied: (rounds) => `它排在最前有理由：连着 ${rounds} 轮没做到的不止这一条，轮数相同时按任务书顺序取第一条。`,
      nextKeepWhy: (rounds) => `它排在最前有理由：这条已经连着 ${rounds} 轮被违反，所以先挡住它。`,
      basisLabel: '判定依据：',
      basis: (threshold, steps, answers, fragment) => `每条小目标各自带一组锚点（编号、专有名词、术语），看它们在本轮回答里命中多少个。覆盖度 = 命中锚点数 ÷ 该小目标锚点数，达到 ${threshold}% 记为做到；阈值取 subgoalMinCoverage。本轮回答 ${answers} 条，取最后一条人类或 goal 消息之后的全部作答，不只看词面窗口那 ${steps} 条。锚点直接取自目标书原文，不做语义改写，所以把任务书原样复述一遍也会拿到高分——覆盖度只证明你提到了这些词，不证明你做了事；中文按 ${fragment} 字起的片段计入命中（取 anchorMinLength），英文按整词。「下一轮先做」取连续没做到轮数最多的那一条；轮数相同时按任务书顺序，且同样没做到时要求排在禁令前面——守住一条禁令不算没做到。`,
      polarityBasis: '以否定词开头的条目按约束计——「不许／不得／不要／禁止」这类标记，以及「不改动／不引入」这类否定动作：同一个词出现在带否定词（没／未／不／无）的句子里算遵守，出现在不带否定词的句子里算违反。',
      judgeBasis: (band) => `覆盖度落在阈值 ±${band}% 以内的条目，另由一次语义复核确认；复核结论写在对应条目后面。`,
      judgeNote: (label, reason) => `〔语义复核：${label}${reason.length > 0 ? ` —— ${reason}` : ''}〕`,
      judgeForbidDone: '守住',
      judgeForbidPartial: '部分涉及',
      judgeForbidMissing: '未提及',
      judgeDone: '做到',
      judgePartial: '部分做到',
      judgeMissing: '没做到',
      rule: '不要跳过上面的没做到项直接收尾；做完再报告，并在报告里说明做到了哪几条。',
      footer: '这是一条自动纠偏，不是人类的新指令。',
    },
  },
  en: {
    heading: 'drift-guard reminder',
    goal: 'The human task',
    answer: (streak, pct, floor) => `The last ${streak} consecutive answers all share less than ${floor}% of the task vocabulary; the lowest is ${pct}%.`,
    reminderShort: (count, floor) => `${count} answers this round were shorter than ${floor} characters: the sub-goals still scored them, but the streak counts only long answers, so this count leaves them out.`,
    context: (pct, floor) => `The pending context shares only ${pct}% of the task vocabulary, below the ${floor}% threshold, and may have been diluted.`,
    reasoning: (streak, pct, floor) => `The last ${streak} consecutive answers reasoned with less than ${floor}% of the task vocabulary; the lowest is ${pct}%.`,
    reasoningAsk: 'Say what this step is for: if the line of thought has left the original task, return to it; if the task really changed, state the change first.',
    gateDeny: (streak) => `drift-guard gate: the last ${streak} answers drifted from the original task. Write the conclusion you have, or ask the user with ask_user_question, before calling other tools.`,
    remind: 'Check whether the task actually changed. If the human has not changed it, stop expanding scope and return to the original task. If it did change, state the change before continuing.',
    measure: (asked, counts) => {
      const parts = []
      if (counts.requires > 0) parts.push(`${counts.requires} requirement(s), ${counts.reached} reached this round`)
      if (counts.forbids > 0) parts.push(`${counts.forbids} prohibition(s), ${counts.cleared} kept this round`)
      if (parts.length === 0) return asked === null ? 'Measured: this brief holds no item that can be judged.' : `Measured: this brief holds no item that can be judged; read "${asked}" next round.`
      const body = `Measured: this brief holds ${parts.join('; ')}`
      return asked === null ? `${body}.` : `${body}; read "${asked}" first next round.`
    },
    measureUnmeasured: (count) => `${count} more item(s) have no usable wording and stay unjudged.`,
    folded: (carried, now) => `A fold shortened the window: ${carried} drifting answers were counted before it and ${now} after, so the missing ones are out of sight, not gone.`,
    escalate: (streak) => `The last ${streak} answers drifted from the original task. Do three things in order: restate the original task in one or two sentences; list what is done and what is still missing; continue from the missing part without opening new directions.`,
    verified: '(A semantic check confirmed this verdict; it is not a vocabulary match alone.)',
    footer: 'This is an automated check, not a new human instruction.',
    cutNote: (limit) => ` (hit the ${limit}-character cap; the rest is left out)`,
    correct: {
      heading: 'drift-guard · automatic correction',
      lead: (numbers, round) => {
        const head = `${typeof round === 'number' ? `Round ${round}: ` : ''}${numbers.total === numbers.forbids && numbers.forbids > 0
          ? `The goal is ${numbers.total} ${numbers.total === 1 ? 'prohibition' : 'prohibitions'}.`
          : `The goal splits into ${numbers.total} sub-goals, ${numbers.forbids} of them prohibitions.`}`
        // The lead is the line a reader uses to judge the round, so it carries the
        // denominator the ratio behind it needs: "0 requirements" alone cannot say
        // whether the round missed one of two or one of twenty.
        const body = numbers.requires > 0
          ? `This round completed ${numbers.reached}/${numbers.requires} ${numbers.requires === 1 ? 'requirement' : 'requirements'}`
          : 'This brief asks for no work, only for what not to do'
        const clean = numbers.clean > 0 ? `, kept ${numbers.clean}/${numbers.forbids} ${numbers.forbids === 1 ? 'prohibition' : 'prohibitions'}` : ''
        const violated = numbers.violated > 0 ? `, broke ${numbers.violated}` : ''
        return `${head}${body}${clean}${violated}.`
      },
      omitted: (kept, total, dropped, limit) => `The brief split into ${total} pieces; the limit of ${limit} kept the first ${kept}, so the last ${dropped} were never checked.`,
      unmeasured: (count, names) => `${count} sub-goal(s) yielded no usable wording and cannot be judged, so they are left out of the counts above${names.length > 0 ? ` (${names})` : ''}.`,
      judgeSkipped: (count, cap) => `${count} more sat against the threshold; one check covers ${cap}, so those ${count} keep the word score.`,
      judgeFailed: (count) => `${count} went to the check and came back with no verdict (no usable route, or the call failed), so those ${count} keep the word score.`,
      judgeOff: (count) => `${count} sat against the threshold but were never sent for a check (it is switched off, or no route is usable), so those ${count} keep the word score.`,
      cumulative: (done, total) => `This brief is ${done}/${total} done so far; this round only re-read its own answers.`,
      trigger: (undone, floor) => `${undone} item(s) are still open, at or above the correctAfter setting of ${floor}, which is what sent this correction.`,
      escalation: (misses, text) => `${misses} earlier corrections changed nothing. Do one thing this round: finish "${text}" and leave the rest.`,
      escalationKeep: (misses, text) => `${misses} earlier corrections changed nothing. Keep one thing this round: stop violating "${text}" and leave the rest.`,
      lastOutcome: (reached, total, delta) => (delta > 0
        ? `The round after the last correction reached ${reached}/${total}, ${delta} more than before.`
        : `The round after the last correction reached ${reached}/${total}, the same as before.`),
      lastOutcomeKeep: (kept, bans) => `The round after the last correction kept ${kept}/${bans} prohibitions.`,
      lastNamed: (text, reached) => (reached
        ? `It named "${text}": this round reached it.`
        : `It named "${text}": this round did not.`),
      lastNamedKeep: (text, kept) => (kept
        ? `It named "${text}": this round kept it.`
        : `It named "${text}": this round broke it.`),
      moreItems: (dropped, limit) => ` (limit ${limit} chars: ${dropped} more sub-goal(s) not listed)`,
      moreAnchors: (dropped, limit) => ` (limit ${limit} chars: anchors of ${dropped} more sub-goal(s) not listed)`,
      moreLines: (dropped, limit) => ` (${dropped} more line(s) dropped at the ${limit}-char limit)`,
      cutNote: (limit) => ` (hit the ${limit}-character cap; the rest is left out)`,
      reachedLabel: 'Reached:',
      keptLabel: 'Kept:',
      brokenLabel: 'Violated:',
      missedLabel: 'Not reached:',
      repeatedLabel: 'Done earlier:',
      item: (index, text) => `${index}. ${text}`,
      ratio: (hits, total, percent) => ` (anchors ${hits}/${total}, ${percent}%)`,
      forbidRatio: (hits, total, percent) => (hits === 0 ? ' (no violation)' : ` (violations ${hits}/${total}, ${percent}%)`),
      missing: 'missing:',
      violated: (terms) => `violated: ${terms}`,
      next: (text) => `Do this first next round: ${text}`,
      nextKeep: (text) => `Keep this first next round: ${text}`,
      nextWhy: (rounds) => `It leads for a reason: it has been missed ${rounds} rounds in a row, longer than any other open item.`,
      nextWhyTied: (rounds) => `It leads for a reason: other open items have also been missed ${rounds} rounds in a row, and brief order breaks the tie.`,
      nextKeepWhy: (rounds) => `It leads for a reason: this prohibition has been broken ${rounds} rounds in a row.`,
      basisLabel: 'How this was measured:',
      basis: (threshold, steps, answers, fragment) => `Each sub-goal carries its own anchors (numbers, proper nouns, terms), and the round is scored by how many of them appear in its own answers. Ratio = anchors hit ÷ anchors of that sub-goal; at ${threshold}% or above it counts as reached (config subgoalMinCoverage). This round had ${answers} answers: every answer after the last human or goal message, not only those inside the ${steps}-message word window. Anchors come from the goal text itself without paraphrasing, so restating the brief verbatim also scores high: coverage shows the words were mentioned, not that the work was done. A Chinese fragment of ${fragment} or more characters counts as a hit (config anchorMinLength), and Latin words count whole. For "do first next round", the item missed in the most consecutive rounds is named; equal misses fall back to brief order, and a requirement goes before a prohibition — a kept prohibition is not an unmet item.`,
      polarityBasis: 'Items starting with a negation are prohibitions — the markers 不许/不得/不要/禁止 and negated actions such as 不改动/不引入: an anchor inside a sentence that carries a negation (没/未/不/无) counts as compliance, and inside a sentence without one counts as a violation.',
      shortAnswers: (count, floor) => `${count} of them are shorter than ${floor} characters, so they do not feed the streak, but they still count as this round's answers and were scored against the sub-goals.`,
      judgeBasis: (band) => `Items whose ratio landed within ±${band}% of the threshold were confirmed by one semantic check; its verdict is written after each of them.`,
      judgeNote: (label, reason) => ` [semantic check: ${label}${reason.length > 0 ? ` — ${reason}` : ''}]`,
      judgeForbidDone: 'kept',
      judgeForbidPartial: 'partly touched',
      judgeForbidMissing: 'not mentioned',
      judgeDone: 'done',
      judgePartial: 'partial',
      judgeMissing: 'missing',
      rule: 'Do not close the round while the items above are unreached; when you report, name the sub-goals you actually reached.',
      footer: 'This is an automatic correction, not a new human instruction.',
    },
  },
}

/**
 * State the sub-goal measurement inside a reminder, so the nudge the model
 * receives names the same items the panel shows.
 *
 * @param {object|null} assessment Sub-goal assessment for this round.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @returns {string[]} Lines to place under the goal; empty when nothing was measured.
 */
function reminderMeasure(assessment, config) {
  if (assessment === null) return []
  const copy = COPY[config.locale]
  const asked = assessment.frontier === null ? null : clip(assessment.frontier.text, 60)
  const counts = {
    requires: assessment.requireTotal,
    reached: assessment.requireReached,
    forbids: assessment.forbidTotal,
    cleared: assessment.forbidCleared,
  }
  const lines = [copy.measure(asked, counts)]
  if (assessment.unmeasurable > 0) lines.push(copy.measureUnmeasured(assessment.unmeasurable))
  return lines
}

/**
 * Build the injection text for a reminder level.
 * @param {'remind' | 'escalate' | 'context'} level Reminder level.
 * @param {ReturnType<typeof plan>} result Scored plan.
 * @param ReturnType<typeof readConfig> config Plugin config.
 * @param {boolean} verified Whether a judge confirmed the drift.
 * @param {object | null} foldLoss A fold the scored pass no longer sees, or null.
 * @returns {string} Text wrapped in a system-reminder block, capped in length.
 */
function reminderText(level, result, config, verified, assessment = null, foldLoss = null) {
  const copy = COPY[config.locale]
  const percent = percentOf(result.coverage)
  // A plan stored before the streak kept its own overlap carries only the window
  // number, which is the only figure that plan measured.
  const streakPercent = percentOf(result.streakCoverage ?? result.coverage)
  const floor = percentOf(config.minCoverage)
  const head = ['<system-reminder>', copy.heading, '']
  if (level === 'context') head.push(copy.context(percent, floor))
  else if (level === 'reasoning') head.push(copy.reasoning(result.reasoningStreak ?? 0, percentOf(result.reasoningCoverage ?? 0), floor))
  else head.push(copy.answer(result.streak, streakPercent, floor))
  // An answer under the floor is never scored for drift, so a streak of zero can
  // mean "nothing drifted" or "nothing was long enough to tell". The count of
  // skipped answers is what separates the two readings.
  if (result.shortAnswers > 0) head.push(copy.reminderShort(result.shortAnswers, config.minAnswerChars))
  // A fold shortened the history, so the streak understates what was counted.
  // Saying the larger number keeps a reader from reading the drop as a recovery.
  // The pass that builds this text has already stored the shorter anchor, so the
  // gap is read from what that pass banked, not from a comparison it cannot make.
  if (foldLoss !== null && foldLoss.streak === result.streak) head.push(copy.folded(foldLoss.carried, foldLoss.streak))
  if (verified) head.push(copy.verified)
  const measure = reminderMeasure(assessment, config)
  const tail = ['', level === 'escalate' ? copy.escalate(result.streak) : level === 'reasoning' ? copy.reasoningAsk : copy.remind, '', copy.footer, '</system-reminder>']
  // The ask and the footer outrank what sits above them: a reminder cut inside
  // its own instruction reads as noise. The goal quote yields first, then the
  // measurement; the hard cut remains only for a limit below the fixed parts.
  const assemble = (keepMeasure) => {
    const parts = keepMeasure && measure.length > 0 ? [...head, '', ...measure] : head
    const room = config.maxReminderChars - `${[...parts, '', ...tail].join('\n')}\n${copy.goal}: `.length
    const allowance = Math.max(0, Math.min(400, room))
    const quote = result.goal.length > allowance ? `${result.goal.slice(0, allowance)}…` : result.goal
    return [...parts, `${copy.goal}: ${quote}`, ...tail].join('\n')
  }
  let text = assemble(true)
  if (text.length > config.maxReminderChars && measure.length > 0) text = assemble(false)
  if (text.length <= config.maxReminderChars) return text
  // Even the fixed parts outgrew the cap. The ask and the closing tag stay: a
  // reminder cut inside its own instruction reads as noise, and one whose block
  // is never closed reads as a broken injection. The head above them is what
  // goes, and the note says the cap did it.
  // The ask outranks the head: a truncated measurement is noise, while the ask
  // is what makes the reminder act. The closing tag outranks both.
  const closing = tail[tail.length - 1]
  const note = copy.cutNote(config.maxReminderChars).trim()
  const rest = tail.slice(0, -1).join('\n')
  const join = (lines) => lines.filter((line) => line.length > 0).join('\n')
  const fits = (text) => text.length <= config.maxReminderChars
  const withHead = config.maxReminderChars - join([note, rest, closing]).length - 2
  const headFirst = withHead > 0 ? join([`${text.slice(0, withHead)}…`, note, rest, closing]) : ''
  if (headFirst.length > 0 && fits(headFirst)) return headFirst
  const askOnly = join([note, rest, closing])
  if (fits(askOnly)) return askOnly
  const smallest = join([note, closing])
  return fits(smallest) ? smallest : closing
}

/**
 * Build an injectable user message.
 * @param {string} text Reminder body.
 * @returns {import('@deepseek-ai/dsh-llm').UserMessage} A frozen message.
 */
function reminderMessage(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND },
  })
}

/**
 * Build the correction body: which sub-goals the round reached, which it did
 * not, the anchors it missed, and the measurement that decided so.
 *
 * The derivation is part of the text on purpose: a correction the model cannot
 * audit is a command, and this plugin is a measurement it can disagree with.
 * @param {ReturnType<typeof assessSubgoals>} assessment Per-sub-goal outcome.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {number} answers How many answers the scored window held.
 * @param {number} omitted How many brief blocks the count limit left out.
 * @param {number} misses How many earlier corrections went unanswered by any recovery.
 * @param {{reached: number, total: number, delta: number}|null} last Outcome of the previous correction, once measured.
 * @returns {string} Body text, at most `maxCorrectionChars`: the item list is trimmed before the derivation is.
 */
function correctionText(assessment, config, answers, omitted = 0, misses = 0, last = null, shortAnswers = 0) {
  const copy = COPY[config.locale].correct
  const percent = percentOf
  // A prohibition the check called `missing` is one the answer never raised,
  // which is the state a prohibition asks for. Labelling it with the
  // requirement words ("没做到") would print a failure next to a kept rule.
  const judgeLabel = (item) => {
    const verdict = item.judged.verdict
    if (item.polarity === POLARITY_FORBID) {
      return verdict === 'done' ? copy.judgeForbidDone : verdict === 'partial' ? copy.judgeForbidPartial : copy.judgeForbidMissing
    }
    return verdict === 'done' ? copy.judgeDone : verdict === 'partial' ? copy.judgePartial : copy.judgeMissing
  }
  const noteOf = (item) => (item.judged === undefined ? '' : copy.judgeNote(judgeLabel(item), item.judged.reason))
  // A prohibition that fired reads as a violation count, not as a ratio
  // reached: "anchors 6/6, 100%" next to a violation says the opposite.
  const ratioOf = (item) => (item.polarity === POLARITY_FORBID
    ? copy.forbidRatio(item.hits.length, item.anchors, percent(item.coverage))
    : copy.ratio(item.hits.length, item.anchors, percent(item.coverage)))
  // Only measured items are counted and listed: an item with no anchor can be
  // neither confirmed nor refused, so naming it as unfinished would demand work
  // no answer can prove.
  const measured = assessment.items.filter((item) => item.measurable !== false)
  const requirements = measured.filter((item) => item.polarity !== POLARITY_FORBID)
  const prohibitions = measured.filter((item) => item.polarity === POLARITY_FORBID)
  const numbers = {
    total: assessment.total,
    forbids: assessment.forbids,
    // A brief made only of prohibitions asks for no work, so the lead cannot
    // report "0 requirements completed" as if one had been attempted.
    requires: requirements.length,
    reached: requirements.filter((item) => item.reached).length,
    clean: prohibitions.filter((item) => !item.violated).length,
    violated: prohibitions.filter((item) => item.violated === true).length,
  }
  const head = ['<system-reminder>', copy.heading, '', copy.lead(numbers, assessment.round), '']
  // A brief longer than subgoalMaxCount loses its tail to the count limit; the
  // correction must say so, or the lead reads as if every requirement was checked.
  // The dropped tail is a property of the brief, not of what stayed measurable:
  // counting from numbers.total would fold the unmeasurable kept blocks into the
  // dropped ones and understate how many pieces the brief split into.
  if (omitted > 0) head.push(copy.omitted(assessment.items.length, assessment.items.length + omitted, omitted, config.subgoalMaxCount), '')
  if (assessment.unmeasurable > 0) {
    // A count alone leaves the model guessing which line it cannot satisfy.
    // The names are clipped and capped so one long brief cannot flood the note.
    const names = assessment.items
      .filter((item) => item.measurable === false)
      .map((item) => clip(item.text, UNMEASURED_SHOWN_CHARS))
      .slice(0, UNMEASURED_SHOWN)
      .join('；')
    head.push(copy.unmeasured(assessment.unmeasurable, names), '')
  }
  if (assessment.judgeSkipped > 0) head.push(copy.judgeSkipped(assessment.judgeSkipped, config.subgoalJudgeMax), '')
  if (assessment.judgeFailed > 0) head.push(copy.judgeFailed(assessment.judgeFailed), '')
  if (assessment.judgeOff > 0) head.push(copy.judgeOff(assessment.judgeOff), '')
  // The round count and the goal count differ once a run is under way: the
  // second one is what says whether the task book is actually finishing.
  const requirementsTotal = requirements.length
  if (assessment.done !== undefined && assessment.done !== numbers.reached) {
    head.push(copy.cumulative(assessment.done, requirementsTotal), '')
  }
  // The gate counts unfinished items against correctAfter, so the same numbers
  // can sit above it one round and below it the next; the rule is what makes
  // "why this round" readable instead of leaving the count to be guessed.
  const undone = assessment.total - assessment.reached
  if (undone >= config.correctAfter) head.push(copy.trigger(undone, config.correctAfter), '')
  // The model cannot see whether its last attempt changed anything, so the
  // measured change is stated here. The escalation line below says it more
  // strongly once corrections keep failing, and repeating both is noise.
  if (last !== null && misses < config.correctEscalateAfter) {
    head.push((last.requires ?? 0) > 0
      ? copy.lastOutcome(last.reached, last.total, last.delta)
      : copy.lastOutcomeKeep(last.kept ?? 0, last.bans ?? 0), '')
    // The round total can move without the asked-for item moving; saying which
    // one it was is what makes the measurement about this instruction.
    if (last.named !== null) {
      const namedText = clip(last.named.text, 80)
      head.push(last.named.forbid === true
        ? copy.lastNamedKeep(namedText, last.named.reached === true)
        : copy.lastNamed(namedText, last.named.reached === true), '')
    }
  }
  // Repeating the same order after it changed nothing is noise. Once that has
  // happened often enough, the ask narrows to the first unfinished sub-goal so
  // the next round has one thing to do instead of a list to skim.
  if (misses >= config.correctEscalateAfter && assessment.frontier !== null) {
    // A broken prohibition is not a task to finish, so the narrowed ask says
    // "stop violating it" rather than "finish it".
    const keep = assessment.frontier.polarity === POLARITY_FORBID
    head.push((keep ? copy.escalationKeep : copy.escalation)(misses, clip(assessment.frontier.text, 80)), '')
  }
  // An item's own line remembers which sub-goal it printed, while the anchors
  // under it do not: an item with its line kept is listed even when those
  // anchors did not fit. The length limit drops lines, but what a reader asks
  // is how many sub-goals went unlisted, so the marker counts owners rather
  // than the number of lines that did not fit.
  const body = []
  const pushLine = (line, owner = null, title = false) => body.push({ line, owner, title })
  const reached = measured.filter((item) => item.reached)
  // Compliance is not work done: "Reached: do not use the chase camera" reports
  // an avoided act as an accomplished one, so a kept prohibition is listed
  // under its own heading beside the requirements the round actually finished.
  const finished = reached.filter((item) => item.polarity !== POLARITY_FORBID)
  const keptBans = reached.filter((item) => item.polarity === POLARITY_FORBID)
  if (finished.length > 0) {
    pushLine(copy.reachedLabel)
    for (const item of finished) {
      pushLine(`${copy.item(item.index, clip(item.text, 80))}${ratioOf(item)}${noteOf(item)}`, item.index, true)
    }
    pushLine('')
  }
  if (keptBans.length > 0) {
    pushLine(copy.keptLabel)
    for (const item of keptBans) {
      pushLine(`${copy.item(item.index, clip(item.text, 80))}${ratioOf(item)}${noteOf(item)}`, item.index, true)
    }
    pushLine('')
  }
  // A broken prohibition is not an unfinished requirement, so the two groups get
  // their own headings: filing "used the chase camera" under "not done yet" reads
  // as advice to do more of it next round.
  const unreached = measured.filter((entry) => !entry.reached)
  const broken = unreached.filter((item) => item.polarity === POLARITY_FORBID && item.hits.length > 0)
  // An item finished in an earlier round is not a miss in this one: filing it
  // under "not reached" asks for work the session has already done.
  const repeated = unreached.filter((item) => item.done === true && item.polarity !== POLARITY_FORBID)
  const unfinished = unreached.filter(
    (item) => item.done !== true && (item.polarity !== POLARITY_FORBID || item.hits.length === 0),
  )
  if (broken.length > 0) {
    pushLine(copy.brokenLabel)
    for (const item of broken) {
      pushLine(`${copy.item(item.index, clip(item.text, 80))}${ratioOf(item)}${noteOf(item)}`, item.index, true)
      pushLine(`   ${copy.violated(item.hits.slice(0, 8).join('、'))}`, item.index)
    }
    pushLine('')
  }
  // The ratio belongs to this round, and this round did not repeat the item, so
  // printing "0/8, 0%" under a heading that says it is already done would read
  // as a failure. The heading alone carries the fact.
  if (repeated.length > 0) {
    pushLine(copy.repeatedLabel)
    for (const item of repeated) {
      pushLine(copy.item(item.index, clip(item.text, 80)), item.index, true)
    }
    pushLine('')
  }
  if (unfinished.length > 0) {
    pushLine(copy.missedLabel)
    for (const item of unfinished) {
      pushLine(`${copy.item(item.index, clip(item.text, 80))}${ratioOf(item)}${noteOf(item)}`, item.index, true)
      if (item.missed.length > 0) {
        pushLine(`   ${copy.missing}${item.missed.slice(0, 8).join('、')}`, item.index)
      }
    }
  }
  // The derivation is the part a reader is asked to trust, so the item list is
  // what gives way to the length limit: listing every sub-goal and then hiding
  // how it decided would leave an order with no audit trail.
  const tail = []
  const frontier = assessment.frontier
  const frontierStreak = frontier === null ? 0 : Math.max(0, Math.round(frontier.missStreak ?? 0))
  // The basis states the rule; the line has to carry the count it used. Without
  // it a short answer cannot tell a longest miss from a first-in-order pick, and
  // the two read the same.
  const longestMiss = frontierStreak > 0 && assessment.items.every((item) => item === frontier
    || item.reached === true
    || item.measurable === false
    || Math.max(0, Math.round(item.missStreak ?? 0)) < frontierStreak)
  if (frontier !== null) {
    const keep = frontier.polarity === POLARITY_FORBID
    tail.push((keep ? copy.nextKeep : copy.next)(clip(frontier.text, 100)))
    if (frontierStreak > 0) {
      tail.push(keep
        ? copy.nextKeepWhy(frontierStreak)
        : longestMiss ? copy.nextWhy(frontierStreak) : copy.nextWhyTied(frontierStreak))
    }
    tail.push('')
  }
  tail.push(copy.basisLabel, copy.basis(percentOf(config.subgoalMinCoverage), config.windowSteps, answers, config.anchorMinLength), '')
  if (shortAnswers > 0) tail.push(copy.shortAnswers(shortAnswers, config.minAnswerChars), '')
  if (assessment.forbids > 0) tail.push(copy.polarityBasis, '')
  if (assessment.items.some((item) => item.judged !== undefined)) {
    tail.push(copy.judgeBasis(percentOf(config.subgoalJudgeBand)), '')
  }
  tail.push(copy.rule, '', copy.footer, '</system-reminder>')
  const tailText = tail.join('\n')
  // The dropped-item marker is appended after the budget is spent, so its room is
  // reserved up front: otherwise a full body plus the marker overshoots the limit
  // the config promises. The marker counts sub-goals, because the rest of the
  // message counts sub-goals too.
  // Two markers can print at once, so the reservation covers both.
  const markerRoom = copy.moreItems(9999, config.maxCorrectionChars).length
    + copy.moreAnchors(9999, config.maxCorrectionChars).length + 1
  const budget = config.maxCorrectionChars - tailText.length - 2 - markerRoom
  let stop = body.length
  let used = head.join('\n').length + 1
  for (let index = 0; index < body.length; index += 1) {
    if (used + body[index].line.length + 1 > budget) {
      stop = index
      break
    }
    used += body[index].line.length + 1
  }
  const kept = body.slice(0, stop).map((entry) => entry.line)
  const dropped = body.slice(stop)
  if (dropped.length > 0) {
    // Two different losses: a sub-goal whose own line never printed, and a
    // sub-goal that printed but lost the anchors under it. Naming them apart
    // keeps the marker equal to what the list shows.
    const lostTitle = new Set(dropped.filter((entry) => entry.title).map((entry) => entry.owner))
    const lostAnchor = new Set(dropped
      .filter((entry) => entry.title === false && entry.owner !== null && lostTitle.has(entry.owner) === false)
      .map((entry) => entry.owner))
    if (lostTitle.size > 0) kept.push(copy.moreItems(lostTitle.size, config.maxCorrectionChars))
    if (lostAnchor.size > 0) kept.push(copy.moreAnchors(lostAnchor.size, config.maxCorrectionChars))
    if (lostTitle.size === 0 && lostAnchor.size === 0) {
      kept.push(copy.moreLines(dropped.length, config.maxCorrectionChars))
    }
  }
  const text = [...head, ...kept, tailText].join('\n')
  // A cap this small can cut the derivation itself, after every item line was
  // already dropped: a bare ellipsis would leave the model reading half a
  // sentence with no way to know the message was shortened.
  const cutNote = copy.cutNote(config.maxCorrectionChars)
  if (text.length <= config.maxCorrectionChars) return text
  const room = config.maxCorrectionChars - cutNote.length - 2
  return room <= 0 ? cutNote.trim() : `${text.slice(0, room)}…\n${cutNote}`

}

/**
 * Build the injectable correction message.
 * @param {string} text Correction body.
 * @returns {import('@deepseek-ai/dsh-llm').UserMessage} A frozen message.
 */
function correctionMessage(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND },
  })
}

/** Cut a section so the judge prompt cannot grow without bound. */
/**
 * Render a 0..1 ratio as percent text, keeping a tenth when the ratio is not a
 * whole percent. Rounding up to a whole percent can print a ratio that reads as
 * having met the threshold that item actually missed, so the printed number never
 * exceeds the measured one.
 * @param {number} value Ratio between 0 and 1.
 * @returns {string} Percent text without the sign, e.g. `37.5`.
 */
function percentOf(value) {
  const tenths = Math.floor(value * 1000) / 10
  return Number.isInteger(tenths) ? `${tenths}` : tenths.toFixed(1)
}

function clip(text, limit) {
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed
}

/**
 * Render the judge instruction with the three prompt sections substituted.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {ReturnType<typeof plan>} result Scored plan.
 * @returns {string} The complete user-role instruction.
 */
function judgePrompt(config, result) {
  const template = config.judge.prompt.length > 0 ? config.judge.prompt : JUDGE_PROMPT
  const limit = config.judge.maxSectionChars
  return template
    .replaceAll('{{goal}}', clip(result.goal, limit))
    .replaceAll('{{context}}', clip(result.judgeWindow, limit))
    .replaceAll('{{candidate}}', clip(result.candidate, limit))
}

/**
 * Resolve which provider/model answers the judge call. An empty configured pair
 * reuses the route the agent itself would use for the next step: the model the
 * agent selected, or the options it was created with. Callers on the turn-end
 * pass may have no live agent: then only a complete configured pair names a
 * route, because there is no session to borrow one from.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {import('@deepseek-ai/dsh-agent').Agent | null | undefined} agent The stepping agent, or null without one.
 * @returns {{ provider: string, model: string } | undefined} Route, or undefined when none is complete.
 */
function judgeRoute(config, agent) {
  if (config.judge.provider.length > 0 && config.judge.model.length > 0) {
    return { provider: config.judge.provider, model: config.judge.model }
  }
  const selected = agent?.model?.current?.()
  if (selected !== undefined && selected !== null && typeof selected.provider === 'string' && typeof selected.model === 'string') {
    return { provider: selected.provider, model: selected.model }
  }
  const { provider, model } = agent?.options ?? {}
  if (typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0) {
    return { provider, model }
  }
  return undefined
}

/**
 * Classify a completed judge response after stripping punctuation, quotes and
 * markdown, so `Aligned.` or `**drifted**` still read as a verdict.
 * @param {string} text Model output.
 * @returns {{ verdict: 'aligned' | 'drifted', valid: boolean }} Verdict; unrecognized or contradictory output is reported invalid and counts as drifted.
 */
function verdictOf(text) {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? []
  const drifted = words.includes('drifted')
  const aligned = words.includes('aligned')
  if (drifted === aligned) return { verdict: 'drifted', valid: false }
  return { verdict: drifted ? 'drifted' : 'aligned', valid: true }
}

/**
 * Ask a small model whether the latest drifting answer really left the task.
 *
 * Only the escalation level pays for this call. Every failure path (no route,
 * thrown call, error finish, timeout, unusable text) returns `drifted`, which
 * keeps the word-score behaviour instead of silently dropping the reminder.
 * @param {import('@deepseek-ai/cordis').Context} ctx Plugin context.
 * @param {ReturnType<typeof readConfig>} config Plugin config.
 * @param {import('@deepseek-ai/dsh-agent').Agent | null | undefined} agent The stepping agent, or null when this pass has none.
 * @param {ReturnType<typeof plan>} result Scored plan.
 * @param {string | null} sessionId Session id for the stream request, when no agent is live.
 * @param {AbortSignal} signal The step's cancellation signal.
 * @returns {Promise<{ verdict: 'aligned' | 'drifted', reason: string, route?: string, text?: string }>} Verdict and why.
 */
async function judgeDrift(ctx, config, agent, result, sessionId, signal) {
  const route = judgeRoute(config, agent)
  if (route === undefined) return { verdict: 'drifted', reason: 'no-route', judgeResult: 'skipped' }
  const label = `${route.provider}/${route.model}`
  // `ctx.get` rather than `ctx.llm`: the service stays optional, so a profile
  // without a model route keeps the word-score behaviour instead of failing.
  const llm = ctx.get('llm')
  if (llm === undefined) return { verdict: 'drifted', reason: 'no-llm', judgeResult: 'skipped', route: label }
  const timeout = AbortSignal.timeout(config.judge.timeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const assembler = new BlockAssembler()
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: judgePrompt(config, result) }] }],
      maxTokens: config.judge.maxTokens,
      temperature: 0,
      signal: combined,
      sessionId: agent?.session?.id ?? sessionId ?? undefined,
    })
    for await (const chunk of stream) assembler.push(chunk)
  } catch (error) {
    const timedOut = timeout.aborted || (error instanceof Error && error.name === 'AbortError' && signal?.aborted !== true)
    const reason = `call-failed: ${error instanceof Error ? error.message : String(error)}`
    return { verdict: 'drifted', reason, judgeResult: timedOut ? 'timeout' : 'error', route: label }
  }
  const finish = assembler.finish
  if (finish !== undefined && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const judgeResult = finish.kind === 'aborted' && timeout.aborted ? 'timeout' : 'error'
    return { verdict: 'drifted', reason: `finish-${finish.kind}`, judgeResult, route: label }
  }
  const text = assembler.blocks()
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim()
  if (text.length === 0) return { verdict: 'drifted', reason: 'empty-output', judgeResult: 'invalid', route: label }
  const classified = verdictOf(text)
  if (!classified.valid) return { verdict: 'drifted', reason: 'invalid-output', judgeResult: 'invalid', route: label, text }
  return { verdict: classified.verdict, reason: 'judged', judgeResult: classified.verdict, route: label, text }
}

/**
 * The message that opens the round being scored: the last human or goal message.
 * The sub-goals and the process line both key on it, so a `/goal` round and a
 * human round produce the same boundary.
 * @param {import('@deepseek-ai/dsh-session').Session} session The session to read.
 * @returns {string} A stable marker for the open round.
 */
function roundMarkOf(session) {
  const trail = session.deriveMessages()
  for (let index = trail.length - 1; index >= 0; index -= 1) {
    const message = trail[index]
    if (isHuman(message) || message.source?.kind === 'goal') return message.id ?? `at${index}`
  }
  return 'start'
}

/**
 * The round's ordinal in this session: 1 from the first human or goal message,
 * one more each time that message changes. A long run is counted in rounds, so
 * the process lines and the correction name them instead of timestamps alone.
 * @param {object} sessionRecord Per-session record.
 * @param {import('@deepseek-ai/dsh-session').Session} session The scored session.
 * @returns {number} 1-based round number.
 */
function roundNumberOf(sessionRecord, session) {
  const mark = roundMarkOf(session)
  if (sessionRecord.roundMark !== mark) {
    sessionRecord.roundMark = mark
    sessionRecord.round = (typeof sessionRecord.round === 'number' ? sessionRecord.round : 0) + 1
  }
  return typeof sessionRecord.round === 'number' ? sessionRecord.round : 1
}

/**
 * Identity of one scored state: the round plus the counts it reached. A repeat
 * of the same state is not news, and logging it again per model call would push
 * the corrections out of the ring buffer the panel reads.
 * @param {number | undefined} turn The runtime turn, when it reports one.
 * @param {import('@deepseek-ai/dsh-session').Session} session The scored session.
 * @param {object | null} assessment The sub-goal assessment, or `null`.
 * @returns {string} The key the process log deduplicates on.
 */
function stateKeyOf(turn, session, assessment) {
  const round = `${Number.isInteger(turn) ? turn : 'na'}|${roundMarkOf(session)}`
  return `${round}|${assessment === null ? 'na' : `${assessment.reached}/${assessment.total}`}`
}

/**
 * Tracks which requirements the session has already finished within the goal.
 *
 * Round scoring answers "what does this round do". A `/goal` run needs the other
 * half: work finished three rounds ago is not missing now, and asking for it
 * again is what makes a long run look like it never gets anywhere.
 *
 * @param {object} sessionRecord The per-session record.
 * @param {object | null} assessment The sub-goal assessment, or `null`.
 * @param {string} round Round identity, as {@link roundMarkOf} returns it.
 */
function noteProgress(sessionRecord, assessment, round) {
  if (assessment === null) return
  const done = sessionRecord.itemDone instanceof Map ? sessionRecord.itemDone : new Map()
  // The key carries the position, and a fold or a replaced brief can move the
  // same requirement to another position. The text is what the requirement is,
  // so a finished item is recognised by its text when its index moved — without
  // this a rolled-over round read "0 of 10" while the ledger held two of them.
  const doneTexts = new Set()
  for (const key of done.keys()) {
    const text = String(key).slice(String(key).indexOf('|') + 1)
    if (text.length > 0) doneTexts.add(text)
  }
  for (const item of assessment.items) {
    const key = `${item.index}|${item.text}`
    if (item.reached === true && item.polarity !== POLARITY_FORBID && item.measurable !== false) done.set(key, round)
    const finished = done.has(key) || doneTexts.has(String(item.text))
    item.done = item.polarity !== POLARITY_FORBID && item.measurable !== false && finished
  }
  sessionRecord.itemDone = done
  assessment.done = assessment.items.filter((item) => item.done === true).length
}

/**
 * Counts, per sub-goal, how many consecutive scored rounds left it unfinished.
 *
 * The correction and the panel both need to tell a requirement the session has
 * never touched from one it keeps missing. The count advances once per round:
 * a later step inside the same round reads the same answers again, so it is the
 * same evidence and must not advance the count.
 *
 * @param {object} sessionRecord The per-session record.
 * @param {object | null} assessment The sub-goal assessment, or `null`.
 * @param {string} round Round identity, as {@link roundMarkOf} returns it.
 */
/**
 * Name the item the next round should work on first: the one missed longest, and
 * of those a requirement before a prohibition. Shared with the pass that applies
 * borderline verdicts, because a verdict can turn the named item into a finished
 * one and the name then has to move.
 * @param {object} assessment The round assessment whose `frontier` is set.
 */
function pickFrontier(assessment) {
  const open = assessment.items.filter((item) => !item.reached && item.done !== true && item.measurable !== false)
  const stuck = open.filter((item) => item.polarity !== POLARITY_FORBID)
  assessment.frontier = (stuck.length > 0 ? stuck : open)
    .sort((left, right) => (right.missStreak ?? 0) - (left.missStreak ?? 0) || left.index - right.index)[0] ?? null
}

function noteMisses(sessionRecord, assessment, round, spoke = true) {
  if (assessment === null) return
  const misses = sessionRecord.itemMisses instanceof Map ? sessionRecord.itemMisses : new Map()
  // A prohibition is not outstanding work, so it keeps no miss streak; it does
  // keep a strike count, because breaking the same rule round after round is the
  // one thing a reader must be able to see without opening a correction.
  const strikes = sessionRecord.itemStrikes instanceof Map ? sessionRecord.itemStrikes : new Map()
  const freshRound = sessionRecord.missRound !== round
  // A round that wrote nothing has nothing to be judged against: charging every
  // open item a miss here would call a silent round a failure, and settling a
  // correction against it would report that the nudge did nothing when no answer
  // was ever written. The map is left untouched, so a later step in the same
  // round that does write still counts as this round's first reading.
  if (spoke !== true) {
    for (const item of assessment.items) {
      item.missStreak = item.polarity === POLARITY_FORBID
        ? strikes.get(`forbid|${item.text}`) ?? 0
        : item.measurable === false ? 0 : misses.get(item.text) ?? 0
    }
    pickFrontier(assessment)
    return
  }
  for (const item of assessment.items) {
    if (item.polarity === POLARITY_FORBID) {
      if (item.measurable === false) {
        item.missStreak = 0
        continue
      }
      const key = `forbid|${item.text}`
      if (freshRound) strikes.set(key, item.violated === true ? (strikes.get(key) ?? 0) + 1 : 0)
      item.missStreak = strikes.get(key) ?? 0
      continue
    }
    if (item.measurable === false) {
      misses.delete(item.text)
      item.missStreak = 0
      continue
    }
    // An item already finished in this goal is not missed now: the session did it
    // and does not have to say so again, so its streak stays at zero.
    if (freshRound) misses.set(item.text, item.reached || item.done === true ? 0 : (misses.get(item.text) ?? 0) + 1)
    item.missStreak = misses.get(item.text) ?? 0
  }
  if (freshRound) sessionRecord.missRound = round
  sessionRecord.itemMisses = misses
  sessionRecord.itemStrikes = strikes
  // The item to name first is the one the session has missed longest, not simply
  // the earliest in the brief: a stuck requirement is the one worth repeating.
  // A broken prohibition is named only when no requirement is open: it carries no
  // streak, but a brief of nothing else would otherwise have nothing to name.
  pickFrontier(assessment)
}

/**
 * The settled outcome of the most recent correction, or null when no round has
 * followed it yet: a correction created before its predecessor was measured has
 * nothing to report.
 *
 * @param {object} sessionRecord The per-session record.
 * @returns {{reached: number, total: number, delta: number}|null} The outcome or null.
 */
function lastOutcomeOf(sessionRecord) {
  const history = sessionRecord.corrections
  if (!Array.isArray(history) || history.length === 0) return null
  const outcome = history[history.length - 1]?.outcome
  if (outcome == null) return null
  return {
    reached: outcome.reached,
    total: outcome.total,
    delta: outcome.delta,
    kept: outcome.kept ?? 0,
    bans: outcome.bans ?? 0,
    requires: outcome.requires ?? 0,
    kind: outcome.kind ?? null,
    named: outcome.named ?? null,
  }
}


/**
 * Measure a correction against the round that followed it, so the panel can show
 * whether the nudge worked and the next correction can say what changed.
 *
 * @param {object} sessionRecord The per-session record.
 * @param {object} session The agent session whose messages delimit the round.
 * @param {object|null} assessment The assessment of the round that just finished.
 * @param {object} stats The session tally.
 */
function settleCorrection(sessionRecord, session, assessment, stats) {
  const open = sessionRecord.openCorrection
  if (!open || assessment === null) return
  if (open.round === roundMarkOf(session)) return
  // The delta compares two rounds of the same brief, so both sides use the same
  // polarity count; mixing in kept prohibitions would report a gain that the
  // brief never asked for.
  const now = progressCounts(assessment)
  // A brief of prohibitions has no requirement count: `progressCounts` reports
  // 0/0 for it, so the kept count is what the settlement line can report.
  open.outcome = {
    reached: now.reached,
    total: now.total,
    delta: now.reached - open.reached,
    kept: assessment.forbidCleared,
    bans: assessment.forbidTotal,
    // A brief made only of prohibitions has no requirement count: the ratio
    // below falls back to the kept fraction, so the wording needs this number
    // to know it must speak of keeping rather than of reaching.
    requires: assessment.requireTotal,
    // Which polarity the pair of counts belongs to, so the panel tags the
    // outcome the way it tags the correction that produced it.
    kind: progressKind(assessment),
    at: new Date().toISOString(),
  }
  // The text asked for one specific item, so the honest measure is whether that
  // item was reached, not just whether the round total moved.
  if (open.named != null) {
    const target = assessment.items.find((item) => item.text === open.named)
    // Which way that item reads is part of the measurement: a prohibition is kept,
    // not reached, and the sentence built from this has to say so.
    open.outcome.named = { text: open.named, reached: target?.reached === true, forbid: target?.polarity === POLARITY_FORBID }
  }
  stats.correctionAnswered += 1
  // What the next correction says depends on whether this one worked: a run of
  // corrections that change nothing has to stop repeating itself.
  if (open.outcome.delta > 0) {
    stats.correctionRecovered += 1
    sessionRecord.correctionMisses = 0
  } else {
    sessionRecord.correctionMisses = (sessionRecord.correctionMisses ?? 0) + 1
  }
  sessionRecord.openCorrection = null
}

/**
 * Decompose the scored goal once per goal identity, then score this round's
 * answers against its items. Shared by the pre-step pass and the turn-end pass
 * so both read the same items and the same answers.
 * @param {object} sessionRecord The per-session record.
 * @param {object} result The `plan` result.
 * @param {object} config The resolved configuration.
 * @returns {object | null} The assessment, or `null` when sub-goals are off or no goal is scored.
 */
function assessRound(sessionRecord, result, config) {
  if (!config.subgoals || result.goal.trim().length === 0) return null
  if (sessionRecord.subgoalGoal !== result.goal || !Array.isArray(sessionRecord.subgoalItems)) {
    const report = decomposeGoalReport(result.goal, config)
    sessionRecord.subgoalGoal = result.goal
    sessionRecord.subgoalItems = report.items
    sessionRecord.subgoalOmitted = report.omitted
  }
  return assessSubgoals(sessionRecord.subgoalItems, result.answerText, config.subgoalMinCoverage)
}

/**
 * Drops the records that describe the goal the session just left.
 *
 * The queued body, the correction still waiting for its outcome, the escalation
 * count and the last logged state key all name requirements of that goal. A new
 * task book starts with none of them, so its first correction lays out the whole
 * list instead of inheriting the previous book's failures.
 *
 * @param {object} sessionRecord - Mutable per-session record.
 */
function dropGoalState(sessionRecord) {
  // A different brief starts with nothing finished, and no requirement of the
  // old one is missed by the new book crossing it off.
  sessionRecord.itemDone = new Map()
  sessionRecord.itemMisses = new Map()
  sessionRecord.itemStrikes = new Map()
  sessionRecord.missRound = undefined
  // The violation tally counts a broken prohibition once per round; a new brief
  // has to start from an empty set, or a violation of the new book inside the
  // same round reads as a repeat of the old one's and is never counted.
  sessionRecord.violationRound = undefined
  sessionRecord.violatedSeen = new Set()
  // The fold note names the old brief's streak; the new one starts at zero.
  sessionRecord.foldLoss = null
  // The report describes the brief that was just dropped. Keeping it would leave
  // the panel showing a scored list next to an empty goal box, measured against
  // text the guard no longer reads.
  sessionRecord.subgoalReport = undefined
  sessionRecord.pendingCorrection = undefined
  sessionRecord.openCorrection = null
  sessionRecord.correctionMisses = 0
  sessionRecord.loggedLine = undefined
}

/**
 * Store a round's sub-goal outcome on the record and count its violations.
 * @param {object} sessionRecord The per-session record.
 * @param {object} result The `plan` result.
 * @param {object} assessment The assessment from {@link assessRound}.
 * @param {object} stats The session tallies.
 */
function storeSubgoalReport(sessionRecord, result, assessment, stats) {
  // Each row's coverage is a level, and the panel can only print a level. Which
  // way an item moved since the last scored round is what says whether the last
  // correction worked, so the round before it is read here and attached to the
  // new rows. Within one round the function runs more than once (commit, turn
  // end, borderline verdicts); those calls keep the baseline the first one
  // found instead of comparing the round against itself.
  const before = sessionRecord.subgoalReport ?? null
  const sameRound = before !== null && before.answers === result.answerCount
  const previous = new Map()
  if (before !== null && Array.isArray(before.items)) {
    for (const item of before.items) {
      if (typeof item?.text !== 'string') continue
      if (sameRound) {
        // The earlier call already answered this question for these rows.
        if (typeof item.previousCoverage === 'number' || item.previousCoverage === null) {
          previous.set(item.text, item.previousCoverage)
        }
        continue
      }
      previous.set(item.text, typeof item.coverage === 'number' ? item.coverage : null)
    }
  }
  sessionRecord.subgoalReport = {
    goal: result.goal,
    reached: assessment.reached,
    total: assessment.total,
    forbids: assessment.forbids,
    // A prohibition that was not broken is not work done, so it is counted apart:
    // a brief of nothing but prohibitions must not read as a finished list.
    requires: assessment.items.filter((item) => item.polarity !== POLARITY_FORBID && item.measurable !== false).length,
    cleared: assessment.items.filter((item) => item.polarity === POLARITY_FORBID && item.violated !== true && item.measurable !== false).length,
    // Requirements reached on their own: the panel must not divide prohibitions
    // kept by the requirement total, or a kept prohibition reads as work done.
    requireReached: assessment.requireReached,
    // Sub-goals with no anchor: excluded from every count above, reported here so
    // the panel can say the list is shorter than the brief.
    unmeasurable: assessment.unmeasurable,
    // Borderline items the single grouped call did not cover: they keep the word
    // score, which the panel must show as "not reviewed" rather than as reviewed.
    judgeSkipped: assessment.judgeSkipped ?? 0,
    // Borderline items the check covered but never answered: the words still
    // decide, and the panel must not read that as the cap's doing.
    judgeFailed: assessment.judgeFailed ?? 0,
    // Borderline items the check was never asked about, because it is switched
    // off or has no route: a third reason, kept apart from the cap and from a
    // failed call.
    judgeOff: assessment.judgeOff ?? 0,
    answers: result.answerCount,
    // A number with no direction is a snapshot, not progress: each row carries
    // the coverage the previous round recorded for the same requirement, or
    // null when that requirement was not in the earlier reading.
    items: assessment.items.map((item) => ({
      ...item,
      previousCoverage: typeof item?.text === 'string' && previous.has(item.text) ? previous.get(item.text) : null,
    })),
    omitted: sessionRecord.subgoalOmitted ?? 0,
    // The item a correction would name: the one missed longest, or the earliest
    // unreached one when every unreached item is equally new.
    frontier: assessment.frontier === null ? null : assessment.frontier.text,
    done: assessment.done ?? null,
    // The round this state belongs to, so a reader can place it in the run
    // instead of comparing timestamps.
    round: assessment.round ?? null,
  }
  // One round reaches this function more than once: at commit, again at turn
  // end, and again when borderline verdicts land. Counting the violated items
  // on every call made one broken prohibition read as three, so the tally
  // advances only for items this round has not already been charged for.
  const roundKey = assessment.round ?? null
  if (sessionRecord.violationRound !== roundKey) {
    sessionRecord.violationRound = roundKey
    sessionRecord.violatedSeen = new Set()
  }
  const seen = sessionRecord.violatedSeen instanceof Set ? sessionRecord.violatedSeen : new Set()
  let fresh = 0
  for (const item of assessment.items) {
    if (item.violated !== true) continue
    const key = `${item.index}|${item.text}`
    if (seen.has(key)) continue
    seen.add(key)
    fresh += 1
  }
  sessionRecord.violatedSeen = seen
  stats.forbidViolations = (stats.forbidViolations ?? 0) + fresh
}

/**
 * Per-session tally of what the guard decided. A hot copy lives in memory and
 * the same record is written to the `drift_guard` storage domain, so a reload
 * resumes the counts instead of starting from zero.
 */
function createStats() {
  return { totalCheck: 0, judgeTriggered: 0, judgeCalled: 0, judgePassed: 0, judgeFallback: 0, remindSent: 0, correctSent: 0, correctionAnswered: 0, correctionRecovered: 0, subgoalJudgeTriggered: 0, subgoalJudgeCalled: 0, subgoalJudgeFallback: 0, subgoalJudgeFlipped: 0, forbidViolations: 0, foldLost: 0, gateDenied: 0, last: null }
}

/**
 * Render a tally as one readable line.
 * @param {ReturnType<typeof createStats>} stats The session tally.
 * @returns {string} Single-line summary.
 */
function formatStats(stats) {
  const last = stats.last === null
    ? 'lastCheck=none'
    // The skipped count travels with the score: `streak 0/3` reads as "no
    // drift" whether the round was clean or nothing in it was long enough to
    // score, and the panel already says which. A zero is left out so a clean
    // line stays short, and its absence means the round skipped nothing.
    : `lastCheck=streak ${stats.last.streak}/${stats.last.escalateAfter} score=${percentOf(stats.last.score)}% at=${stats.last.assessedAt} held=${stats.last.anchorHeld === true}${Number(stats.last.shortAnswers) > 0 ? ` short=${stats.last.shortAnswers}` : ''}`
  return [
    `totalCheck=${stats.totalCheck}`,
    `foldLost=${stats.foldLost}`,
    `judgeTriggered=${stats.judgeTriggered}`,
    `judgeCalled=${stats.judgeCalled}`,
    `judgePassed=${stats.judgePassed}`,
    `judgeFallback=${stats.judgeFallback}`,
    `remindSent=${stats.remindSent}`,
    `correctSent=${stats.correctSent}`,
    `correctionAnswered=${stats.correctionAnswered}`,
    `correctionRecovered=${stats.correctionRecovered}`,
    `subgoalJudgeTriggered=${stats.subgoalJudgeTriggered}`,
    `subgoalJudgeCalled=${stats.subgoalJudgeCalled}`,
    `subgoalJudgeFallback=${stats.subgoalJudgeFallback}`,
    `subgoalJudgeFlipped=${stats.subgoalJudgeFlipped}`,
    `forbidViolations=${stats.forbidViolations}`,
    last,
  ].join(' ')
}

/** How many decision records one session keeps for the process view. */
const DECISION_LIMIT = 40

/**
 * Append one decision record, dropping the oldest beyond {@link DECISION_LIMIT}.
 *
 * The record exists for the companion panel only; the structured logger line
 * stays the durable account of an escalation.
 * @param {{ entries: object[] }} log The session's ring buffer.
 * @param {object} entry Decision facts plus `at`.
 */
function pushDecision(log, entry) {
  log.entries.push(entry)
  // The ring drops the oldest rows; the count keeps how many were written, so
  // the panel can say its list is a window rather than the whole run.
  log.count = (log.count ?? 0) + 1
  if (log.entries.length > DECISION_LIMIT) log.entries.splice(0, log.entries.length - DECISION_LIMIT)
}

/**
 * The value schema the storage domain reads every stored record through.
 *
 * Two layers guard a stored record, and they fail differently. A file whose
 * envelope this version does not accept never reaches this schema: the json
 * backend reads it as absent and leaves it on disk. A file with a good envelope
 * but a record this schema rejects is renamed aside by the backend
 * (`backup-and-skip`) and the domain still opens, so one unreadable session
 * cannot cost the whole feature. Rejecting here also keeps the file, rather than
 * silently overwriting state a newer version wrote.
 * @param {unknown} raw One stored record as the backend read it.
 * @returns {object} The record, unchanged.
 */
const persistRecordSchema = {
  parse: (raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError(`${name}: stored session record is not an object`)
    }
    if (raw.version !== PERSIST_VERSION) {
      throw new RangeError(`${name}: stored session record has version ${String(raw.version)}, not ${PERSIST_VERSION}`)
    }
    if (raw.fields === null || typeof raw.fields !== 'object' || Array.isArray(raw.fields)) {
      throw new TypeError(`${name}: stored session record has no fields object`)
    }
    return raw
  },
}

/**
 * Register the drift checks.
 * @param {import('@deepseek-ai/cordis').Context} ctx Plugin context.
 * @param {unknown} rawConfig Config from the profile patch.
 */
export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)
  if (!config.enabled) return

  // Session state is keyed by session id, never by the Session object. An idle
  // session's Agent is disposed, and the next turn or command resumes a new
  // Session object over the same id, so object identity would report a live
  // session's tallies as zero and drop a goal set from the panel.
  const SESSION_LIMIT = 256
  /** Corrections kept per session, so the panel can show the process, not only the last step. */
  const CORRECTION_HISTORY = 8
  /**
   * Reminders kept per session. A reminder is injected text the model reads; the
   * panel shows corrections verbatim, so it has to show these too or the reader
   * sees one half of what the guard said.
   */
  const REMINDER_HISTORY = 8
  const sessionRecords = new Map()

  // The map above is the hot copy; the storage domain is the durable one. A
  // reload or a restart clears the map, and every session id it held would come
  // back with no goal, no tallies and no history — which reads exactly like a
  // session the guard never saw. Without a storage service the guard still
  // works: the map alone is what it had before this existed.
  const persistSpec = {
    name: PERSIST_DOMAIN,
    version: PERSIST_VERSION,
    layout: 'per-record',
    invalidRecords: 'backup-and-skip',
    // Validated on the way in, so one unreadable file is moved aside instead of
    // stopping the domain from opening.
    tables: { [PERSIST_TABLE]: { valueSchema: persistRecordSchema } },
  }
  let persistDomain = null
  let persistTable = null
  let persistClosed = false
  const persistDirty = new Set()
  let persistScheduled = false

  /**
   * Write the sessions touched since the last flush. Before the domain opens
   * there is nowhere to write, and the ids stay pending so the open path can
   * flush them.
   */
  const flushPersist = () => {
    const table = persistTable
    if (table === null) return
    for (const id of [...persistDirty]) {
      persistDirty.delete(id)
      const record = sessionRecords.get(id)
      if (record === undefined) continue
      Promise.resolve(table.put(id, serializeRecord(id, record))).catch((error) => {
        ctx.logger?.warn?.(`${name}: could not persist the state of session ${id} (${error instanceof Error ? error.message : String(error)})`)
      })
    }
  }

  /**
   * Mark one session as changed and arrange a single flush after the current
   * burst of writes.
   * @param {string} id Session id.
   */
  const markDirty = (id) => {
    if (id === null) return
    persistDirty.add(id)
    if (persistScheduled) return
    persistScheduled = true
    queueMicrotask(() => {
      persistScheduled = false
      flushPersist()
    })
  }

  /**
   * Attach the durable half once the storage service is there.
   *
   * `ctx.get` is not enough: the loader applies plugins in configuration order
   * and `storage-domain` publishes `storageDomain` from inside its own
   * injection, so this plugin may run first. Read once at load and the reading
   * is `undefined` on a host that does have storage, which looks exactly like a
   * deployment without it — the guard keeps only memory and no directory ever
   * appears. `ctx.inject` waits for the service instead of sampling it.
   *
   * @param {object} scope Context that owns the storage service.
   */
  const mountPersist = (scope) => {
    const storageDomain = scope?.storageDomain ?? (typeof scope?.get === 'function' ? scope.get('storageDomain') : undefined)
    if (storageDomain === undefined || storageDomain === null || typeof storageDomain.open !== 'function') return
    ctx.effect(() => () => {
      persistClosed = true
      const domain = persistDomain
      persistDomain = null
      persistTable = null
      if (domain !== null && typeof domain.close === 'function') {
        Promise.resolve(domain.close()).catch((error) => {
          ctx.logger?.warn?.(`${name}: closing the session state domain failed (${error instanceof Error ? error.message : String(error)})`)
        })
      }
    }, 'drift-guard: session state domain')
    Promise.resolve(storageDomain.open(persistSpec)).then((domain) => {
      if (persistClosed) {
        if (typeof domain?.close === 'function') Promise.resolve(domain.close()).catch(() => {})
        return
      }
      persistDomain = domain
      persistTable = domain.table(PERSIST_TABLE)
      // Restore before the first write, so a stored state is never overwritten
      // by the blank record an early step created.
      for (const [id, stored] of persistTable.entries()) {
        if (sessionRecords.has(id)) continue
        const restored = deserializeRecord(id, stored)
        if (restored !== null) sessionRecords.set(id, restored)
      }
      flushPersist()
    }).catch((error) => {
      // Advisory like the rest of this plugin's bookkeeping: a deployment
      // without a writable storage root keeps the in-memory behaviour.
      ctx.logger?.warn?.(`${name}: session state will not persist (${error instanceof Error ? error.message : String(error)})`)
    })
  }

  // Wait for the service rather than sample it: the plugin may be applied
  // before `storage-domain` publishes it. A host that never mounts storage
  // never calls back, which leaves the in-memory behaviour intact.
  if (typeof ctx.inject === 'function') ctx.inject(['storageDomain'], mountPersist)
  else mountPersist(ctx)

  /**
   * The state record of one session.
   * @param {{ id?: string }} session Session to look up.
   * @param {boolean} create Whether to create a missing record.
   * @returns {object | null} The record, or null.
   */
  const recordOf = (session, create) => {
    const id = typeof session?.id === 'string' ? session.id : null
    if (id === null) return null
    const existing = sessionRecords.get(id)
    if (existing !== undefined) {
      sessionRecords.delete(id)
      sessionRecords.set(id, existing)
      // Reading is where every write starts: the callers that change a record
      // reach it through this function, so a touch here covers them without a
      // write hook at each of the dozen mutation sites.
      markDirty(id)
      return existing
    }
    const restored = deserializeRecord(id, persistTable?.get?.(id))
    if (!create && restored === null) return null
    const record = restored ?? {
      verdicts: null,
      tally: null,
      assessed: null,
      anchor: null,
      goalOverride: null,
      decisions: null,
      scoringBroken: false,
      // The failure that turned scoring off, kept as a fact for the panel and
      // cleared the moment a read succeeds. `scoringBroken` is the log-once
      // latch; this is the live state a reader can see.
      scoringHealth: null,
    }
    sessionRecords.set(id, record)
    markDirty(id)
    while (sessionRecords.size > SESSION_LIMIT) {
      const oldest = sessionRecords.keys().next()
      if (oldest.done === true) break
      sessionRecords.delete(oldest.value)
    }
    return record
  }

  /**
   * Expose one record field through the map methods its callers use.
   * @param {string} field Record field name.
   * @returns {{ get: Function, set: Function, delete: Function }} The accessor.
   */
  const sessionSlot = (field) => ({
    get: (session) => recordOf(session, false)?.[field] ?? undefined,
    set: (session, value) => {
      const record = recordOf(session, true)
      if (record !== null) record[field] = value
      return value
    },
    delete: (session) => {
      const record = recordOf(session, false)
      if (record !== null) record[field] = null
    },
  })

  // One verified verdict per answer: the same candidate is never judged twice.
  const verdicts = sessionSlot('verdicts')
  const tallies = sessionSlot('tally')
  // Per-session record of the answer already scored on commit, so immediate
  // mode does not count the same answer again on the following step.
  const assessed = sessionSlot('assessed')
  // Per-session task anchor. Compaction can fold the anchored human message
  // into a checkpoint, so the scoring baseline outlives the message itself.
  const anchors = sessionSlot('anchor')
  // A goal the human typed in the companion panel. It outranks the derived
  // anchor, so a session whose first message is a stray "hello" can still be
  // measured against the task the human actually means.
  const goalOverrides = sessionSlot('goalOverride')
  // Per-session ring buffer of decisions, read by the companion panel.
  const decisionLogs = sessionSlot('decisions')
  // A scoring failure is silent by design, because blocking the step over an
  // advisory check would be worse than skipping it. Report the first failure of
  // a session once, so a guard that never runs is distinguishable from a guard
  // that has nothing to report.
  const scoringBroken = {
    has: (session) => recordOf(session, false)?.scoringBroken === true,
    add: (session) => {
      const record = recordOf(session, true)
      if (record !== null) record.scoringBroken = true
    },
  }

  /**
   * Report the first scoring failure of one session.
   * @param {import('@deepseek-ai/dsh-session').Session} session Session that failed to score.
   * @param {unknown} error The failure.
   */
  const reportScoringFailure = (session, error) => {
    const detail = error instanceof Error ? error.message : String(error)
    // Record the failure for the panel before the log-once gate: the gate keeps
    // the warning from repeating, but the live state has to be rewritten so a
    // second outage after a recovery is still visible.
    const record = recordOf(session, true)
    if (record !== null) {
      record.scoringHealth = { at: new Date().toISOString(), message: detail }
    }
    if (scoringBroken.has(session)) return
    scoringBroken.add(session)
    ctx.logger?.warn?.(`${name}: scoring failed for this session; the guard is inactive until it succeeds (${detail})`)
  }

  /**
   * Clear the stored scoring failure after a read succeeds, so the panel stops
   * reporting an outage that is over. The log-once latch (`scoringBroken`) is
   * left alone: it governs the warning, not the live state.
   * @param {import('@deepseek-ai/dsh-session').Session} session Session that scored.
   */
  const noteScoringSuccess = (session) => {
    const record = recordOf(session, false)
    if (record !== null && record.scoringHealth != null) record.scoringHealth = null
  }

  /**
   * Read the tally for one session, creating it on first use.
   * @param {import('@deepseek-ai/dsh-session').Session} session Session to look up.
   * @returns {ReturnType<typeof createStats>} The session tally.
   */
  const statsFor = (session) => {
    let stats = tallies.get(session)
    if (stats === undefined) {
      stats = createStats()
      tallies.set(session, stats)
    }
    return stats
  }

  /**
   * The human-set goal of one session, if any.
   * @param {import('@deepseek-ai/dsh-session').Session} session Session to read.
   * @returns {{ id: string, text: string } | null} The override, or null.
   */
  const goalOverrideFor = (session) => goalOverrides.get(session) ?? null

  /**
   * The decision ring buffer of one session, created on first use.
   * @param {import('@deepseek-ai/dsh-session').Session} session Session to read.
   * @returns {{ entries: object[] }} The session's buffer.
   */
  const decisionLogFor = (session) => {
    let log = decisionLogs.get(session)
    if (log === undefined) {
      log = { entries: [] }
      decisionLogs.set(session, log)
    }
    return log
  }

  /**
   * The anchors the panel shows: those of the current goal.
   *
   * A goal set since the last step has not been scored yet, so its anchors are
   * derived now and reported as unhit rather than showing the previous goal's
   * list. The measured hits and ratio come from the last scoring run, and only
   * while that run measured this same goal.
   * @param {{ text: string } | null} goal The manual goal, when one is set.
   * @param {{ anchorReport?: object, anchor?: { text: string } } | null} record Session state.
   * @returns {{ anchors: string[], considered: number, hits: string[], missed: string[], coverage: number | null }} Anchor report.
   */
  const anchorReportFor = (goal, record) => {
    const scored = record?.anchorReport ?? null
    const current = goal?.text ?? record?.anchor?.text ?? null
    if (current === null || current.trim().length === 0) {
      return { anchors: [], considered: 0, hits: [], missed: [], coverage: null, streak: 0, streakCoverage: null }
    }
    const { anchors, considered } = anchorsOf(current, config)
    const sameGoal = scored !== null && typeof scored.goal === 'string' && scored.goal === current
    const hits = sameGoal ? scored.hits.filter((anchor) => anchors.includes(anchor)) : []
    const missed = anchors.filter((anchor) => !hits.includes(anchor))
    return {
      anchors,
      considered,
      hits,
      missed,
      coverage: sameGoal ? scored.coverage : null,
      // The streak's own overlap: the reminder reports this figure, and a panel
      // that showed only the window's coverage would disagree with it.
      streak: sameGoal ? scored.streak ?? 0 : 0,
      streakCoverage: sameGoal ? scored.streakCoverage ?? null : null,
    }
  }

  /**
   * The sub-goal list the panel shows before the first round is scored.
   *
   * Setting a constraint rewrites the goal, so the previous report describes a
   * different one. Splitting the new goal on the spot lists it at once, with no
   * ratio yet: the panel can show what the guard will measure instead of an
   * empty block that only fills in after the first answer.
   * @param {{ text: string } | null} goal The manual goal, when one is set.
   * @param {{ subgoalReport?: object } | null} record Session state.
   * @returns {object} Sub-goal report for the current goal, `preview: true` when nothing is scored yet.
   */
  const subgoalReportFor = (goal, record) => {
    const scored = record?.subgoalReport ?? null
    const current = goal?.text ?? null
    const measured = scored !== null && typeof scored.goal === 'string' && scored.goal === current
    // Two readings travel together and neither stands for the other: `roundReached`
    // is what the round that was scored did, `globalDone` is how much of the brief
    // this session has finished at any point, including before a fold.
    if (measured) return { ...scored, roundReached: scored.requireReached, globalDone: scored.done ?? null }
    if (current === null || current.trim().length === 0) {
      // The brief is the anchor rather than a manual goal: the report on hand is
      // the one to show, and it carries the same two readings as the others.
      if (scored !== null) return { ...scored, roundReached: scored.requireReached, globalDone: scored.done ?? null }
      return { goal: null, reached: 0, total: 0, forbids: 0, requires: 0, cleared: 0, requireReached: 0, unmeasurable: 0, judgeSkipped: 0, judgeFailed: 0, judgeOff: 0, answers: 0, items: [], omitted: 0, round: null, roundReached: 0, globalDone: 0 }
    }
    const report = decomposeGoalReport(current, config)
    // The ledger of finished requirements belongs to the session, not to the
    // round that was last scored: a preview that started every row at zero threw
    // away work this session had done as soon as the brief was replaced or cut.
    const doneTexts = new Set()
    if (record?.itemDone instanceof Map) {
      for (const key of record.itemDone.keys()) doneTexts.add(String(key).slice(String(key).indexOf('|') + 1))
    }
    const items = report.items.map((item, index) => ({
      ...item,
      index,
      polarity: item.polarity,
      hits: [],
      hitNames: [],
      // Nothing has been read yet, so nothing is known to be missing. Filling
      // this with every anchor reported a miss the session never made: the
      // panel's tooltip would name the whole brief as absent before the first
      // answer landed. The count below still says how many will be tested.
      missed: [],
      anchors: item.anchors.length,
      coverage: null,
      measurable: item.anchors.length > 0,
      mentioned: 0,
      violated: false,
      reached: false,
      done: item.polarity !== POLARITY_FORBID && item.anchors.length > 0 && doneTexts.has(String(item.text)),
    }))
    return {
      goal: current,
      reached: 0,
      total: items.filter((item) => item.measurable).length,
      forbids: items.filter((item) => item.polarity === POLARITY_FORBID && item.measurable).length,
      requires: items.filter((item) => item.polarity !== POLARITY_FORBID && item.measurable).length,
      // Nothing has been read yet, so no requirement is reached either.
      requireReached: 0,
      unmeasurable: items.filter((item) => item.measurable === false).length,
      // Nothing has been sent for review yet, so none of them was left out of one.
      judgeSkipped: 0,
      judgeFailed: 0,
      judgeOff: 0,
      // Nothing has been read yet, so how many prohibitions were kept is unknown,
      // not "all of them": a sorted-list preview would claim a measurement.
      cleared: null,
      answers: 0,
      items,
      omitted: report.omitted,
      // Nothing has been scored, so there is no round to name yet.
      round: null,
      // The round reading is zero because no round was scored; the ledger below
      // is what the session has already finished. Keeping them apart is the
      // whole point: one number for the round, one for the session.
      roundReached: 0,
      done: items.filter((item) => item.done === true).length,
      globalDone: items.filter((item) => item.done === true).length,
      preview: true,
    }
  }

  /**
   * The status document the companion panel reads.
   * @param {{ id?: string }} session Session to report on.
   * @returns {object} Status document; unchanged counters when the session has no record.
   */
  const statusPayload = (session) => {
    const record = recordOf(session, false)
    const goal = record?.goalOverride ?? null
    const tally = record?.tally ?? createStats()
    // A brief that cuts into one requirement has nothing to pick next, so the
    // guard only reminds; the panel says so, because "no action" on every later
    // row then reads as a verdict the guard forgot to act on.
    const subgoals = subgoalReportFor(goal, record)
    return {
      config: {
        recovery: config.recovery,
        // `recovery: 'compact'` folds from this line up; a row below it carries
        // the number instead of looking like a fold that ran.
        compactAfter: config.compactAfter,
        // Under `recovery: 'judge'` an escalation is only confirmed once the
        // streak reaches this line; the panel names it when it was not.
        judgeAfter: config.judgeAfter,
        judgeMaxContext: config.judge.maxContext,
        // Two things land in the same cell: a check switched off in the config,
        // and a check switched on with only half a route. Both print one word,
        // so the panel needs the two facts behind it to tell them apart.
        sessionEnabled: record?.paused !== true,
        judgeEnabled: config.judge.enabled,
        judgeHalfRoute: halfRoute,
        checkTiming: config.checkTiming,
        // A round that stops (`/goal` runs end after their last round) is only
        // scored by the round-end pass. Switched off, that round never gets a
        // score and `preview` stays true forever — the panel needs the switch to
        // say so instead of promising a next round that will not come.
        checkOnTurnEnd: config.checkOnTurnEnd,
        remindAfter: config.remindAfter,
        escalateAfter: config.escalateAfter,
        minCoverage: config.minCoverage,
        // The panel says when short answers were left out of the streak, and it
        // needs the floor to name it.
        minAnswerChars: config.minAnswerChars,
        windowSteps: config.windowSteps,
        maxAnchors: config.maxAnchors,
        // Per-item slots are separate and smaller: a row's ratio is taken from
        // these windows only.
        subgoalMaxCount: config.subgoalMaxCount,
        subgoalMaxAnchors: config.subgoalMaxAnchors,
        subgoalMinCoverage: config.subgoalMinCoverage,
        subgoalJudge: config.subgoalJudge,
        subgoalJudgeBand: config.subgoalJudgeBand,
        // The panel reads these to say when a feature is off instead of empty:
        // an empty correction list and a disabled correction look the same.
        subgoals: config.subgoals,
        correct: config.correct,
        correctAfter: config.correctAfter,
        // The narrowing decision counts a run of corrections that changed
        // nothing, so the panel needs the same limit that run is measured
        // against: a count without it cannot say how close it is.
        correctEscalateAfter: config.correctEscalateAfter,
      },
      goal: goal === null ? null : { text: goal.text, manual: true },
      anchors: anchorReportFor(goal, record),
      subgoals: { ...subgoals, correctable: worthCorrecting(subgoals) },
      // Kept once so the stats block and the judge state read the same tally.

      correction: record?.correction ?? null,
      corrections: record?.corrections ?? [],
      correctionTotal: record?.correctionCount ?? 0,
      // The lifetime count above says how many corrections went flat; this one
      // says how many of them in a row, and it is the number the next
      // correction is written from. It resets when one of them moves something.
      correctionMisses: Number(record?.correctionMisses ?? 0),
      // The reminder text travelled only as a row of numbers: what the model read
      // stayed inside the turn, so a reader could not check the derivation in it.
      reminders: record?.reminders ?? [],
      reminderTotal: record?.reminderTotal ?? 0,
      // The text travels too: a queued correction is written before the round
      // it belongs to ends, and the panel is where the reader can check it
      // before the next request ships it.
      pending: record?.pendingCorrection == null ? null : {
        at: record.pendingCorrection.at,
        reached: record.pendingCorrection.reached,
        total: record.pendingCorrection.total,
        // The queued ratio counts whichever polarity the brief filled: without
        // this the panel prints "2/3" here and "2/3 要求" in the history row
        // beside it, two readings of one number. A queue written before the
        // word existed counts requirements, so a missing kind is left empty
        // rather than guessed.
        kind: record.pendingCorrection.kind ?? null,
        // The correction names its round in its first line; the panel needs the
        // same number to put the queued line and the sent record on one round.
        // The mark stays internal: it answers a same-round question, not "which
        // round is this" that a reader could use.
        roundNumber: record.pendingCorrection.roundNumber ?? null,
        text: record.pendingCorrection.text,
      },
      // The run of drifting answers restarted under a new ruler; without the cut
      // a zero reads as "every answer met the task".
      streakReset: record?.streakReset ?? null,
      // A scoring outage that is still open, or null. The tally below freezes
      // when scoring stops, and a frozen tally reads exactly like a clean
      // session: zero drift, zero streak. This is the one field that says the
      // guard is not running right now rather than that it found nothing.
      scoring: record?.scoringHealth ?? null,
      stats: tally,
      // Availability is what the config allows; the observed count says whether
      // the calls actually came back. A route that has only ever thrown is not
      // a service the panel should call ready.
      // Two checks share this cell: the answer-level judge that gates reminders,
      // and the group recheck that confirms borderline items. Reading only the
      // first let a run whose every group call failed still report ready.
      judge: judgeAvailable ? (tally.judgeFallback > 0 || tally.subgoalJudgeFallback > 0 ? 'degraded' : 'ready') : 'word-score',
      judgeChecks: {
        answerFallback: tally.judgeFallback ?? 0,
        groupFallback: tally.subgoalJudgeFallback ?? 0,
        // Triggered counts the rounds that had an item against the threshold;
        // called counts the ones that reached the service. A check scheduled
        // and a check that never started read the same without both numbers.
        groupTriggered: tally.subgoalJudgeTriggered ?? 0,
        groupCalled: tally.subgoalJudgeCalled ?? 0,
        groupFlipped: tally.subgoalJudgeFlipped ?? 0,
      },
      compaction: compactionReady ? 'ready' : 'unavailable',
      log: record?.decisions?.entries ?? [],
      logTotal: record?.decisions?.count ?? 0,
    }
  }

  // Registered through an injection rather than read once at load: a profile that
  // mounts the command service after this plugin would otherwise lose all three
  // commands for the life of the process, and the panel reads its entire document
  // from `drift-guard-status`.
  ctx.inject(['commands'], (scope) => {
    const commands = scope.commands
    if (commands === undefined || typeof commands.register !== 'function') return
    ctx.effect(() => commands.register({
      name: 'drift-guard-stats',
      description: 'Show this session\'s drift-guard tallies and the active recovery mode.',
      handler: ({ agent }) => {
        const stats = statsFor(agent.session)
        const compaction = ctx.get('compaction') === undefined ? 'unavailable' : 'ready'
        // Same reading as the status document, which means both checks: the
        // answer-level judge and the group recheck. Counting only the first let
        // this line say `ready` while the panel next to it said `degraded`,
        // because the group call was the one that threw.
        const judge = judgeAvailable
          ? (stats.judgeFallback > 0 || stats.subgoalJudgeFallback > 0 ? 'degraded' : 'ready')
          : 'word-score'
        return {
          kind: 'success',
          text: `${formatStats(stats)} recovery=${config.recovery} check=${config.checkTiming} compaction=${compaction} judge=${judge}`,
        }
      },
    }))

    // The companion panel reads one JSON document instead of scraping several
    // text commands, so this stays a single stable item shape.
    ctx.effect(() => commands.register({
      name: 'drift-guard-status',
      description: 'Report the drift-guard state of this session as JSON.',
      recordInput: false,
      handler: ({ agent }) => ({ kind: 'success', text: JSON.stringify(statusPayload(agent.session)) }),
    }))

    ctx.effect(() => commands.register({
      name: 'drift-guard-switch',
      description: 'Turn drift checks on or off for this session.',
      recordInput: false,
      handler: ({ agent, rawInput }) => {
        const mode = rawInput.trim()
        const record = recordOf(agent.session, true)
        if (mode === 'off' || mode === 'on') {
          record.paused = mode === 'off'
          if (record.paused) {
            record.pendingCorrection = undefined
            record.switchEpoch = (record.switchEpoch ?? 0) + 1
          }
        }
        return { kind: 'success', text: record.paused === true ? 'off' : 'on' }
      },
    }))

    // Setting an empty goal clears the override and returns to the derived
    // anchor, so the panel's own input can undo its own effect. A text starting
    // with `+` adds to the book instead of replacing it.
    ctx.effect(() => commands.register({
      name: 'drift-guard-goal',
      description: 'Set, show, extend, or clear the goal this session is measured against.',
      // A goal is usually a pasted task paragraph. Recording it would write the
      // whole text into the session log and render it into the conversation,
      // which is exactly the noise the panel exists to avoid.
      recordInput: false,
      handler: ({ agent, rawInput }) => {
        const session = agent.session
        const text = rawInput.trim()
        if (text.length === 0) {
          const current = goalOverrideFor(session)
          return {
            kind: 'success',
            text: current === null ? 'no manual goal; the anchor is the latest human message' : current.text,
          }
        }
        if (text === '-') {
          goalOverrides.delete(session)
          anchors.delete(session)
          // The baseline moves back to the derived anchor, so the streak the
          // manual goal accumulated no longer describes it.
          assessed.delete(session)
          statsFor(session).last = null
          // Everything still describing the dropped goal goes with it.
          dropGoalState(recordOf(session, true))
          return { kind: 'success', text: 'cleared' }
        }
        // `+ text` adds a requirement to the book that is already set. A task
        // description usually grows while the work is running ("also keep the
        // fixtures out of it"), and replacing the whole book to add one line
        // would throw away the finished ledger and the miss counts for it.
        const append = text.startsWith('+')
        const body = append ? text.slice(1).trim() : text
        if (append && body.length === 0) {
          return { kind: 'success', text: 'nothing to add; type `+ <requirement>` to extend the goal' }
        }
        const current = append ? goalOverrideFor(session) : null
        if (current !== null) {
          // Same id, same `markId`, longer text: it stays the book the running
          // work was measured against, so the streak keeps its baseline. The
          // derived anchors are dropped because they were taken from the shorter
          // text; the sub-goal list re-splits on its own once the goal string
          // changes, and the done/miss maps keep their keys for items that were
          // already there (appending only adds entries at the end, so the
          // indices and sentences of the existing ones do not move).
          const merged = `${current.text}\n${body}`
          goalOverrides.set(session, {
            id: current.id,
            text: merged,
            markId: typeof current.markId === 'string' ? current.markId : null,
          })
          anchors.delete(session)
          assessed.delete(session)
          statsFor(session).last = null
          return { kind: 'success', text: `goal extended (${[...merged].length} chars)` }
        }
        const trail = session.deriveMessages()
        const markId = trail.length === 0 ? null : trail[trail.length - 1].id
        goalOverrides.set(session, { id: `manual:${Date.now()}`, text: body, markId })
        // The streak belongs to the previous goal; a new task starts from zero.
        anchors.delete(session)
        assessed.delete(session)
        const stats = statsFor(session)
        stats.last = null
        dropGoalState(recordOf(session, true))
        return { kind: 'success', text: `goal set (${[...body].length} chars)` }
      },
    }))
  })

  // A half-configured route cannot be honoured, and falling back to the agent
  // model would look like the configured judge is in use. Report once and keep
  // the word-score path instead of losing the guard entirely.
  const halfRoute = config.judge.provider.length > 0 !== config.judge.model.length > 0
  const judgeConfigValid = config.judge.enabled && !halfRoute
  if (config.judge.enabled && halfRoute) {
    ctx.logger?.error?.(`${name}: judge route is incomplete; set both judge.provider and judge.model to use the semantic check`)
  }
  const judgeAvailable = config.judge.enabled && !halfRoute

  // Compaction is a separate plugin. Saying so at load beats letting the
  // escalation level silently do nothing more than a reminder.
  const compactionReady = ctx.get('compaction') !== undefined
  if (config.recovery === 'compact' && !compactionReady) {
    ctx.logger?.warn?.(`${name}: recovery=compact but no compaction service is installed; escalation will inject a reminder only`)
  }

  // The panel reads status over HTTP rather than through a command. Every
  // command run is appended to the session log and rendered into the
  // transcript, so a panel that polled a command would write a command node
  // into the conversation on every refresh.
  const STATUS_PATH = '/drift-guard/status'
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope?.webServer
    if (webServer === undefined || typeof webServer.register !== 'function') return
    const dispose = webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      // Host route admission. DSH 0.2.3+ enforces `auth` on a webServer route
      // (engines.dsh excludes older hosts); without it any page in the browser
      // could read session status through the loopback listener.
      auth: 'required',
      // A hosted host can admit non-owner peers (share viewers, remote
      // callers). Session status names the brief and the answers, so only the
      // owner reads it. The host always passes the peer; a request without
      // one is the direct in-process call the host itself makes.
      resource: (request, peer) => {
        if (peer !== undefined && peer.principal.kind !== 'owner') {
          return Promise.resolve(new Response(JSON.stringify({ error: 'forbidden' }), {
            status: 403,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          }))
        }
        const sessionId = new URL(request.url).searchParams.get('session') ?? ''
        return Promise.resolve(new Response(JSON.stringify(statusPayload({ id: sessionId })), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        }))
      },
    })
    ctx.effect(() => () => { dispose() }, 'drift-guard: status route')
  })

  /**
   * The lowest overlap among the answers the streak counted, or null when it
   * counted none.
   *
   * `streakCoverage` starts at its unset 1 and only drops inside the streak
   * loop, so a round with no drifting answer carries a 100% that nothing
   * measured. Storing null keeps the unset default out of the record a reader
   * sees; the window coverage beside it is a different figure, printed apart.
   * @param {ReturnType<typeof plan>} result The scored pass.
   * @returns {number | null} The overlap, or null for a round that counted none.
   */
  const overlapOf = (result) => (result.streak > 0 ? Number((result.streakCoverage ?? result.coverage).toFixed(4)) : null)

  /**
   * Emit one structured line for a decision, and keep it for the companion
   * panel. The logger line is the durable account; the ring buffer is a
   * process-local convenience that disappears with the session.
   * @param {import('@deepseek-ai/dsh-session').Session} session Session that decided.
   * @param {object} fields Decision facts.
   * @returns {object} The recorded entry.
   */
  const logDecision = (session, fields) => {
    ctx.logger?.info?.(`${name}: ${JSON.stringify(fields)}`)
    const entry = { at: new Date().toISOString(), ...fields }
    pushDecision(decisionLogFor(session), entry)
    return entry
  }

  /**
   * Bank a streak that a fold shortened, and count the loss once.
   *
   * The gap exists only on the pass that produced it: every caller stores the
   * new, shorter anchor, so the next pass compares two numbers that already
   * agree. Banking it here, at the pass that saw it, is what keeps the total
   * from being a comparison nothing can ever make again.
   * @param {object} sessionRecord Mutable per-session record.
   * @param {ReturnType<typeof createStats>} stats The session tally.
   * @param {ReturnType<typeof plan>} result The pass that saw the gap.
   */
  const noteFoldLoss = (sessionRecord, stats, result) => {
    if (sessionRecord === null || !result.anchorHeld || result.carriedStreak <= result.streak) return
    stats.foldLost += result.carriedStreak - result.streak
    sessionRecord.foldLoss = { carried: result.carriedStreak, streak: result.streak }
    ctx.logger?.warn?.(`${name}: compaction folded away part of the drift streak; counted ${result.streak} where ${result.carriedStreak} was recorded before the fold`)
  }

  /**
   * Bank the streak a new task cut back to zero.
   *
   * The panel shows one number for the run of drifting answers, and zero has two
   * causes: every answer met the task, or a new human task replaced the ruler.
   * Only the pass that saw the drop can compare the two counts, so it records
   * the one it replaced. A pass that lands on the same or a longer streak leaves
   * the last reset alone: the record describes the cut, not the current run.
   * @param {object} sessionRecord Mutable per-session record.
   * @param {ReturnType<typeof plan>} result The pass that scored the round.
   */
  const noteStreakReset = (sessionRecord, result) => {
    if (sessionRecord === null || !(result.resetFrom > 0) || result.streak >= result.resetFrom) return
    sessionRecord.streakReset = { at: new Date().toISOString(), from: result.resetFrom, streak: result.streak }
  }

  /**
   * Score one answer at the moment it is committed. Only `immediate` timing
   * uses this; `deferred` waits for the next pre-step. Sub-goals are scored in
   * the same pass, so the panel does not wait for a request that may never come.
   * @param {import('@deepseek-ai/dsh-session').Session} session The committing session.
   * @param {import('@deepseek-ai/dsh-session').AssistantMessage} message The committed answer.
   */
  const assessOnCommit = (session, message) => {
    let result
    try {
      result = plan(session.deriveMessages(), config, anchors.get(session) ?? null, goalOverrideFor(session))
      if (result.anchor !== null) anchors.set(session, result.anchor)
      // A read succeeded, so a failure recorded earlier is over: clear the live
      // state before it is read, or the panel keeps reporting an outage that
      // has already ended.
      noteScoringSuccess(session)
    } catch (error) {
      reportScoringFailure(session, error)
      return
    }
    // Sub-goals are scored here as well, and before the drifting-candidate guard:
    // `immediate` promises the panel moves when the answer lands, and the answer
    // that finishes sub-goals has no drifting candidate to match.
    const stats = statsFor(session)
    const sessionRecord = recordOf(session, true)
    noteFoldLoss(sessionRecord, stats, result)
    noteStreakReset(sessionRecord, result)
    const assessment = assessRound(sessionRecord, result, config)
    if (assessment !== null) assessment.round = roundNumberOf(sessionRecord, session)
    noteProgress(sessionRecord, assessment, roundMarkOf(session))
    noteMisses(sessionRecord, assessment, roundMarkOf(session), result.answerCount > 0)
    if (assessment !== null) storeSubgoalReport(sessionRecord, result, assessment, stats)
    if (result.candidateId === null || result.candidateId !== message.id) return
    stats.totalCheck += 1
    stats.last = { streak: result.streak, escalateAfter: config.escalateAfter, score: result.coverage, assessedAt: 'commit', anchorHeld: result.anchorHeld, shortAnswers: result.shortAnswers ?? 0 }
    assessed.set(session, { candidateId: message.id, streak: result.streak, coverage: result.coverage })
    logDecision(session, {
      timing: 'immediate',
      assessedAt: 'commit',
      streak: result.streak,
      score: result.coverage,
      streakCoverage: overlapOf(result),
      escalateAfter: config.escalateAfter,
      // The gate that decides a correction is a number, and a row that
      // stayed below it has to carry it: the correction body prints the
      // comparison when it fires, and this is the same count when it does not.
      undone: assessment === null ? 0 : Math.max(0, assessment.total - assessment.reached),
      requirements: assessment === null ? 0 : assessment.total,
      correctAfter: config.correctAfter,
      reminders: result.injected,
      reminderCeiling: result.reminderCeiling,
      judgeInvoked: false,
      judgeConfigValid,
      judgeResult: 'skipped',
      anchorHeld: result.anchorHeld,
      ...(assessment === null ? {} : { subgoals: progressRatio(assessment), subgoalsKind: progressKind(assessment), answers: result.answerCount, round: assessment.round }),
      finalAction: 'deferred-to-next-step',
    })
  }

  /**
   * Score a round where it ends. Under `deferred` timing a round is scored from
   * the next step's pre-step, and the last round of a run that stops has no next
   * step: the run ends and the panel keeps the previous round's numbers. This
   * pass records the same assessment at the boundary the round ends on. It never
   * injects, because the message it would add has no request left to reach.
   * @param {import('@deepseek-ai/dsh-session').Session} session The session whose turn ended.
   * @param {number | undefined} turn The turn the runtime reported, when it did.
   */
  const assessOnTurnEnd = (session, turn) => {
    let result
    try {
      result = plan(session.deriveMessages(), config, anchors.get(session) ?? null, goalOverrideFor(session))
      if (result.anchor !== null) anchors.set(session, result.anchor)
      noteScoringSuccess(session)
    } catch (error) {
      // Scoring is advisory; a failed read must not disturb the ended turn.
      reportScoringFailure(session, error)
      return
    }
    // No early return on `candidateId === null`: that field marks the drifting
    // answer a reminder would target, while this pass exists to score the round
    // that just ended. A compliant answer that completed sub-goals changes what
    // the panel should show, and it has no drifting candidate at all.
    const sessionRecord = recordOf(session, true)
    const stats = statsFor(session)
    noteFoldLoss(sessionRecord, stats, result)
    const assessment = assessRound(sessionRecord, result, config)
    if (assessment !== null) assessment.round = roundNumberOf(sessionRecord, session)
    // The answer that ends a round is scored here and nowhere else: no step
    // follows it, so its borderline items would keep a word score while the
    // report counts them as covered by the cap. The check runs here too, but as a
    // follow-up: the ended turn must not wait on a model call, and the report is
    // stored first so the panel has numbers either way.
    let pendingCheck = false
    // The process line is written before the check returns, so it is corrected
    // with the verdicts afterwards instead of reported from the word score.
    let endEntry = null
    let judgeFallbackBefore = 0
    // The check is only asked about borderline items when it is switched on and
    // has a route. When it is not asked, the report still has to say how many
    // items kept the word score for that reason, or a word-scored row reads as
    // a reviewed one.
    if (assessment !== null && !(config.subgoalJudge && judgeAvailable)) {
      assessment.judgeOff = borderlineItems(assessment, config).length
    }
    if (config.subgoalJudge && judgeAvailable && assessment !== null) {
      const near = borderlineItems(assessment, config)
      const covered = near.slice(0, config.subgoalJudgeMax)
      assessment.judgeSkipped = near.length - covered.length
      assessment.judgeFailed = 0
      const cached = sessionRecord.subgoalVerdictsKey === judgeKeyOf(session, result)
        && sessionRecord.subgoalVerdicts instanceof Map
      // A step in this round already bought the verdicts for these answers: take
      // them, and no call is needed.
      if (cached) applySubgoalVerdicts(assessment, sessionRecord.subgoalVerdicts)
      if (covered.length > 0 && !cached) {
        pendingCheck = true
        judgeFallbackBefore = stats.subgoalJudgeFallback ?? 0
        const answers = result.answerCount
        const marks = roundMarkOf(session)
        checkBorderline(ctx, config, sessionRecord.agent ?? null, sessionRecord, assessment, result, session, stats)
          .then(({ skipped, failed }) => {
            assessment.judgeSkipped = skipped
            assessment.judgeFailed = failed
            noteProgress(sessionRecord, assessment, marks)
            // The word score charged this round a miss on an item the check then
            // confirmed. Drop that charge and re-name the next item, or the panel
            // shows a streak and a target the verdicts contradict.
            for (const item of assessment.items) {
              if (item.reached !== true) continue
              if (sessionRecord.itemMisses?.delete(item.text) === true) item.missStreak = 0
              // The same round charged a strike for a prohibition the check then
              // cleared; a clean round is what ends a run of violations.
              if (item.polarity === POLARITY_FORBID) {
                sessionRecord.itemStrikes?.delete(`forbid|${item.text}`)
                item.missStreak = 0
              }
            }
            pickFrontier(assessment)
            storeSubgoalReport(sessionRecord, result, assessment, stats)
            // Settling measures what the round after a correction reached, so it
            // waits for the same verdicts the report waited for. A round that
            // wrote nothing is not that measurement: nothing was answered.
            if (result.answerCount > 0) settleCorrection(sessionRecord, session, assessment, stats)
            // The queued body was written from the word score. The verdicts are
            // what it should say, and nothing has read it yet.
            if (sessionRecord.pendingCorrection?.round === marks) {
              // The queued numbers were read from the word score as well; a header
              // saying `0/2` over a body saying `1/2` would be two counts of one
              // round, so the summary moves with the body.
              const queuedCounts = progressCounts(assessment)
              sessionRecord.pendingCorrection.reached = queuedCounts.reached
              sessionRecord.pendingCorrection.total = queuedCounts.total
              // The header prints the same pair the history row prints, so it
              // carries the same word for what the pair counts.
              sessionRecord.pendingCorrection.kind = progressKind(assessment)
              sessionRecord.pendingCorrection.text = correctionText(
                assessment, config, answers, sessionRecord.subgoalOmitted ?? 0, sessionRecord.correctionMisses ?? 0, lastOutcomeOf(sessionRecord), result.shortAnswers ?? 0,
              )
            }
            // The line this pass wrote counted the word score, and it also said
            // no check was asked for. Both are now known to be wrong.
            if (endEntry !== null) {
              endEntry.subgoals = progressRatio(assessment)
              endEntry.subgoalsKind = progressKind(assessment)
              endEntry.judgeResult = (stats.subgoalJudgeFallback ?? 0) > judgeFallbackBefore ? 'fallback' : 'judged'
            }
          })
          .catch((error) => reportScoringFailure(session, error))
      }
    }
    noteProgress(sessionRecord, assessment, roundMarkOf(session))
    noteMisses(sessionRecord, assessment, roundMarkOf(session), result.answerCount > 0)
    if (assessment !== null) {
      storeSubgoalReport(sessionRecord, result, assessment, stats)
      // A pending check settles this round after its verdicts arrive: they decide
      // whether the correction this round answers actually worked.
      if (!pendingCheck && result.answerCount > 0) settleCorrection(sessionRecord, session, assessment, stats)
    }
    sessionRecord.anchorReport = {
      goal: result.goal,
      anchors: result.anchors,
      hits: result.anchorHits,
      missed: result.anchorMissed,
      coverage: result.coverage,
      streak: result.streak,
      streakCoverage: result.streak > 0 ? result.streakCoverage : null,
    }
    // A pre-step inside this round may have scored the same state already; the
    // tallies count states, not passes. The correction is still queued below:
    // this is the last request of the round that can reach the model, and the
    // pre-step had no answer to read when it ran.
    const lineKey = stateKeyOf(turn, session, assessment)
    const repeat = sessionRecord.loggedLine === lineKey
    if (!repeat) {
      sessionRecord.loggedLine = lineKey
      stats.totalCheck += 1
      stats.last = {
        streak: result.streak,
        escalateAfter: config.escalateAfter,
        score: result.coverage,
        streakCoverage: overlapOf(result),
        assessedAt: 'turn-end',
        anchorHeld: result.anchorHeld,
        shortAnswers: result.shortAnswers ?? 0,
      }
    }
    // A round that ends drifting has no later request to carry its correction,
    // so the body is built here and handed to the next request of this session.
    // A round that already took its correction through a step must not queue a
    // second copy of it: the model has read that text as part of this round.
    const alreadyCorrected = sessionRecord.correction?.round === roundMarkOf(session)
    const carry = config.correct
      && assessment !== null
      && worthCorrecting(assessment)
      && result.answerCount > 0
      && !alreadyCorrected
      && assessment.total - assessment.reached >= config.correctAfter
    if (carry) {
      sessionRecord.pendingCorrection = {
        text: correctionText(assessment, config, result.answerCount, sessionRecord.subgoalOmitted ?? 0, sessionRecord.correctionMisses ?? 0, lastOutcomeOf(sessionRecord), result.shortAnswers ?? 0),
        at: new Date().toISOString(),
        reached: progressCounts(assessment).reached,
        total: progressCounts(assessment).total,
        kind: progressKind(assessment),
        // The mark answers "is this still the same round?" and never reaches the
        // panel; the ordinal is what the correction body prints, so the queued
        // line and the record it becomes can name the same round.
        round: roundMarkOf(session),
        roundNumber: assessment.round ?? null,
        named: assessment.frontier === null ? null : assessment.frontier.text,
        book: result.goal,
      }
    }
    if (!repeat || carry) {
      endEntry = logDecision(session, {
        timing: 'turn-end',
        assessedAt: 'turn-end',
        streak: result.streak,
        score: result.coverage,
        streakCoverage: overlapOf(result),
        escalateAfter: config.escalateAfter,
        // The gate that decides a correction is a number, and a row that
        // stayed below it has to carry it: the correction body prints the
        // comparison when it fires, and this is the same count when it does not.
        undone: assessment === null ? 0 : Math.max(0, assessment.total - assessment.reached),
        requirements: assessment === null ? 0 : assessment.total,
        correctAfter: config.correctAfter,
        reminders: result.injected,
        reminderCeiling: result.reminderCeiling,
        // A check launched above is a request this pass made; its outcome is
        // filled in when it returns.
        judgeInvoked: pendingCheck,
        judgeConfigValid,
        judgeResult: pendingCheck ? 'pending' : 'skipped',
        anchorHeld: result.anchorHeld,
        finalAction: carry ? 'queued' : 'assess',
        ...(assessment === null ? {} : { subgoals: progressRatio(assessment), subgoalsKind: progressKind(assessment), answers: result.answerCount, round: assessment.round }),
        ...(carry ? { carried: true } : {}),
      })
    }
  }

  // One listener for both commit-time scoring and the round-end pass: two
  // listeners on the same event would both read the same history.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message' && event.type !== 'turn/end') return
    if (recordOf(session, false)?.paused === true) return
    if (event.type === 'assistant/message' && config.checkTiming === 'immediate') {
      assessOnCommit(session, event.data.message)
      return
    }
    if (event.type === 'turn/end' && config.checkOnTurnEnd) assessOnTurnEnd(session, event.data.turn)
  })

  ctx.on('agent/pre-step', async ({ agent, signal, turn, step }, next) => {
    const guard = recordOf(agent.session, true)
    if (guard?.paused === true) return next()
    const epoch = guard?.switchEpoch
    // A pause invalidates pending work even if the user resumes before it settles.
    const interrupted = () => guard?.switchEpoch !== epoch
    let result
    // The constraint is what the human entered and nothing else: a `/goal`
    // round's objective is that round's instruction, and reusing it here would
    // make the ruler the thing being measured.
    const constraint = goalOverrideFor(agent.session)
    try {
      result = plan(agent.session.deriveMessages(), config, anchors.get(agent.session) ?? null, constraint)
      if (result.anchor !== null) anchors.set(agent.session, result.anchor)
      noteScoringSuccess(agent.session)
      // Record what the last score measured, so the panel can show which
      // anchors the window kept instead of only the resulting ratio.
      const session = agent.session
      noteStreakReset(recordOf(session, true), result)
      recordOf(session, true).anchorReport = {
        goal: result.goal,
        anchors: result.anchors,
        hits: result.anchorHits,
        missed: result.anchorMissed,
        coverage: result.coverage,
        streak: result.streak,
        streakCoverage: result.streak > 0 ? result.streakCoverage : null,
      }
    } catch (error) {
      // Scoring is advisory; a failed read must not block the step.
      reportScoringFailure(agent.session, error)
      return next()
    }

    const stats = statsFor(agent.session)
    // Sub-goals: the goal text decomposed once per goal identity, then scored
    // against this round's answers only. The decomposition is kept on the record
    // so the panel shows the same items the correction was built from.
    const sessionRecord = recordOf(agent.session, true)
    noteFoldLoss(sessionRecord, stats, result)
    // `recovery: 'gate'`: at the escalation level the tools outside `gateAllow`
    // are denied, so the model has to write what it has or ask the human. The
    // gate waits for both the streak and the turn step: a short turn never arms
    // it, because its counters are still warming up.
    if (config.recovery === 'gate') {
      // Armed by streak and step, not by the reminder level: the reminder
      // ceiling stops further reminders in the same anchor segment, and a gate
      // that waited for `reminder === 'escalate'` would never arm after it.
      const gateDue = result.streak >= config.gateAfter
        && Number.isFinite(step)
        && step >= config.gateMinStep
      if (gateDue) sessionRecord.gateArmed = true
      else if (result.streak < config.escalateAfter) sessionRecord.gateArmed = null
    } else if (sessionRecord.gateArmed === true) {
      sessionRecord.gateArmed = null
    }
    // The turn-end pass has no step to read a route from; the route comes from
    // the agent this session was last seen stepping with.
    if (sessionRecord.agent !== agent) sessionRecord.agent = agent
    // Gate on the scored goal rather than on the constraint: a human message is
    // human-entered text too, while a `/goal` round's prompt is goal-sourced and
    // never becomes the goal here.
    const assessment = assessRound(sessionRecord, result, config)
    if (assessment !== null) assessment.round = roundNumberOf(sessionRecord, agent.session)
    if (assessment !== null) {
      // Borderline sub-goals: the ratio is a coin flip there, so one grouped
      // semantic call decides them. Its verdicts are cached for the round, so a
      // hook re-entered inside the same round costs nothing.
      if (!(config.subgoalJudge && judgeAvailable)) {
        // Same reason, on the pass that stores the report: the check was never
        // asked, so the count of items left on the word score has to be recorded
        // here too.
        assessment.judgeOff = borderlineItems(assessment, config).length
      }
      if (config.subgoalJudge && judgeAvailable) {
        // The verdict cache is keyed on the round rather than on the item ids,
        // which are positional: a brief replaced inside one round reuses `g1`
        // for different work.
        // `judgeTriggered` counts steps that entered the band; the turn-end pass
        // is not a step, while a call it makes is still a call.
        if (borderlineItems(assessment, config).length > 0) stats.subgoalJudgeTriggered = (stats.subgoalJudgeTriggered ?? 0) + 1
        const review = await checkBorderline(ctx, config, agent, sessionRecord, assessment, result, agent.session, stats, signal)
        if (interrupted()) return next()
        assessment.judgeSkipped = review.skipped
        assessment.judgeFailed = review.failed
      }
      noteProgress(sessionRecord, assessment, roundMarkOf(agent.session))
      noteMisses(sessionRecord, assessment, roundMarkOf(agent.session), result.answerCount > 0)
      storeSubgoalReport(sessionRecord, result, assessment, stats)
      if (result.answerCount > 0) settleCorrection(sessionRecord, agent.session, assessment, stats)
    }
    // An answer already scored on commit must not be counted twice. A round-end
    // pass may already have logged this state; the tallies still count this pass,
    // while the process line below keeps one line per state.
    const previous = assessed.get(agent.session)
    const countedOnCommit = config.checkTiming === 'immediate'
      && previous !== undefined
      && previous.candidateId === result.candidateId
    const lineKey = stateKeyOf(turn, agent.session, assessment)
    if (!countedOnCommit) stats.totalCheck += 1
    stats.last = { streak: result.streak, escalateAfter: config.escalateAfter, score: result.coverage, assessedAt: countedOnCommit ? 'commit' : 'next-step', anchorHeld: result.anchorHeld, shortAnswers: result.shortAnswers ?? 0 }

    // One correction per turn: the hook runs before every model call, and a
    // correction repeated inside the same turn is noise the model already read.
    const undone = assessment === null ? 0 : assessment.total - assessment.reached
    // Identity of one scored round: the turn when the runtime reports it, and
    // the answer set otherwise. A correction is re-sent only for a new round.
    const correctionKey = `${Number.isInteger(turn) ? turn : 'na'}|${result.answerCount}|${result.candidateId ?? ''}`
    // A correction before the model has answered anything would report work it
    // never started, so the first answer of a round is what opens the gate.
    const correctNow = config.correct
      && assessment !== null
      && worthCorrecting(assessment)
      && result.answerCount > 0
      && undone >= config.correctAfter
      && sessionRecord.correctedKey !== correctionKey
    const correctionBody = correctNow
      ? correctionText(assessment, config, result.answerCount, sessionRecord.subgoalOmitted ?? 0, sessionRecord.correctionMisses ?? 0, lastOutcomeOf(sessionRecord), result.shortAnswers ?? 0)
      : null
    // A repeat is not a new judgement. The reading behind the body is what the
    // reader acts on, so that is what the silence is keyed to: an answer that
    // leaves progress where it was earns no second correction in this round.
    const correctionPrint = correctionBody === null
      ? null
      : judgementPrintOf(sessionRecord.subgoalGoal ?? '', assessment, presentationFrontier(assessment), 'correction')
    const correctionDebounce = correctionPrint === null
      ? 'new'
      : debounceVerdict(sessionRecord, 'correction', correctionPrint, sessionRecord.subgoalGoal ?? '', Date.now(), roundMarkOf(agent.session))
    const sendingCorrection = correctionBody !== null && correctionDebounce === 'new'
    // A correction built at the end of a round rides on the next request, which
    // is the first one still able to reach the model. It never replaces the
    // correction this step earned on its own.
    const queued = sessionRecord.pendingCorrection ?? null
    const carried = correctionBody === null && queued !== null
    const body = sendingCorrection ? correctionBody : (carried ? queued.text : null)
    // Nothing here counts as sent until the step is known to run. A rejected or
    // aborted step never reaches the model, so bumping the tally, appending to
    // the history or writing a decision row before that point would have the
    // panel report a delivery that did not happen.
    const recordSending = () => {
      if (carried) {
        sessionRecord.pendingCorrection = null
        sessionRecord.correction = { text: queued.text, at: queued.at, reached: queued.reached, total: queued.total, kind: queued.kind ?? null, carried: true, round: queued.round, roundNumber: queued.roundNumber ?? null, named: queued.named ?? null, book: queued.book ?? null }
        sessionRecord.corrections = [...(sessionRecord.corrections ?? []), sessionRecord.correction].slice(-CORRECTION_HISTORY)
        // The history keeps the last CORRECTION_HISTORY entries; the count keeps
        // what the session actually sent, so a truncated list can say so.
        sessionRecord.correctionCount = (sessionRecord.correctionCount ?? 0) + 1
        sessionRecord.openCorrection = sessionRecord.correction
        stats.correctSent = (stats.correctSent ?? 0) + 1
        noteDebounce(sessionRecord, 'correction', judgementPrintOf(sessionRecord.subgoalGoal ?? '', assessment, presentationFrontier(assessment), 'correction'), sessionRecord.subgoalGoal ?? '', result.answerCount, Date.now(), roundMarkOf(agent.session))
      }
      // A step that earned its own correction covers the same round the queued one
      // describes, so the queued body is superseded rather than sent twice.
      if (correctionBody !== null && queued !== null) sessionRecord.pendingCorrection = null
      if (sendingCorrection) {
        sessionRecord.correctedKey = correctionKey
        sessionRecord.correction = { text: correctionBody, at: new Date().toISOString(), reached: progressCounts(assessment).reached, total: progressCounts(assessment).total, kind: progressKind(assessment), round: roundMarkOf(agent.session), roundNumber: assessment.round ?? null, named: assessment.frontier === null ? null : assessment.frontier.text, book: result.goal }
        // The panel shows the process: every correction this session sent, newest last.
        sessionRecord.corrections = [...(sessionRecord.corrections ?? []), sessionRecord.correction].slice(-CORRECTION_HISTORY)
        // The history keeps the last CORRECTION_HISTORY entries; the count keeps
        // what the session actually sent, so a truncated list can say so.
        sessionRecord.correctionCount = (sessionRecord.correctionCount ?? 0) + 1
        sessionRecord.openCorrection = sessionRecord.correction
        stats.correctSent = (stats.correctSent ?? 0) + 1
        noteDebounce(sessionRecord, 'correction', correctionPrint, sessionRecord.subgoalGoal ?? '', result.answerCount, Date.now(), roundMarkOf(agent.session))
      }
    }

    // Sub-goal state rides on every decision line below, so the panel's process
    // view shows how far a round got even when nothing had to be sent.
    const subgoalFields = assessment === null
      ? {}
      : { subgoals: progressRatio(assessment), subgoalsKind: progressKind(assessment), answers: result.answerCount, round: assessment.round }

    let verified = false
    let judgeInvoked = false
    let judgeResult = 'skipped'
    if (result.reminder === 'escalate' && config.recovery === 'judge' && judgeAvailable && result.streak >= config.judgeAfter) {
      judgeInvoked = true
      stats.judgeTriggered += 1
      const cached = result.candidateId === null ? undefined : verdicts.get(agent.session)?.get(result.candidateId)
      if (cached === undefined) stats.judgeCalled += 1
      const verdict = cached ?? await judgeDrift(ctx, config, agent, result, agent.session.id ?? null, signal)
      if (interrupted()) return next()
      if (cached === undefined && result.candidateId !== null) {
        let perSession = verdicts.get(agent.session)
        if (perSession === undefined) {
          perSession = new Map()
          verdicts.set(agent.session, perSession)
        }
        perSession.set(result.candidateId, verdict)
      }
      judgeResult = verdict.judgeResult ?? 'error'
      if (judgeResult === 'error' || judgeResult === 'timeout' || judgeResult === 'invalid') stats.judgeFallback += 1
      if (verdict.verdict === 'aligned') {
        stats.judgePassed += 1
        // The answer is a paraphrase or a legitimate branch: stay silent.
        logDecision(agent.session, {
          timing: config.checkTiming,
          assessedAt: countedOnCommit ? 'commit' : 'next-step',
          streak: result.streak,
          score: result.coverage,
          streakCoverage: overlapOf(result),
          escalateAfter: config.escalateAfter,
          // The gate that decides a correction is a number, and a row that
          // stayed below it has to carry it: the correction body prints the
          // comparison when it fires, and this is the same count when it does not.
          undone: assessment === null ? 0 : Math.max(0, assessment.total - assessment.reached),
          requirements: assessment === null ? 0 : assessment.total,
          correctAfter: config.correctAfter,
          reminders: result.injected,
          reminderCeiling: result.reminderCeiling,
          judgeInvoked,
          judgeConfigValid,
          judgeResult,
          anchorHeld: result.anchorHeld,
          ...subgoalFields,
          finalAction: 'none',
        })
        sessionRecord.loggedLine = lineKey
        // The judge cleared this answer, so the step continues without the
        // reminder the word score asked for. A sub-goal correction still goes
        // out: clearing one answer says nothing about the sub-goals this round
        // never reached.
        const cleared = await next()
        if (interrupted()) return cleared
        if (body === null || cleared.kind === 'reject' || signal.aborted) return cleared
        // This path sends the sub-goal correction on a cleared answer, so it has
        // to book it here: the step ran, and the history has to hold the text.
        recordSending()
        return { ...cleared, messages: [...cleared.messages, correctionMessage(body)] }
      }
      verified = verdict.reason === 'judged'
    }

    const shouldCompact = result.reminder === 'escalate'
      && config.recovery === 'compact'
      && result.streak >= config.compactAfter
    // Under `recovery: 'compact'` an escalation compacts from `compactAfter` up,
    // and three ways remain for the fold not to happen: the streak is below that
    // line, the deployment installs no compaction service, or the call throws.
    // Each of them left a row identical to a round that compacted, so the row
    // carries the reason and, for a throw, the message.
    let compactGate = null
    let compactError = null
    if (result.reminder === 'escalate' && config.recovery === 'compact') {
      if (!shouldCompact) {
        compactGate = 'below'
      } else {
        const compaction = ctx.get('compaction')
        if (compaction === undefined) {
          compactGate = 'missing'
          ctx.logger?.warn?.(`${name}: escalation asked for compaction but no compaction service is installed; the reminder is the only recovery`)
        } else {
          try {
            await compaction.compactIfNeeded(agent, 'pressure', signal)
          } catch (error) {
            compactGate = 'failed'
            compactError = error instanceof Error ? error.message : String(error)
            ctx.logger?.warn(`[${name}] compaction failed: ${compactError}`)
          }
        }
      }
    }

    if (interrupted()) return next()
    // `recovery: 'judge'` confirms a drift only from `judgeAfter` up. Below that
    // line the escalation still goes out, and its row carries no judge tag — the
    // same appearance as a round that was never offered a check. The row keeps
    // the gate so the panel can say the check was not skipped, it was not due.
    const judgeGated = result.reminder === 'escalate'
      && config.recovery === 'judge'
      && judgeAvailable
      && result.streak < config.judgeAfter

    // A round that was judged and needed neither reminder nor correction still
    // leaves a line: without it the process view only shows the rounds that acted.
    // The first quiet step of the round is enough; later steps in the same round
    // would repeat the same counts.
    if (result.reminder === null && body === null && correctionBody === null && assessment !== null && sessionRecord.loggedLine !== lineKey) {
      logDecision(agent.session, {
        timing: config.checkTiming,
        assessedAt: countedOnCommit ? 'commit' : 'next-step',
        streak: result.streak,
        score: result.coverage,
        streakCoverage: overlapOf(result),
        escalateAfter: config.escalateAfter,
        // The gate that decides a correction is a number, and a row that
        // stayed below it has to carry it: the correction body prints the
        // comparison when it fires, and this is the same count when it does not.
        undone: assessment === null ? 0 : Math.max(0, assessment.total - assessment.reached),
        requirements: assessment === null ? 0 : assessment.total,
        correctAfter: config.correctAfter,
        reminders: result.injected,
        reminderCeiling: result.reminderCeiling,
        judgeInvoked,
        judgeConfigValid,
        judgeResult,
        anchorHeld: result.anchorHeld,
        ...subgoalFields,
        finalAction: 'assess',
      })
      sessionRecord.loggedLine = lineKey
    }

    // The reminder body is built before the step runs so the counters below
    // count only what the model will actually read: a repeat of text it already
    // has is neither counted nor pushed a second time.
    const pendingFoldLoss = sessionRecord.foldLoss ?? null
    const reminderBody = result.reminder === null
      ? null
      : reminderText(result.reminder, result, config, verified, assessment, pendingFoldLoss)
    // The level is part of the signature: an escalation says something the
    // reminder at the previous level did not, so the same reading must not
    // swallow it.
    const reminderPrint = reminderBody === null
      ? null
      : judgementPrintOf(result.goal ?? '', assessment, presentationFrontier(assessment), `reminder:${result.reminder}`)
    const reminderDebounce = reminderPrint === null
      ? 'new'
      : debounceVerdict(sessionRecord, 'reminder', reminderPrint, result.goal ?? '', Date.now(), roundMarkOf(agent.session))
    const sendingReminder = reminderPrint !== null && reminderDebounce === 'new'

    const decision = await next()
    if (interrupted()) return decision
    if (decision.kind === 'reject' || signal.aborted) return decision
    // The step will run, so this is the point where the text counts as sent.
    recordSending()
    if (result.reminder !== null) {
      if (sendingReminder) stats.remindSent += 1
      logDecision(agent.session, {
        timing: config.checkTiming,
        assessedAt: countedOnCommit ? 'commit' : 'next-step',
        streak: result.streak,
        score: result.coverage,
        streakCoverage: overlapOf(result),
        escalateAfter: config.escalateAfter,
        // The gate that decides a correction is a number, and a row that
        // stayed below it has to carry it: the correction body prints the
        // comparison when it fires, and this is the same count when it does not.
        undone: assessment === null ? 0 : Math.max(0, assessment.total - assessment.reached),
        requirements: assessment === null ? 0 : assessment.total,
        correctAfter: config.correctAfter,
        reminders: result.injected,
        reminderCeiling: result.reminderCeiling,
        judgeInvoked,
        judgeConfigValid,
        judgeResult,
        anchorHeld: result.anchorHeld,
        ...subgoalFields,
        // Which rule asked for the reminder. A streak of zero beside a reminder
        // reads as a contradiction unless the row can say the window, not the
        // streak, is what tripped it.
        reminder: result.reminder,
        // Below `judgeAfter` the escalation went out without a call, so the row
        // has to carry that gate or "no judge tag" reads as "nothing to check".
        judgeGate: judgeGated ? 'below' : null,
        // The fold this escalation asked for either ran or it did not; an
        // escalation that says nothing reads as one that compacted.
        compactGate,
        ...(compactError === null ? {} : { compactError }),
        // Why the streak is zero on a window reminder: answers shorter than the
        // floor never enter the streak, so the row has to carry the count it
        // skipped or the derivation stops one step short.
        shortAnswers: result.shortAnswers ?? 0,
        // A silent step and a suppressed repeat look alike in the process view:
        // this says the guard had something to send and held it back.
        ...(sendingReminder ? {} : { debounced: reminderDebounce }),
        finalAction: sendingReminder ? (result.reminder === 'escalate' ? 'escalateRemind' : 'remind') : 'none',
      })
      sessionRecord.loggedLine = lineKey
    }

    if (body !== null || correctionBody !== null) {
      logDecision(agent.session, {
        timing: config.checkTiming,
        assessedAt: countedOnCommit ? 'commit' : 'next-step',
        streak: result.streak,
        score: result.coverage,
        streakCoverage: overlapOf(result),
        escalateAfter: config.escalateAfter,
        // The gate that decides a correction is a number, and a row that
        // stayed below it has to carry it: the correction body prints the
        // comparison when it fires, and this is the same count when it does not.
        undone: assessment === null ? 0 : Math.max(0, assessment.total - assessment.reached),
        requirements: assessment === null ? 0 : assessment.total,
        correctAfter: config.correctAfter,
        reminders: result.injected,
        reminderCeiling: result.reminderCeiling,
        judgeInvoked,
        judgeConfigValid,
        judgeResult,
        anchorHeld: result.anchorHeld,
        ...subgoalFields,
        ...(carried ? { carried: true } : {}),
        ...(correctionDebounce === 'new' ? {} : { debounced: correctionDebounce }),
        finalAction: body === null ? 'none' : 'correct',
      })
      sessionRecord.loggedLine = lineKey
    }

    const extra = []
    if (sendingReminder) {
      // The fold this reminder reports is spent by it: a later round mentioning
      // it again would count one folded streak twice.
      sessionRecord.foldLoss = null
      const text = reminderBody
      // The record keeps what was injected, not a reconstruction: the panel
      // shows the same text the model read, like the corrections list does.
      sessionRecord.reminderTotal = (sessionRecord.reminderTotal ?? 0) + 1
      sessionRecord.reminders = [...(sessionRecord.reminders ?? []), {
        text,
        level: result.reminder,
        streak: result.streak,
        round: typeof assessment?.round === 'number' ? assessment.round : null,
        // Every other record keeps its time as an ISO string, and the panel's
        // clock reader only parses strings: a raw epoch here printed a row
        // header with a separator and no time beside it.
        at: new Date().toISOString(),
      }].slice(-REMINDER_HISTORY)
      noteDebounce(sessionRecord, 'reminder', reminderPrint, result.goal ?? '', result.answerCount, Date.now(), roundMarkOf(agent.session))
      extra.push(reminderMessage(text))
    }
    if (body !== null) extra.push(correctionMessage(body))
    if (extra.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...extra] }
  }, { prepend: true })

  // `recovery: 'gate'` needs the tools service: the denial is a listener on
  // `tools/pre-execute`, and waiting for the service keeps the registration
  // from running before tools publishes it.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      scope.on('tools/pre-execute', async (exec, next) => {
        const decision = await next()
        if (decision.kind !== 'allow') return decision
        if (config.recovery !== 'gate' || exec.agent === undefined) return decision
        const record = recordOf(exec.agent.session, false)
        if (record?.gateArmed !== true) return decision
        if (config.gateAllow.includes(exec.name)) return decision
        statsFor(exec.agent.session).gateDenied = (statsFor(exec.agent.session).gateDenied ?? 0) + 1
        return { kind: 'deny', reason: COPY[config.locale].gateDeny(record.anchor?.streak ?? 0) }
      })
    })
  }
}
