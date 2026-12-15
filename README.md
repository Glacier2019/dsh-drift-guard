# dsh-drift-guard

A DeepSeek Harness plugin that notices when an agent's answers stop serving the human's task, and re-anchors the next request instead of letting the drift compound.

[中文说明](docs/DETAIL.zh.md) · [How it decides](docs/DETAIL.md) · [MIT](LICENSE)

## The problem it solves

Long agent sessions drift. You ask for one thing, twenty turns later the agent is polishing something adjacent, and every following request is built on that detour. A system prompt cannot catch this, because the task is not fixed when the session starts — it is whatever the human last asked for.

`dsh-drift-guard` keeps the task anchored, scores each answer against it, and — only after a cheap confirmation step — injects a short reminder or correction that names what is missing.

## What it does

- **Anchors the task.** The anchor is the latest human message, or a goal you pin with `/drift-guard-goal`. A pinned goal survives context compaction.
- **Decomposes it into sub-goals.** Up to 16, split on sentence and list-item boundaries, each tagged as a requirement or a prohibition (「不许/不要/禁止」 counts as a constraint, so *not doing it* is the win condition).
- **Scores every answer.** Lexical coverage of the anchor, measured over a window of recent steps rather than one turn.
- **Confirms borderline calls.** Coverage within ±15% of the 34% threshold goes to one small grouped model call; unparseable output falls back to the lexical verdict, and the call is cached per turn so it is paid once.
- **Re-anchors.** A reminder after 2 drifting rounds, a correction after 1 undone sub-goal. Both are debounced by a reading signature plus a 20-second cooldown, so one judgement is never injected twice in the same round.
- **Stays per-session.** Every number, goal and decision log is keyed by session and persisted to `~/.dsh/storages/drift_guard/sessions/<session-id>.json`, so a reload resumes the ledger instead of starting from zero.
- **Gets out of the way.** `/drift-guard-switch off` stops all scoring for that session and keeps the state; `/drift-guard-goal -` clears the pinned goal and falls back to the derived anchor.

## Install

### From a checkout (development)

```sh
dsh plugin add link:/absolute/path/to/dsh-drift-guard
```

Or add the same spec to your profile's `package.json` dependencies and restart `dsh web`.

### From the plugin market

Add this repository's market index URL as an index source in **Discover**, then install the bundle. The index for this repository is generated from `market/plugins.txt` — see [`docs/PUBLISH.md`](docs/PUBLISH.md).

### From npm (once published)

```sh
dsh plugin add dsh-drift-guard
```

`index.js` changes need a restart of `dsh web`; client-only changes need a page refresh.

## Use

| Command | What it does |
| --- | --- |
| `/drift-guard-goal <text>` | Pin the task. Empty shows the current goal; `+<text>` appends; `-` clears and falls back to the anchor |
| `/drift-guard-status` | Print the full status document as JSON |
| `/drift-guard-stats` | Print the tally in one line |
| `/drift-guard-switch off\|on` | Pause or resume scoring for this session |

The panel lives in the composer dock: a small pill shows the current streak, and the panel shows the goal, sub-goal coverage, the pending correction and the decision log.

## Configuration

Everything is set in `cordis.patch.yml` (or the plugin config in your composition):

```yaml
- id: drift-guard
  name: dsh-drift-guard
  config:
    minCoverage: 0.2       # answer/task overlap below which a step counts as drifting
    remindAfter: 2         # consecutive drifting steps before a reminder
    escalateAfter: 4       # consecutive drifting steps before a firmer reminder
    correctAfter: 1        # undone sub-goals before a correction
    recovery: judge        # compact | remind | judge
    subgoalMinCoverage: 0.34
    subgoalJudgeBand: 0.15 # coverage within this band goes to the semantic check
```

Misconfiguration fails loud at load: unknown keys, wrong types and `escalateAfter < remindAfter` all throw.

## Tests

```sh
npm run check   # syntax
npm test        # 170 behavioural checks, no network, no API key
npm run panel   # client-side pure functions and CSS contracts
```

The checks cover the pluggable surface (anchor, sub-goals, polarity, the drift streak, debounce, the two ledgers), the persistence round trip, corrupted records, cross-session isolation, and the panel's first-paint and disabled-control states.

## Privacy

The plugin reads the session's messages in-process. It sends nothing anywhere except the optional semantic check, which uses the model route you configure (`judge.provider` / `judge.model`, defaulting to the session's own model). Nothing is uploaded; state lives in your own `~/.dsh/storages/`.

## License

MIT — see [LICENSE](LICENSE).
