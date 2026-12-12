# Changelog — minecraft-survival-agent

Short, factual entries: what changed, why, and the result. The full
evidence for each Stage 5 round lives in `STAGE_5_REPORT.md`.

## Stage 5 v1.3 — 12 Dec 2026

- Bot fixes: stone craft handoff (planner navigates back to a placed
  crafting table within 128 blocks; blocked stone goal is suspended
  onto the goal stack, not abandoned), daylight-death escape (section
  7E dispatches actions without blocking the tick loop, so damage
  preemption can fire mid-action), desert sand-shelter stall
  (gravity-material blueprints omit the doorway-roof lintel and the
  roof center; blacklisted place coordinates bail out promptly).
- Validation-driven revisions from single-seed re-runs: roof center
  omitted (`c3c575b`), shelter material must cover the whole shelter
  (≥25 blocks held, `c7c8974`), step off the lower exit block before
  digging it out at dawn (`e6bea39`). Validation arc: S1 15/15, S3
  7/15 → 6/15 → 12/15 → 14/15.
- Tests 278/278 (was 269/269); `npm run check` clean. New
  `test/v1_3_fixes.test.js` (written test-first, 5 of 7 failed on the
  old code as designed).
- Result: matrix **0/5 passed — a regression from 1/5**. Plains 13/15
  (died ~30 s after dawn exit to a hostile outside the shelter; stone
  pickaxe now crafted), forest 6/15 (run aborted at 2,020 ticks while
  the bot was drowning — damage burst inside one wall-time slice beat
  the 100 ms tick loop), desert 14/15 (best yet; only Tool Progression
  — no exposed stone near the desert spawn), savanna 6/15 (was 15/15:
  Fix 2's fleeing walked the bot off a ledge, −18.9 fall, then a day
  stuck on unreachable flee destinations), mountainous 10/15 (Fix 1's
  navigate-to-table looped 331 times through impassable terrain and
  burned the 300-action budget in ~60 s, stopping the controller).
- Both stress tests **passed** (death recovery: 33 actions after the
  death; auto-reconnect: 5 actions after, reconnected at 202.0 s).
- Infra during the run: machine restarted twice (killed the first
  matrix launch ~3.5 min into S1; killed the first stress attempt with
  no logs — re-run cleanly). Operator error: a stray
  `tools/run-matrix.sh --help` launched a rogue matrix against the
  default paths; it overwrote `runs/S1-plains/harness.log` (v1 S1
  harness log lost; v1 evidence `result.json` survives) — never pass
  stray arguments to `run-matrix.sh`.
- Pushed to main as [to be added] (text files; the telemetry /
  transcript `.gz` files stay local — the GitHub connector takes
  UTF-8 only).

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
- Pushed to main as `8208f248f682cabf78be92e49410bc115ee1c0e1` (269 text
  files; the 40 telemetry / transcript `.gz` files stay local — the
  GitHub connector takes UTF-8 only). Note: the pushed snapshot's own
  copy of this file still says "to be added" for the SHA line — a
  snapshot cannot contain its own push SHA; this line was filled in
  locally afterwards (local commit `90de843`, amended).
