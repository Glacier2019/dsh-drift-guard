# Acceptance

This page maps each promise to the check that proves it. Run the commands from `plugins/dsh-drift-guard/`; the last column is the output observed on this machine at 2026-12-18T09:17:00+08:00, and `test/run.mjs` reads every check count on this page back together with the moment above it, so a stale count fails a test and so does a run that predates the code it reports on.

| Promise | Implementation | Evidence | Command | Observed |
| --- | --- | --- | --- | --- |
| The ruler is the brief or the constraint, never the session's `/goal` | `plan()` anchors on human messages; a goal-sourced message only starts a round | Check 101: a goal message after the brief cannot take the ruler; the goal-round smoke asserts the objective never appears in a correction | `node test/run.mjs` · `node --import tsx/esm test/goal-round.mts` | `drift-guard: 172 checks passed` / `goal-round smoke: all checks passed` |
| The brief is split into sub-goals and shown | `decomposeGoal()` splits on numbering, lines and sentence marks, then commas | The split rules each have a check; the panel lists the items row by row | `node test/run.mjs` | `drift-guard: 172 checks passed` |
| Drift is visible as a degree | Per-item coverage, drifting streak with lowest overlap, and the threshold line | The panel test covers the three decisions and the threshold suffix; the status document carries the same numbers | `node test/panel.mjs` | `drift-guard panel: all checks passed` |
| Each finished round is judged and corrected | `checkTiming: deferred` scores at the next step; the turn end scores a final round and queues its correction | The goal-round smoke reads a correction inside the real round driver; the e2e reads a reminder after a real compaction | `node --import tsx/esm test/goal-round.mts` · `node --import tsx/esm test/e2e-compact.mjs` | `goal-round smoke: all checks passed` / `e2e-compact: real compaction replaced history and the reminder still landed` |
| The process is visible | Panel: sub-goals, anchor row, recent decisions with their action, corrections with the injected text, and the queued one | The host check confirms the slot and route; the panel test confirms the render decisions | `node --import tsx/esm test/host-check.mts` · `node test/panel.mjs` | `slot check: conversation.composer.dock declared by this version, kind=list, scope=session` / `drift-guard panel: all checks passed` |
| Corrections carry their derivation | The basis paragraph names anchor source, coverage, threshold, scored range, fragment length, polarity, and how the do-first item is picked | Check 103 and its neighbours assert each basis sentence exists and matches the code | `node test/run.mjs` | `drift-guard: 172 checks passed` |
| The page's rerun block runs every layer the README lists | `run.mjs` reads both lists and compares the test files they name, so neither a layer dropped from the page nor a command the README never named survives | Check 142: the sets are equal in both directions; the deployment diagnostic was the layer the page had left out | `node test/run.mjs` | `drift-guard: 172 checks passed` |
| Session state survives a reload | `sessionRecords` is the hot copy; every record also goes to the `drift_guard` domain over storage-json, keyed by session id, and opening the domain reads it back before the first score | Checks 145, 148 and 150: the record round-trips, a second instance starts from the stored tally, and a record this version cannot read is moved aside instead of stopping the domain | `node test/run.mjs` | `drift-guard: 172 checks passed` |
| One judgement is not injected twice in the same round | The signature is the reading, not the words: book, progress, requirements met, and the item pointed at; a 20 s window keeps two different readings apart; a withheld line carries `debounced` | Checks 146 and 146b, plus the reminder step in check 21: the repeat survives more answers, a moved reading waits, another book and a new round go out | `node test/run.mjs` | `drift-guard: 172 checks passed` |
| The round reading and the session ledger are separate numbers | `roundReached` is what the scored round did; `done` and `globalDone` are the session ledger, which a fold does not reset | Checks 147 and 149: a requirement that moved keeps its mark, and the status document carries both readings even when the brief is the anchor | `node test/run.mjs` | `drift-guard: 172 checks passed` |
| One conversation's numbers never answer another's panel | Every slot is keyed by `session.id`, the storage table is keyed the same way, and the status route builds the payload from the id in the query alone | Check 151: a second session starts at zero, inherits no goal or decision log, and scoring it leaves the first session's counters untouched | `node test/run.mjs` | `drift-guard: 172 checks passed` |
| The primary button's label stays readable in either theme | The label colour is the theme's paired reading token (`--dsw-alias-label-primary-foreground`), not a fixed white, because the primary fill itself is a theme token: near-black in the light theme and near-white in the dark one | `test/panel.mjs` asserts the token is used, that the label is not pinned to a literal white, and that the button keeps a visible focus ring; the copy was ablated to `#fff` and the assertion failed on it | `node test/panel.mjs` | `drift-guard panel: all checks passed` |
| The plugin assembles in a real host | Commands, the Web route, the dock slot and the vocabulary path all register in the real framework | Framework smoke and cordis smoke | `node --import tsx/esm test/framework.mts` · `node --import tsx/esm test/cordis-smoke.mjs` | `framework smoke: all checks passed` / `cordis smoke: vocabulary path injects; judge degrades, confirms, and escalates; tallies are registered` |

## What no machine here can prove

Only the layout half of how it looks in a real browser is a human reading. `test/panel.mjs` settles the three decisions a reader acts on without a browser — the badge number counted against the threshold, struck and solid anchor chips, and the coverage dash before anything was measured — so the one thing left to a person is CSS layout in the real composer: a multi-line paste wrapping in the task field, and the correction body scrolling to its end. Restart `dsh web`, sign in, and look at that. The route half is settled by machine: `test/host-check.mts` mounts the plugin on a real WebServer and asserts that an anonymous request to `/drift-guard/status` is not 404 while an unknown path is. In a development session that request answers 401 (a host with an admission provider) or 503 (one without) — never 404 — so the route is registered; only its payload is out of reach without a signed-in session.

## Rerun

```sh
cd plugins/dsh-drift-guard
node test/run.mjs
node test/panel.mjs
node test/why-missing.mjs
node test/switch-dom.mjs
node --import tsx/esm test/framework.mts
node --import tsx/esm test/goal-round.mts
node --import tsx/esm test/host-check.mts
node --import tsx/esm test/cordis-smoke.mjs
node --import tsx/esm test/e2e-compact.mjs
```
