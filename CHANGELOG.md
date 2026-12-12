# Changelog — minecraft-survival-agent

Short, factual entries: what changed, why, and the result. The full
evidence for each Stage 5 round lives in `STAGE_5_REPORT.md`.

## Stage 4 — signed off 28 Sep 2026

- Natural-night acceptance: 15/15 gates passed on a single seed
  (`stage4-1790615796794`), 24,000 ticks, 20/20 HP, 0 deaths.
- Health-aware emergency policy, night enclosure audits, evidence
  packaging with SHA-256 manifest verification.
- Commit `e3fcfce`; sign-off commit `5894dae`.

## Stage 5 v1 — 12 Dec 2026

- First multi-seed repeatability matrix: 5 seeds (plains, forest, desert,
  savanna, mountainous), same 15 Stage 4 gates, ≥4/5 to pass.
- Result: **1/5 passed** (only savanna 15/15). Plains 10/15, forest 6/15,
  desert 4/15, mountainous 9/15. Dominant failures: terminal
  `failed_unsafe` (plains, desert), 150-action per-goal budget burned on
  the stone-pickaxe goal (forest, mountainous), no wood near the desert
  spawn.
- Both stress tests **failed**: no death recovery and no auto-reconnect
  existed in the code.
- Fixed a `SyntaxError` in the committed Stage 4 harness
  (`scripts/live-stage4-natural-night.js` line 1009, unterminated regex)
  that prevented it from parsing at all; the sign-off commit's harness
  as committed never ran.
- Pushed to main as `a6b76cf` (183 text files; the 10 telemetry /
  transcript `.gz` files stay local — the GitHub connector takes UTF-8
  only).

## Stage 5 v1.1 — 12 Dec 2026

- Bot fixes: bounded `failed_unsafe` recovery (2/run), action budget
  counts started actions only + no-progress detector, stone-pickaxe cap
  150 → 300, wood-scarcity navigation (logs to 128 blocks, dirt-reserve
  fallback). S1 exit check diagnosed, not loosened: the v1 plains
  failure was a stale `_dawnWaitStartTime`, not an over-strict check.
- Death recovery (respawn and resume, budget preserved) and
  auto-reconnect (capped exponential backoff) added.
- Harness gate: `npm run check` covers all scripts; matrix runner fails
  fast on syntax errors.
- Result: matrix still **1/5 passed**, but every seed improved or held —
  plains 14/15, forest 13/15, desert 8/15, savanna 15/15 (held),
  mountainous 14/15. No `budget_exceeded` anywhere. Both stress tests
  **passed** (death recovery: died twice, respawned, controller resumed;
  auto-reconnect: reconnected on its own, 21 actions after).
- Remaining failure: stone-pickaxe sequencing — stone never attempted in
  plains/forest, only 3 post-dawn gathers in mountainous.
- Tests 253/253. Pushed to main as `2e0d5d6` (226 text files; `.gz`
  evidence stays local).

## Stage 5 v1.2 — in progress

- Stale `_dawnWaitStartTime` fixed: reset per leave episode and on
  successful exit; dropped items no longer count as an exit obstruction;
  the safety reason is logged in the `exit_blocked` event.
- Stone-before-reserve sequencing: `findExposedStone` search widened
  32 → 64 blocks; a blocked stone plan no longer builds a shelter in
  the morning (waits for the dusk preemption instead).
- Post-dawn shelter deadline: the `TOD ≥ 12000` deadline check only
  fails during the night window (12000–23000), so a next-morning
  `build_shelter` fallback no longer fails instantly.
- Desert dirt-under-sand: dirt/grass under a sand/gravel layer is now
  gatherable (the bot mines from an adjacent column; the sand falls
  into the vacated hole).
- Sand as a last resort (Rob's choice): when no approved shelter
  material is reachable, the bot gathers sand and builds from it.
  Sand is a gravity block, so it is only ever the fallback — never
  chosen while dirt or cobblestone is available.
- Tests 269/269 (was 253/253); `npm run check` clean. The v1.1 recovery
  tests are now actually wired into `npm test` (they never ran before).
- Result: matrix still **1/5 passed** — plains 14/15 (held), forest 7/15
  (was 13/15: the bot died in daylight at TOD ~2500, stationary, ~2 HP/s
  while gathering stone — a new failure mode; death recovery worked live),
  desert 9/15 (was 8/15: reserve achieved via sand, shelter still not
  enclosed), savanna 15/15 (held), mountainous 14/15 (held). S1 gathered
  3 cobblestone but never crafted the stone pickaxe — the gather-to-craft
  handoff is the next bottleneck.
- Both stress tests **passed** (death recovery: 19 actions after the
  death; auto-reconnect: 9 actions after, on attempt 4 with a 240 s
  window — attempts 1–3 failed on test-harness timing only: the server
  restart raced a 54–80 s chunk save, and the 180 s window left no
  reconnect attempt after the server returned).
- Infra during the run: machine restart ~14:00 UTC killed the matrix
  mid-S5 (re-run cleanly on the same commit); S2's first attempt ended
  on a server disconnect at 2,000 ticks (re-run).
- Push: (to be added after the snapshot lands — see final handoff).
