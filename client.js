/**
 * Drift guard panel, browser half.
 *
 * A pill in the composer dock opens a popover that shows what the guard is
 * measuring right now: the goal it holds the session to, the current drift
 * streak against the escalation threshold, and the recent decisions. The goal
 * is editable here, so the panel can pin a task the guard would otherwise
 * derive from the latest human message.
 *
 * All data comes from the host through `drift-guard-status` (one JSON
 * document); writes go through `drift-guard-goal`. No build step and no
 * external dependency: React arrives from the browser module table.
 */

window.__ModuleLoader__.load({
  id: '@glacier202612/dsh-drift-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'driftGuard'

    /** Host face captured by {@link apply}; the panel calls commands through it. */
    let host = null

    const DICT = {
      zh: {
        pill: '偏离守卫',
        sessionSwitch: '本会话的偏离守卫',
        startGuard: '启动本会话的偏离守卫',
        stopGuard: '关闭本会话的偏离守卫',
        switchRetry: '状态未确认，点击重试',
        switchSaving: '切换中…',
        switchDenied: '切换未成功，请重新读取状态后再操作',
        switchTimeout: '等待宿主超时，请重新读取开关状态',
        switchLegacy: '请重启 DSH Web 并刷新页面以启用开关',
        switchOn: '开', switchOff: '关', switchRead: '重试',
        paused: '已暂停',
        title: '偏离守卫',
        goalLabel: '度量约束',
        goalPlaceholder: '可粘贴整段任务书；留空则跟随最新人类消息；以「+ 」开头表示追加到已设好的任务书',
        anchorsLabel: '判定锚点',
        anchorsHint: '实心=已在待发上下文命中，划线=未命中',
        subgoalsLabel: '小目标',
        reqTag: '要求',
        banTag: '禁令',
        tagAligned: '语义·相符',
        tagDrifted: '语义·偏离',
        tagJudged: '语义·已判',
        tagPending: '语义·待判',
        tagSkipped: '语义·未送判',
        tagFallback: '语义·降级',
        tagTimeout: '语义·超时',
        tagError: '语义·报错',
        tagInvalid: '语义·不可用',
        tagRaw: '判分',
        floorTag: '做到线 {pct}%',
        doneLabel: '累计',
        bansLabel: '禁令',
        keptLabel: '未违反',
        bansKeptLabel: '未违反禁令',
        unjudgedLabel: '无法判定',
        doneEarlier: '已做',
        omittedNote: '超出上限未纳入 {count} 条（上限 {cap} 条）',
        correctionsMore: '共发出 {total} 条，这里列出最近 {shown} 条',
        correctionReport: '其中 {answered} 条被下一轮结算过：{recovered} 条之后那一轮有进展，{flat} 条之后没有',
        correctionReportIdle: '发出 {sent} 条，还没有一条被下一轮结算过',
        // The lifetime "flat" count and the current streak are two numbers: the
        // second is what the next correction is written from, and it resets.
        narrowingNow: '已连续 {misses} 条纠偏没有改变结果，下一条纠偏只点名一条子目标。',
        narrowingAt: '已连续 {misses} 条纠偏没有改变结果；再累计到 {escalate} 条，纠偏就只点名一条。',
        // The rows above say whether a ban is broken right now; this count is the
        // only one that survives a round, and the stats line prints it.
        forbidViolationsNote: '本会话累计 {count} 次踩到禁止项（每条每轮各计一次，同一轮重读不重计）',
        totalCheckNote: '本会话已判定 {count} 轮（每轮判一次，判过才有这条）',
        scoringBrokenNote: '评分已中断（{at} 起）：守卫此刻没有在工作，下面所有计数停在上一次成功的值。原因：{message}',
        roundTag: '第{round}轮',
        logMore: '共 {total} 条判定，这里列出最近 {shown} 条',
        unmeasuredNote: '抽取不到字面，无法判定',
        judgeSkippedNote: '贴着阈值但没进复核（一次只送几条），仍按词面分',
        judgeFailedNote: '送去复核却没拿到结论（没有可用的模型路由，或调用失败），仍按词面分',
        judgeOffNote: '贴着阈值但没送复核（语义复核关着，或没有可用的路由），仍按词面分',
        judgeSwitchNote: '语义复核这一步关着（subgoalJudge 为 false）：贴着阈值的条目也直接按词面分判定，没有一条会被送出去问一次服务',
        groupRunCount: '小目标复核触发 {triggered} 次，其中 {called} 次真的问了服务（其余命中缓存）',
        groupRunIdle: '小目标复核一次没跑：还没有条目落进阈值 {floor}% ±{band}% 的范围',
        judgeBandNote: '复核只看贴着阈值的条目：覆盖度落在阈值 {floor}% ±{band}% 以内才送去复核，其余直接按词面分判定',
        itemAnchorNote: '逐条覆盖度按每条自身前 {cap} 个词窗算。{count} 条要求被名额截断，最多一条从 {considered} 个里取了 {kept} 个；这个数只是这些词窗的占比，不是整句。',
        previewNote: '尚未评估，下一轮结束后填分数',
        missing: '缺：',
        hitAnchors: '命中',
        judgeNote: '语义复核',
        judgeForbidDone: '守住',
        judgeForbidPartial: '部分涉及',
        judgeForbidMissing: '未提及',
        judgeDone: '做到',
        judgePartial: '部分做到',
        judgeMissing: '没做到',
        correctionLabel: '自动纠偏记录（含推导）',
        reminderLabel: '自动提醒（含推导）',
        remindersMore: '共发出 {total} 条提醒，这里列出最近 {shown} 条',
        reminderHead: '第{round}轮 · 连续 {streak}',
        outcomeTitle: '纠偏之后那一轮做到的小目标数',
        namedReached: ' · 点名「{text}」：这一轮做到了',
        namedMissed: ' · 点名「{text}」：这一轮仍然没做到',
        namedKept: ' · 点名「{text}」：这一轮守住了',
        namedBroken: ' · 点名「{text}」：这一轮没守住',
        missStreakTitle: '连续几轮没有做到这一条',
        forbidStreakTitle: '连续几轮都在违反这一条',
        // The row prints a percentage it took from two counts; the counts are
        // what a reader can check, and they were only in the tooltip.
        hitRatioTitle: '覆盖度是命中锚点数除以锚点总数：{hits}/{anchors}。',
        hitRatioForbidTitle: '违反判断是命中锚点数除以锚点总数：{hits}/{anchors}。',
      anchorsEmpty: '目标里没有可用锚点',
      singleItemNoCorrect: '任务书只切出 1 条可判条目：纠偏要两条以上要求、或一条禁令，所以这条任务只发提醒，不发纠偏。提醒发满之后不再有动作，这不是漏判。',
      anchorsCapped: '锚点取自任务书里 {considered} 个目标词中最重的前 {kept} 个（上限 {cap}），其余 {dropped} 个不参与覆盖度。',
      anchorHeld: '这一轮沿用折叠前的锚点：目标消息被压缩折叠了，守卫按折叠前的任务文本继续量，所以覆盖度不是对现在上下文里的文字算的。',
      windowShared: '顶格覆盖度按最近 {steps} 条消息计算，提问也算在这些消息里。下面每行只算本轮作答，两者分母不同。',
      anchorsPending: '还没读过任何回答，这一条还没有命中或未命中',
      entryStale: '旧任务书',
      carriedTag: '上一轮收尾写好，下一轮才送达',
      carriedTitle: '这条纠偏在上一轮收尾时写好并排进队列，行上的时钟是写好的时刻；模型要到下一轮的第一个请求才读到它。',
      anchorsPendingNote: '这些字面还没被读过：下一轮回答之后才有命中与未命中',
        set: '设定',
        clear: '清除',
        refresh: '刷新',
        close: '关闭',
        derived: '自动（最新人类消息）',
        derivedText: '自动：{text}',
        streak: '连续偏离',
        threshold: '升级阈值',
        coverage: '覆盖度',
        streakOverlap: '连续偏离 {streak} 条，最低 {pct}%，线在 {floor} —— 判定用的是这个数，不是上面的覆盖度',
        shortAnswersNote: '本轮有 {count} 条回答短于 {floor} 字，没计入连续条数（小目标仍算）',
        foldLost: '压缩折叠掉了 {count} 条偏离 —— 连续条数比折叠前少了这么多，不是自己恢复的',
        subgoalsOff: '小目标拆分已按配置关闭（config subgoals: false）——下面没有小目标，是没拆，不是全做到了',
        correctOff: '纠偏已按配置关闭（config correct: false）——纠偏栏空着，不代表这一轮没有偏离',
        turnEndOff: '轮末判定已按配置关闭（config checkOnTurnEnd: false）——停下来的最后一轮不会被评分，「尚未评估」会一直挂着，不是随时会填上',
        recovery: '恢复方式',
        judge: '语义判分',
        compaction: '压缩',
        history: '最近判定',
        contextDriftNote: '累计提醒：连续偏离 0 条；触发它的是窗口——最近 {half} 条以上消息与目标的词面重合度只有 {score}%，低于 {floor}%。{short}',
        contextDriftShort: '本轮 {count} 条回答短于 {chars} 字，不进连续计数，所以「0 条」不等于没偏离。',
        budgetSpent: '这一轮没有提醒：本任务此前已发过 {sent} 条，守卫最多发 {ceiling} 条，之后只判定不再提醒。',
        measuredNext: '下一步量',
        deferredScore: '判定延后到下一个请求开始：这一轮的数字是它结束后的那次请求里算出来的。行上的轮次是它量的那一轮，时间戳是量的时刻。',
        gateHeld: '本轮未完成 {undone} 条，没到 correctAfter {floor} 条的门限，所以只判定不发纠偏。',
        judgeGateNote: '这条升级提醒没有送语义校验：连续 {streak} 条过了升级线，而校验线在 {judgeAfter} 条。',
        compactGateBelow: '这条升级提醒没有压缩：连续 {streak} 条过了升级线，而压缩线在 {compactAfter} 条。',
        compactGateMissing: '这条升级提醒要压缩，但这个环境没有压缩服务，只有提醒生效。',
        compactGateFailed: '这条升级提醒要压缩，调用失败了（{error}），只有提醒生效。',
        compactGateNoReason: '没有给出原因',
        streakReset: '连续偏离从 {from} 条归零：新的人类消息换了任务书，基准与计数一起重设。',
        nextTarget: '下一条纠偏会点名：{text}。',
        nextTargetStreak: '下一条纠偏会点名：{text}——同一条已经连续 {streak} 条偏离。',
        nextTargetFresh: '下一条纠偏会点名：{text}——这一轮才第一次偏离。',
        nextTargetTied: '下一条纠偏会点名：{text}——{count} 条并列最久，按任务书顺序取第一条。',
        itemMoved: '较上轮 {delta}',
        itemMoveTitle: '上一轮同一条要求读到 {previous}；这一格只印本轮的覆盖度，方向由这行补上。',
        empty: '暂无判定记录',
        loading: '读取中…',
        failed: '读取失败',
        routeMissing: '这个宿主没有守卫的状态接口 —— 插件没加载进当前进程，重启 dsh web 后再看',
        saved: '已设定',
        appended: '已追加',
        cleared: '已清除',
        polarityForbid: '禁',
        forbidBroken: '违反',
        forbidClear: '未违反',
        ready: '可用',
        unavailable: '不可用',
        wordScore: '词面判定',
        judgeRouteIncomplete: '语义校验开着，但 judge.provider 与 judge.model 只填了一个：路由不成对，加载时已按关闭处理，这一格印的是词面判定',
        // A route that has only ever fallen back is not ready, whatever the config says.
        judgeDegraded: '回落 {count} 次',
        judgeFallbackAnswers: '回答判分回落 {count} 次',
        judgeFallbackGroup: '小目标复核回落 {count} 次',
        judgeFallbackJoin: '；',
        judgeFlipped: '语义复核把 {count} 条从词面分改成了做到——只看词面会算成没做到。',
        judgeRunIdle: '校验一次没跑：还没有一轮同时过了升级线 {escalate} 条与它自己的校验线 {judgeAfter} 条。',
        judgeRunCount: '校验触发 {triggered} 次，其中 {called} 次真的问了服务（其余命中缓存），判定通过 {passed} 次。',
        judgeWindowNarrower: '语义校验读的窗口比词面分窄：它只看最近 {judgeMaxContext} 条消息，词面分看 {windowSteps} 条。',
        finalNone: '放行',
        finalRemind: '提醒',
        finalEscalate: '升级',
        finalCorrect: '纠偏',
        finalAssess: '已判',
        finalQueued: '待注入',
        pendingNote: '有一条纠偏已排好队，下一次请求送达',
        pendingTitle: '这条纠偏会在下一次请求时送出',
        finalDeferred: '延后',
      },
      en: {
        pill: 'Drift guard',
        sessionSwitch: 'Drift guard for this session',
        startGuard: 'Start drift guard for this session',
        stopGuard: 'Pause drift guard for this session',
        switchRetry: 'Status unknown. Retry',
        switchSaving: 'Saving…',
        switchDenied: 'Switch failed. Refresh the state before trying again',
        switchTimeout: 'Host timed out. Refresh the switch state',
        switchLegacy: 'Restart DSH Web and refresh the page to enable switching',
        switchOn: 'On', switchOff: 'Off', switchRead: 'Retry',
        paused: 'Paused',
        title: 'Drift guard',
        goalLabel: 'Measured constraint',
        goalPlaceholder: 'Paste a whole task description; empty follows the latest human message; start with "+ " to add a line without replacing the book',
        anchorsLabel: 'Anchors',
        anchorsHint: 'Solid = present in the pending context, struck = missing',
        subgoalsLabel: 'Sub-goals',
        reqTag: 'required',
        banTag: 'bans',
        tagAligned: 'semantic · aligned',
        tagDrifted: 'semantic · drifted',
        tagJudged: 'semantic · judged',
        tagPending: 'semantic · pending',
        tagSkipped: 'semantic · not sent',
        tagFallback: 'semantic · fell back',
        tagTimeout: 'semantic · timed out',
        tagError: 'semantic · failed',
        tagInvalid: 'semantic · unusable',
        tagRaw: 'judge',
        floorTag: 'reached at {pct}%',
        doneLabel: 'done',
        bansLabel: 'prohibitions',
        keptLabel: 'kept',
        bansKeptLabel: 'prohibitions kept',
        unjudgedLabel: 'not judgeable',
        doneEarlier: 'done',
        omittedNote: '{count} dropped over the limit of {cap}',
        correctionsMore: '{total} sent in all; the latest {shown} are listed here',
        correctionReport: 'of them {answered} were settled by the round after them: {recovered} moved the total, {flat} did not',
        correctionReportIdle: '{sent} sent; none settled by a round yet',
        narrowingNow: 'The last {misses} correction(s) changed nothing, so the next one names one sub-goal only.',
        narrowingAt: 'The last {misses} correction(s) changed nothing; at {escalate} the next one narrows to one sub-goal.',
        forbidViolationsNote: '{count} prohibition violation(s) this session (once per item per round; a reread of the same round does not add)',
        totalCheckNote: '{count} round(s) judged this session (once per round; the line appears only after one)',
        scoringBrokenNote: 'Scoring has stopped (since {at}): the guard is not running right now and every count below is frozen at its last good value. Cause: {message}',
        roundTag: 'round {round}',
        logMore: '{total} decisions in all; the latest {shown} are listed here',
        unmeasuredNote: 'no usable wording, so not judged',
        judgeSkippedNote: 'against the threshold but past the per-check cap, so the words still decide',
        judgeFailedNote: 'sent for a check that returned no verdict (no usable route, or the call failed), so the words still decide',
        judgeOffNote: 'against the threshold but never sent for a check (it is switched off, or no route is usable), so the words still decide',
        judgeSwitchNote: 'The semantic recheck is switched off (subgoalJudge is false), so an item against the threshold keeps the word score instead of being sent for one',
        groupRunCount: 'The grouped recheck was triggered {triggered} time(s); {called} of those asked the service and the rest hit a cache',
        groupRunIdle: 'The grouped recheck never ran: no item has landed within ±{band}% of the {floor}% line yet',
        judgeBandNote: 'The check covers only the items against the threshold: a ratio within ±{band}% of the {floor}% line is sent for one, and the rest keep the word score',
        itemAnchorNote: 'each row counts its own first {cap} windows: {count} item(s) had more windows than that, the largest {considered} of which kept {kept} — the percentage is that share, not the share of the sentence.',
        previewNote: 'not measured yet; the next round fills the scores',
        missing: 'missing:',
        hitAnchors: 'hit',
        judgeNote: 'semantic check',
        judgeForbidDone: 'kept',
        judgeForbidPartial: 'partly touched',
        judgeForbidMissing: 'not mentioned',
        judgeDone: 'done',
        judgePartial: 'partial',
        judgeMissing: 'missing',
        correctionLabel: 'Automatic corrections (with derivation)',
        reminderLabel: 'Automatic reminders (with derivation)',
        remindersMore: '{total} sent in all; the latest {shown} are listed here',
        reminderHead: 'round {round} · streak {streak}',
        outcomeTitle: 'what the round after this correction reached',
        namedReached: ' · asked for "{text}": reached this round',
        namedMissed: ' · asked for "{text}": still not reached',
        namedKept: ' · asked to keep "{text}": kept this round',
        namedBroken: ' · asked to keep "{text}": broken this round',
        missStreakTitle: 'scored rounds in a row that missed this item',
        forbidStreakTitle: 'scored rounds in a row that broke this item',
        hitRatioTitle: 'the ratio is the anchors present over the anchors tested: {hits}/{anchors}.',
        hitRatioForbidTitle: 'the violation is the anchors asserted over the anchors tested: {hits}/{anchors}.',
        anchorsEmpty: 'The goal yielded no anchors',
        singleItemNoCorrect: 'the brief cuts into one scorable item: a correction needs two or more requirements or one prohibition, so this task stops at reminders, and the silence after the reminder budget is spent follows from that rule rather than from a missed verdict',
        anchorsCapped: 'the anchors are the {kept} heaviest of {considered} brief terms (capped at {cap}); the other {dropped} do not count toward coverage',
        anchorHeld: 'This round held the pre-fold anchor: the task message was folded into a summary, so coverage measures the task text from before the fold, not what the context holds now.',
        windowShared: 'The cell above counts the last {steps} messages. Each row below counts this round only, so the denominators differ.',
      anchorsPending: 'no answer read yet, so this is neither a hit nor a miss',
      entryStale: 'earlier brief',
      carriedTag: 'written at the previous turn end, delivered on the next request',
      carriedTitle: 'This correction was written and queued when the previous round ended, so the clock is when it was written; the model read it in the first request of the next round.',
      anchorsPendingNote: 'these strings have not been read yet: hits and misses arrive with the next answer',
        set: 'Set',
        clear: 'Clear',
        refresh: 'Refresh',
        close: 'Close',
        derived: 'Automatic (latest human message)',
        derivedText: 'Automatic: {text}',
        streak: 'Drift streak',
        threshold: 'Escalates at',
        coverage: 'Coverage',
        streakOverlap: '{streak} drifting answers, lowest {pct}%, the line at {floor} — this is what the check measured, not the coverage above',
        shortAnswersNote: '{count} answers this round were shorter than {floor} characters and did not join the streak, though the sub-goals still scored them',
        foldLost: 'compaction folded away {count} drifting answer(s) — the streak is shorter than it was, and nothing recovered',
        subgoalsOff: 'Sub-goal splitting is switched off in config (subgoals: false) — the empty list below means nothing was split, not that everything was reached',
        correctOff: 'Corrections are switched off in config (correct: false) — an empty list here does not mean the round did not drift',
        turnEndOff: 'The round-end pass is switched off in config (checkOnTurnEnd: false) — a round that stops is never scored, so "not measured yet" stays on screen rather than filling in',
        recovery: 'Recovery',
        judge: 'Semantic check',
        compaction: 'Compaction',
        history: 'Recent decisions',
        contextDriftNote: 'Window reminder: no answer is drifting on its own; the window is. The last {half} or more messages overlap the task at {score}%, below the {floor}% line. {short}',
        contextDriftShort: '{count} answers this round were shorter than {chars} characters and never entered the streak, so "0" does not mean nothing drifted.',
        budgetSpent: 'No reminder this round: {sent} already sent for this task, of the {ceiling} the guard sends; past that it only records the verdict.',
        measuredNext: 'measured next step',
        deferredScore: 'Scoring is deferred: a round is measured at the start of the next request, so a row carries the round it measured and the clock time of that moment.',
        gateHeld: 'This round left {undone} unfinished, below the correctAfter line of {floor}, so it recorded the verdict and sent no correction.',
        judgeGateNote: 'This escalation went out without a semantic check: {streak} drifting answers pass the escalation line, and the check runs from {judgeAfter}.',
        compactGateBelow: 'This escalation did not fold anything: {streak} drifting answers pass the escalation line, and the fold runs from {compactAfter}.',
        compactGateMissing: 'This escalation asked for a fold, but this deployment installs no compaction service, so the reminder is all that went out.',
        compactGateFailed: 'This escalation asked for a fold and the call failed ({error}), so the reminder is all that went out.',
        compactGateNoReason: 'no reason given',
        streakReset: 'The run of {from} drifting answers ended at zero: a new human message replaced the task, so the ruler and the count restarted together.',
        nextTarget: 'The next correction will name {text}.',
        nextTargetStreak: 'The next correction will name {text}: that same requirement has drifted {streak} answers running.',
        nextTargetFresh: 'The next correction will name {text}: this is the first answer it drifted on.',
        nextTargetTied: 'The next correction will name {text}: {count} requirements share the longest miss, so the first in brief order is taken.',
        itemMoved: '{delta} since the last round',
        itemMoveTitle: 'The last round read {previous} for this same requirement; the cell holds only this round, so this line carries the direction.',
        empty: 'No decisions recorded yet',
        loading: 'Reading…',
        failed: 'Read failed',
        routeMissing: 'This host has no drift-guard status route — the plugin is not loaded in that process; restart dsh web and look again',
        saved: 'Goal set',
        appended: 'Line added',
        cleared: 'Cleared',
        polarityForbid: 'forbid',
        forbidBroken: 'violated',
        forbidClear: 'clear',
        ready: 'ready',
        unavailable: 'unavailable',
        wordScore: 'word score',
        judgeRouteIncomplete: 'The semantic check is on, but only one of judge.provider and judge.model is set: an unpaired route is treated as off at load, so this cell shows the word score',
        judgeDegraded: 'fell back {count}\u00d7',
        judgeFallbackAnswers: 'answer judge fell back {count}\u00d7',
        judgeFallbackGroup: 'item recheck fell back {count}\u00d7',
        judgeFallbackJoin: '; ', 
        judgeFlipped: 'The recheck turned {count} items from a word-score miss into done, which the word score alone would have counted as missing.',
        judgeRunIdle: 'The check has not run yet: no round has passed both the escalation line of {escalate} and its own line of {judgeAfter}.',
        judgeRunCount: 'The check was triggered {triggered} time(s); {called} of them asked the service (the rest reused a verdict), and {passed} came back aligned.',
        judgeWindowNarrower: 'The semantic check reads a narrower window than the word score: it sees the last {judgeMaxContext} messages, where the word score sees {windowSteps}.',
        finalNone: 'pass',
        finalRemind: 'remind',
        finalEscalate: 'escalate',
        finalCorrect: 'corrected',
        finalAssess: 'judged',
        finalQueued: 'queued',
        pendingNote: 'a correction is queued for the next request',
        pendingTitle: 'this correction ships with the next request',
        finalDeferred: 'deferred',
      },
    }

    const FINAL_TONE = {
      none: 'muted',
      remind: 'warn',
      escalateRemind: 'danger',
      correct: 'danger',
      queued: 'warn',
      assess: 'muted',
      deferred: 'muted',
      'deferred-to-next-step': 'muted',
    }

    const CSS = `
      .dg-root{position:relative;display:inline-flex;align-items:center;gap:6px}
      .dg-root>.dg-pill{white-space:nowrap}
      .dg-root .dg-switch{display:inline-grid;grid-template-columns:30px auto;column-gap:4px;align-items:center;flex:none;height:22px;border:0;padding:0;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary,inherit);font-size:var(--dsw-font-xxs-12,12px);white-space:nowrap}
      .dg-switch>span{grid-area:1/2}
      .dg-switch[data-unknown]::after{justify-self:center}
      .dg-switch::before,.dg-switch::after{content:'';grid-area:1/1;border-radius:999px}
      .dg-switch::before{height:16px;background:var(--dsw-alias-label-tertiary,#818995)}
      .dg-switch::after{width:12px;height:12px;margin:2px;background:white}
      .dg-switch[aria-checked=true]::before{background:var(--dsw-alias-border-selected,#4d6bfe)}
      .dg-switch[aria-checked=true]::after{justify-self:end}
      .dg-switch:disabled{opacity:.55;cursor:wait}
      .dg-switch:focus-visible{outline:2px solid var(--dsw-alias-border-selected,#4d6bfe);outline-offset:1px}
      .dg-pill{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 9px;border-radius:11px;
        border:1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14));background:transparent;color:var(--dsw-alias-label-secondary, #4e5561);
        font-family:var(--dsw-font-family, system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif);font-size:var(--dsw-font-xxs-12, 12px);line-height:1;cursor:pointer;
        transition:background .12s ease,color .12s ease,border-color .12s ease}
      .dg-pill:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,0.05));color:var(--dsw-alias-label-primary, #1f2329)}
      .dg-pill[data-open]{border-color:var(--dsw-alias-border-selected, #4d6bfe);color:var(--dsw-alias-label-primary, #1f2329)}
      .dg-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary, #1f9d55);flex:none}
      .dg-dot[data-tone=warn]{background:var(--dsw-alias-state-warn-primary, #c47b00)}
      .dg-dot[data-tone=danger]{background:var(--dsw-alias-state-error-primary, #d93026)}
      .dg-dot[data-tone=muted]{background:var(--dsw-alias-label-tertiary, #6b7480)}
      .dg-panel{width:344px;max-height:min(64vh,460px);display:flex;flex-direction:column;
        border-radius:var(--dsw-radius-lg, 12px);border:1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14));
        background:var(--dsw-alias-bg-base, #ffffff);color:var(--dsw-alias-label-primary, #1f2329);
        box-shadow:0 10px 32px rgba(0,0,0,.18);font-family:var(--dsw-font-family, system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif);font-size:var(--dsw-font-xxs-12, 12px)}
      .dg-head{display:flex;align-items:center;gap:8px;padding:9px 10px 8px 12px;
        border-bottom:1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.08))}
      .dg-title{flex:1;font-size:var(--dsw-font-xs-13, 13px);font-weight:600}
      .dg-icon{border:none;background:transparent;color:var(--dsw-alias-label-tertiary, #6b7480);cursor:pointer;
        border-radius:var(--dsw-radius-xs, 6px);padding:3px 6px;font:inherit;line-height:1}
      .dg-icon:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,0.05));color:var(--dsw-alias-label-primary, #1f2329)}
      .dg-body{padding:10px 12px 12px;overflow-y:auto;display:flex;flex-direction:column;gap:10px}
      .dg-label{color:var(--dsw-alias-label-tertiary, #6b7480);font-size:var(--dsw-font-xxs-12, 12px)}
      .dg-goalRow{display:flex;gap:6px}
      .dg-input{flex:1;min-width:0;height:26px;padding:0 8px;border-radius:var(--dsw-radius-sm, 8px);
        border:1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14));background:var(--dsw-alias-bg-layer-2, #ffffff);
        color:var(--dsw-alias-label-primary, #1f2329);font:inherit}
      .dg-input:focus{outline:none;border-color:var(--dsw-alias-border-selected, #4d6bfe)}
      .dg-area{height:auto;min-height:46px;padding:6px 8px;resize:vertical;
        font-family:inherit;line-height:1.45;white-space:pre-wrap}
      .dg-anchors{display:flex;flex-wrap:wrap;gap:4px}
      .dg-chip{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
        padding:1px 6px;border-radius:var(--dsw-radius-xs, 4px);font-size:var(--dsw-font-xxs-12, 12px);
        background:var(--dsw-alias-bg-layer-2, #f2f3f5);color:var(--dsw-alias-label-secondary, #4b5563);
        border:1px solid var(--dsw-alias-border-l2, #e5e7eb)}
      .dg-chip[data-hit="1"]{background:var(--dsw-alias-state-business-primary, #e8edff);
        color:var(--dsw-alias-brand-text, #2b3f9e);border-color:var(--dsw-alias-border-selected, #4d6bfe)}
      .dg-chip[data-hit="0"]{opacity:.55;text-decoration:line-through}
      .dg-chip[data-hit="none"]{opacity:.75;font-style:italic}
      .dg-stale{margin-left:6px;padding:0 4px;border-radius:3px;
        background:var(--dsw-alias-fill-secondary, #f2f3f5);color:var(--dsw-alias-label-tertiary, #6b7480);font-size:10px}
      .dg-correct[data-stale="1"]>.dg-correctTime{opacity:.7}
      .dg-carried{margin-left:6px;color:var(--dsw-alias-label-quaternary, #8b939e);font-size:10px}
      .dg-btn{height:26px;padding:0 10px;border-radius:var(--dsw-radius-sm, 8px);cursor:pointer;font:inherit;
        border:1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14));background:transparent;color:var(--dsw-alias-label-primary, #1f2329)}
      .dg-btn:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,0.05))}
      .dg-btn:focus-visible{outline:2px solid var(--dsw-alias-border-selected, #4d6bfe);outline-offset:1px}
      /* The fill is a theme token, so the label must be one too: the primary fill is
         near-black in light and near-white in dark, and a fixed white label vanished
         on the dark one. The label-primary-foreground token is the paired reading
         colour, so the label tracks whichever fill the theme picked. */
      .dg-btn[data-primary]{background:var(--dsw-alias-button-primary-fill, #4d6bfe);border-color:transparent;color:var(--dsw-alias-label-primary-foreground, #fff)}
      .dg-btn[data-primary]:hover{background:var(--dsw-alias-button-primary-hover, #3f5ae0)}
      .dg-btn:disabled{opacity:.5;cursor:default}
      .dg-current{display:flex;align-items:baseline;gap:6px}
      .dg-currentText{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
        color:var(--dsw-alias-label-secondary, #4e5561)}
      .dg-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 12px}
      .dg-cell{display:flex;align-items:baseline;gap:6px;min-width:0}
      .dg-cellK{color:var(--dsw-alias-label-tertiary, #6b7480)}
      .dg-cellV{color:var(--dsw-alias-label-primary, #1f2329);font-variant-numeric:tabular-nums}
      .dg-meter{height:4px;border-radius:2px;background:var(--dsw-alias-border-l1, rgba(0,0,0,0.08));overflow:hidden}
      .dg-meterFill{height:100%;background:var(--dsw-alias-state-business-primary, #4d6bfe);transition:width .2s ease}
      .dg-meterFill[data-tone=warn]{background:var(--dsw-alias-state-warn-primary, #c47b00)}
      .dg-meterFill[data-tone=danger]{background:var(--dsw-alias-state-error-primary, #d93026)}
      .dg-sub{display:flex;flex-direction:column;gap:3px}
      .dg-subList{display:flex;flex-direction:column;gap:2px}
      .dg-subRow{display:flex;align-items:baseline;gap:6px;font-size:var(--dsw-font-xxs-12, 12px);
        color:var(--dsw-alias-label-secondary)}
      .dg-subRow[data-on="1"]{color:var(--dsw-alias-label-primary)}
      .dg-subRow[data-on="0"] .dg-subMark{opacity:.5}
      .dg-subMark{width:10px;flex:none;color:var(--dsw-alias-state-success-primary, #1a7f37)}
      .dg-subRow[data-on="0"] .dg-subMark{color:var(--dsw-alias-label-tertiary)}
      .dg-subRow[data-violated="1"] .dg-subMark{color:var(--dsw-alias-state-error-primary, #d93026);opacity:1}
      .dg-subRow[data-forbid="1"] .dg-subText{font-style:italic}
      .dg-subDone{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px}
      .dg-subWhy{padding:0 0 2px 16px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.35}
      .dg-rowWhy{padding:2px 0 4px 6px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4}
      .dg-subText{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dg-subPct{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}
      .dg-subMiss{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-state-warn-primary, #b26a00)}
      .dg-subMove{flex:none;font-variant-numeric:tabular-nums;font-size:11px;color:var(--dsw-alias-label-tertiary)}
      .dg-subHits{flex:none;font-variant-numeric:tabular-nums;font-size:11px;color:var(--dsw-alias-label-quaternary)}
      .dg-subMove[data-dir="up"]{color:var(--dsw-alias-state-success-primary, #1a7f37)}
      .dg-subMove[data-dir="down"]{color:var(--dsw-alias-state-warn-primary, #b26a00)}
      .dg-correct{border-radius:var(--dsw-radius-sm, 6px);background:var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.03));
        padding:4px 6px}
      .dg-correctHead{cursor:pointer;user-select:none}.dg-correctGroup{display:flex;flex-direction:column;gap:4px}.dg-correctTime{cursor:pointer;font-variant-numeric:tabular-nums;font-size:11px;opacity:.72;padding:2px 0}.dg-correctTime:hover{opacity:1}.dg-correct[open]>.dg-correctTime{opacity:.9}.dg-correct[data-outcome="good"]>.dg-correctTime{color:var(--dsw-alias-state-success-primary,#1a7f37);opacity:.95}.dg-correct[data-outcome="flat"]>.dg-correctTime{color:var(--dsw-alias-state-warn-primary,#b26a00);opacity:.95}.dg-correct[data-outcome="queued"]>.dg-correctTime{color:var(--dsw-alias-state-warn-primary,#b26a00);opacity:.95;font-style:italic}
      .dg-correctBody{margin:4px 0 0;max-height:170px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;
        font-size:var(--dsw-font-xxs-12, 12px);line-height:1.45;color:var(--dsw-alias-label-secondary);
        font-family:var(--dsw-font-family)}
      .dg-log{display:flex;flex-direction:column;gap:1px}
      .dg-row{display:flex;align-items:center;gap:6px;padding:3px 0;border-bottom:1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.08))}
      .dg-row:last-child{border-bottom:none}
      .dg-rowT{color:var(--dsw-alias-label-caption, #8a8f99);font-variant-numeric:tabular-nums;width:52px;flex:none}
      .dg-rowS{color:var(--dsw-alias-label-secondary, #4e5561);font-variant-numeric:tabular-nums;flex:1;min-width:0;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dg-tag{flex:none;padding:1px 6px;border-radius:9px;font-size:var(--dsw-font-xxs-12, 12px);
        border:1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14));color:var(--dsw-alias-label-secondary, #4e5561)}
      .dg-tag[data-tone=warn]{color:var(--dsw-alias-state-warn-primary, #c47b00);border-color:var(--dsw-alias-state-warn-primary, #c47b00)}
      .dg-tag[data-tone=danger]{color:var(--dsw-alias-state-error-primary, #d93026);border-color:var(--dsw-alias-state-error-primary, #d93026)}
      .dg-note{color:var(--dsw-alias-label-tertiary, #6b7480)}
      .dg-note[data-tone=error]{color:var(--dsw-alias-state-error-primary, #d93026)}
      .dg-note[data-tone=warn]{color:var(--dsw-alias-state-warn-primary, #b26a00)}
    `

    const NOOP_SELECTOR = () => undefined

    // Status is a plain GET, not a command. Commands are appended to the session
    // log and rendered into the transcript, so a panel that read status through
    // one would print a command card into the conversation on every refresh.
    const STATUS_URL = '/drift-guard/status'

    async function bounded(request) {
      let timer
      try {
        return await Promise.race([request, new Promise((_, reject) => {
          timer = window.setTimeout(() => reject(new Error('switchTimeout')), 5000)
        })])
      } finally {
        window.clearTimeout(timer)
      }
    }

    async function switchCommand(sessionId, mode) {
      const line = mode ? `/drift-guard-switch ${mode}` : '/drift-guard-switch'
      const reply = await bounded(host.commands.execute(sessionId, line, []))
      const result = reply.value?.result
      if (reply.ok && !result) throw new Error('switchLegacy')
      if (!reply.ok || result.kind !== 'success' || !['on', 'off'].includes(result.text)
          || (mode && result.text !== mode)) throw new Error('switchDenied')
      return result.text === 'on'
    }

    /** Read the status document of one session from the Host. */
    async function readStatus(sessionId) {
      const response = await window.fetch(`${STATUS_URL}?session=${encodeURIComponent(sessionId)}`, {
        signal: AbortSignal.timeout(5000),
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      if (response.ok === false) {
        // A 404 is a different fact from a 500: the route does not exist in this
        // host, so the plugin is not in the running process, while any other code
        // means it is there and failed. Keeping the code lets the panel say which.
        const failure = new Error(`status ${response.status}`)
        failure.status = response.status
        throw failure
      }
      const body = await response.json()
      return body !== null && typeof body === 'object' ? body : null
    }

    /**
     * Text for a failed status read. A 404 means the route is absent from this
     * host, which reads as "not loaded" rather than a transient failure, and the
     * panel is the only place that can say so: an empty panel looks the same as
     * a host that never had the plugin.
     * @param {unknown} failure The thrown error.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} One line naming the cause.
     */
    function statusFailureText(failure, t) {
      const code = failure !== null && typeof failure === 'object' ? failure.status : undefined
      if (code === 404) return t('routeMissing')
      const message = failure instanceof Error ? failure.message : String(failure)
      return `${t('failed')}: ${message}`
    }

    /** Streak tone: the same two thresholds the host uses to escalate. */
    // Compaction is a capability the Host may not have. Showing the configured
    // mode alone would claim a recovery the guard cannot perform, so the cell
    // names the degradation instead.
    function recoveryLabel(config, status, t) {
      const mode = String(config?.recovery ?? '\u2014')
      if (mode !== 'compact' || status?.compaction === 'ready') return mode
      return `${mode} ${t('unavailable')}`
    }

    /**
     * Lines for scoring features a deployment switched off. An empty sub-goal
     * list or an empty correction list reads the same whether nothing drifted or
     * the check never ran, so the panel has to say which one is the case.
     */
    function offNotes(status, t) {
      const config = status?.config ?? null
      const notes = []
      if (config?.subgoals === false) notes.push(t('subgoalsOff'))
      if (config?.correct === false) notes.push(t('correctOff'))
      if (config?.checkOnTurnEnd === false) notes.push(t('turnEndOff'))
      return notes
    }

    /**
     * A line naming answers the streak skipped for being too short. A streak of
     * zero reads as "nothing drifted" whether or not any answer was long enough
     * to be scored, and this is what separates the two cases.
     */
    function shortAnswersNote(last, config, t) {
      const count = Number(last?.shortAnswers ?? 0)
      const floor = Number(config?.minAnswerChars)
      if (!(count > 0) || !Number.isFinite(floor)) return ''
      return fill(t('shortAnswersNote'), { count, floor })
    }

    /**
     * A line naming borderline items the check was never asked about. Two notes
     * already cover the items a cap left out and the items a failed call left
     * unread; a third reason is a check that never ran. Without it, a row with no
     * verdict reads as one the check cleared, and an empty list of "near the
     * threshold" reads as "nothing was near".
     * @param {object|null} subgoals Sub-goal report from the status route.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when nothing was left out.
     */
    function judgeOffNote(subgoals, t) {
      const count = Number(subgoals?.judgeOff ?? 0)
      if (!(count > 0)) return ''
      return `${t('judgeOffNote')} ${count}`
    }

    /**
     * Whether a semantic recheck runs at all here.
     *
     * The notes beside this one count items left on the word score, and two of
     * them read "switched off, or no usable route" — one count, two causes.
     * With the switch off nothing is sent, so the band never picks anything and
     * its rule has to stay off the page too.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when the recheck is on.
     */
    function judgeSwitchNote(config, t) {
      if (config?.subgoalJudge !== false) return ''
      return t('judgeSwitchNote')
    }

    /**
     * How often the grouped recheck ran, and how often it reached a service.
     *
     * Its fallback count says how many checks came back empty, so a check that
     * failed and a check that was never started print the same nothing. The
     * answer judge already reports its trigger count; this side did not, and
     * one number cannot describe both a scheduled check and a real call.
     * @param {object} status Status document from the route.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when nothing is known.
     */
    function groupRunNote(status, config, t) {
      // A switched-off recheck has its own line, and so has a missing route.
      if (config?.subgoalJudge !== true) return ''
      if (status?.judge === 'word-score') return ''
      const checks = status?.judgeChecks
      const triggered = Number(checks?.groupTriggered)
      if (!Number.isFinite(triggered)) return ''
      if (triggered > 0) {
        return fill(t('groupRunCount'), {
          triggered,
          called: Number.isFinite(Number(checks?.groupCalled)) ? Number(checks.groupCalled) : 0,
        })
      }
      const floor = Number(config?.subgoalMinCoverage)
      const band = Number(config?.subgoalJudgeBand)
      if (!Number.isFinite(floor) || !Number.isFinite(band)) return ''
      return fill(t('groupRunIdle'), { floor: percentOf(floor), band: percentOf(band) })
    }

    /**
     * The band that decides which items a recheck even sees.
     *
     * The notes beside this one say how many items stayed on the word score and
     * why, and the word score is least decisive near the threshold — "near"
     * being `subgoalJudgeBand` around `subgoalMinCoverage`. Neither number
     * appears in those notes, so the count reads as an arbitrary subset. The
     * correction body carries the band, but only once a verdict was written.
     * @param {object} subgoals Sub-goal report from the status route.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when no item was rechecked.
     */
    function judgeBandNote(subgoals, config, t) {
      // The band says who would be sent; with the recheck off, nobody is.
      if (config?.subgoalJudge === false) return ''
      const floor = Number(config?.subgoalMinCoverage)
      const band = Number(config?.subgoalJudgeBand)
      if (!Number.isFinite(floor) || !Number.isFinite(band)) return ''
      const skipped = Number(subgoals?.judgeSkipped ?? 0)
      const failed = Number(subgoals?.judgeFailed ?? 0)
      const off = Number(subgoals?.judgeOff ?? 0)
      const judged = Array.isArray(subgoals?.items) && subgoals.items.some((item) => item?.judged !== undefined)
      if (!(skipped > 0 || failed > 0 || off > 0 || judged)) return ''
      return fill(t('judgeBandNote'), { floor: percentOf(floor), band: percentOf(band) })
    }

    /**
     * How much of each sub-goal the row's ratio was taken from.
     *
     * A row's coverage is a ratio over the item's own anchor windows, and the
     * per-item slots hold only the heaviest few — a fifty-window sentence is
     * measured on eight of them. The list is the one place that says so, because
     * a row that prints `50%` next to a sentence reads as half of the sentence.
     * @param {object|null} subgoals Sub-goal report from the status route.
     * @param {object|null} config Status `config` block, for the per-item cap.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when every item kept its pool.
     */
    function itemAnchorNote(subgoals, config, t) {
      const items = Array.isArray(subgoals?.items) ? subgoals.items : []
      const capped = items.filter((item) => Number.isFinite(item?.considered) && Number.isFinite(item?.anchors) && item.considered > item.anchors)
      if (capped.length === 0) return ''
      const worst = capped.reduce((top, item) => (item.considered > top.considered ? item : top), capped[0])
      const cap = Number(config?.subgoalMaxAnchors)
      return fill(t('itemAnchorNote'), {
        count: capped.length,
        cap: Number.isFinite(cap) ? cap : '\u2014',
        considered: worst.considered,
        kept: worst.anchors,
      })
    }

    /**
     * What the goal cell prints: the pinned goal's text, or the brief the guard
     * derived from the latest human message. The derived text travels in the
     * sub-goal report (`goal`) and, before anything is scored, in the anchor
     * report; without it the cell could only say "automatic" while the guard
     * was already measuring a specific paragraph.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Goal text, or the derived label when no text is known.
     */
    function goalTextOf(status, t) {
      const pinned = status?.goal
      if (pinned !== null && pinned !== undefined) return typeof pinned.text === 'string' ? pinned.text : t('derived')
      const report = status?.subgoals
      const measured = typeof report?.goal === 'string' && report.goal.trim().length > 0
        ? report.goal
        : typeof status?.anchors?.goal === 'string' && status.anchors.goal.trim().length > 0 ? status.anchors.goal : null

      return measured === null ? t('derived') : fill(t('derivedText'), { text: measured })
    }

    /**
     * Why a one-item brief never corrects.
     *
     * A correction lists what is still missing and names the next item to do,
     * which needs two requirements or a prohibition to choose from. A brief that
     * cuts into one requirement therefore stops at reminders, and every later row
     * says no action: without this line the plateau reads as a verdict the guard
     * failed to act on.
     * @param {object|null} subgoals Sub-goal report from the status route.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when a correction is possible.
     */
    function singleItemNote(subgoals, t) {
      if (subgoals?.correctable !== false) return ''
      const total = Number(subgoals?.total)
      if (!Number.isFinite(total) || total !== 1) return ''

      return t('singleItemNoCorrect')
    }

    /**
     * The count limit on sub-goals. The panel used to report only how many
     * pieces were dropped, so a reader could not tell what the limit was or
     * that it is a setting rather than a property of that brief.
     * @param {object | null | undefined} subgoals Sub-goal report from the host.
     * @param {object | null | undefined} config Host config block.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Note naming the dropped count and the limit, or '' when nothing was dropped.
     */
    function omittedNote(subgoals, config, t) {
      const dropped = Number(subgoals?.omitted ?? 0)
      if (!Number.isFinite(dropped) || dropped <= 0) return ''
      const limit = Number(config?.subgoalMaxCount)
      return fill(t('omittedNote'), { count: dropped, cap: Number.isFinite(limit) && limit > 0 ? limit : '\u2014' })
    }

    /**
     * Which of the two semantic checks fell back. The cell reports them
     * together, and a bare count could not say whether the answers went
     * unjudged or the borderline items did.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} One clause per check that fell back, or '' when neither did.
     */
    function judgeDetail(status, t) {
      const counts = status?.judgeChecks
      if (counts === null || counts === undefined) return ''
      const answers = Number(counts.answerFallback ?? 0)
      const group = Number(counts.groupFallback ?? 0)
      const parts = []
      if (answers > 0) parts.push(fill(t('judgeFallbackAnswers'), { count: answers }))
      if (group > 0) parts.push(fill(t('judgeFallbackGroup'), { count: group }))
      return parts.join(t('judgeFallbackJoin'))
    }

    /**
     * How close the correction is to narrowing to one item. The tally above
     * counts every correction that went flat, and it never falls back; this one
     * counts a run of them and resets the moment one moves something, which is
     * the count the next correction is written from.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Note naming the run and the limit, or '' when the last correction moved something.
     */
    function narrowingNote(status, t) {
      const misses = Number(status?.correctionMisses ?? 0)
      if (!Number.isFinite(misses) || misses <= 0) return ''
      const escalate = Number(status?.config?.correctEscalateAfter)
      if (!Number.isFinite(escalate) || escalate <= 0) return ''
      return fill(t(misses >= escalate ? 'narrowingNow' : 'narrowingAt'), { misses, escalate })
    }

    /**
     * How many broken prohibitions this session has piled up. The sub-goal rows
     * say whether a ban is broken *now* — one mark per item, which the round
     * overwrites as the answer changes — so a reader watching the rows sees a
     * violation clear and cannot tell whether the session ever broke a ban.
     * The tally is the only place that outlives a single round: it advances once
     * per item per round and only resets with a new brief, and the slash command
     * prints it while the panel had no line for it.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Note naming the cumulative violation count, or '' when none was counted.
     */
    function forbidViolationNote(status, t) {
      const broken = Number(status?.stats?.forbidViolations ?? 0)
      if (!Number.isFinite(broken) || broken <= 0) return ''
      // A session whose brief names no prohibition can still carry a count from an
      // earlier brief that did; the number is real either way, and the sentence
      // says "this session" so it is not read as a verdict on the current brief.
      return fill(t('forbidViolationsNote'), { count: broken })
    }

    /**
     * How many rounds this session has been judged. Every other number on the
     * panel counts drift, corrections or violations; none of them says whether
     * the guard ran at all, so a session whose scoring stopped and a session
     * with nothing to report read the same. The slash line printed this count
     * and the page had no word for it. A zero stays silent: before the first
     * answer there is nothing to report.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Note naming the number of judgements, or '' when none has run.
     */
    function totalCheckNote(status, t) {
      const checks = Number(status?.stats?.totalCheck ?? 0)
      if (!Number.isFinite(checks) || checks <= 0) return ''
      return fill(t('totalCheckNote'), { count: checks })
    }

    /**
     * A scoring outage that is still open. Every tally on this panel is written
     * by a scored round, so while the reads are throwing they all freeze at
     * their last value — a guard that has stopped looks exactly like a session
     * that never drifted. The slash command warns once in the log; the panel had
     * no word for it, so a reader of the page alone could not tell the guard was
     * dead. The status carries the live fact as `scoring`; `null` means scoring
     * is working (or was never tried), and any other value names the outage with
     * the time it began so a stale line cannot pass for a current one.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Note naming the open scoring outage, or '' when none is open.
     */
    function scoringBrokenNote(status, t) {
      const scoring = status?.scoring
      if (scoring == null || typeof scoring !== 'object') return ''
      // The host always writes the failure detail, so an empty string here is an
      // object that carries no outage: printing its frame would say "stopped
      // (since ):" with nothing after it.
      const message = typeof scoring.message === 'string' ? scoring.message : ''
      if (message === '') return ''
      const at = clockOf(scoring.at)
      return fill(t('scoringBrokenNote'), { at, message })
    }

    /**
     * Items the recheck turned into done. The word score counted them as
     * missing, so a reader who only sees the final tally cannot tell the check
     * changed anything.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Note naming how many items the recheck turned, or '' when it turned none.
     */
    function judgeFlipNote(status, t) {
      const flipped = Number(status?.judgeChecks?.groupFlipped ?? 0)
      if (!Number.isFinite(flipped) || flipped <= 0) return ''
      return fill(t('judgeFlipped'), { count: flipped })
    }

    /**
     * How often the semantic check actually ran. `ready` says a route exists,
     * not that the check has been asked: a session that never reached the check
     * and one whose check cleared three answers read the same on that cell, and
     * the tally had no outlet for either count.
     * @param {object | null | undefined} status Status document from the host.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Note naming the runs, or '' when no route exists.
     */
    function judgeRunNote(status, t) {
      const stats = status?.stats ?? {}
      if (status?.judge === 'word-score') return ''
      if (typeof stats.judgeTriggered !== 'number') return ''
      const triggered = Number(stats.judgeTriggered)
      if (triggered > 0) {
        return fill(t('judgeRunCount'), {
          triggered,
          called: Number(stats.judgeCalled ?? 0),
          passed: Number(stats.judgePassed ?? 0),
        })
      }
      const escalate = Number(status?.config?.escalateAfter ?? 0)
      const judgeAfter = Number(status?.config?.judgeAfter ?? 0)
      if (!Number.isFinite(escalate) || escalate <= 0) return ''
      if (!Number.isFinite(judgeAfter) || judgeAfter <= 0) return ''
      return fill(t('judgeRunIdle'), { escalate, judgeAfter })
    }

    /**
     * The answer-level check is handed fewer messages than the word score reads,
     * so a verdict it reaches rests on less context than the ratio beside it.
     * @param {object} status Status payload.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The note, or an empty string when no check ran or the two windows match.
     */
    function judgeWindowNote(status, t) {
      const stats = status?.stats ?? {}
      if (status?.judge === 'word-score') return ''
      if (Number(stats.judgeCalled ?? 0) <= 0) return ''
      const judgeMaxContext = Number(status?.config?.judgeMaxContext)
      const windowSteps = Number(status?.config?.windowSteps)
      if (!Number.isFinite(judgeMaxContext) || judgeMaxContext <= 0) return ''
      if (!Number.isFinite(windowSteps) || windowSteps <= 0) return ''
      if (judgeMaxContext >= windowSteps) return ''

      return fill(t('judgeWindowNarrower'), { judgeMaxContext, windowSteps })
    }

    /**
     * One cell prints `word score` for two unrelated histories: a check turned
     * off in the config, and a check turned on with half a route, which load
     * treats as off. The second one is a misconfiguration the reader can fix,
     * and nothing else on the page says which of the two they are looking at.
     * @param {object} status Status payload.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The note, or an empty string unless an on-switch meets a half route.
     */
    function judgeRouteNote(status, t) {
      if (status?.config?.judgeEnabled !== true) return ''
      if (status?.config?.judgeHalfRoute !== true) return ''
      return t('judgeRouteIncomplete')
    }

    /**
     * Percent text for a 0..1 ratio, keeping a tenth when the ratio is not a whole
     * percent. The row's mark and its number have to agree: a rounded-up 38% next
     * to a row that missed a 38% threshold reads as a bug in the score.
     */
    function percentOf(value) {
      const tenths = Math.floor(value * 1000) / 10
      return Number.isInteger(tenths) ? `${tenths}` : tenths.toFixed(1)
    }

    /**
     * The line a requirement is judged against, as a suffix for the sub-goal
     * header. The rows print a percentage each and a mark beside it, and the
     * threshold that turned one into the other appeared nowhere: a reader saw
     * two thirds done at 34% and had no way to tell why the third was not. A
     * brief of prohibitions has no ratio to divide, so it gets no line.
     * @param {object} subgoals Sub-goal report from the status route.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} Suffix beginning with the separator, or an empty string.
     */
    function floorSuffix(subgoals, config, t) {
      if (Number(subgoals?.requires) === 0) return ''
      const floor = Number(config?.subgoalMinCoverage)
      if (!Number.isFinite(floor)) return ''
      return ` \u00b7 ${fill(t('floorTag'), { pct: percentOf(floor) })}`
    }

    /**
     * Which state an anchor chip renders in. `none` is not a miss: the state is
     * chosen before any answer has been read against these anchors, and a struck
     * chip would claim a string is missing that nothing has looked for yet.
     * @param {boolean} scored Whether the report carries a measured coverage.
     * @param {Set<string>} hits Anchors the last score found in the context.
     * @param {string} anchor The chip's text.
     * @returns {'1'|'0'|'none'} Chip state.
     */
    function anchorState(scored, hits, anchor) {
      if (scored === false) return 'none'
      return hits.has(anchor) ? '1' : '0'
    }

    /**
     * How many brief terms the anchor list left out.
     *
     * The pick keeps at most `maxAnchors` terms and drops near-duplicates, so a
     * long brief is scored on a subset of itself. Coverage over that subset
     * reads as coverage of the whole brief unless the count is on the page.
     * @param {{anchors?: string[], considered?: number}|null} report The anchor report.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The note, or an empty string when nothing was left out.
     */
    function anchorsConsideredNote(report, config, t) {
      const kept = Array.isArray(report?.anchors) ? report.anchors.length : 0
      const considered = Number(report?.considered)
      const cap = Number(config?.maxAnchors)
      if (!Number.isFinite(considered) || considered <= kept) return ''

      return fill(t('anchorsCapped'), {
        considered,
        kept,
        dropped: considered - kept,
        cap: Number.isFinite(cap) && cap > 0 ? cap : '\u2014',
      })
    }

    /**
     * The coverage cell and the rows below it divide by different things: the
     * whole-goal score reads the last few messages, and a sub-goal row reads only
     * its own round. Naming the window keeps one number from being read as the
     * other's denominator.
     * @param {object|null} anchorReport The anchor report from the status document.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The note, or an empty string when no score exists or the width is unknown.
     */
    function windowNote(anchorReport, config, t) {
      const steps = Number(config?.windowSteps)
      if (!Number.isFinite(steps) || steps <= 0) return ''
      if (typeof anchorReport?.coverage !== 'number') return ''

      return fill(t('windowShared'), { steps })
    }

    /**
     * The coverage cell. A goal set since the last scoring run has no ratio yet,
     * and a ratio from the previous goal would describe a measurement that never
     * happened, so an unknown coverage prints as a dash rather than as zero.
     * @param {object|null} anchorReport The anchor report from the status document.
     * @param {number|null} lastScore The last score the session recorded.
     * @returns {string} Percent text, or the dash.
     */
    function coverageText(anchorReport, lastScore) {
      const shown = anchorReport === null || anchorReport === undefined
        ? (typeof lastScore === 'number' ? lastScore : null)
        : (typeof anchorReport.coverage === 'number' ? anchorReport.coverage : null)
      return shown === null ? '—' : `${percentOf(shown)}%`
    }

    /**
     * The pill's badge: the drifting streak against the escalation threshold.
     * @param {number} streak Consecutive drifting answers.
     * @param {number} escalateAt Threshold from the config.
     * @returns {string} Empty until something drifted.
     */
    function streakBadge(streak, escalateAt) {
      if (!(escalateAt > 0) || streak === 0) return ''
      return ` ${streak}/${escalateAt}`
    }

    // The history column prints the same `done/total` for a brief of requirements
    // and for one of prohibitions. Without the tag the two read as one number
    // that means one thing, and a reader comparing rows compares nothing.
    function kindTag(kind, t) {
      if (kind === 'requirements') return ` ${t('reqTag')}`
      if (kind === 'forbidden') return ` ${t('banTag')}`

      return ''
    }

    // A row that failed says which terms were missing; a row that passed said
    // nothing at all, so a checkmark had no evidence behind it. The hit list is
    // the same evidence read the other way, and for a prohibition the same list
    // is what broke it.
    function hitEvidence(item, t) {
      const names = Array.isArray(item?.hitNames) ? item.hitNames : Array.isArray(item?.hits) ? item.hits : []
      if (names.length === 0) return ''
      const label = item?.polarity === 'forbid' ? t('forbidBroken') : t('hitAnchors')

      return `${label}: ${names.join('、')}`
    }

    // The history row used to paste the raw judge token. Those tokens mix a
    // verdict (`drifted`) with the state of a call that never happened
    // (`skipped`), so one English word in a Chinese panel also read as one thing.
    function judgeTag(result, t) {
      const known = {
        aligned: 'tagAligned',
        drifted: 'tagDrifted',
        judged: 'tagJudged',
        pending: 'tagPending',
        skipped: 'tagSkipped',
        fallback: 'tagFallback',
        timeout: 'tagTimeout',
        error: 'tagError',
        invalid: 'tagInvalid',
      }
      const key = known[result]

      return key === undefined ? `${t('tagRaw')}\u00b7${result}` : t(key)
    }

    // A log row printed the streak alone while the header badge printed the
    // same streak with the threshold it is measured against. One panel giving
    // one number two readings is what makes a reader wonder whether 3 is near.
    /**
     * The names behind the count of unmeasurable sub-goals.
     *
     * A bare count says the list is short without saying which line it cannot
     * judge; the reader would have to compare the brief against the rows one by
     * one. Names are capped so a long brief cannot flood the note.
     * @param {object[]} items Sub-goal rows from the status payload.
     * @returns {string} `（a；b）`, empty when every row is measurable.
     */
    function unmeasuredNames(items) {
      const names = (Array.isArray(items) ? items : [])
        .filter((item) => item?.measurable === false)
        .map((item) => String(item.text ?? '').slice(0, 24))
        .filter((text) => text.length > 0)
      if (names.length === 0) return ''
      const shown = names.slice(0, 4)
      const rest = names.length - shown.length
      return `（${shown.join('；')}${rest > 0 ? `…共${names.length}条` : ''}）`
    }

    function streakText(entry) {
      const streak = Number(entry?.streak ?? 0)
      const cap = Number(entry?.escalateAfter)

      return Number.isFinite(cap) && cap > 0 ? `s${streak}/${cap}` : `s${streak}`
    }

    /**
     * The overlap a decision row reports.
     *
     * The number belongs to the answers the check counted, and a round that
     * counted none has no such number: the plan leaves `streakCoverage` at its
     * unset 1, which would print a 100% nothing measured. The window coverage
     * beside it is a different figure and keeps its own cell.
     * @param {object} entry One decision log row.
     * @returns {string} The overlap, or a dash when the round counted none.
     */
    function historyRate(entry) {
      if (!(Number(entry?.streak ?? 0) > 0)) return '\u2014'
      const rate = typeof entry.streakCoverage === 'number' ? entry.streakCoverage : entry.score

      return typeof rate === 'number' ? `${percentOf(rate)}%` : '\u2014'
    }

    /**
     * One decision row's middle cell.
     *
     * The round comes from the log entry's own `round`, the ordinal the
     * correction body prints. Log entries carry no `roundNumber`, which only
     * queued corrections and sent records have, so reading that field printed
     * `第undefined轮` on every scored row.
     * @param {object} entry One decision log row.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The row text after its clock time.
     */
    function historySummary(entry, t) {
      const round = typeof entry?.round === 'number'
        ? `${fill(t('roundTag'), { round: entry.round })} · `
        : ''
      const subgoals = typeof entry?.subgoals === 'string' && entry.subgoals.length > 0
        ? ` · ${entry.subgoals}${kindTag(entry.subgoalsKind, t)}`
        : ''
      const judge = entry?.judgeInvoked === true && entry.judgeResult
        ? ` · ${judgeTag(entry.judgeResult, t)}`
        : ''
      // A deferred round is measured at the start of the next request, so the
      // row's clock time is when the guard ran. Marking it keeps a reader from
      // pairing the percentage with the round that ended when it was printed.
      const when = entry?.assessedAt === 'next-step' ? ` · ${t('measuredNext')}` : ''

      return `${round}${streakText(entry)} · ${historyRate(entry)}${subgoals}${judge}${when}`
    }

    /**
     * The derivation behind a window reminder. The three ways to trip the check
     * are a streak, an escalation of that streak, and a diluted window; the
     * first two show a streak above zero, the third shows zero, so without this
     * line a row reads as a reminder nothing asked for.
     * @param {{reminder?: string, score?: number}} entry Decision record.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string for the streak paths.
     */
    function contextDriftNote(entry, config, t) {
      if (entry?.reminder !== 'context') return ''
      const score = Number(entry.score)
      const floor = Number(config?.minCoverage)
      const steps = Number(config?.windowSteps)
      const half = Number.isFinite(steps) && steps > 0 ? Math.ceil(steps / 2) : null
      const skipped = Number(entry?.shortAnswers ?? 0)
      const chars = Number(config?.minAnswerChars)
      const short = skipped > 0 && Number.isFinite(chars)
        ? fill(t('contextDriftShort'), { count: skipped, chars })
        : ''
      return fill(t('contextDriftNote'), {
        half: half === null ? '\u2014' : String(half),
        score: Number.isFinite(score) ? percentOf(score) : '\u2014',
        floor: Number.isFinite(floor) ? percentOf(floor) : '\u2014',
        short,
      })
    }

    /**
     * Why a row past the reminder line sent nothing. The guard stops reminding
     * once it has injected `REMINDER_CEILING` messages for this task, so every
     * later round shows a streak above both thresholds with the verdict tag and
     * no action; without this line that reads as drift too small to act on.
     * @param {{finalAction?: string, streak?: number, reminders?: number, reminderCeiling?: number, escalateAfter?: number}} entry Decision record.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when nothing was withheld.
     */
    function budgetNote(entry, config, t) {
      if (entry?.finalAction !== 'assess') return ''
      const sent = Number(entry?.reminders)
      const ceiling = Number(entry?.reminderCeiling)
      if (!Number.isFinite(sent) || !Number.isFinite(ceiling) || sent < ceiling || ceiling <= 0) return ''
      const escalate = Number(entry?.escalateAfter) > 0 ? Number(entry.escalateAfter) : 4
      const remindAt = Number(config?.remindAfter) > 0 ? Number(config.remindAfter) : Math.max(1, Math.ceil(escalate / 2))
      if (!(Number(entry?.streak) >= remindAt)) return ''
      return fill(t('budgetSpent'), { sent, ceiling })
    }

    /**
     * The gate a drifting round stayed under.
     *
     * `correctAfter` decides whether a round earns a correction, and the
     * correction body prints the comparison whenever it fires. A round that
     * stayed below the line prints nothing anywhere, so `1 unfinished` beside a
     * row reading `verdict` looks like work the guard chose not to do. One-item
     * briefs are excluded: they never correct, and their own note says why.
     * @param {object} entry Decision record.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when the gate fired.
     */
    function gateNote(entry, t) {
      if (entry?.finalAction !== 'assess') return ''
      const requirements = Number(entry?.requirements)
      const undone = Number(entry?.undone)
      const floor = Number(entry?.correctAfter)
      if (!Number.isFinite(requirements) || requirements <= 1) return ''
      if (!Number.isFinite(undone) || undone <= 0) return ''
      if (!Number.isFinite(floor) || floor <= 0 || undone >= floor) return ''
      return fill(t('gateHeld'), { undone, floor })
    }

    /**
     * An escalation below the judge line was never checked.
     *
     * Under `recovery: 'judge'` a drift is confirmed only from `judgeAfter` up,
     * so an earlier escalation arrives with no judge tag — and no judge tag is
     * also what a round with no check offered looks like. The row carries the
     * gate, so this line says the check was not due rather than not run.
     * @param {object} entry Decision record.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when the check was due.
     */
    /**
     * What happened to the fold an escalation asked for.
     *
     * Under `recovery: 'compact'` the escalation compacts, and a row that says
     * nothing reads as one that did. Three cases reach a row without a fold: the
     * streak is below `compactAfter`, the deployment installs no compaction
     * service, and the call threw. The panel names which, and carries the error
     * text for the last one — a failed fold is not a fold nobody asked for.
     * @param {object} entry Decision row from the status route.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when the fold ran.
     */
    function compactGateNote(entry, config, t) {
      const gate = entry?.compactGate
      if (gate === 'below') {
        const streak = Number(entry?.streak)
        const line = Number(config?.compactAfter)
        if (!Number.isFinite(streak) || !Number.isFinite(line)) return ''
        return fill(t('compactGateBelow'), { streak, compactAfter: line })
      }
      if (gate === 'missing') return t('compactGateMissing')
      if (gate === 'failed') {
        const reason = typeof entry?.compactError === 'string' && entry.compactError !== '' ? entry.compactError : t('compactGateNoReason')
        return fill(t('compactGateFailed'), { error: reason })
      }
      return ''
    }

    function judgeGateNote(entry, config, t) {
      if (entry?.judgeGate !== 'below') return ''
      const streak = Number(entry?.streak)
      const after = Number(config?.judgeAfter)
      if (!Number.isFinite(streak) || streak <= 0) return ''
      if (!Number.isFinite(after) || after <= 0) return ''
      return fill(t('judgeGateNote'), { streak, judgeAfter: after })
    }

    /**
     * Deferred scoring, stated once under the history rows.
     *
     * With the default `checkTiming: 'deferred'` a round is measured at the
     * start of the next request, so every row's clock time is the moment the
     * guard ran rather than when the round ended. Without this line a reader
     * pairs each percentage with the wrong round.
     * @param {object} status Status payload.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when scoring is immediate.
     */
    function timingNote(status, t) {
      return status?.config?.checkTiming === 'deferred' ? t('deferredScore') : ''
    }

    /**
     * The streak note. It reports the lowest overlap of the answers the check
     * counted, and now the line that overlap was compared against: the reminder
     * names `minCoverage`, and a panel showing only "lowest 34%" leaves a reader
     * unable to tell drift from a pass. A payload without the threshold prints a
     * dash rather than a fabricated 20%.
     * @param {number} streakAnswers Answers the streak counted.
     * @param {number|null} overlap Lowest overlap among them.
     * @param {object} config Status payload config.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The note, or an empty string when nothing drifted.
     */
    /**
     * The change one requirement made since the previous scored round.
     *
     * The coverage cell holds a level, and a level cannot say whether the last
     * correction worked. The previous round's reading is scored beside it, so the
     * row carries the difference. A requirement that the earlier round did not
     * measure has nothing to compare against, and a prohibition is reported as
     * kept or broken rather than by percentage.
     * @param {object} item One row of the sub-goal report.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The change, or an empty string when there is none to show.
     */
    /**
     * The sub-goal the next correction would name, and how that choice was made.
     *
     * The list shows every row's own miss streak, and the guard picks between
     * them when a correction is due; that pick is already decided at scoring
     * time and only the correction body ever carried it. A reader looking at the
     * panel alone cannot tell which row is next, nor whether the choice was a
     * tie broken by order.
     * @param {object} subgoals The report from the status route.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when nothing is pending.
     */
    function nextTargetNote(subgoals, t) {
      const frontier = typeof subgoals?.frontier === 'string' ? subgoals.frontier : ''
      if (frontier.length === 0) return ''
      const items = Array.isArray(subgoals?.items) ? subgoals.items : []
      const row = items.find((entry) => entry?.text === frontier) ?? null
      const streak = typeof row?.missStreak === 'number' ? Math.max(0, Math.round(row.missStreak)) : null
      const tied = streak === null || streak <= 0
        ? 0
        : items.filter((entry) => entry?.reached !== true && entry?.measurable !== false
          && typeof entry?.missStreak === 'number' && Math.round(entry.missStreak) === streak).length
      if (tied > 1) return fill(t('nextTargetTied'), { text: frontier, count: tied })
      if (streak !== null && streak > 1) return fill(t('nextTargetStreak'), { text: frontier, streak })
      if (streak === 1) return fill(t('nextTargetFresh'), { text: frontier })
      return fill(t('nextTarget'), { text: frontier })
    }

    function itemMove(item, t) {
      if (item?.polarity === 'forbid') return ''
      if (typeof item?.coverage !== 'number' || typeof item?.previousCoverage !== 'number') return ''
      const delta = Math.round((item.coverage - item.previousCoverage) * 100)
      // A flat round still moved nothing, which is a reading; an empty cell would
      // leave the reader unable to tell it from a row with no earlier reading.
      const sign = delta > 0 ? '+' : delta < 0 ? '-' : '±'
      return fill(t('itemMoved'), { delta: `${sign}${Math.abs(delta)}%` })
    }

    /**
     * The two counts a row's percentage was taken from. The row printed the
     * ratio alone, and the anchors behind it reached the page only as a tooltip,
     * which a touch screen never shows. A row nobody has scored yet prints
     * nothing: `0/7` before the first answer would report a miss never made.
     * @param {object} item Sub-goal row from the report.
     * @returns {string} `hits/anchors`, or '' when the row has no reading.
     */
    function hitRatio(item) {
      if (item?.measurable === false) return ''
      if (typeof item?.coverage !== 'number') return ''
      if (!Array.isArray(item?.hits)) return ''
      const anchors = Number(item?.anchors ?? 0)
      if (!Number.isFinite(anchors) || anchors <= 0) return ''
      return `${item.hits.length}/${anchors}`
    }

    /**
     * The cut a new task made to the drifting run.
     *
     * The panel shows one streak, and zero has two causes: every answer met the
     * task, or a new human message replaced the ruler and the count restarted.
     * The record keeps the count the cut replaced, so the number on the page can
     * say which of the two it is.
     * @param {object} status Status document from the route.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The line, or an empty string when no cut was recorded.
     */
    function streakResetNote(status, t) {
      const from = Number(status?.streakReset?.from)
      if (!Number.isFinite(from) || from <= 0) return ''
      return fill(t('streakReset'), { from })
    }

    function streakNote(streakAnswers, overlap, config, t) {
      if (!(streakAnswers > 0) || typeof overlap !== 'number') return ''
      const floor = Number(config?.minCoverage)
      const floorText = Number.isFinite(floor) ? `${percentOf(floor)}%` : '\u2014'
      return fill(t('streakOverlap'), { streak: streakAnswers, pct: percentOf(overlap), floor: floorText })
    }

    /**
     * The pill's colour rung. The warn rung is the configured `remindAfter`,
     * the count that actually sends a reminder; half of `escalateAfter` is not
     * that line (with 3 and 4 it paints a reminder that never fired). A payload
     * without the field falls back to the old guess so an older host still
     * colours something.
     * @param {number} streak Consecutive drifting answers.
     * @param {number} escalateAt Escalation threshold from the config.
     * @param {number} [remindAt] First-reminder threshold from the config.
     * @returns {'muted'|'warn'|'danger'} The tone for the badge and the meter.
     */
    function streakTone(streak, escalateAt, remindAt) {
      const escalate = typeof escalateAt === 'number' && escalateAt > 0 ? escalateAt : 4
      if (streak >= escalate) return 'danger'
      const remind = typeof remindAt === 'number' && remindAt > 0 ? remindAt : Math.max(1, Math.ceil(escalate / 2))
      return streak >= remind ? 'warn' : 'muted'
    }

    /** Final actions carry the same four outcomes the host logs. */
    function finalTone(finalAction) {
      return FINAL_TONE[finalAction] ?? 'muted'
    }

    /** Dictionary keys for the final actions the host records. */
    const FINAL_KEY = {
      none: 'finalNone',
      remind: 'finalRemind',
      escalateRemind: 'finalEscalate',
      correct: 'finalCorrect',
      queued: 'finalQueued',
      assess: 'finalAssess',
      deferred: 'finalDeferred',
      'deferred-to-next-step': 'finalDeferred',
    }

    /** Label for one final action, falling back to the raw action name. */
    function finalLabel(finalAction, t) {
      const key = FINAL_KEY[finalAction]
      if (key === undefined) return String(finalAction ?? '')
      const text = t(key)
      return typeof text === 'string' && text.length > 0 ? text : String(finalAction)
    }

    /**
     * The one item a correction explicitly asked for, and whether that one
     * landed. A round total can rise while the asked-for item stays open, so the
     * tally beside it cannot say whether the instruction itself worked.
     */
    function namedOutcome(outcome, t) {
      const named = outcome?.named ?? null
      if (named === null || typeof named.text !== 'string') return ''
      const key = named.forbid === true
        ? (named.reached === true ? 'namedKept' : 'namedBroken')
        : (named.reached === true ? 'namedReached' : 'namedMissed')
      return fill(t(key), { text: named.text })
    }

    /**
     * The round a correction belongs to, as a prefix for its header line.
     *
     * The body opens with the same round, and the flow rows carry it too, so a
     * record without it leaves the reader matching clock times by eye. A record
     * written before the field existed prints nothing rather than a guess.
     * @param {{ roundNumber?: number } | null | undefined} entry Correction record.
     * @param {(key: string) => string} t Dictionary lookup.
     * @returns {string} `第N轮 · `, or an empty string when no round was stored.
     */
    /**
     * Why the chips on screen were scored against an older text: a fold removes
     * the task message and the guard keeps measuring the text it kept.
     * @param {object} status Status payload.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} The note, or an empty string when the anchor is current.
     */
    function heldAnchorNote(status, t) {
      return status?.stats?.last?.anchorHeld === true ? t('anchorHeld') : ''
    }

    /**
     * Header of one reminder record: the round it was sent in and the streak it
     * measured, so a reader can line the text up with the rows above it.
     * @param {object} entry Stored reminder record.
     * @param {(key: string) => string} t Locale lookup.
     * @returns {string} One header line.
     */
    function reminderHead(entry, t) {
      const round = typeof entry?.round === 'number' ? entry.round : null
      const streak = Number(entry?.streak)
      return fill(t('reminderHead'), {
        round: round === null ? '\u2014' : round,
        streak: Number.isFinite(streak) ? streak : 0,
      })
    }

    function roundPrefix(entry, t) {
      return typeof entry?.roundNumber === 'number' ? `${fill(t('roundTag'), { round: entry.roundNumber })} · ` : ''
    }

    /** What the round after a correction reached, appended to its header. */
    function outcomeOf(entry, t) {
      const outcome = entry?.outcome
      if (outcome === undefined || outcome === null) return ''
      const sign = outcome.delta > 0 ? `+${outcome.delta}` : `${outcome.delta}`
      // The arrow measures the same round total the line before it names, so it
      // carries the same tag: an untagged `→ 2/3` beside `2/3 要求` reads as two
      // questions, and a brief of prohibitions would settle into the wrong one.
      return ` → ${outcome.reached}/${outcome.total}${kindTag(outcome.kind, t)} (${sign})${namedOutcome(outcome, t)}`
    }

    /**
     * Marks a correction written at one round's end and delivered by the first
     * request of the next.
     *
     * The row's clock is when the text was written, which is a round earlier
     * than the request that read it; without this mark both moments read alike.
     */
    function carriedTag(entry, t) {
      return entry?.carried === true ? t('carriedTag') : ''
    }

    // Dictionaries hold plain strings, so the numbers are substituted here
    // rather than concatenated: word order differs between locales.
    function fill(template, values) {
      return Object.keys(values).reduce((text, key) => text.split(`{${key}}`).join(String(values[key])), String(template ?? ''))
    }

    /** Clock time for a logged decision; unparsable stamps stay verbatim. */
    function clockOf(at) {
      // Records are written with an ISO string, but one row once stored a raw
      // epoch and this reader dropped it, so the row printed a separator with
      // no time beside it. Both forms name the same moment, so both are read
      // here rather than leaving an older record silent.
      const value = typeof at === 'number' ? new Date(at) : at
      if (typeof value !== 'string' && !(value instanceof Date)) return ''
      const parsed = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(parsed.getTime())) return typeof at === 'string' ? at : ''
      return parsed.toLocaleTimeString([], { hour12: false })
    }

    function DriftPanel({ sessionId, onClose, onChanged, t, running, paused, switchControl, switchError }) {
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [draft, setDraft] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)
      const alive = React.useRef(true)

      React.useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      const run = React.useCallback(async (line) => {
        const outcome = await host.commands.execute(sessionId, line, [])
        if (outcome.ok === false || outcome.value === undefined) {
          throw new Error(typeof outcome.error?.message === 'string' ? outcome.error.message : 'command failed')
        }
        return outcome.value
      }, [sessionId])

      const load = React.useCallback(async () => {
        try {
          const parsed = await readStatus(sessionId)
          if (!alive.current) return
          if (parsed === null) throw new Error('unreadable status payload')
          setStatus(parsed)
          setError(null)
        } catch (failure) {
          if (!alive.current) return
          // A failed read must not leave the last successful status on screen:
          // it would read as a fresh measurement of a session that never
          // answered.
          setStatus(null)
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          if (alive.current) setLoading(false)
        }
      }, [run])

      // Status is a plain GET, so a read never enters the transcript. The panel
      // still only re-reads when a turn finishes instead of on a timer, but the
      // first paint must not wait for a turn to end: a session that is mid-turn
      // when the dock opens would otherwise stay blank until the reader pressed
      // refresh, which read as "the panel has no data". So read once on mount
      // regardless of `running`, then again whenever `running` falls back to
      // false after a turn.
      const firstRead = React.useRef(true)
      React.useEffect(() => {
        if (running === true && firstRead.current === false) return
        firstRead.current = false
        void load()
      }, [running, load])

      const submitGoal = React.useCallback(async (text) => {
        if (busy) return
        setBusy(true)
        setNote(null)
        try {
          await run(`/drift-guard-goal ${text}`)
          setDraft('')
          setNote(text === '-' ? t('cleared') : text.startsWith('+') ? t('appended') : t('saved'))
          await load()
          onChanged()
        } catch (failure) {
          setNote(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }, [busy, run, load, t])

      const config = status?.config ?? {}
      const stats = status?.stats ?? {}
      const goal = status?.goal
      const entries = Array.isArray(status?.log) ? [...status.log].reverse().slice(0, 12) : []
      const streak = typeof stats.last?.streak === 'number' ? stats.last.streak : 0
      const escalateAt = typeof config.escalateAfter === 'number' ? config.escalateAfter : 4
      const tone = streakTone(streak, escalateAt, config.remindAfter)
      const progress = escalateAt > 0 ? Math.min(100, Math.round((streak / escalateAt) * 100)) : 0
      const goalText = goalTextOf(status, t)
      const anchorReport = status?.anchors ?? null
      const anchorList = Array.isArray(anchorReport?.anchors) ? anchorReport.anchors : []
      const anchorHits = new Set(Array.isArray(anchorReport?.hits) ? anchorReport.hits : [])
      // A null coverage means no answer has been read against these anchors yet, so
      // the chips must not be drawn struck out: that would claim every string missing.
      const anchorsScored = anchorReport?.coverage !== null && anchorReport?.coverage !== undefined
      const anchorCapNote = anchorsConsideredNote(anchorReport, config, t)
      const timingLine = timingNote(status, t)
      // The window's coverage and the drifting answers' own overlap are two
      // figures, and the reminder reports the second. Showing only the first
      // would put the panel at odds with the text the model receives.
      const streakAnswers = anchorReport === null || typeof anchorReport.streak !== 'number' ? 0 : anchorReport.streak
      const streakOverlap = anchorReport === null || typeof anchorReport.streakCoverage !== 'number' ? null : anchorReport.streakCoverage
      // A fold shortens the history, so the drifting answers it swallowed stop
      // counting. The tally records the loss, and the panel is where a reader
      // would otherwise take the smaller streak for a recovery.
      const foldsLost = Number(status?.stats?.foldLost ?? 0)
      const subgoals = status?.subgoals ?? null
      const subgoalItems = Array.isArray(subgoals?.items) ? subgoals.items : []
      // Every correction this session sent, newest first; the newest is the
      // one the last round produced, the rest are the process behind it.
      const correctionList = (Array.isArray(status?.corrections) && status.corrections.length > 0
        ? status.corrections
        : (status?.correction == null ? [] : [status.correction])).slice(-5).reverse()
      // A correction a turn end wrote can only travel with the next request; it
      // is not in the list above until then, so it needs its own line.
      // What the model actually read when a reminder fired; the rows above carry
      // the numbers, this carries the text they were written into.
      const reminderList = (Array.isArray(status?.reminders) ? status.reminders : []).slice(-5).reverse()
      const queuedCorrection = paused ? null : status?.pending ?? null
      // How much the corrections have changed so far: the list below shows at
      // most five of them, and the tally is the only place the whole series'
      // outcome is visible. `answered` counts the ones a later round settled.
      const answered = Number(status?.stats?.correctionAnswered ?? 0)
      const recovered = Number(status?.stats?.correctionRecovered ?? 0)
      // A correction names items of one brief. Once the book is replaced the list still
      // holds the older ones, so each entry is marked with the book it was written for
      // instead of reading as advice about the brief now in the field.
      const bookNow = (status?.goal?.text ?? '').trim()
      const staleEntry = (entry) => bookNow.length > 0
        && typeof entry?.book === 'string'
        && entry.book.trim() !== bookNow
      const correctionTally = correctionList.length === 0
        ? null
        : {
          sent: Number(status?.stats?.correctSent ?? status?.correctionTotal ?? 0),
          answered,
          recovered,
          flat: Math.max(0, answered - recovered),
        }

      // How many corrections in a row changed nothing. The tally beside it
      // counts a lifetime of them, which never falls back to zero; this one
      // does, and it is the number the next correction narrows from.
      const narrowing = narrowingNote(status, t)

      return h('div', { className: 'dg-panel', onMouseDown: (event) => event.stopPropagation() }, [
        h('div', { className: 'dg-head', key: 'head' }, [
          h('span', { className: 'dg-title', key: 'title' }, t('title')),
          switchControl,
          h('button', { className: 'dg-icon', key: 'refresh', title: t('refresh'), onClick: () => { void load(); onChanged() } }, '↻'),
          h('button', { className: 'dg-icon', key: 'close', title: t('close'), onClick: onClose }, '×'),
        ]),
        h('div', { className: 'dg-body', key: 'body' }, [
          switchError ? h('div', { key: 'switchError', role: 'alert' }, t(switchError)) : null,
          paused ? h('div', { key: 'paused', role: 'status' }, t('paused')) : null,
          h('div', { className: 'dg-current', key: 'goal' }, [
            h('span', { className: 'dg-label', key: 'k' }, t('goalLabel')),
            h('span', { className: 'dg-currentText', key: 'v', title: goalText }, goalText),
          ]),
          h('div', { className: 'dg-goalRow', key: 'input' }, [
            h('textarea', {
              className: 'dg-input dg-area',
              key: 'i',
              rows: 2,
              value: draft,
              placeholder: t('goalPlaceholder'),
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                // Enter breaks the line so a pasted task keeps its shape;
                // Ctrl or Cmd with Enter is the shortcut that submits.
                if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
                event.preventDefault()
                const text = draft.trim()
                if (text.length > 0) void submitGoal(text)
              },
            }),
            h('button', {
              className: 'dg-btn',
              key: 'set',
              'data-primary': '',
              disabled: busy || draft.trim().length === 0,
              onClick: () => void submitGoal(draft.trim()),
            }, t('set')),
            // Not gated on `goal`: a derived goal leaves `status.goal` null, so
            // disabling the button in that state made clear look broken. Running
            // it with no manual goal is a safe no-op that re-derives the anchor.
            h('button', {
              className: 'dg-btn',
              key: 'clear',
              disabled: busy,
              onClick: () => void submitGoal('-'),
            }, t('clear')),
          ]),
          note === null ? null : h('div', { className: 'dg-note', key: 'note' }, note),
          ...offNotes(status, t).map((text, index) => h('div', { className: 'dg-note', key: `off-${index}`, 'data-tone': 'warn' }, text)),
          error !== null
            ? h('div', { className: 'dg-note', key: 'error', 'data-tone': 'error' }, statusFailureText(error, t))
            : null,
          loading && status === null
            ? h('div', { className: 'dg-note', key: 'loading' }, t('loading'))
            : null,
          // Expandable for the same reason the sent ones are: the text is the
          // evidence, and a line saying "something is queued" is not.
          queuedCorrection === null
            ? null
            : h('details', { className: 'dg-correct', key: 'pending', 'data-outcome': 'queued' }, [
              h('summary', { className: 'dg-correctTime', key: 's', title: t('pendingTitle') },
                `${roundPrefix(queuedCorrection, t)}${t('pendingNote')} · ${countedRatio(queuedCorrection, t)} · ${clockOf(queuedCorrection.at)}`),
              h('pre', { className: 'dg-correctBody', key: 'b' }, String(queuedCorrection.text ?? '')),
            ]),
          status === null ? null : h('div', { className: 'dg-grid', key: 'grid' }, [
            h('div', { className: 'dg-cell', key: 'streak' },
              h('span', { className: 'dg-cellK' }, t('streak')),
              h('span', { className: 'dg-cellV' }, `${streak}/${escalateAt}`),
            ),
            h('div', { className: 'dg-cell', key: 'coverage' },
              h('span', { className: 'dg-cellK' }, t('coverage')),
              // A raw ratio reads as "1" beside a reminder that says 100%, and as
              // 0.7142857142857143 beside one that says 71.4%: one number, one form.
              h('span', { className: 'dg-cellV' }, coverageText(anchorReport, typeof stats.last?.score === 'number' ? stats.last.score : null)),
            ),
            h('div', { className: 'dg-cell', key: 'recovery' },
              h('span', { className: 'dg-cellK' }, t('recovery')),
              h('span', { className: 'dg-cellV' }, recoveryLabel(config, status, t)),
            ),
            h('div', { className: 'dg-cell', key: 'judge' },
              h('span', { className: 'dg-cellK' }, t('judge')),
              h('span', { className: 'dg-cellV' },
                status.judge === 'ready'
                  ? t('ready')
                  : status.judge === 'degraded'
                    ? judgeDetail(status, t) || fill(t('judgeDegraded'), { count: Number(status.stats?.judgeFallback ?? 0) })
                    : t('wordScore')),
            ),
          ]),
          windowNote(anchorReport, config, t) === ''
            ? null
            : h('div', { className: 'dg-note', key: 'window' }, windowNote(anchorReport, config, t)),
          // A route that exists is not a check that ran: the cell says `ready`
          // either way, so the counts behind it need a line of their own.
          judgeWindowNote(status, t) === ''
            ? null
            : h('div', { className: 'dg-note', key: 'judgeWindow' }, judgeWindowNote(status, t)),
          judgeRouteNote(status, t) === ''
            ? null
            : h('div', { className: 'dg-note', key: 'judgeRoute' }, judgeRouteNote(status, t)),
          judgeRunNote(status, t) === ''
            ? null
            : h('div', { className: 'dg-note', key: 'judgeRun' }, judgeRunNote(status, t)),
          streakNote(streakAnswers, streakOverlap, config, t).length > 0
            ? h('div', { className: 'dg-note', key: 'streakOverlap' },
              streakNote(streakAnswers, streakOverlap, config, t))
            : null,
          // A new task restarts the count, and the zero that follows reads as a
          // run of answers that met the task unless the cut is on the page.
          streakResetNote(status, t).length > 0
            ? h('div', { className: 'dg-note', key: 'streakReset' }, streakResetNote(status, t))
            : null,
          // A fold shortens the history and the streak restarts from what is left,
          // so the smaller number alone would read as a recovered session.
          foldsLost > 0
            ? h('div', { className: 'dg-note', key: 'foldLost' }, fill(t('foldLost'), { count: foldsLost }))
            : null,
          // An answer under the floor is not scored for drift, so it is neither
          // counted nor reported unless this line says so.
          shortAnswersNote(stats.last, config, t).length > 0
            ? h('div', { className: 'dg-note', key: 'shortAnswers' }, shortAnswersNote(stats.last, config, t))
            : null,
          // The counts beside it describe the drift, not whether the guard has
          // judged anything: a frozen count and a clean session look the same
          // without this line.
          totalCheckNote(status, t) === ''
            ? null
            : h('div', { className: 'dg-note', key: 'totalCheck' }, totalCheckNote(status, t)),
          // Placed right under the counts: it explains why they are not moving.
          scoringBrokenNote(status, t) === ''
            ? null
            : h('div', { className: 'dg-note', key: 'scoringBroken', 'data-tone': 'danger' }, scoringBrokenNote(status, t)),
          h('div', { className: 'dg-meter', key: 'meter' },
            h('div', { className: 'dg-meterFill', 'data-tone': tone, style: { width: `${progress}%` } })),
          subgoalItems.length === 0 ? null : h('div', { className: 'dg-sub', key: 'subgoals' }, [
            h('div', { className: 'dg-label', key: 'sl' },
              // A brief of nothing but prohibitions has no requirements to finish:
              // "2/2" would read as work done that was never asked for.
              subgoals.requires === 0 && subgoals.forbids > 0
                ? `${t('bansLabel')} ${subgoals.forbids} · ${t('keptLabel')} ${subgoals.cleared == null ? '—' : subgoals.cleared}`
                // Neither a requirement nor a prohibition could be read: there is
                // no fraction at all, and printing "0 · kept —" would invent one.
                : subgoals.requires === 0 && subgoals.forbids === 0
                  ? `${t('unjudgedLabel')} ${subgoals.unmeasurable ?? subgoalItems.length}/${subgoalItems.length}`
                // The ratio stays inside the requirements. A kept prohibition is
                // not work done, so it gets its own fraction instead of inflating
                // the one the reader takes for progress.
                : `${t('subgoalsLabel')} ${subgoals.requireReached ?? subgoals.reached ?? 0}/${subgoals.requires ?? subgoals.total ?? subgoalItems.length}`
                  + floorSuffix(subgoals, config, t)
                  + (subgoals.forbids > 0
                    ? ` · ${t('bansKeptLabel')} ${subgoals.cleared == null ? '—' : subgoals.cleared}/${subgoals.forbids}`
                    : '')
                  + (subgoals.done == null || subgoals.done === (subgoals.requireReached ?? subgoals.reached)
                    ? ''
                    : ` · ${t('doneLabel')} ${subgoals.done}/${subgoals.requires ?? subgoals.total ?? subgoalItems.length}`)
                  // The numbers above belong to the last round that was scored, and
                  // nothing else on the panel dates them: without the round a stale
                  // panel reads exactly like a fresh one.
                  + (typeof subgoals.round === 'number'
                    ? ` · ${fill(t('roundTag'), { round: subgoals.round })}`
                    : '')),
            h('div', { className: 'dg-subList', key: 'sl2' }, subgoalItems.map((item) => {
              const row = h('div', {
                className: 'dg-subRow',
                key: item.id ?? item.index,
                'data-on': item.reached === true ? '1' : '0',
                'data-forbid': item.polarity === 'forbid' ? '1' : '0',
                'data-violated': item.violated === true ? '1' : '0',
                'data-done': item.done === true ? '1' : '0',
                title: [
                  item.text,
                  item.polarity === 'forbid' ? `[${t('polarityForbid')}]` : '',
                  hitEvidence(item, t),
                  Array.isArray(item.missed) && item.missed.length > 0 ? `${t('missing')} ${item.missed.join('、')}` : '',
                ].filter((line) => line.length > 0).join('\n'),
              }, [
                h('span', { className: 'dg-subMark', key: 'm' }, item.violated === true ? '✕' : item.reached === true ? '✔' : '·'),
                h('span', { className: 'dg-subText', key: 't' }, item.text),
                h('span', { className: 'dg-subPct', key: 'p' }, item.coverage === null
                  ? '—'
                  : item.polarity === 'forbid'
                    ? (item.violated === true ? t('forbidBroken') : t('forbidClear'))
                    : `${percentOf(item.coverage)}%`),
                // The percentage without its two counts reads as a verdict
                // rather than as hits over anchors.
                hitRatio(item) === ''
                  ? null
                  : h('span', {
                    className: 'dg-subHits',
                    key: 'h',
                    title: fill(t(item.polarity === 'forbid' ? 'hitRatioForbidTitle' : 'hitRatioTitle'), {
                      hits: item.hits.length,
                      anchors: Number(item.anchors),
                    }),
                  }, hitRatio(item)),
                itemMove(item, t).length > 0
                  ? h('span', {
                    className: 'dg-subMove',
                    key: 'mv',
                    'data-dir': item.coverage > item.previousCoverage ? 'up' : item.coverage < item.previousCoverage ? 'down' : 'flat',
                    title: fill(t('itemMoveTitle'), { previous: `${percentOf(item.previousCoverage)}%` }),
                  }, itemMove(item, t))
                  : null,
                item.done === true && item.reached !== true
                  ? h('span', { className: 'dg-subDone', key: 'd' }, t('doneEarlier'))
                  : null,
                (item.reached === true || (item.missStreak ?? 0) < 2)
                  ? null
                  : h('span', {
                    className: 'dg-subMiss',
                    key: 'x',
                    title: item.polarity === 'forbid' ? t('forbidStreakTitle') : t('missStreakTitle'),
                  }, `×${item.missStreak}`),
                ]);
              // A verdict the word score does not explain has to be readable where
              // it lands: a green row at 40% with the reason only in a tooltip reads
              // as a contradiction on touch screens, which never show tooltips.
              return item.judged === undefined
                ? row
                : h(React.Fragment, { key: `w${item.id ?? item.index}` }, [
                  row,
                  h('div', { className: 'dg-subWhy', key: 'why' }, `${t('judgeNote')}: ${judgeWord(item.judged.verdict, item.polarity, t)}${item.judged.reason ? ` — ${item.judged.reason}` : ''}`),
                ]);
            })),
            subgoals.preview === true
              ? h('div', { className: 'dg-note', key: 'preview' }, t('previewNote'))
              : null,
            // The rows show their own streaks; which of them the next correction
            // names is the guard's choice, and it was already made.
            nextTargetNote(subgoals, t) === ''
              ? null
              : h('div', { className: 'dg-note', key: 'nextTarget' }, nextTargetNote(subgoals, t)),
            subgoals.omitted > 0 ? h('div', { className: 'dg-note', key: 'omitted' }, omittedNote(subgoals, config, t)) : null,
            subgoals.unmeasurable > 0 ? h('div', { className: 'dg-note', key: 'unmeasured' }, `${t('unmeasuredNote')} ${subgoals.unmeasurable}${unmeasuredNames(subgoalItems)}`) : null,
            judgeFlipNote(status, t) !== ''
              ? h('div', { className: 'dg-note', key: 'judgeFlip' }, judgeFlipNote(status, t))
              : null,
            // "Fell back N times" without a trigger count leaves a check that
            // never ran and a check that ran cleanly reading the same.
            groupRunNote(status, config, t) === '' ? null
              : h('div', { className: 'dg-note', key: 'groupRun' }, groupRunNote(status, config, t)),
            // The cap on one grouped check leaves the rest on the word score. An
            // item that shows no verdict must not read as one the check cleared.
            subgoals.judgeSkipped > 0 ? h('div', { className: 'dg-note', key: 'judgeSkipped' }, `${t('judgeSkippedNote')} ${subgoals.judgeSkipped}`) : null,
            // A failed check and a capped one leave items word-scored for
            // opposite reasons; one note for both would blame the cap.
            subgoals.judgeFailed > 0 ? h('div', { className: 'dg-note', key: 'judgeFailed' }, `${t('judgeFailedNote')} ${subgoals.judgeFailed}`) : null,
            // A check that was never asked leaves items word-scored for a third
            // reason: the deployment switched it off or has no route. Saying so
            // is the only difference between "nothing was near the threshold"
            // and "nothing was ever checked".
            judgeOffNote(subgoals, t) === '' ? null
              : h('div', { className: 'dg-note', key: 'judgeOff' }, judgeOffNote(subgoals, t)),
            // "Switched off, or no usable route" is one count with two causes,
            // and with the switch off the recheck never ran once.
            judgeSwitchNote(config, t) === '' ? null
              : h('div', { className: 'dg-note', key: 'judgeSwitch' }, judgeSwitchNote(config, t)),
            // The count above says "against the threshold" without saying how
            // near that is; the band is the rule that picked those items.
            judgeBandNote(subgoals, config, t) === '' ? null
              : h('div', { className: 'dg-note', key: 'judgeBand' }, judgeBandNote(subgoals, config, t)),
            itemAnchorNote(subgoals, config, t) === '' ? null
              : h('div', { className: 'dg-note', key: 'itemAnchors' }, itemAnchorNote(subgoals, config, t)),
            // A brief with one requirement can only be reminded, so the correction
            // list stays empty by rule; a reader would wait for a correction that
            // this split can never produce.
            singleItemNote(subgoals, t) === '' ? null
              : h('div', { className: 'dg-note', key: 'singleItem' }, singleItemNote(subgoals, t)),
            // The rows say whether a ban is broken right now; each round overwrites
            // them, so a violation that clears would otherwise leave no trace on the
            // panel that the session ever broke one.
            forbidViolationNote(status, t) === '' ? null
              : h('div', { className: 'dg-note', key: 'forbidViolations' }, forbidViolationNote(status, t)),
          ]),
          correctionList.length === 0 ? null : h('div', { className: 'dg-correctGroup', key: 'correction' }, [
            h('div', { className: 'dg-label dg-correctHead', key: 'h' }, t('correctionLabel')),
            (Number(status?.correctionTotal ?? 0) > correctionList.length
              ? h('div', { className: 'dg-note', key: 'more' }, fill(t('correctionsMore'), { total: Number(status.correctionTotal), shown: correctionList.length }))
              : null),
            (correctionTally === null
              ? null
              : h('div', { className: 'dg-note', key: 'report' }, fill(
                correctionTally.answered > 0 ? t('correctionReport') : t('correctionReportIdle'),
                correctionTally,
              ))),
            (narrowing === ''
              ? null
              : h('div', { className: 'dg-note', key: 'narrow' }, narrowing)),
            ...correctionList.map((entry, index) => h('details', { className: 'dg-correct', key: `c${index}`, open: index === 0, 'data-outcome': entry?.outcome == null ? 'open' : entry.outcome.delta > 0 ? 'good' : 'flat', 'data-stale': staleEntry(entry) ? '1' : '0' }, [
              h('summary', { className: 'dg-correctTime', key: 's', title: entry?.outcome == null ? t('outcomeTitle') : `${t('outcomeTitle')}: ${countedRatio(entry.outcome, t)}` }, [
                `${roundPrefix(entry, t)}${clockOf(entry.at)} · ${countedRatio(entry, t)}${outcomeOf(entry, t)}`,
                carriedTag(entry, t) === ''
                  ? null
                  : h('span', { className: 'dg-carried', key: 'sent', title: t('carriedTitle') }, carriedTag(entry, t)),
                staleEntry(entry)
                  ? h('span', { className: 'dg-stale', key: 'old', title: `${t('entryStale')}: ${entry.book}` }, t('entryStale'))
                  : null,
              ]),
              h('pre', { className: 'dg-correctBody', key: 'b' }, String(entry.text ?? '')),
            ])),
          ]),
          reminderList.length === 0 ? null : h('div', { className: 'dg-correctGroup', key: 'reminder' }, [
            h('div', { className: 'dg-label dg-correctHead', key: 'h' }, t('reminderLabel')),
            (Number(status?.reminderTotal ?? 0) > reminderList.length
              ? h('div', { className: 'dg-note', key: 'more' }, fill(t('remindersMore'), { total: Number(status.reminderTotal), shown: reminderList.length }))
              : null),
            ...reminderList.map((entry, index) => h('details', { className: 'dg-correct', key: `m${index}`, open: index === 0 }, [
              h('summary', { className: 'dg-correctTime', key: 's' }, `${reminderHead(entry, t)} · ${clockOf(entry.at)}`),
              h('pre', { className: 'dg-correctBody', key: 'b' }, String(entry.text ?? '')),
            ])),
          ]),
          h('div', { className: 'dg-label', key: 'anchorsLabel', title: t('anchorsHint') }, t('anchorsLabel')),
          anchorList.length === 0
            ? h('div', { className: 'dg-note', key: 'noAnchors' }, t('anchorsEmpty'))
            : h('div', { className: 'dg-anchors', key: 'anchors' }, anchorList.map((anchor, index) =>
              (() => {
                const state = anchorState(anchorsScored, anchorHits, anchor)
                return h('span', {
                  className: 'dg-chip',
                  key: `a${index}`,
                  'data-hit': state,
                  title: state === 'none'
                    ? `${anchor} — ${t('anchorsPending')}`
                    : state === '1' ? anchor : `${anchor} — ${t('anchorsHint')}`,
                }, anchor)
              })())),
          anchorCapNote === ''
            ? null
            : h('div', { className: 'dg-note', key: 'anchorsCapped' }, anchorCapNote),
          heldAnchorNote(status, t) === ''
            ? null
            : h('div', { className: 'dg-note', key: 'anchorHeld' }, heldAnchorNote(status, t)),
          anchorsScored === false && anchorList.length > 0
            ? h('div', { className: 'dg-note', key: 'anchorsPending' }, t('anchorsPendingNote'))
            : null,
          h('div', { className: 'dg-label', key: 'historyLabel' }, t('history')),
          entries.length === 0
            ? h('div', { className: 'dg-note', key: 'empty' }, status === null ? t('loading') : t('empty'))
            : h('div', { className: 'dg-log', key: 'log' }, entries.map((entry, index) => {
              const row = h('div', {
              className: 'dg-row',
              key: 'r',
            }, [
              h('span', { className: 'dg-rowT', key: 't' }, clockOf(entry.at)),
              h('span', { className: 'dg-rowS', key: 's' },
                historySummary(entry, t)),
              h('span', {
                className: 'dg-tag',
                key: 'a',
                'data-tone': finalTone(entry.finalAction),
              }, finalLabel(entry.finalAction, t)),
            ])
              // A window reminder sits on a row whose streak is zero, so the row
              // has to carry the rule that fired or it reads as a contradiction.
              const why = contextDriftNote(entry, config, t) || budgetNote(entry, config, t) || gateNote(entry, t) || judgeGateNote(entry, config, t) || compactGateNote(entry, config, t)
              return why === ''
                ? React.cloneElement(row, { key: `${entry.at ?? 'x'}-${index}` })
                : h(React.Fragment, { key: `${entry.at ?? 'x'}-${index}` }, [
                  row,
                  h('div', { className: 'dg-rowWhy', key: 'why' }, why),
                ])
            })),
          timingLine === ''
            ? null
            : h('div', { className: 'dg-note', key: 'timing' }, timingLine),
          Number(status?.logTotal ?? 0) > entries.length
            ? h('div', { className: 'dg-note', key: 'logMore' }, fill(t('logMore'), { total: Number(status.logTotal), shown: entries.length }))
            : null,
        ]),
      ])
    }

  /**
 * The word a semantic verdict is reported with.
 *
 * A prohibition the check could not find in the answer is a prohibition the
 * round respected; printing the requirement words ("没做到") beside 未违反
 * reads as a failure the ruling never made.
 * @param {string} verdict `done`, `partial` or `missing`.
 * @param {string} [polarity] `forbid` for a prohibition.
 * @param {(key: string) => string} t Locale lookup.
 * @returns {string} Localized label.
 */
function judgeWord(verdict, polarity, t) {
  if (polarity === 'forbid') {
    return verdict === 'done' ? t('judgeForbidDone') : verdict === 'partial' ? t('judgeForbidPartial') : t('judgeForbidMissing')
  }
  return verdict === 'done' ? t('judgeDone') : verdict === 'partial' ? t('judgePartial') : t('judgeMissing')
}

  /**
 * The ratio a correction carries, with the polarity it counted.
 *
 * Every row that prints it — queued, sent, or the outcome that settled one —
 * prints the same numbers for the same round, so they all go through here. A
 * bare fraction makes one round read two ways across rows of one panel.
 * @param {{ reached?: number, total?: number, kind?: string }} pending Correction or outcome.
 * @param {(key: string) => string} t Locale lookup.
 * @returns {string} Ready-to-render text.
 */
function countedRatio(pending, t) {
  const reached = Number(pending?.reached ?? 0)
  const total = Number(pending?.total ?? 0)
  return `${reached}/${total}${kindTag(pending?.kind, t)}`
}

    function DriftDock(props) {
      return h(SessionDock, { ...props, key: props.sessionId })
    }

    function SessionDock({ sessionId, t, useSession }) {
      const [rect, setRect] = React.useState(null)
      const [summary, setSummary] = React.useState(null)
      const [refreshKey, setRefreshKey] = React.useState(0)
      const rootRef = React.useRef(null)
      const [saving, setSaving] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const revision = React.useRef(0)
      const writing = React.useRef(false)
      const selectRunning = (snapshot) => snapshot?.running === true
      const readRunning = typeof useSession === 'function' ? useSession : NOOP_SELECTOR
      const running = readRunning(selectRunning)

      React.useEffect(() => {
        if (writing.current) return undefined
        const request = ++revision.current
        let alive = true
        const tick = async () => {
          try {
            let parsed
            let missingRoute = false
            let readError = null
            try {
              parsed = await bounded(readStatus(sessionId))
            } catch (error) {
              if (error.status === 401 || error.status === 403) throw error
              // Only a host without the route (404) falls back to the switch
              // command: a timeout or a 5xx means the route is there and the
              // read failed, and falling back would report a failure as a
              // successful switch of a guard that never answered.
              if (error.status === 404) missingRoute = true
              else readError = error
              parsed = null
            }
            if (!alive || request !== revision.current) return
            const enabled = parsed?.config?.sessionEnabled
            if (missingRoute && typeof enabled !== 'boolean') {
              const current = await switchCommand(sessionId)
              if (!alive || request !== revision.current) return
              setSummary(previous => ({ streak: 0, escalateAt: 4, ...previous, enabled: current }))
              setFailed(false)
              return
            }
            if (typeof enabled !== 'boolean') {
              setSummary(null)
              setFailed(readError?.message === 'switchTimeout' ? 'switchTimeout' : 'switchRetry')
              return
            }
            const streak = typeof parsed.stats?.last?.streak === 'number' ? parsed.stats.last.streak : 0
            setSummary({ enabled: parsed.config.sessionEnabled, streak, escalateAt: parsed.config?.escalateAfter ?? 4, remindAfter: parsed.config?.remindAfter })
            setFailed(false)
          } catch (error) {
            if (!alive || request !== revision.current) return
            if (error.message === 'switchLegacy' || error.message === 'switchTimeout') setFailed(error.message)
            else setFailed('switchRetry')
          }
        }
        void tick()
        return () => { alive = false }
      }, [sessionId, running, refreshKey])

      const changeGuard = async () => {
        if (writing.current || !summary) return
        writing.current = true
        revision.current++
        setSaving(true)
        const mode = summary.enabled ? 'off' : 'on'
        try {
          const enabled = await switchCommand(sessionId, mode)
          setSummary({ ...summary, enabled })
          setFailed(false)
        } catch (error) {
          if (error.message === 'switchTimeout' || error.message === 'switchLegacy') setFailed(error.message)
          else setFailed('switchDenied')
        } finally {
          writing.current = false
          setSaving(false)
        }
      }

      const toggle = React.useCallback(() => {
        setRect((current) => {
          if (current !== null) return null
          const node = rootRef.current
          if (node === null) return null
          const box = node.getBoundingClientRect()
          return { left: Math.max(8, Math.min(box.left, window.innerWidth - 352)), bottom: window.innerHeight - box.top + 8 }
        })
      }, [])

      React.useEffect(() => {
        if (rect === null) return
        const onDown = (event) => {
          const node = rootRef.current
          if (node !== null && event.target instanceof Node && node.contains(event.target)) return
          const panel = document.querySelector('.dg-panel')
          if (panel !== null && event.target instanceof Node && panel.contains(event.target)) return
          setRect(null)
        }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [rect])

      const streak = summary?.streak ?? 0
      const tone = !summary?.enabled ? 'muted' : streakTone(streak, summary.escalateAt, summary.remindAfter)
      const badge = !summary?.enabled ? '' : streakBadge(streak, summary.escalateAt)
      const unknown = Boolean(failed) || !summary
      let label = t('loading')
      let title = label
      if (saving) {
        label = t('switchSaving')
        title = label
      } else if (failed) {
        label = t('switchRead')
        title = t(failed)
      } else if (summary) {
        label = t(summary.enabled ? 'switchOn' : 'switchOff')
        title = t(summary.enabled ? 'stopGuard' : 'startGuard')
      }
      const switchControl = h('button', {
        key: 'switch', className: 'dg-switch', type: 'button', title,
        role: unknown ? undefined : 'switch', 'data-unknown': unknown ? '' : undefined,
        'aria-label': unknown ? title : t('sessionSwitch'),
        'aria-checked': unknown ? undefined : summary.enabled,
        disabled: saving || (!failed && !summary),
        onClick: failed ? () => { setSummary(null); setFailed(false); setRefreshKey(key => key + 1) } : changeGuard,
      }, h('span', null, label))

      return h('div', { className: 'dg-root', ref: rootRef }, [
        h('button', {
          className: 'dg-pill',
          key: 'pill',
          'data-open': rect === null ? undefined : '',
          title: t('pill'),
          onClick: toggle,
        }, [
          h('span', { className: 'dg-dot', key: 'dot', 'data-tone': tone }),
          h('span', { key: 'label' }, `${t('pill')}${badge}`),
        ]),
        switchControl,
        rect === null ? null : h('div', {
          key: 'panel',
          style: { position: 'fixed', left: rect.left, bottom: rect.bottom, zIndex: 60 },
        }, h(DriftPanel, {
          sessionId,
          t,
          switchControl, switchError: failed,
          paused: !unknown && summary.enabled === false,
          running,
          onChanged: () => setRefreshKey((current) => current + 1),
          onClose: () => setRect(null),
        })),
      ])
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      // Pure decisions the panel renders from, exposed so a Node test can pin
      // them without a browser: the states a reader takes for measurements.

      __test: {
        singleItemNote, omittedNote, judgeDetail, judgeFlipNote, judgeRunNote, judgeWindowNote, narrowingNote, forbidViolationNote, totalCheckNote, scoringBrokenNote, itemAnchorNote, anchorsConsideredNote, windowNote, goalTextOf, anchorState, coverageText, streakBadge, percentOf, floorSuffix, streakNote, streakTone, statusFailureText, kindTag, hitEvidence, judgeTag, judgeWord, countedRatio, outcomeOf, namedOutcome, heldAnchorNote, reminderHead, timingNote, gateNote, judgeGateNote, judgeBandNote, compactGateNote, streakResetNote, itemMove, hitRatio, judgeSwitchNote, judgeRouteNote, groupRunNote, nextTargetNote, roundPrefix, carriedTag, contextDriftNote, budgetNote, clockOf, streakText, historyRate, historySummary, offNotes, shortAnswersNote, judgeOffNote, unmeasuredNames, fill, dict: DICT },
      apply(ctx) {
        host = ctx.remote
        const style = document.createElement('style')
        style.dataset.driftGuard = '1'
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'drift-guard: styles')
        ctx.effect(() => ctx.locale.register(NS, DICT), 'drift-guard: dictionaries')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'drift-guard',
          order: 20,
          locale: NS,
          inject: (sessionId) => ({ sessionId }),
        }, DriftDock))
      },
    }
  },
})
