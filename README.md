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
- **Reads the reasoning separately.** The reasoning blocks of an answer are scored against the same anchor on their own signal: an answer can echo the task words while the working text behind it has left the task. Reasoning is never mixed into the answer's coverage, because it quotes task words and would raise the score it is measured by.
- **Can stop rather than nudge (`recovery: gate`).** At the escalation streak, tools outside `gateAllow` are denied until the model writes the conclusion it has or asks the human; the gate waits for `gateMinStep` steps, so a short turn is never blocked.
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

### From npm

```sh
dsh plugin add @glacier202612/dsh-drift-guard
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
  name: '@glacier202612/dsh-drift-guard'
  config:
    minCoverage: 0.2       # answer/task overlap below which a step counts as drifting
    remindAfter: 2         # consecutive drifting steps before a reminder
    escalateAfter: 4       # consecutive drifting steps before a firmer reminder
    correctAfter: 1        # undone sub-goals before a correction
    recovery: judge        # compact | remind | judge | gate
    subgoalMinCoverage: 0.34
    subgoalJudgeBand: 0.15 # coverage within this band goes to the semantic check
```

Misconfiguration fails loud at load: unknown keys, wrong types, `escalateAfter < remindAfter`, `judgeAfter`/`compactAfter`/`gateAfter` below `escalateAfter`, `correctEscalateAfter < correctAfter` and a non-positive-integer `judge.*` count or timeout all throw.

## Running the checks

Nine layers, each proving something the others cannot. The first four need nothing; the five below them run from the repository root and use `tsx` to import `src` through the workspace paths.

```sh
cd plugins/dsh-drift-guard && npm run check && npm test            # syntax + 176 unit checks on a stand-in context
cd plugins/dsh-drift-guard && node test/panel.mjs                  # the panel's decisions, loaded without a browser
cd plugins/dsh-drift-guard && node test/why-missing.mjs            # the deployment verdict, against stand-in hosts and profiles
cd plugins/dsh-drift-guard && node test/switch-dom.mjs             # the dock and panel controls, driven in a jsdom page
cd "$(git rev-parse --show-toplevel)"                              # the five below need the repository root
node --import tsx/esm plugins/dsh-drift-guard/test/framework.mts   # real loop, real Session: the correction reaches the request
node --import tsx/esm plugins/dsh-drift-guard/test/goal-round.mts  # real goal service and round driver: the correction lands inside a goal round
node --import tsx/esm plugins/dsh-drift-guard/test/host-check.mts  # real WebServer + manifest + slot map: route, bundle and panel slot are accepted
node --import tsx/esm plugins/dsh-drift-guard/test/cordis-smoke.mjs  # real plugin context: commands, vocabulary path and tallies register
node --import tsx/esm plugins/dsh-drift-guard/test/e2e-compact.mjs  # real session, real compaction: the reminder still lands afterwards
```

`npm run check && npm test` runs with no network and no API key. The five `tsx` layers need a DeepSeek Harness checkout with this plugin at `plugins/dsh-drift-guard`, because they boot the real loader, Session, goal service, WebServer and compaction service.

[docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) maps each promise this plugin makes to the check that proves it, with the commands and the output they printed.

The page opens by naming the moment that output was observed, and a moment on its own cannot say which code it saw. `node scripts/observe.mjs` writes `docs/observed.json` — that moment beside the SHA-256 of `index.js` and `client.js` — and `run.mjs` holds both pages to it, so changing either file without re-observing turns the suite red instead of leaving a page reporting a run that never saw the code beside it.

`run.mjs` drives a hand-built context and covers decomposition, polarity, negation boundaries, the judge band and the tallies. It also covers the gate arming on the streak and step alone after the reminder ceiling is spent, the judge route falling back to `agent.options` when there is no agent, the status route refusing a peer that is not the owner, and the added range and integer config checks. It also holds the check list to what the page claims: every block it counts carries a number, each number names exactly one block, and a lettered check keeps the plain block it extends, so "Check N" in these pages resolves to one claim instead of whichever a grep prints first. `run.mjs` also holds the panel to the payload: every field `client.js` reads is compared with the keys `statusPayload()` produces, so a renamed or dropped field fails the suite instead of rendering as a cell with no data. `panel.mjs` loads `client.js` through a stand-in module table and calls the three decisions the panel renders from — the chip state, the coverage cell and the pill badge — because those are where a number the reader trusts is chosen. `framework.mts` shows the correction actually reaching the model request, and the same words getting opposite verdicts inside and outside a negated sentence. `goal-round.mts` inspects the `<goal_round>` prompts a real driver injected: a correction lands there, the ruler stays what the human typed, and a goal the human never framed produces no sub-goals at all. It also shows a round judged by its own answers: progress does not carry itself forward, so a later drifting round reads as zero again. `host-check.mts` registers the status route on the real `WebServer` — a `503` there and a `401` on a host with an admission provider both mean the route exists; only `404` means it does not. It also compares the slot the panel registers with the composer children this version declares: a renamed slot is accepted and then never rendered, so the panel would vanish with nothing in the log.

## Verifying a running host

The panel reads `GET /drift-guard/status`, so a host that loaded this plugin answers that path — `401` without a session cookie, `200` with one — and a host that did not answers `404`.
A `dsh web` process keeps the code it loaded at start, so after changing `index.js` restart it; editing the file alone changes nothing:

```sh
curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:3080/drift-guard/status?session=probe'
```
`404` means this plugin is not in the running process: check that the profile lists it in `dsh.profile.bundles`, then restart.

`scripts/why-missing.mjs` answers the narrower question a `404` leaves open: whether the profile declares the plugin, whether the link underneath still points at this checkout, and whether the running process has it. Those are three different problems with three different fixes, and the verdict names which one you have:

```sh
node scripts/why-missing.mjs --base http://127.0.0.1:3080
```

`scripts/host-check.mjs` runs those host-side facts in one pass: it boots with the token `dsh web` prints, reads the status payload, follows the bundle reference the app shell advertises, and confirms the served bundle carries this checkout's `client.js` byte for byte — so a host that answers is also a host running the code you have. Without a token it still proves the route is registered, since `401` is not `404`.

```sh
node scripts/host-check.mjs --base http://127.0.0.1:3080 --token <the token dsh web printed>
```

## Privacy

The plugin reads the session's messages in-process. It sends nothing anywhere except the optional semantic check, which uses the model route you configure (`judge.provider` / `judge.model`, defaulting to the session's own model). Nothing is uploaded; state lives in your own `~/.dsh/storages/`.

## License

MIT — see [LICENSE](LICENSE).
