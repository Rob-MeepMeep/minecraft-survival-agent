# Stage 5 Report — Multi-Seed Repeatability Matrix

**Date:** 12 Dec 2026
**Spec:** `STAGE_5_SPEC.md` v0.1 (5 seeds, all 15 Stage 4 gates unchanged per run, ≥4/5 to pass)
**Code:** commit `5894dae` (Stage 4 sign-off) plus the one-line harness fix below
**Environment:** Temurin OpenJDK 21.0.13.1, vanilla Minecraft server 1.21.11 (offline mode), Node v24.22.1, Mineflayer 4.39.0, Linux, 7.8 GB RAM
**Runner:** `scripts/run-stage5-matrix.sh` (each run: fresh world, 24,000 natural ticks, no operator intervention)
**Full data:** `stage5_matrix.json`, per-run evidence in `artifacts/stage5-runs/<run>/`

## Verdict: FAILED — 1 of 5 seeds passed (threshold was ≥4/5)

| Run | Biome | Seed | Spawn | Result | Gates | Ticks | Min HP | Final HP | Deaths |
|-----|-------|------|-------|--------|-------|-------|--------|----------|--------|
| S1 | plains | 7 | 199.5, 64, 523.5 | failed | 10/15 | 24,000 | 20 | 20 | 0 |
| S2 | forest | 2 | -23.5, 71, -9.5 | failed | 6/15 | 16,010 | 0 | 20 | 1 |
| S3 | desert | -1004380134897917446 | -9.5, 64, 40.5 | failed | 4/15 | 23,100 | 0 | 0 | 1 |
| S4 | savanna | 9039730026618633103 | 2.5, 72, -8.5 | **passed** | **15/15** | 24,000 | 20 | 20 | 0 |
| S5 | mountainous | 20 | -0.5, 98, -3.5 | failed | 9/15 | 24,000 | 20 | 20 | 0 |

The single-seed Stage 4 result did **not** generalise. The bot works when the early game goes smoothly (S4 reproduces the sign-off trajectory exactly), but it has no recovery from the three failure modes below, and each one is terminal for the run.

## Per-run root causes

### S1 — plains: exit_blocked → terminal failed_unsafe (10/15)
The bot did everything right up to the shelter: wooden pickaxe crafted, 30-block reserve at TOD 3339, shelter enclosed at TOD 3699, 20/20 HP throughout. At 21% (TOD ~5859), just after clearing the shelter doorway, the controller hit `controller_stop reason=exit_blocked`: every exit direction was deemed unsafe past the 60 s exit timeout, so it entered the `failed_unsafe` emergency policy and stayed there, observing, for the remaining ~13 minutes. Failed gates: tool progression (stone pickaxe never reached), night enclosure (0 audits ran — the sheltered wait loop never engaged), safe dawn exit, progression resumption, clean lifecycle.

### S2 — forest: per-goal action budget exhausted → idle → killed (6/15)
The controller stopped at ~4 minutes with `budget_exceeded`: the FailureTracker caps dispatched actions at 150 per goal, and the stone_pickaxe goal burned all 150 gathering in the forest (139 gathers, only 27 succeeded — 92 `could_not_reach_block`, 28 `cannot_dig_block`). Final inventory at the stop: wooden pickaxe, 2 oak logs, 27 leaf litter, 14 dirt — no cobblestone, never reached stone. The bot then stood idle at spawn with no shelter as night fell; mobs killed it at 16,010 ticks and the harness aborted the run on death. Note: the clean-lifecycle gate **passed** here — `budget_exceeded` via `controller_stop` does not set the lifecycle failure flag (only a preemption event or `failed_unsafe` does).

### S3 — desert: no wood nearby → failed_unsafe → died (4/15)
The desert spawn had no trees within reach. The bot spent the run navigating long distances (95 navigate actions, targets up to ~200 blocks away), gathered only dirt/grass, and never crafted a tool (0 craft/place actions, 0 inventory changes). At 42% (TOD ~10659, just before dusk), during shelter-material gathering, gather actions failed (`could_not_reach_block` ×2, `fluid_exposure_hazard` ×1 near water), it took damage, hit `controller_failure`, fled, then the plan failed → terminal `failed_unsafe`. It stood idle outdoors through the night; HP fell 20 → 12.8 → 3.9, and it died at 23,100 ticks.

### S4 — savanna: passed 15/15
Clean run. Progression and 30-block reserve complete early (reserve at TOD 3099), shelter enclosed TOD 10339, 1,267 night enclosure audits passed with 0 breaches, dawn exit TOD 23079, progression resumed after dawn. 20/20 HP and food throughout, 0 deaths, 0 slash commands, 0 injections, harness exit 0.

### S5 — mountainous: 150 intents, 0 actions, never moved (9/15)
Spawned on a windswept-hills peak (8.5, 94, -2.5) with no trees within 48 blocks. The controller issued the same `gather_logs_for_planks` intent 150 times over ~3 minutes — one per second — and **not one action ever started**. Intents count toward the 150 per-goal budget even when no action starts, so the controller stopped with `budget_exceeded` at 16%, having never moved from spawn. The bot then stood on the peak all night, untouched by mobs, completing all 24,000 ticks at 20/20 HP. Failed gates: tool progression, reserve, shelter, enclosure, dawn exit, progression resumption. Clean lifecycle passed (same reason as S2).

## Dominant failures

1. **`failed_unsafe` is terminal, with no recovery (S1, S3).** Once entered, the controller only emits observation ticks. It never re-plans, retries the shelter phase, or resumes. Two different triggers (exit check, gather failure + damage) lead to the same dead end.
2. **The 150-per-goal action budget is too tight and counts intents, not actions (S2, S5).** A gather-heavy early game on forest/mountainous terrain burns it; in S5 the budget was consumed by intents that never became actions.
3. **No wood near spawn is not handled (S3, S5).** The planner keeps issuing gather intents for distant trees instead of navigating to them once and settling, or falling back to dirt/sand for a shelter.
4. **Tool progression failed in 4 of 5 runs.** Only S4 verified the full causal chain (wood → wooden pickaxe → stone → stone pickaxe). The shelter phase, not tool crafting, is where runs are won or lost — but progression must complete first.

## Stress tests (separate from the survival rate — both failed)

Driver: `scripts/stress-recovery.js`. Both tests used the real controller on the savanna seed.

- **Death recovery: FAILED.** Bot killed via server console at 71.6 s into a stone-pickaxe run (it had already crafted a stone pickaxe). It respawned 0.1 s later at full HP — but the controller stayed stopped (`status: died`) and dispatched **0 actions** in the following 108 s. There is no respawn-and-resume path in the code; death is terminal by design.
- **Connection failure: FAILED.** Server stopped mid-run at 70.2 s; bot disconnected (EPIPE), controller stopped (`status: disconnected`). Server restarted and was back up, but the bot **never reconnected** in the remaining observation window and the server log shows no rejoin. There is no auto-reconnect in the code; recovery needs an external relaunch. Note: the stopped server's graceful shutdown hung on saving chunks and needed SIGKILL — an infrastructure wrinkle, not a bot failure.

## Harness bug found during this run (fixed in this commit)

The committed Stage 4 harness `scripts/live-stage4-natural-night.js` line 1009 had a `SyntaxError` — an unterminated regex in the evidence-packaging section — so it could not even parse. The first matrix attempt aborted after ~40 s per run with `infra_no_result` and no bot run took place. The fix is one line: `.replace(/\\/g, '/')` (match a backslash, per the code's own "platform-independent forward slash path" comment). No gate or threshold was touched. Verified with `node --check` and 250/250 unit tests. Consequence worth stating plainly: the sign-off commit's harness as committed never ran — the sign-off evidence must predate that edit. The bogus first-attempt results were deleted, not reported.

## Environment notes

- RAM is tight (7.8 GB total, ~240–580 MB available while the server runs) but caused no failure: `dmesg` shows no kernel OOM kills, and the `Killed` lines in run logs are the runner's own deliberate server restarts between seeds.
- Seeds: plains/forest/mountainous were found by sequential probing (seeds 1–45); desert and savanna were not found in 45 seeds and came from published seeds, verified first try on 1.21.11. All five spawn biomes were verified by generating the world and reading the spawn biome, not assumed.
- The `Killed` lines in run logs are the matrix runner's own `pkill` between seeds, not crashes.

## Recommended next steps (Stage 5.1)

1. Give `failed_unsafe` a recovery path — re-plan or retry the shelter phase instead of observing forever.
2. Rework the action budget: count started actions, not intents; raise or split the cap for the stone-pickaxe goal; add a no-progress detector (same intent repeated with no action started → move toward the resource or pick another target).
3. Handle wood scarcity: navigate to the nearest trees first, or fall back to dirt/sand shelter material when no wood is in range.
4. Investigate what made S1's shelter exits unsafe (hostile proximity vs terrain) — the exit-safety check may be too strict.
5. Add death and connection recovery (respawn resume, auto-reconnect) if Stage 5.1 wants them — currently absent by design.
6. Re-run the failed seeds (same seeds — no seed-shopping) after fixes, against this same 15-gate bar.

---

# Stage 5 v1.1 — Bot fixes + death recovery + auto-reconnect

**Date:** 12 Dec 2026
**Spec:** `STAGE_5_SPEC.md` v1.1 (same 5 seeds, same 15 gates, same ≥4/5 bar — nothing changed)
**Code:** commit `c7a1d34` (fixes commit `93a1a1b` + a matrix seed-lookup fix)
**Environment:** same as v1 (Temurin OpenJDK 21.0.13.1, vanilla server 1.21.11 offline mode, Node v24.22.1, Mineflayer 4.39.0, 7.8 GB RAM)
**Runner:** `tools/run-matrix.sh` with `MATRIX_FILE=runs/v1.1/stage5_matrix_v1_1.json RUN_BASE=runs/v1.1` (v1 files untouched)
**Full data:** `runs/v1.1/stage5_matrix_v1_1.json`, per-run evidence in `runs/v1.1/S<1-5>-<biome>/evidence/` (`.gz` telemetry stays local; not in the git snapshot)

## Verdict: FAILED — 1 of 5 seeds passed (threshold was ≥4/5)

| Run | Biome | Seed | Result | Gates | Ticks | Min HP | Final HP | Deaths | vs v1 |
|-----|-------|------|--------|-------|-------|--------|----------|--------|-------|
| S1 | plains | 7 | failed | 14/15 | 24,000 | 20 | 20 | 0 | 10/15 → 14/15 |
| S2 | forest | 2 | failed | 13/15 | 24,000 | 20 | 20 | 0 | 6/15 → 13/15 |
| S3 | desert | -1004380134897917446 | failed | 8/15 | 24,000 | 15 | 16 | 0 | 4/15 → 8/15 |
| S4 | savanna | 9039730026618633103 | **passed** | **15/15** | 24,000 | 20 | 20 | 0 | 15/15 held |
| S5 | mountainous | 20 | failed | 14/15 | 24,000 | 20 | 20 | 0 | 9/15 → 14/15 |

Every seed improved or held, but the bar is still missed. The fixes in this round eliminated the v1 failure modes they targeted (no `budget_exceeded` anywhere, recoveries fire, both stress tests pass) — the remaining failures are a different, narrower problem: the stone pickaxe is never reached in time (see below).

## Fixes implemented (with reasoning)

1. **`failed_unsafe` recovery (S1, S3).** Bounded: up to 2 attempts per run. On entering `failed_unsafe` the controller abandons the shelter blueprint, clears the goal stack, and re-plans from the primary goal in daylight or `build_shelter` at dusk/night, emitting `controller_unsafe_recovery`. Terminal only when the budget is spent. Regression tests in `test/shelter.test.js`, `test/stage4.test.js`, `test/release_hardening.test.js`, `test/matrix_scenarios.test.js`.
2. **Action budget (S2, S5).** The controller now increments the budget only after the primitive returns and only when `result.actionId` is set — pre-start refusals no longer consume budget. A no-progress detector cools the target/column after 10 identical non-starting intents (`controller_no_progress`). The stone_pickaxe per-goal cap is 150 → 300 via a new `maxDispatchedPerGoalByGoal` override (other goals stay at 150). Regression tests in `test/v1_1_recovery.test.js`.
3. **Wood scarcity (S3, S5).** The planner searches for logs up to 128 blocks and navigates to the nearest trees once and settles; when no log is in range in live mode it returns `blocked` / `no_accessible_log_found` instead of a bare gather intent, so the controller falls back to dirt reserve gathering through the existing `maintain_building_reserve` path. Simulated traces keep the old intent return. Regression test in `test/controller.test.js`.
4. **S1 exit check — diagnosed, not loosened.** A dedicated evidence review (telemetry, damage timeline, blueprints) found the v1 S1 failure was **not** hostiles or terrain: it was a **stale `_dawnWaitStartTime`** — the exit timer is set once and never reset per leave episode, so the second shelter's exit inherited an already-expired 60 s budget and went terminal after 2.9 s of waiting. All 119 telemetry snapshots showed zero nearby threats and 20/20 HP. The check itself was correct and is unchanged; the recovery in fix 1 is what saved S1 in v1.1 (14/15). The stale-timer fix itself (reset on `wait_out_night → leave_shelter` and on successful exit, plus excluding dropped-item entities from the ≤1.3 m obstruction check) is **not** in this round — it arrived after implementation and changing code mid-matrix would have broken comparability. It is the top recommendation for the next round.
5. **Death recovery.** The controller records the death, then a `_onSpawn` handler waits for a live bot and `resume()` restarts the same run from the primary goal, preserving `FailureTracker` counts (a fresh budget per life would silently raise the per-run cap). `connection.js` now passes `respawn: true` explicitly. The matrix harness no longer aborts on death (60 s respawn timeout) but `playerDiedDuringRun` stays sticky, so the Zero Player Deaths gate still fails any seed with a death — no gate changed.
6. **Auto-reconnect.** New `src/agent_stack.js` factory (bot + ActionManager + 7 primitives + controller); `main.js` rebuilds the stack with capped exponential backoff (5 s → 60 s cap) and restarts with `preserveBudget: true`, and the process-exiting `bot.on('end')` handler is removed. `scripts/stress-recovery.js` rewritten on the same factory. The matrix harness still aborts on disconnect (per the design review: there is no "zero reconnects" gate, and tolerating reconnects in the matrix would need an explicit Gate 15 decision — left for a later round).
7. **Harness gate.** `npm run check` now covers all `scripts/*.js` and `src/agent_stack.js`; the matrix runner fails fast on a syntax error. Also fixed: `seed_for()` derived the seeds path from the matrix path (broke with the v1.1 output dir) — seeds now always come from the shared verified `runs/seeds.json`; and `findSafeBlock` returns null instead of throwing on a bot without `findBlock`.

**Tests: 253/253 pass** (was 250/250), `npm run check` clean. New `test/v1_1_recovery.test.js` covers the per-goal cap, the no-progress detector, and death resume with budget preserved.

## Per-run root causes (v1.1)

### S1 — plains: 14/15, only Natural Tool Progression failed
Everything else is clean: wooden pickaxe, 30-block reserve at TOD 3099, shelter enclosed TOD 3459, 1,286 night audits, dawn exit TOD 23079, progression resumed, 20/20 HP, 314 actions with 313 succeeded. The stone pickaxe was never attempted — **zero** `gather_stone_for_cobblestone` intents. After the wooden pickaxe is equipped, the planner goes straight to `gather_building_reserve_early`; once the reserve is met, shelter preemption takes over, and after the shelter is enclosed the bot waits out the night instead of using the remaining daytime (shelter enclosed TOD 3459, ~8,500 ticks of daylight unused). After dawn only ~900 ticks remain.

### S2 — forest: 13/15, Tool Progression + Clean Lifecycle failed
Wooden pickaxe, reserve, shelter, night, dawn exit all achieved; 225 actions, no `budget_exceeded` (the v1 killer is gone). But at TOD ~23700, after dawn, a blocked stone plan fell back to `build_shelter` — and the planner's deadline check (`TOD ≥ 12000` = missed) fails instantly at any TOD ≥ 12000, including the morning after. Both recovery attempts burned in 4 seconds on the same instant failure (`shelter_deadline_missed` ×2, then terminal `failed_unsafe`). The recovery mechanism worked as designed; the plan it re-tried was doomed. Same stone-sequencing issue as S1 for the other failed gate.

### S3 — desert: 8/15, no reserve / shelter / dawn exit
The wood fix worked as designed (planner returned `blocked` / `no_accessible_log_found` → reserve gathering), but the bot then failed 99× with `no_building_materials_nearby`: desert dirt sits under sand and fails the reachability stand checks, so no reserve could be gathered, no shelter built. It survived the night outdoors (min HP 15, final 16, 0 deaths — up from a v1 death) and spent the end of the run fleeing hostiles. Two recovery attempts fired on instant-fail shelter plans, then terminal.

### S4 — savanna: passed 15/15 (held)
Clean run again, no regression. 24,000 ticks, 20/20 HP, harness exit 0.

### S5 — mountainous: 14/15, only Natural Tool Progression failed
Wooden pickaxe achieved, reserve, shelter, night, dawn exit all clean; 68 actions, 61 succeeded, 20/20 HP, no recovery needed. Stone was attempted — but only 3 gathers at the very end, after dawn — too late to craft a stone pickaxe. Same sequencing issue as S1/S2. Note: the first S5 attempt reached 82% (19,680 ticks, sheltered, 20/20 HP) when the machine restarted and killed the run; the clean re-run on the same commit is the recorded result, and the partial log is preserved as `harness.log.partial-killed-82pct`.

## Dominant remaining failure

**Stone-before-reserve sequencing.** In S1/S2 the stone goal is never attempted; in S5 it gets 3 gathers after dawn. The reserve detour fires immediately after the wooden pickaxe is equipped, shelter preemption follows, and the post-shelter daytime is spent waiting instead of mining. The next round needs to either attempt `findExposedStone` before diverting to reserve gathering, or use the post-shelter daytime (TOD ~3500–12000) for stone instead of waiting in the shelter. Secondary: the post-dawn `build_shelter` fallback (S2) and desert dirt-under-sand (S3) each need their own fix.

## Stress tests (separate from the survival rate — both PASSED)

Driver: `scripts/stress-recovery.js` (rewritten on `buildAgentStack`). Logs in `runs/v1.1/stress-*.jsonl`.

- **Death recovery: PASSED.** The bot died **twice** in one observation window: once on its own at ~40 s (spawned on a mountainous peak, cause unlogged) and once by console kill at ~64 s. It respawned both times (0.2 s and 0.1 s later) and the controller resumed dispatching actions after both (12 actions after the deaths, controller active and running at the end of the 180 s window). RunId `stress-death-1797075405499`. Note: the verdict's `respawnAtSeconds` (40.686) is from the first respawn while `deathAtSeconds` (63.58) is the second death — the driver's variables are overwritten on a second death, so read the two events from the JSONL, not the single verdict fields.
- **Connection failure: PASSED.** Server stopped mid-run at ~65 s; the bot disconnected, the driver rebuilt the stack with backoff (attempts at 5 s, 10 s, 20 s, 40 s), reconnected at 142 s once the server was back, and the controller restarted and dispatched **21 actions** after the reconnect, running at the end of the 180 s window. RunId `stress-disconnect-1797076042862`. Note: an earlier run (`stress-disconnect-2.log`) recorded FAIL, but on timing only — the tmux session died when the server stopped, so the restart command went nowhere and the server came back 4 s after the final reconnect attempt, past the 180 s window. The reconnect logic itself had already been observed working in the first corrupted attempt (spurious `ECONNRESET` at 7.4 s → stack rebuild, spawn at 13.2 s, actions resumed). The re-run is the official result. The driver also overwrites `disconnectAtSeconds` on every `end` event, so the verdict's 99.92 s is the last failed attempt, not the planned stop at ~65 s.

## Environment notes (v1.1)

- The matrix run was interrupted by a machine restart at 11:12 UTC (killed the S5 run at 82% and the progress waiter). S1–S4 evidence was intact; S5 was re-run cleanly on the same commit.
- The stress-test wrapper script outlived its parent shell (its pid was misread by the waiter), so it ran a second disconnect driver concurrently with the manual one — two drivers under one username caused `duplicate_login` kicks and a spurious `stop`. Both drivers and the wrapper were killed by pid and the disconnect test was re-run cleanly. Lesson: track wrapper pids from the script itself, not the launching shell.
- `pkill -f "server.jar"` matches the shell that runs it (its own command line contains the pattern) — kill servers by pid or by port (`fuser -k 25565/tcp`), never by that pattern in an exec command.
- RAM stayed tight (~350 MB available with the server running) but caused no failure; `dmesg` shows no kernel OOM kills.

## Recommended next steps (v1.2)

1. **Fix the stale `_dawnWaitStartTime`** (S1 v1 root cause, proven by evidence): reset it on `wait_out_night → leave_shelter` and on successful exit; exclude dropped-item entities from the ≤1.3 m `entity_obstruction_at_exit` check; log the safety reason in the `exit_blocked` event.
2. **Stone-before-reserve sequencing:** attempt `findExposedStone` before the reserve detour, or use post-shelter daytime for stone mining instead of waiting in the shelter.
3. **Post-dawn shelter deadline:** the `TOD ≥ 12000` deadline check must not fail a `build_shelter` plan the morning after, and the blocked-goal fallback should not send the bot to `build_shelter` after dawn.
4. **Desert dirt-under-sand:** dirt under a sand layer is not gatherable by the current reachability rules — needs digging down, relocating, or another shelter material.
5. Re-run the full matrix on the same five seeds against the same 15 gates and ≥4/5 bar after fixes (no seed-shopping).

---

# Stage 5 v1.2 — Stale exit timer, stone sequencing, post-dawn deadline, desert dirt, sand fallback

**Date:** 12 Dec 2026
**Spec:** `STAGE_5_SPEC.md` v0.1 (same 5 seeds, same 15 gates, same ≥4/5 bar — nothing changed)
**Code:** commit `30b8f00`
**Environment:** same as v1/v1.1 (Temurin OpenJDK 21.0.13.1, vanilla server 1.21.11 offline mode, Node v24.22.1, Mineflayer 4.39.0, 7.8 GB RAM)
**Runner:** `tools/run-matrix.sh` with `MATRIX_FILE=runs/v1.2/stage5_matrix_v1_2.json RUN_BASE=runs/v1.2` (v1/v1.1 files untouched); S2 and S5 re-run with the new `tools/run-seeds.sh S2 S5` (same per-seed steps, updates only those entries)
**Full data:** `runs/v1.2/stage5_matrix_v1_2.json`, per-run evidence in `runs/v1.2/S<1-5>-<biome>/evidence/` (`.gz` telemetry stays local; not in the git snapshot)

## Verdict: FAILED — 1 of 5 seeds passed (threshold was ≥4/5)

| Run | Biome | Seed | Result | Gates | Ticks | Min HP | Final HP | Deaths | vs v1.1 |
|-----|-------|------|--------|-------|-------|--------|----------|--------|-------|
| S1 | plains | 7 | failed | 14/15 | 24,000 | 20 | 20 | 0 | 14/15 held |
| S2 | forest | 2 | failed | 7/15 | 7,760 | 0 | 15 | 1 | 13/15 → 7/15 |
| S3 | desert | -1004380134897917446 | failed | 9/15 | 24,000 | 20 | 20 | 0 | 8/15 → 9/15 |
| S4 | savanna | 9039730026618633103 | **passed** | **15/15** | 24,000 | 20 | 20 | 0 | 15/15 held |
| S5 | mountainous | 20 | failed | 14/15 | 24,000 | 20 | 20 | 0 | 14/15 held |

S1/S4/S5 held, S3 improved by one gate, S2 regressed — but the S2 regression is a genuine new failure mode (a daylight death), not a reversion of a v1.1 fix. The stone pickaxe is still never crafted in any seed.

## Fixes implemented (with reasoning)

1. **Stale `_dawnWaitStartTime` (S1 v1 root cause).** Reset on the `wait_out_night → leave_shelter` transition and on successful exit; dropped-item entities (`type === 'item'`) no longer count as an exit obstruction; the safety reason is now logged in the `exit_blocked` event (`safetyReason: plan.reason`). The exit-safety check itself was NOT loosened. Regression tests in `test/v1_2_fixes.test.js` (controller-level: timer reset per episode, items excluded, reason logged).
2. **Stone-before-reserve sequencing.** `findExposedStone` search widened 32 → 64 blocks, with the gather maxDistance/timeout scaled (64 blocks / 60 s when far, 32 / 30 s when near); a blocked stone plan with the reserve met no longer builds a shelter in the morning — it switches to `observe_daylight` and waits for the dusk preemption. Regression tests in `test/v1_2_fixes.test.js`.
3. **Post-dawn shelter deadline.** The `TOD ≥ 12000` check in the planner's `build_shelter` now only fails inside the night window (`12000 ≤ TOD < 23000`, `DAWN_TIME` = 23000), so a next-morning `build_shelter` fallback no longer fails instantly (the S2 v1.1 killer). Regression tests in `test/v1_2_fixes.test.js`.
4. **Desert dirt-under-sand.** New `canDigUnderGravityOverhead` helper in `gather.js`: dirt/grass_block/sand/gravel/red_sand may be dug under a sand/gravel layer; stone/logs keep the old blanket rejection. Applied in `findSafeBlock`'s safety check, the gather action's pre-flight and revalidation checkpoints, and the `build_shelter` gather search (which also now allows sand above the target). Reasoning: the bot mines from an adjacent column, never from under the falling column (`isDirectlyUnderFeet` still enforced), and the sand falls straight down into the vacated hole. Regression tests in `test/v1_2_fixes.test.js` and updated `test/gather.test.js`.
5. **Sand as a last resort (Rob's choice, 12 Dec 2026).** `APPROVED_SHELTER_MATERIALS` in `shelter.js` now includes `'sand'` (commented as last-resort only, gravity block, fragile, never chosen while dirt/cobble is available); `getExpendableBuildingBlocks` in `planner.js` now counts sand (it only ever enters inventory through the fallback gather path, so counting it is bookkeeping, not a preference); new `selectShelterMaterial(items)` picks dirt, then cobblestone (only if >3 held, keeping 3 for the stone pickaxe), then sand; the blueprint is created with the selected material; the reserve goal (`maintain_building_reserve`) tries dirt then sand (`gather_sand_reserve`); the `build_shelter` gather section gathers the blueprint's material and falls back to sand, switching a not-yet-started blueprint's material to `'sand'` when it does. Single-material blueprint, no mixing. Regression tests in `test/v1_2_fixes.test.js` and updated `test/shelter.test.js`.

**Tests: 269/269 pass** (was 253/253), `npm run check` clean. New `test/v1_2_fixes.test.js` (13 tests) covers all five fixes. Also fixed: `test/v1_1_recovery.test.js` was never wired into `npm test` — it is now (its 3 tests run). `CHANGELOG.md` created at the repo root at Rob's request and backfilled (Stage 4, v1, v1.1).

## Per-run root causes (v1.2)

### S1 — plains: 14/15, only Natural Tool Progression failed
90 actions, 90 succeeded, 0 failed. Wooden pickaxe TOD 1199, reserve TOD 2899, shelter enclosed TOD 10379, 1,261 night audits, dawn exit TOD 23079, clean lifecycle, 20/20 HP. The sequencing fix worked as far as gathering: the widened 64-block search found stone and the bot collected **3 cobblestone** — enough for a stone pickaxe — but the pickaxe was **never crafted**: no `craft_stone_pickaxe` intent ever fired after the gather completed. Precise cause needs a trace review (leading hypothesis: the goal switches to the reserve before the craft step runs). Top v1.3 item.

### S2 — forest: 7/15, bot died in daylight (re-run)
First attempt: server connection lost at 2,000 ticks (`write EPIPE`, "Time stalled for > 20 seconds") while the bot was progressing normally (wooden pickaxe TOD 1779, stone_pickaxe goal active) — infrastructure, not a bot failure. Archived as `S2-forest-attempt1-infra/`.
Re-run: the bot **died in daylight at TOD ~2500**, HP 20 → 0 in ~11 seconds, stationary at (9.5, 58, 28.5), goal `stone_pickaxe`, no attacker and no nearby threats recorded, steady ~2 HP/s — drowning or suffocating while gathering stone. It did not move, flee, or escape while taking damage, despite the Stage 4 health-aware emergency policy. Death recovery worked in a live run: the controller resumed after death (controller-run-2), the bot respawned at spawn and went back to gathering logs. The run was then cut short at 7,760 ticks by another server disconnect (`disconnect.timeout`, EPIPE, time stalled) — but the Zero Deaths and Min Health gates were already failed, so the 7/15 stands. Note: both S2 attempts ended in a server-side disconnect; forest runs may stress the low-RAM server more, but that is unproven.

### S3 — desert: 9/15, reserve via sand, shelter still not enclosed
Reserve achieved TOD 6399 — the dirt-under-sand fix and the sand fallback both fired (`gather_sand_reserve`, sand collected and counted toward the reserve). But the shelter was never enclosed: `build_shelter` started at the dusk preemption (TOD ~10059) and stalled for ~1,800 ticks with no productive intents, then two `controller_unsafe_recovery` events fired at TOD ~12000 and the goal went terminal `failed_unsafe`. 97 actions attempted, 61 succeeded, 36 failed (18 `drop_not_collected`, 18 `could_not_reach_block`). The sand fallback got the reserve; the shelter build itself could not complete from sand. HP 20/20, 0 deaths.

### S4 — savanna: passed 15/15 (held)
Clean run again, no regression. 24,000 ticks, 20/20 HP, harness exit 0. Wooden pickaxe before stone pickaxe verified causally.

### S5 — mountainous: 14/15, only Natural Tool Progression failed (re-run)
First attempt killed by a machine restart at 4,080/24,000 ticks (17%) — archived as `S5-mountainous-attempt1-vm-restart`. At the kill the bot was in `observe_daylight` with progression and reserves complete at TOD 4739: the v1.2 sequencing fix working as designed (waiting for dusk instead of building a morning shelter).
Re-run: wooden pickaxe TOD 159, reserve TOD 1939, shelter enclosed TOD 10399, 1,258 night audits, dawn exit TOD 23099, clean lifecycle, 20/20 HP. 77 actions, 72 succeeded. Only **1 cobblestone** gathered all run; post-dawn progression resumed (crafting planks). Same single failing gate as S1.

## Dominant remaining failure

**The stone pickaxe is still never crafted.** S1 gathered 3 cobblestone and never crafted; S5 gathered 1. The sequencing fix got stone *attempted* (v1.1: zero intents in S1/S2), but the gather-to-craft handoff is the new bottleneck. Second: the S2 daylight death — the bot needs an escape response when taking steady damage while stationary. Third: the desert sand shelter build stalls instead of completing.

## Stress tests (separate from the survival rate — both PASSED)

Driver: `scripts/stress-recovery.js`. Logs in `runs/v1.2/stress-*.jsonl`.

- **Death recovery: PASSED.** The bot died by console kill at 63.9 s, respawned in 0.2 s, and the controller resumed dispatching actions — **19 actions** after the death, controller active and running at the end of the 180 s window. RunId `stress-death-1797086131069`. The v1.1 fix holds, and it was also observed working live in the S2 matrix re-run (respawn + resume after a real death).
- **Connection failure: PASSED (attempt 4, 240 s window).** Server stopped mid-run; the bot disconnected at 98.3 s, reconnected at 146.6 s, and the controller resumed — **9 actions** after the reconnect, running at the end of the window. RunId `stress-disconnect-1797087234687`. The v1.1 auto-reconnect fix holds. Attempts 1–3 failed on timing only, not on bot behaviour, and are recorded here because the harness failure is instructive:
  - Attempts 1–2: the restart never executed. The script sent `stop`, slept a fixed 10 s, then typed the restart into the same tmux session — but chunk saving took 54 s on this box (server log 14:44:45 → 14:45:39), so the restart line went into the dying console or was lost when the session closed with the server. Every reconnect attempt got `ECONNREFUSED`. The bot's reconnect logic ran correctly throughout (4 attempts, backoff 5 s → 60 s); there was never a server to connect to. Same failure mode as v1.1's first disconnect attempt.
  - Attempt 3 (harness fixed to wait for the java process to exit, then start the server in a fresh tmux session): the server did come back (log: starting 14:51:35, Done 14:51:37) — but at driver T+147 s, **8 seconds after** the last in-window reconnect attempt (~139 s); the next attempt would have been at ~199 s, past the 180 s window.
  - Attempt 4: same fixed restart, observation window extended 180 s → 240 s. The window is a test parameter, not a gate (reconnect is not one of the 15 gates): with server shutdown taking 60–80 s on this box, a 180 s window leaves no reconnect attempt after the server returns. The 240 s window is the standing procedure for this test from here on; `runs/v1.2/run-stress.sh` now carries the exit-wait restart and the 240 s disconnect window.

## Environment notes (v1.2)

- The machine restarted at ~14:00 UTC mid-matrix (killed the S5 run at 17% and the completion waiter). S1–S4 evidence was intact; S5 was re-run cleanly on the same commit.
- The first matrix launch failed in pre-flight on a relative-path bug (`RUN_BASE`/`MATRIX_FILE` passed as relative paths; the script `cd`s into the repo for the check). Relaunched with absolute paths; pre-flight passed. No run had started, nothing lost.
- Chunk saving takes 54–80 s on this box (fresh worlds, tiny exploration radius) — a symptom of how loaded the 7.8 GB machine is (swap ~464 MB used). Same family as the S2 server stalls and the `disconnect.timeout` that cut the S2 re-run short at 7,760 ticks.
- `tools/run-seeds.sh` added: re-runs selected seeds with the exact per-seed steps of `tools/run-matrix.sh`, updating only those entries in the matrix file.

## Recommended next steps (v1.3)

1. **Stone gather-to-craft handoff:** S1 held 3 cobblestone + sticks and never crafted. Trace why no `craft_stone_pickaxe` intent fired after the gather completed — likely the goal switches to the reserve before the craft step runs. Fix the handoff (craft before switching, or keep the stone goal active until the pickaxe exists), with a regression test.
2. **S2 daylight death:** add an escape response when the bot takes steady damage while stationary (move/flee, eat, break out) and/or avoid gathering in water or under overhangs. Also diagnose the repeated server disconnects on forest runs (both S2 attempts ended in one).
3. **Desert sand shelter:** the shelter build stalls when built from sand (18 `could_not_reach_block`, 18 `drop_not_collected` in S3). Find whether it is gather reachability or placement, and make the build loop report progress or bail earlier so recovery attempts are not spent at the dusk deadline.
4. **Harness:** keep the exit-wait restart and the 240 s disconnect window from this round. No gate changes.
5. Re-run the full matrix on the same five seeds against the same 15 gates and ≥4/5 bar after fixes (no seed-shopping).

# Stage 5 v1.3 — Craft handoff, daylight-death escape, desert sand-shelter stall

**Date:** 12 Dec 2026
**Spec:** `STAGE_5_SPEC.md` v0.1 (same 5 seeds, same 15 gates, same ≥4/5 bar — nothing changed)
**Code:** commit `e6bea39` (fixes landed in `f0862a7`, then validation-driven revisions `c3c575b`, `c7c8974`, `e6bea39`)
**Environment:** same as v1/v1.1/v1.2 (Temurin OpenJDK 21.0.13.1, vanilla server 1.21.11 offline mode, Node v24.22.1, Mineflayer 4.39.0, 7.8 GB RAM)
**Runner:** `tools/run-matrix.sh` with `MATRIX_FILE=runs/v1.3/stage5_matrix_v1_3.json RUN_BASE=runs/v1.3` (v1/v1.1/v1.2 files untouched); single-seed validation with `tools/run-seeds.sh` before the matrix
**Full data:** `runs/v1.3/stage5_matrix_v1_3.json`, per-run evidence in `runs/v1.3/S<1-5>-<biome>/evidence/` (`.gz` telemetry stays local; not in the git snapshot)

## Verdict: FAILED — 0 of 5 seeds passed (threshold was ≥4/5) — REGRESSION from 1/5

| Run | Biome | Seed | Result | Gates | Ticks | Min HP | Final HP | vs v1.2 |
|-----|-------|------|--------|-------|-------|--------|----------|-------|
| S1 | plains | 7 | failed | 13/15 | 24,000 | 0 | 20 | 14/15 → 13/15 |
| S2 | forest | 2 | failed | 6/15 | 2,020 | 5.33 | 6.33 | 7/15 → 6/15 |
| S3 | desert | -1004380134897917446 | failed | 14/15 | 24,000 | 20 | 20 | 9/15 → 14/15 |
| S4 | savanna | 9039730026618633103 | failed | 6/15 | 24,000 | 0 | 20 | 15/15 → 6/15 |
| S5 | mountainous | 20 | failed | 10/15 | 24,000 | 20 | 20 | 14/15 → 10/15 |

The three v1.3 fixes all worked in isolation (S1 validated 15/15; S3 validated 14/15), but the matrix regressed overall: S4 lost its clean pass and S5 fell four gates on a new failure mode the fixes introduced. This is an honest 0/5, not progress — the fixes fixed their targets and broke two other paths. See per-run root causes.

## Fixes implemented (with reasoning)

Each fix was diagnosed from the v1.2 per-run evidence first, then written test-first: `test/v1_3_fixes.test.js` was written to fail on the old code (5 of 7 tests failed as designed; the 2 control tests passed), then the fixes were implemented to green.

1. **Stone craft handoff (S1 v1.2 root cause, confirmed from transcript).** After the 3rd cobblestone, the controller switched goal to `maintain_building_reserve` and gathered dirt for the rest of the run. The planner's `stone_pickaxe` step 4 checks `findNearbyCraftingTable(bot, 24)` — the bot's only table was at spawn (~64 blocks from the stone site) — and with 3 planks (< 4 for a new table) and no logs within 32 blocks, the v1.1 guard returned `blocked` / `no_accessible_log_found`. The controller's 7C blocked handler then hard-switched to the reserve **without pushing the stone goal onto the goal stack** (unlike the reserve preemption, which suspends with a frame) — the stone goal was abandoned, not suspended. Fix: the planner returns a `navigate` intent to a table found within a wider radius (128 blocks) when the bot holds cobble + sticks but no table is near (the craft action itself navigates to a table within 32 blocks, so arriving within 2 blocks lets the next tick craft); the 7C handler now suspends the stone/wooden-pickaxe goal onto the stack instead of abandoning it, so it resumes when the reserve completes. Regression tests in `test/v1_3_fixes.test.js` (planner navigate-to-table, direct-craft-when-table-near, controller suspend-and-resume).
2. **S2 daylight-death escape (S2 v1.2 root cause, confirmed from damage timeline and transcript).** The bot gathered stone at (9,65,28), walked down a slope to (9.5,58,28.5), and took exactly −2 HP every ~1 s with no attacker and no nearby threats (drowning; regen ticks between hits), dying in ~12 s. The damage preemption code in `_tick` (busy branch) exists and passes in a mock test, but **in the live run `_tick` awaits the primitive directly** (section 7E: `result = await this.primitives.gatherer.gather(...)`), so the tick loop is suspended inside the 48 s gather and no tick ever runs to preempt it — the in-flight preemption was dead code in practice. Fix: section 7E now dispatches actions without blocking the tick loop (fire-and-forget into a new async `_dispatchAction(plan, runId)`; the old 7E tail moved verbatim: switch + result recording + failure tracking + next-tick scheduling), so the tick loop keeps running at 100 ms while busy; single-flight is still enforced by `ActionManager.isBusy`, and the completion handler runs as a promise microtask before any timer tick. The flee destination picker `findSafeFleeDestination` already rejects water/lava floor/body/head blocks, so the escape goes to dry land, and the gather action honours the abort signal. Regression test in `test/v1_3_fixes.test.js` (live preemption with a real `ActionManager`, mock gatherer running a 5 s action, health dropped to 18 mid-action, asserts a `controller_preemption` event with reason `damage_received` within 1.5 s and the gather cancelled).
3. **Desert sand-shelter stall (S3 v1.2 root cause, confirmed from transcript).** The build placed 21 sand blocks, then spun on the same coordinate (9,68,11) — **838 identical `place_shelter_block` intents** — because that coordinate is the doorway-roof lintel: the blueprint deliberately places it last "so it is supported by its adjacent roof blocks", but `place.js` pre-flight gravity check requires a solid block **directly below** a gravity block, and below the lintel is the open doorway (air), so the place primitive refuses pre-start with `gravity_block_unsupported_below` (actionId null). The no-progress detector fired but only cools the targetKey, which the build_shelter planner never consults, so the loop spun ~1,800 ticks until the two unsafe-recovery attempts were spent at the dusk deadline → terminal `failed_unsafe`. Fix: in `createShelterBlueprint` (`src/actions/shelter.js`), the doorway-roof coordinate is omitted when the material is a gravity block (sand/red_sand/gravel) — the audit (`auditEnclosure`) only checks `requiredCoordinates` plus floor/interior/player-inside, so omitting it keeps the audit consistent; the exit column (phase 5) still seals the doorway at y and y+1 at night; the 1-block gap at y+2 above the doorway is a real (small) opening, documented as part of the fragile sand shelter. Plus a bail-out guard in the planner's build_shelter coordinate loop: if the next coordinate's place key is blacklisted (`FailureTracker.isBlacklisted`, ≥3 consecutive failures), return `failed` / `shelter_block_unplaceable` so bounded recovery fires promptly instead of spinning. Regression tests in `test/v1_3_fixes.test.js` (sand blueprint omits the lintel, dirt blueprint still 25 coordinates, blacklist bail-out, normal-place control).

**Validation-driven revisions (found by single-seed re-runs, `tools/run-seeds.sh`, before the matrix):**

- **Roof center (`c3c575b`).** S3 validation 1: 7/15 (worse than v1.2's 9/15). The lintel fix was incomplete — the build placed 21/24 sand blocks, then stalled on the **roof center** (-11,65,46), the same gravity-over-air trap (it sits above the interior air, so `place.js` refuses it). The bail-out guard fired correctly, but recovery gathered sand and rebuilt a new shelter 1 block south, hit the same trap, spent both recovery attempts, went terminal `failed_unsafe`, and the bot died overnight to a husk. Fix: gravity-material blueprints also omit the roof center → 23 coordinates; test updated (sand/gravel 23, dirt still 25).
- **Shelter material must cover the shelter (`c7c8974`).** S3 validation 2: 6/15 — a different stall. The build used dirt this time and placed 3 dirt blocks, then stalled on the 4th with no action_start: the bot held **dirt:3 + sand:27** and `selectShelterMaterial` picked dirt (any dirt > 0), so it ran out of dirt mid-build (`item_not_in_inventory` — the only pre-start reason consistent with zero dirt in inventory and no action_start; the reason is recorded in the FailureTracker but never emitted to telemetry, which cost diagnosis time). Both unsafe-recovery attempts burned in ~7 s, shelter abandoned before dusk, bot died twice overnight, ended at 6.33 HP with `critical_health_no_recovery`. Fix: `selectShelterMaterial` now picks a material the bot holds enough of (≥25 blocks), keeping dirt > cobblestone (minus 3 for the pickaxe) > sand priority among materials that suffice, falling back to the largest holding. v1.2 test updated (it encoded the old any-amount rule); new v1.3 test covers the exact S3 inventory (dirt:3 + sand:27 → sand).
- **Step off the lower exit block (`e6bea39`).** S3 validation 3: 12/15 — shelter completed before dusk, night enclosure held, zero deaths, HP 20/20, clean lifecycle; the bot built a 23-block SAND shelter (material fix worked live). Remaining failures: Tool Progression (desert, no exposed stone), Safe Dawn Exit + Progression Resumption. Dawn exit diagnosis: after clearing the upper exit block the bot ended up standing ON the lower exit block, and `gather.js` refuses any target directly underfoot (`target_under_feet`) — **778 identical `clear_lower_exit_doorway` intents**, run expired inside its own shelter. Fix: `leave_shelter` checks `isDirectlyUnderFeet` before the lower clear and navigates to the shelter center first. Test: standing on the block plans `step_off_exit_block` to the center; at the center it plans the clear normally.

**Validation arc:** S1 15/15 (first full plains pass; transcript confirms Fix 1 live: navigated back to the table at spawn and crafted the stone pickaxe). S3: 7/15 → 6/15 → 12/15 → 14/15 (validation re-run 3: dawn exit verified, progression resumed; only failure Natural Tool Progression — desert, no exposed stone). S2's drowning is not deterministically reproducible, so no single-seed validation for Fix 2 — covered by the live preemption unit test.

**Tests: 278/278 pass** (was 269/269), `npm run check` clean. New `test/v1_3_fixes.test.js` (7 tests, extended to 9 across the revisions) covers all three fixes and the validation revisions. Same trap as v1.1: the new test file was initially missing from the `test` script in `package.json` — caught and fixed (the `package.json` diff is exactly one line). `CHANGELOG.md` updated for v1.3.

## Per-run root causes (v1.3)

### S1 — plains: 13/15, died just after dawn exit
Fix 1 works in the matrix for S1: the stone pickaxe was crafted (goal completed 18:10:42, 71 actions). The bot survived the night, completed dawn exit at TOD 23099, and **died ~30 seconds later, just outside its shelter** (TOD ~23200), taking −3 HP every 1.0 s with the source unresolved in the log (zombie-class damage: 3 HP/hit at 1/s, no attacker resolved) — a hostile waiting outside at dawn. No flee attempt is recorded in the transcript: the post-exit threat response did not trigger while the bot was taking damage. Failed gates: Zero Player Deaths, Minimum Health Safety Margin. Everything else passed, including Tool Progression — the v1.2 bottleneck is fixed in this seed. (Validation S1 was 15/15; the matrix death is run-to-run variance plus a gap in post-exit threat response, not a reversion of Fix 1.)

### S2 — forest: 6/15, run ABORTED at 2,020 ticks while drowning
The harness aborted at 2,020 ticks ("Time stalled for > 20 seconds") while the bot was drowning at 6.33 HP — the v1.2 failure mode, again. Damage arrived as a burst of 6 hits in 16 ms wall time, so Fix 2's preemption never got a tick in: the fire-and-forget tick loop only helps when damage arrives over multiple ticks; a burst inside one wall-time slice still kills the bot before any tick can preempt. Infra-abort + bot failure combined, so 6/15 is not a clean bot measure: the bot had not died when the harness gave up (min HP 5.33, final HP 6.33), but the Zero Deaths gate passed only because the run was cut short — the bot would almost certainly have died within seconds. Failed gates: Minimum Health, Final Health, Continuous Tick Advancement, Tool Progression, Reserve, Shelter, Enclosure, Dawn Exit, Progression Resumption.

### S3 — desert: 14/15, only Natural Tool Progression failed
Matches validation re-run 3. The sand shelter completed before dusk (23-block sand shelter), night enclosure held, zero deaths, HP 20/20, clean lifecycle, dawn exit verified, progression resumed. The only failure is Natural Tool Progression: the desert has no exposed stone near spawn, so the stone pickaxe was never crafted — a pre-existing desert gap, not a v1.3 regression. Best desert result yet (v1 4/15, v1.1 8/15, v1.2 9/15).

### S4 — savanna: 6/15, 15/15 → 6/15 (Fix 2 regression)
The bot took a single −18.9 hit (likely a ~22-block fall during a flee navigate) at TOD 2319, then spent the whole day in `flee_threat` at critical HP, stuck at (2.5,70,−4.5) with flee navigates timing out (134 evade intents in the first 10 min; flee destinations (0.5,72,−9.5)/(0.5,72,−10.5) unreachable, bot never moved from (2.5,70,−4.5)), never gathered the reserve or built a shelter, died at night (first death 18:51:09, TOD ~15600; after respawn, build_shelter instantly failed twice on `shelter_deadline_missed` at TOD 15666, both recovery attempts spent in 12 ms, terminal `failed_unsafe`). Fix 2 made the bot preempt/flee far more readily; the fleeing led it off a ledge and into a stuck spot. The fall itself: flee navigate action-48 from (4.5,72,−0.4) to (0.5,72,−11.5) started 18:39:56, snapshot 18:39:57 pos (3,72,−3.1) HP 20, damage 18:40:02 HP 20 → 1.1 (−18.9, source unknown), navigate failed "Path was stopped before it could be completed!" finalPos (2.5,72,−4.5). Failed gates: Zero Deaths, Min Health, Tool Progression, Reserve, Shelter, Enclosure, Dawn Exit, Progression Resumption, Clean Execution Lifecycle.

### S5 — mountainous: 10/15, Fix 1a regression (navigate loop burns the budget)
The planner's navigate-to-table intent targeted a table 21 blocks away through impassable mountain terrain (table (9,66,−116), bot (20.5,59,−132.5)); every navigate failed in ~40 ms ("No path to the goal!") but each STARTED, so it consumed budget — ~5 dispatches/second, 331 navigates (280 `navigate_to_crafting_table` intents, last at 19:04:54), 300-action budget exhausted in ~60 s → controller stopped `budget_exceeded` at 19:04:54 (TOD ~7200, twice in the transcript) → bot idle for the remaining 15 min (only `snapshot` telemetry after 19:04:54; bot frozen at (20.7,59,−138.6), HP 20), no shelter, no dawn exit. The navigate path has no fallback (craft a new table) and no blacklist check. Dusk preemption never fired because the controller had already stopped. (Reserve had been acquired at TOD 2979, goalStackDepth 1; only one `controller_goal_switched` in the whole run, 19:00:04, plus a resume to stone_pickaxe at 19:01:55.) Note: the S5 Clean Execution Lifecycle gate still PASSED despite the `budget_exceeded` stop — the gate's check does not catch this stop path; do not treat the gate as proof the controller stayed alive. Failed gates: Tool Progression, Shelter, Enclosure, Dawn Exit, Progression Resumption.

## Dominant remaining failure

**The fixes fixed their targets and broke two other paths.** Fix 1's navigate-to-table has no fallback when the table is unreachable (S5: 331 fast-failing navigates burned the 300-action budget in ~60 s and stopped the controller). Fix 2's always-on tick loop makes the bot flee far more readily, and fleeing can walk it off a ledge into a stuck spot (S4: −18.9 fall, then a whole day of unreachable flee destinations). S1's dawn-exit death and S2's drowning-burst show the escape response still has gaps (no flee recorded after dawn exit; a damage burst inside one wall-time slice beats the 100 ms tick loop). The stone pickaxe is now crafted in plains (S1) but still not in desert (no exposed stone) or mountainous (navigate loop).

## Stress tests (separate from the survival rate — both PASSED)

Driver: `scripts/stress-recovery.js`, launched by `runs/v1.3/run-stress.sh` (both modes, 240 s window, the standing procedure from v1.2). Logs in `runs/v1.3/stress-*.jsonl`. Recorded in `runs/v1.3/stage5_matrix_v1_3.json` under `stress`.

- **Death recovery: PASSED.** The bot died by console kill at 63.5 s, respawned in 0.1 s, and the controller resumed dispatching actions — **33 actions** after the death, controller active and running at the end of the 240 s window. RunId `stress-death-1797105606843`. Fix 2 did not break the v1.1/v1.2 death recovery path.
- **Connection failure: PASSED.** Server stopped mid-run; the bot disconnected at 139.5 s, reconnected at 202.0 s, and the controller resumed — **5 actions** after the reconnect, running at the end of the 240 s window. RunId `stress-disconnect-1797105885898`. The v1.1 auto-reconnect fix holds.

## Environment notes (v1.3)

- The machine restarted twice during the matrix: first launch 17:46 UTC was killed ~3.5 min into S1 by a VM restart (~17:50 UTC, uptime 0 min after reboot; S1 partial, no results, nothing lost). Re-launched 17:50 UTC; the relaunch's exec session was reaped after ~5 s but the matrix script and server survived it and kept running; a waiter polled for the script to exit and reported completion ~19:20 UTC.
- The first stress-test attempt (launched ~19:25 UTC) was killed by another VM restart at ~19:58 UTC with no logs and no results. It was re-run cleanly from scratch afterwards (both PASSED, above).
- **Operator error, own goal:** while launching the first stress attempt, the command included a stray `tools/run-matrix.sh --help`. That script takes no `--help` flag and simply ran — it launched a rogue full matrix against the default paths (`runs/stage5_matrix.json`, `runs/`), ran S1 and S2, and was mid-S3 when the 19:58 UTC restart killed it. The stress script never started because the rogue matrix was still running ahead of it in the same command chain. The rogue run overwrote `runs/S1-plains/harness.log` (the v1 S1 harness log is lost; the v1 S1 evidence `result.json` survives, runId `stage4-1797037883093`) and appended rogue lines to `runs/milestones.log`. The v1 matrix JSON tallies and all v1.3 data are intact. Lesson recorded here so it is not repeated: **never pass stray arguments to `run-matrix.sh`; invoke `run-stress.sh` directly with no preceding command.**
- `stage4_live_results.json` was checked after the matrix: the harness had overwritten it with the S2 v1.3 result (6/15) — reverted with `git checkout` to the committed Stage 4 record (STAGE_4_ACCEPTED, runId `stage4-1790541075638`), as in v1.2. The 15/15 sign-off evidence itself lives in `artifacts/stage4-runs/stage4-1790615796794/result.json` and was never touched.
- `.shelter_blueprint.json` persists in the repo dir across runs; it was cleared before validation re-runs (an abandoned blueprint is rejected by identity validation, but clearing removes any doubt).

## Recommended next steps (v1.4 — PROPOSAL ONLY, not agreed with Rob)

1. **Fix 1a navigate needs a fallback:** if the table is unreachable (pathfinder fails), craft a new table instead of looping, and do not let fast-failing navigates burn the action budget (e.g. check the blacklist / treat a pathfinder failure as a blocked plan, not a started action worth retrying 5×/s).
2. **Fix 2's flee behaviour needs a guard:** do not flee during daylight unless actually damaged, and do not keep fleeing to the same unreachable destination (re-pick or stand down when the destination cannot be reached).
3. **S1 dawn-exit death / S2 drowning burst:** investigate why no flee fired after the dawn-exit damage in S1, and whether a damage burst inside one wall-time slice can be caught (e.g. a synchronous damage listener that aborts the in-flight action immediately, rather than relying on the next 100 ms tick).
4. **Desert stone:** the desert has no exposed stone near spawn — the Tool Progression gate cannot pass there without a new behaviour (digging down for stone, or travelling further). This is a scope decision, not a bug fix: it may need a spec discussion rather than a code tweak.
5. Re-run the full matrix on the same five seeds against the same 15 gates and ≥4/5 bar after fixes (no seed-shopping). No gate changes.


# Stage 5 v1.4 — Table fallback, flee guard, post-completion watch, synchronous damage reaction

**Date:** 13 Dec 2026
**Spec:** `STAGE_5_SPEC.md` v0.1 (same 5 seeds, same 15 gates, same ≥4/5 bar — nothing changed)
**Code:** commit `46597c4` (all four fixes; no validation-driven code revisions after it — the S4 validation re-run was on this commit)
**Environment:** same as v1/v1.1/v1.2/v1.3 (Temurin OpenJDK 21.0.13.1, vanilla server 1.21.11 offline mode, Node v24.22.1, Mineflayer 4.39.0, 7.8 GB RAM)
**Runner:** `tools/run-matrix.sh` with `MATRIX_FILE=runs/v1.4/stage5_matrix_v1_4.json RUN_BASE=runs/v1.4` (absolute paths — the scripts `cd $REPO` mid-run, so relative paths break; see Environment notes). Single-seed validation with `tools/run-seeds.sh` before the matrix.
**Full data:** `runs/v1.4/stage5_matrix_v1_4.json`, per-run evidence in `runs/v1.4/S<1-5>-<biome>/evidence/` (`.gz` telemetry stays local; not in the git snapshot). A copy of the evidence (minus harness logs) is committed under `artifacts/stage5-runs-v1.4/` in the repo, including the S4 validation evidence under `S4-savanna/validation/`.

## Verdict: FAILED — 1 of 5 seeds passed (threshold was ≥4/5) — same tally as v1/v1.1/v1.2, up from v1.3's 0/5

| Run | Biome | Seed | Result | Gates | Ticks | Min HP | Final HP | vs v1.3 |
|-----|-------|------|--------|-------|-------|--------|----------|-------|
| S1 | plains | 7 | **passed** | 15/15 | 24,000 | 16 | 20 | 13/15 → 15/15 |
| S2 | forest | 2 | failed | 8/15 | 1,820 | 17.50 | 18 | 6/15 → 8/15 |
| S3 | desert | -1004380134897917446 | failed | 14/15 | 24,000 | 20 | 20 | 14/15 → 14/15 |
| S4 | savanna | 9039730026618633103 | failed | 9/15 | 24,000 | 14.31 | 18.47 | 6/15 → 9/15 |
| S5 | mountainous | 20 | failed | 9/15 | 24,000 | 13.50 | 15.83 | 10/15 → 9/15 |

Every seed improved or held except S5 (10/15 → 9/15), and the matrix is still 1/5: S2 is an infra abort, S3 is the known desert stone gap (out of scope), S4 is the flee loop returning in a new form, and S5 is the same unreachable-target shape hitting the shelter return instead of the crafting table.

## Fixes implemented (with reasoning)

Each fix was diagnosed from the v1.3 per-run evidence first. Full detail (including the section-1 correction and the 10 m line's test-suite origin) is in `CHANGELOG.md` under v1.4; the code carries WHY comments citing the v1.3 run evidence.

1. **Crafting-table fallback (S5 v1.3 root cause).** The planner now consults the navigate blacklist before issuing a navigate-to-table intent — a table failed 3+ times is never navigated to again; the bot gathers logs and crafts a fresh table where it stands. Plus: a navigate/goto failing in under 100 ms no longer consumes action budget (S5 v1.3's navigates failed in ~40 ms without the bot moving, yet each STARTED navigate consumed budget until 331 of them exhausted the 300-action cap in ~60 s). The failure is still recorded, so the blacklist accrues. The action cap is NOT raised (Rob's decision, 12 Dec 2026).
2. **Flee guard (S4 v1.3 root cause).** In daylight, flee on proximity only for an imminent threat (nearest hostile within 10 m); beyond 10 m, flee only when actually damaged. Damage still always flees; the threat-only trigger stays at night. The guard applies to BOTH flee triggers — 0B (idle) and section 1 (busy-branch preemption). The first draft only guarded 0B, and the S4 validation run repeated the v1.3 pattern within 2 minutes (58 evade intents, HP 20/20, flee_threat for the whole first 10%, zero damage) — section 1 is the trigger that actually fired in S4 v1.3, so it was guarded too and the validation re-run. Failed flee destinations are no longer cleared when flee ends by exhaustion — the blacklist now survives for the run and is cleared only when the threat genuinely clears. Matrix Scenario 1 updated to the new rule (a skeleton at 15 m in daylight no longer interrupts work until it lands a hit).
3. **Post-completion watch (S1 v1.3 root cause, confirmed from transcript).** The controller no longer stops when the primary goal completes after the night is survived (S1 v1.3 completed at 18:10:42.456, stopped 1 ms later, and the bot stood idle while a hostile hit it −3 HP/s until death at 18:11:14 with no reaction — no tick loop was running). It now switches to `observe_daylight`, keeping the tick loop, damage check and threat preemption live until the harness ends the run at 24,000 ticks. Pre-night completion is unchanged.
4. **Synchronous damage reaction (S2 v1.3 root cause).** The `_onEntityHurt` handler now reacts synchronously — a real HP drop cancels the in-flight action and forces an immediate tick, instead of waiting up to 100 ms for the next tick (S2 v1.3: 8 hits in a 31 ms wall-time burst while a gather was in flight; the tick loop never got a chance to preempt before the connection died). Fleeing and shelter goals are excluded.

**Validation (single-seed, before the matrix):** S4 savanna re-run on commit `46597c4`: **13/15 FAIL** — the flee cycle is broken (16 evade intents total, vs 227 in v1.3; the bot worked, sheltered, exited cleanly) and Fix 3 fired live (`controller_post_completion_watch` 02:09:13). The only failures are the two health gates: a single **−18.77 hit at 01:52:06** (HP 20 → 1.23, attacker None, no nearby threats) cost min health (1.23 < 8) and final health (6.40 < 12; food stuck at 17, below the 18 needed for natural regen, and the eat threshold is 14, so it never ate to regen). That hit is most likely a **point-blank creeper explosion, not a ledge fall**: the bot's logged positions stay at y≈71–73 throughout (no ~22-block drop), the hit came 55 ms after a hostile preemption, and the creeper would have died in the blast (matching the attacker-None signature). This corrects the v1.3 report's "likely a ~22-block fall" reading of the S4 −18.9 hit, which has the same signature — the v1.3 S4 killer was probably a creeper too. Whether a creeper guard belongs in scope is a decision for v1.5, not something added silently here.

**Tests: 292/292 pass** (was 278/278), `npm run check` clean. New `test/v1_4_fixes.test.js` (14 tests: planner blacklist, instant-navigate budget, daylight/night/damage flee, flee-exhaustion blacklist, post-completion watch, hurt-event sync cancel + no-damage + shelter controls, and 3 section-1 busy-branch tests). `CHANGELOG.md` updated for v1.4.

## Per-run root causes (v1.4)

### S1 — plains: 15/15, first clean plains pass in Stage 5
Stone pickaxe crafted early; 5 evade intents; one damage event — a skeleton hit for −2.5 at 02:31:26 (post-dawn, goal `flee_threat`; HP 20 → 17.5, min HP 16 for the run, regened to 20 by the end). Fix 3 confirmed live in the matrix: `controller_post_completion_watch` fired at 02:31:17, the bot fled the skeleton and survived. Shelter + dawn exit clean. This is the first 15/15 plains pass across all five rounds (v1 10/15, v1.1 14/15, v1.2 14/15, v1.3 13/15).

### S2 — forest: 8/15, run ABORTED at 1,820 ticks (EPIPE — infra, not a bot failure)
Same abort as S2 v1.3: the connection died (`write EPIPE` 02:36:03), the controller stopped `disconnected`, ticks stalled, and the harness aborted after 20 s. The bot was healthy — HP 18, both health gates PASSED, 0 deaths, 0 evades. Fix 4 worked live: a gather was cancelled on `damage_received` in 70 ms (action-16, the damage arriving at 02:36:03, the same second the connection died). The 7 failed gates are all knock-ons of the early abort (tick advancement, tool progression, reserve, shelter, enclosure, dawn exit, progression resumption). The EPIPE root cause is still undiagnosed — the server log is overwritten by the next seed's start, so the evidence is gone by the time the abort is noticed. A re-run is the honest way to get a clean S2 measure; it was not re-run in v1.4 (see Dominant remaining failure).

### S3 — desert: 14/15, only Natural Tool Progression failed
Identical to v1.3. HP 20/20, 2 evades, 0 damage, shelter + dawn exit clean. The only failure is Natural Tool Progression: no exposed stone near the desert spawn, so the stone pickaxe was never crafted — the pre-existing desert gap, deliberately out of scope for v1.4.

### S4 — savanna: 9/15, the flee loop returned in a new form
The bot survived outdoors (HP 18.47, min 14.31, both health gates PASSED, 0 deaths, 24,000 ticks) but did almost nothing all day: **1,197 evade intents**, ping-ponging between four spots ~4 blocks apart at ~1 flee/second, each navigate "succeeding" in ~800 ms. Failed gates: Tool Progression, Reserve, Shelter, Enclosure, Dawn Exit, Progression Resumption. The v1.4 flee guard changed the trigger but not the persistence: when mobs persistently chase, the bot flees, resumes, and immediately re-flees because a threat is still within 10 m. Worse, the persistent flee blacklist (Fix 2b) may be corralling it — every failed destination stays blacklisted for the run, so the valid destination set shrinks until only nearby spots remain, and the flee destinations can be as close as ~4 m (the no-threats tier) when the threat momentarily leaves range. The validation run (16 evades) and the matrix run (1,197 evades) are the same seed and the same code — the difference is random mob spawns near the world start, so the guard's effect is luck-dependent. The flee loop is the top v1.5 item: the bot needs a persistence rule (stop fleeing after N cycles and fight / stand ground / pick a far destination that actually clears the threat radius), not just a trigger rule.

### S5 — mountainous: 9/15, the table loop is gone but the shelter return has the same shape
Fix 1 worked as designed: **no `budget_exceeded`**, the run went the full 24,000 ticks, and the table-navigate loop (331 navigates in v1.3) did not recur. But the same unreachable-target shape hit a different navigate: at dusk the bot needed to return to its shelter center 12.9 blocks away through mountain terrain, and `navigate_to_shelter_center` failed instantly (~50 ms, `destination_distance_exceeded`) **~7 times per second** (actions 753–759 in ~1 s, same target, same failure). The instant failures did not consume budget (Fix 1's exemption), but the failure tracker tripped `controller_unsafe_recovery` twice and then `controller_failure` → goal `failed_unsafe` at TOD 12079, past the shelter deadline. No shelter, so the bot spent the night alternating `failed_unsafe` / `flee_threat` (154 evades) and failed Shelter, Enclosure, Dawn Exit, Progression Resumption, and Clean Execution Lifecycle (`failed_unsafe`). The reserve was acquired early (TOD 2119) and both health gates passed (min 13.50, final 15.83, 2 damage events). Stone pickaxe was also **not causally verified** (Tool Progression failed) — the v1.3 S5 stone gap is not closed by the table fallback alone. The shelter return needs the same treatment as the table: a fallback (rebuild where the bot stands) or a blacklist + re-site, instead of retrying an unreachable target until the unsafe path trips.

## Dominant remaining failure

**The fixes fixed their targets and the failure moved, not away.** Fix 1 killed the table-navigate loop but the shelter-return navigate has the identical shape (unreachable target, instant failures, no fallback) and tripped the unsafe-recovery path instead of the budget. Fix 2's flee guard stops the bot fleeing from distant threats, but when mobs persistently chase it the bot still flees forever — and the persistent blacklist may shrink its escape options to a 4×4 pen. The two health gates are no longer the binding constraint (S1, S4 and S5 all passed them; S2's were passed too before the abort) — the binding constraints are now **flee persistence** (S4) and **unreachable-target fallback** (S5, generalised beyond the crafting table). S2's repeated EPIPE abort is an infra problem that needs a diagnosis (or at least a preserved server log) before it can be called a bot result. The desert stone gap remains out of scope and still costs S3 one gate.

## Stress tests (separate from the survival rate — both PASSED)

Driver: `scripts/stress-recovery.js`, launched by `runs/v1.4/run-stress.sh` (both modes, 240 s window, the standing procedure from v1.2). Logs in `runs/v1.4/stress-*.jsonl` and `runs/v1.4/stress-*.log`. Recorded in `runs/v1.4/stage5_matrix_v1_4.json` under `stress`.

- **Death recovery: PASSED.** The bot died by console kill at 63.8 s, respawned at 64.2 s, and the controller resumed dispatching actions — **33 actions** after the death, controller active and running at the end of the 240 s window. RunId `stress-death-1797133312879`. The v1.4 fixes did not break the v1.1 death recovery path.
- **Connection failure: PASSED.** Server stopped mid-run; the bot disconnected at 98.8 s, reconnected at 145.9 s, and the controller resumed — **13 actions** after the reconnect, running at the end of the 240 s window. RunId `stress-disconnect-1797133641202`. The v1.1 auto-reconnect fix holds.

## Environment notes (v1.4)

- **Evidence-collection bug in `tools/run-matrix.sh` (found and fixed).** For S4, the OUTDIR already held validation evidence from `run-seeds.sh`, so the script's `mv "$EVID" "$OUTDIR/evidence"` nested the new evidence dir INSIDE the old one instead of replacing it (no `rm -rf` first — `run-seeds.sh` has one, `run-matrix.sh` did not), and the matrix JSON was then updated from the STALE `result.json` (13/15, the validation result) while the real matrix run was 9/15. Fixed by hand: validation evidence archived to `runs/v1.4/S4-savanna/evidence-validation/`, matrix evidence flattened into `evidence/`, matrix JSON corrected to 9/15 (the script's final summary confirms 9/15; its per-seed line still said 13/15 from the stale read). The script itself is fixed with a one-line `rm -rf` plus a WHY comment (`tools/run-matrix.sh`, workspace tooling, not part of the repo commit).
- **Runtime restart during stress tests.** The combined stress script was killed by a VM restart at ~03:46 UTC after the death test had passed and been recorded in the matrix JSON, before the disconnect test started (no disconnect log existed). The disconnect test was re-run alone from a copy of the script (`runs/v1.4/run-stress-disconnect-only.sh`, death line removed) and PASSED. No results were lost.
- **VM restarts continue.** No restart hit the matrix itself this round (unlike v1.1/v1.3). The matrix ran 02:11–03:40 UTC uninterrupted.
- `stage4_live_results.json` was checked after the matrix: the harness had overwritten it with the S5 v1.4 result (9/15) — reverted with `git checkout` to the committed Stage 4 record (STAGE_4_ACCEPTED, runId `stage4-1790541075638`), as in v1.2/v1.3. The 15/15 sign-off evidence itself lives in `artifacts/stage4-runs/stage4-1790615796794/result.json` and was never touched.
- `.shelter_blueprint.json` persists in the repo dir across runs; cleared after the runs (it is gitignored).
- `tools/run-matrix.sh` / `tools/run-seeds.sh` break with RELATIVE `MATRIX_FILE`/`RUN_BASE` (they `cd "$REPO"` mid-run) — always pass absolute paths. The first S4 validation attempt failed this way (server started, harness never ran); no bot run happened and state stayed clean.
- The S4 validation run's evidence dir (`stage4-1797126226460`) is preserved under `artifacts/stage5-runs-v1.4/S4-savanna/validation/` in the repo.

## Recommended next steps (v1.5 — PROPOSAL ONLY, not agreed with Rob)

1. **Flee persistence (S4 killer):** the flee guard only gates the trigger. Add a persistence rule: after N flee cycles without the threat clearing (or when the bot has not moved >X blocks in Y seconds while fleeing), stop fleeing and either attack the threat (the bot has an `attack` primitive, currently unused by the controller) or stand ground and resume work. Also investigate whether the persistent flee blacklist is corralling the bot into nearby destinations — blacklist entries may need expiry, or the flee picker may need a minimum destination distance that actually clears the threat radius.
2. **Unreachable-target fallback, generalised (S5 killer):** the shelter return needs the same treatment Fix 1 gave the crafting table — if the shelter center is unreachable, rebuild the shelter where the bot stands (or re-site it), instead of retrying the same navigate until the unsafe path trips. Audit the other single-target navigates (reserve site, stone site, exit) for the same shape.
3. **S2 EPIPE diagnosis:** the forest seed has now aborted on EPIPE twice (v1.3 at 2,020 ticks, v1.4 at 1,820 ticks) at a similar early point. Preserve the server log per seed (the matrix script truncates `server.log` on each start) and check whether the server process is dying (OOM?) or the connection is dropping for another reason. A clean S2 re-run is needed before its 8/15 can be read as a bot result.
4. **Creeper guard (S4 validation):** the −18.77 hit is most likely a point-blank creeper explosion. Options: flee further/sooner from creepers specifically, or attack-and-retreat. This is a scope decision — the validation run's health gates were lost to one hit, and the matrix run's S4 failure is the flee loop, not the creeper, so a creeper guard is not the top item.
5. **Desert stone:** unchanged from v1.3 — no exposed stone near the desert spawn; Tool Progression cannot pass there without a new behaviour (digging down, or travelling further). Still a scope decision, not a bug fix.
6. Re-run the full matrix on the same five seeds against the same 15 gates and ≥4/5 bar after fixes (no seed-shopping). No gate changes. Do NOT raise the action cap.


# Stage 5 v1.5 — Flee persistence, shelter re-site, EPIPE diagnosis, creeper guard, desert stone

**Date:** 13 Dec 2026
**Spec:** `STAGE_5_SPEC.md` v0.1 (same 5 seeds, same 15 gates, same ≥4/5 bar — nothing changed)
**Scope:** approved by Rob 13 Dec ~19:54 GMT: core three fixes PLUS creeper guard and desert stone.
**Code:** commits `be6be85` (five fixes), `c7b9ce7` + `df6ba46` (explore-for-wood, from desert validation), `a714cd0` (test expectation). Tests 302/302, `npm run check` clean. New `test/v1_5_fixes.test.js` (10 tests).
**Full data:** `runs/v1.5/stage5_matrix_v1_5.json`, per-run evidence in `runs/v1.5/S<1-5>-<biome>/evidence/`, preserved `server.log` + `infra-diagnostics.txt` per seed (new in v1.5). Evidence copy in `artifacts/stage5-runs-v1.5/` (`.gz` telemetry stays local).

## Verdict: FAILED — 1 of 5 seeds passed (threshold was ≥4/5) — same tally as v1.4

| Run | Biome | Seed | Result | Gates | Ticks | Min HP | Final HP | vs v1.4 |
|-----|-------|------|--------|-------|-------|--------|----------|---------|
| S1 | plains | 7 | **passed** | 15/15 | 24,000 | 20 | 20 | 15/15 → 15/15 |
| S2 | forest | 2 | failed | 5/15 | 2,060 | 0 | 0 | 8/15 → 5/15 |
| S3 | desert | -1004380134897917446 | failed | 12/15 | 24,000 | 0 | 20 | 14/15 → 12/15 |
| S4 | savanna | 9039730026618633103 | failed | 11/15 | 24,000 | 0 | 9.33 | 9/15 → 11/15 |
| S5 | mountainous | 20 | failed | 9/15 | 24,000 | 20 | 20 | 9/15 → 9/15 |

The flee loop is broken (S4: 30 evades, was 1,197) and plains held its clean pass, but three seeds lost health/death gates to single events (drowning burst, post-dawn husk, creeper blast) and desert/mountainous tool progression is blocked by wood scarcity, not stone.

## Fixes implemented (with reasoning)

1. **Flee persistence (S4 v1.4 killer) — worked.** A flee episode exits into a 60 s stand-ground window after 4 attempts without the threat clearing (resume work, attack melee threats in reach; never at low health, never vs a creeper); 3 flee episodes in 90 s also enter stand-ground; BOTH flee triggers honour it (guarding one trigger was the v1.4 section-1 mistake). Failed-destination blacklist entries expire after 60 s (the run-long blacklist may have corralled S4 v1.4). Minimum flee distance is a floor: short tiers removed (the no-threat tier proposed 4 m hops, still inside the 10 m trigger radius). S4 matrix: 30 evade intents total, stand-ground fired, bot worked and sheltered — the 1,197-evade ping-pong did not recur.
2. **Unreachable-target fallback generalised (S5 v1.4 killer) — implemented, not exercised.** A blacklisted `navigate_to_shelter_center` now abandons the shelter and re-sites where the bot stands (old centre cooled down so it is not re-picked, max 3 re-sites), instead of failing ~7×/sec into `failed_unsafe` at dusk. Exit landing tries alternative doorways when blacklisted. Reserve/stone gathers already cool their targets down; the crafting table got this in v1.4. In the S5 matrix run no shelter was ever attempted (see below), so the re-site path is covered by unit test only — not yet proven live.
3. **Forest EPIPE diagnosis (S2) — diagnosed.** `run-matrix.sh`/`run-seeds.sh` now preserve each seed's `server.log` plus infra diagnostics before the next seed truncates it. S2 v1.5: the preserved log shows the server stayed alive (process alive at harness exit, ~545 MB available, no OOM) and recorded "SurvivalAgent drowned" — the EPIPE is client-side, after the bot drowns and the connection stalls/times out. It is not a server death. The underlying bot failure is the drowning itself (same spot as v1.2: (9.5,58,28.5), damage arriving as a wall-time burst).
4. **Creeper guard — fired, escape too slow.** Flee sooner/further was chosen over attack-and-retreat (attacking keeps the bot in blast radius while the fuse burns; the S4 v1.4 validation −18.77 hit, attacker None, was a point-blank creeper). Creepers are detected at 12 m, flee on proximity within 7 m regardless of daylight/cooldown/stand-ground, flee destinations 16–24 m and ≥10 m from the creeper. In S4 the guard fired and the bot fled, but the flee navigate timed out after ~9 m and the creeper detonated at the destination for −17.9 HP. Detection and trigger work; escape speed/pathing does not yet.
5. **Desert stone — dig implemented, never reached; wood is the real blocker.** Staircase dig (1-wide, max 18 deep, fluid/void aborts, gravity refills re-dug, climb back up the stairs) is implemented and unit-tested at planner level. Desert validation showed the bot has no wooden pickaxe either: no logs within 128 blocks of spawn, so cobblestone cannot drop and the dig cannot start. Explore-for-wood was added (morning only, 5 legs of 64 blocks east, re-searching 128 after each): the bot travelled ~320 blocks east in validation and matrix and still found no logs. Desert tool progression needs wood from much further away, a different direction, or a non-tree wood source — a scope decision for v1.6, not solved here.

## Per-run root causes (v1.5)

### S1 — plains: 15/15 PASS
Clean pass held, HP 20/20 throughout, progression complete before dusk, shelter + dawn exit clean. Second consecutive plains pass.

### S2 — forest: 5/15, drowned at 2,060 ticks (worse than v1.4's 8/15 abort)
Same drowning spot as v1.2 (9.5,58,28.5). Damage arrived as a wall-time burst (−2 HP hits compressed into ~20 ms), the bot died, then EPIPE. Preserved server log proves the server did not die: it recorded the drowning and a later client timeout, process alive, memory fine. In v1.4 the harness aborted with the bot alive (8/15); this time the bot actually died (5/15). The fix needed is water avoidance / drowning escape that survives tick bursts, not infra.

### S3 — desert: 12/15 (was 14/15)
Explored 5 legs east (~320 blocks), found no wood, gathered sand reserve at the explored site, sheltered and survived the night cleanly there — then was slain by a husk just after dawn exit at run end. Failed: Zero Deaths, Minimum Health, Tool Progression. The explore did not break the shelter/night sequence, but the post-dawn death cost two gates the seed previously passed; whether the explored location is husk-heavier or this is variance is not established from one run.

### S4 — savanna: 11/15 (was 9/15), flee loop broken
30 evade intents (was 1,197), stand-ground fired twice, bot worked, emergency-sheltered at low HP, survived the night. Losses: creeper blast −17.9 HP during a timed-out flee navigate (min health), HP stuck at 7.48 with food 17 (below the 18 regen threshold, no safe food eaten), death post-dawn while gathering at low HP. Failed: Zero Deaths, Minimum/Final Health, Tool Progression.

### S5 — mountainous: 9/15 (held), explore loop instead of shelter loop
HP 20/20, 0 evades, full 24,000 ticks — but no reserve, no shelter. Explore-for-wood took the bot ~200 blocks east (mountainous also has no logs within 128 of spawn), then 285 bare-log `gather_wood_for_table` intents looped without starting; dusk preemption never produced a shelter. The shelter re-site fix was never exercised because no shelter was attempted. Explore helps only if wood exists within reach; here it traded the v1.4 shelter-return failure for a wood-search failure at the same gate count.

## Dominant remaining failure

**Wood scarcity and single-event health losses.** Two seeds (desert, mountainous) cannot start tool progression for lack of reachable wood; three seeds lost death/health gates to one event each (drowning burst, post-dawn husk, creeper blast during a slow flee). The v1.4 binding constraints (flee persistence, unreachable shelter return) are fixed or unexercised; the binding constraints now are: (1) wood acquisition in wood-scarce biomes, (2) drowning/water escape under tick bursts, (3) post-dawn/low-HP safety, (4) flee escape speed vs creepers.

## Stress tests (separate from the survival rate — both PASSED)

Driver: `scripts/stress-recovery.js` via `runs/v1.5/run-stress.sh` (both modes, 240 s window). Recorded in `runs/v1.5/stage5_matrix_v1_5.json` under `stress`.

- **Death recovery: PASSED.** Died 63.6 s, respawned 63.8 s, controller resumed, **48 actions** after death, running at end. RunId `stress-death-1797198506530`.
- **Connection failure: PASSED.** Disconnected 137.5 s, reconnected 199.6 s, controller resumed and running at end (1 action after reconnect in the remaining window). RunId `stress-disconnect-1797198788187`.

## Environment notes (v1.5)

- Desert validation ran three times before the matrix (each killed once it had answered its question): validation 1 showed the dig window was missed because the bot had no wooden pickaxe; validation 2 showed one 96-block east leg found no wood and rotating legs failed to path; validation 3 travelled ~320 blocks east, still no wood, reserve/shelter sequence intact at the explored site.
- `stage4_live_results.json` reverted to the committed Stage 4 record after the matrix, as in previous rounds. `.shelter_blueprint.json` cleared.
- Server logs preserved per seed from this round on (`runs/v1.5/S*/server.log`).

## Recommended next steps (v1.6 — PROPOSAL ONLY, not agreed with Rob)

1. **Wood acquisition:** desert/mountainous need a wood strategy beyond 5 east legs — different direction, longer explore with shelter-first sequencing, dead-bush sticks, or accepting tool progression cannot pass in desert and re-scoping the seed/bar with Rob. Also fix the bare-log gather loop (285 intents): if a log is in findBlock range but gather refuses pre-start, cool it down and move on.
2. **Drowning escape:** avoid pathing/gathering through deep water at the forest stone site; synchronous swim-up/escape on oxygen/damage that survives tick bursts.
3. **Post-dawn / low-HP safety:** do not resume gathering at HP < 12 with hostiles near; eat to regen threshold when food is held (S4 sat at food 17, HP 7.48).
4. **Creeper escape speed:** sprint flee / shorter validated destination the bot can actually reach before the fuse, rather than a 16 m destination it times out reaching.
5. Re-run the full matrix on the same five seeds, same 15 gates, ≥4/5 bar. No gate changes. Do NOT raise the action cap.

---

# Stage 5 v1.6 appendix — 14 Dec 2026

Scope approved by Rob 14 Dec after asking whether fixes were being
tailored to the five matrix seeds: **general fixes only, no
seed-tailoring or overengineering**, plus a held-out generalisation
check on fresh seeds. Same five matrix seeds, same 15 gates, same
>=4/5 bar, action cap not raised. Local commits `4af1c66` (fixes)
and `55a4682` (revision after matrix attempt 1, below). Tests
313/313, `npm run check` clean.

## Fixes (all general mechanisms, WHY comments in code)

1. **Wood acquisition:** one-direction east legs replaced with a
   budgeted expanding square spiral (E/N/W/S rotating, legs lengthen
   64/64/128/128..., max 8 legs, morning only TOD<6000, failed leg
   spends budget, then blocked and shelter with what the bot has).
2. **Drowning escape:** head-in-water + draining air
   (`oxygenLevel<20`) or recent damage triggers swim-up (jump held),
   cancels non-flee work, suspends the goal and flees to dry land —
   checked every tick and synchronously on hurt, not damage alone.
3. **Post-dawn/low-HP safety:** HP<=14 widens melee detection and the
   daylight imminent radius to 16 m; held safe food is eaten to top
   food up to the regen threshold whenever HP is low.
4. **Creeper escape speed:** flee destination 12-16 m (reachable)
   instead of 16-24 m, arrival range 3 m, timeout 9 s, sprint held.
5. **Bare-log loop:** planner consults the failure blacklist before
   re-issuing a bare-log gather; >=3 recorded failures = blocked.
6. **Shelter re-site live check:** did not fire in the matrix (S5
   shelter centre was reachable first try). Still unit-test-proven
   only; stated plainly rather than claimed.

## Matrix attempt 1 — killed, discarded (problem surfaced same day)

S1 15/15, S2 15/15, then S3 spiral found `oak_log` at y=-15 —
mineshaft timbers ~78 blocks under the desert. The reachability
stand-check passed underground, the bot travelled ~140 blocks to
stand above a mineshaft, gathers failed, it ended in a water hole.
The drowning flee then cleared/resumed in a ~2x/sec loop (flee
"cleared" ignored head-in-water), and the controller terminal-stopped
`critical_health_no_recovery` in the water 3 s before the drowning
death, which also disabled death-resume. General revision fixes
(`55a4682`, +3 regression tests): reject logs >12 below (or >24
above) the bot in every search pass; a drowning flee never clears or
persistence-exits while the head is underwater; swim forward+up when
no dry destination validates; never critical-stop while drowning.
Attempt 1 archived locally (`runs/v1.6-attempt1/`), passes not
counted; full matrix re-run on the revised code.

## Matrix result (re-run): 1/5 passed (bar >=4/5 NOT met)

| Seed | Biome | v1.5 | v1.6 | Min HP | Final HP | Ticks | Failed gates |
|---|---|---|---|---|---|---|---|
| S1 7 | plains | 15/15 | 14/15 | 19 | 20 | 24020 | Tool Progression |
| S2 2 | forest | 5/15 | 12/15 | 0 | 20 | 24000 | Deaths, Min Health, Tool Progression |
| S3 -1004380134897917446 | desert | 12/15 | 12/15 | 0 | 20 | 24000 | Deaths, Min Health, Tool Progression |
| S4 9039730026618633103 | savanna | 11/15 | 14/15 | 13.33 | 16.33 | 24000 | Tool Progression |
| S5 20 | mountainous | 9/15 | **15/15** | 20 | 20 | 24000 | — |

Gate totals rose (52/75 -> 67/75) but the pass count did not: four
seeds now fail on one or two gates each. Variance is large — S1 was
15/15 in attempt 1 and 14/15 in the re-run on near-identical code.

- **S1 plains 14/15:** survived cleanly (min 19); stone pickaxe not
  causally verified this run.
- **S2 forest 12/15:** drowning escape fired and the first escape
  worked (navigated out, resumed). The planner then sent the bot
  back to the same water stone site; in deep water the flee picker
  found no validated dry destination, attempts exhausted/resumed in
  a loop, and the bot drowned. Death recovery worked (final HP 20).
  Remaining general gaps: cool down a stone site after a drowning
  escape there; flee destination search must look upward for shore
  from deep water.
- **S3 desert 12/15:** spiral ran 8 legs, found a surface log at
  (220,65,-32), sheltered and survived the night; died near run end
  to a single -8.5 hit at (-77,74,300). Tool progression still not
  verified — wood found too late/far to complete the chain.
- **S4 savanna 14/15:** no death, min HP 13.33 (was death + HP 7.48
  stuck in v1.5). Only Tool Progression failed.
- **S5 mountainous 15/15:** first mountainous pass, HP 20/20.
  Bare-log loop gone (0 intents). First S5 attempt was killed by a
  VM restart at 75% (17,980 ticks, sheltered, HP 20); re-run clean
  on the same commit.

## Stress tests (both PASSED)

- **Death recovery: PASSED.** Died 63.4 s, respawned 63.7 s,
  47 actions after death, running at end.
  RunId `stress-death-1797253737920`.
- **Connection failure: PASSED.** Disconnected 138.2 s, reconnected
  200.9 s, 15 actions after reconnect, running at end.
  RunId `stress-disconnect-1797254018109`.

## Held-out generalisation check (measurement only, never tuned against)

Fresh seeds, one per biome, different from the matrix seeds. Sources:
sequential probing checked list (plains/forest), minecraft-guides.com
published desert seed, ezseed 1.21.11 savanna/windswept seeds. Every
spawn biome verified by generating the world on the vanilla 1.21.11
server (`probe-spawn.js`) before running; recorded in
`artifacts/stage5-heldout-v1.6/heldout-seeds.json`. Same 15 gates;
the >=4/5 bar applies to the matrix, these are generalisation
evidence only. No fix was developed or tuned against these seeds.

| Run | Biome | Seed | Spawn | Result | Min/Final HP | Failed gates |
|---|---|---|---|---|---|---|
| H1 | plains | 9 | plains (-2.5,71,-2.5) | 13/15 | 20/20 | Safe Dawn Exit, Progression Resumption |
| H2 | forest | 5 | forest (6.5,65,8.5) | 7/15 | 0/20 | Deaths, Min Health, Tool, Reserve, Shelter, Night Integrity, Dawn Exit, Resumption |
| H3 | desert | -8647751576211178654 | desert (8.5,65,-9.5) | 12/15 | 0/20 | Deaths, Min Health, Tool Progression |
| H4 | savanna | 2212213750112143082 | savanna (1.5,77,-6.5) | **15/15** | 20/20 | — |
| H5 | mountainous | 6156808765062772374 | windswept_hills (2.5,82,-4.5) | **15/15** | 20/20 | — |

Held-out: **2/5 passed**, 62/75 gates — comparable to the matrix
(1/5, 67/75), which is the point of the check: the bot is not merely
memorising five seeds, but it is also not yet generally reliable.
Forest is the weakest biome on both sets (died on H2 with no shelter
sequence completed; matrix S2 drowned). Savanna and mountainous
passed cleanly held-out. H4/H5 were re-run after a VM restart killed
the H4 start; the resume script mislabelled them H1/H2 and overwrote
those JSON entries — the held-out JSON was rebuilt by hand from the
intact per-run evidence `result.json` files and says so in its spec
field. Evidence in `artifacts/stage5-heldout-v1.6/`.

## Environment notes (v1.6)

- Two VM restarts killed runs mid-flight (matrix S5 at 75%, held-out
  H4 at start); both re-run cleanly on the same commit `55a4682`.
- `stage4_live_results.json` reverted to the committed Stage 4
  record; `.shelter_blueprint.json` cleared.
- Telemetry/transcript `.gz` files stay local (connector is UTF-8
  text only), as in previous rounds.

## Recommended next steps (v1.7 — PROPOSAL ONLY, not agreed with Rob)

1. **Tool progression is now the binding gate** (failed on S1/S2/S3/
   S4 matrix, H2/H3 held-out): stone pickaxe craft not causally
   verified even when the bot survives. Diagnose the gather-to-craft
   handoff generally before adding features.
2. **Water stone sites:** cool down a gather site after a drowning
   escape there; flee destination search upward for shore in deep
   water (S2 matrix).
3. **Forest generally:** weakest on both seed sets; investigate why
   the shelter sequence does not complete there (H2).
4. Re-run matrix + held-out on the same seeds/gates/bar; keep
   held-out seeds frozen and untuned. No gate changes, no cap raise.

## Stage 5 v1.7 appendix — 14-15 Dec 2026

Scope approved by Rob 14 Dec ~20:42 GMT: the six tool-progression
fixes from the read-only diagnosis. General mechanisms only; held-out
seeds frozen, measurement only. Same five matrix seeds, same 15
gates, same >=4/5 bar. Action cap NOT raised. Tests 324/324
(11 new), check clean. Local fixes commit 0694522.

Fixes: (1) stone relocation retry (max 3x48-block legs, none starting
at/after TOD 9000); (2) dig fallback wider shell + per-block
telemetry; (3) blocked sub-goal yielding with 60 s windows + stack
resume audit; (4) dry standing-cell filter for stone sites,
drowning-site cooldown, deep-water shore flee offsets; (5) gather
instant-fail tripwire across targets + second drop-pickup attempt
with telemetry; (6) navigate to found wood beyond gather range.

### Matrix: 4/5 PASSED — bar met for the first time (67/75 gates)

| Seed | Biome | Gates | Notes |
|---|---|---:|---|
| S1 | plains | 15/15 PASS | stone pickaxe TOD 2319 (v1.6: 14/15) |
| S2 | forest | 15/15 PASS | stone pickaxe TOD 2399, no drowning (v1.6: 12/15) |
| S3 | desert | 7/15 FAIL | wood found+gathered, wooden pickaxe TOD 8379, 2 relocation legs, second ended in water; drowning-escape/observe loop, failed_unsafe, died, no shelter (v1.6: 12/15) |
| S4 | savanna | 15/15 PASS | stone pickaxe TOD 1659 (v1.6: 14/15) |
| S5 | mountainous | 15/15 PASS | navigate_to_found_wood fired, stone pickaxe TOD 3039 |

Gate total 67/75, same as v1.6, differently distributed: four clean
passes and one desert collapse. Judge by totals + held-out, not the
headline alone.

### Stress tests: both passed

Death recovery: died 64.2 s, respawned 64.7 s, 48 actions after,
controller running (stress-death-1797288578964). Connection
failure: disconnected 138.6 s, reconnected 201.2 s, 2 actions
after, controller running (stress-disconnect-1797288859536).

### Held-out: 2/5, 58/75 gates (v1.6: 2/5, 62/75)

| Seed | Biome | Gates | Notes |
|---|---|---:|---|
| H1 | plains | 15/15 PASS | was 13/15 |
| H2 | forest | 8/15 FAIL | wooden pickaxe only; tripwire fired once (no 300-intent burn); no reserve/shelter sequence (was 7/15) |
| H3 | desert | 14/15 FAIL | only Tool Progression; wood navigated to and gathered, 6 relocation legs, dig fired once and was damage-preempted, no stone pickaxe; sheltered, survived (was 12/15) |
| H4 | savanna | 6/15 FAIL | tripwire fired 5x, gather failures from spawn, observe_daylight with nothing, died (was 15/15) |
| H5 | mountainous | 15/15 PASS | held |

Honest reading: the matrix bar is met, but held-out gates fell
62 -> 58 and H4 regressed hard, so general reliability is NOT yet
established. Forest remains weakest. The dig fallback has still
never succeeded live (fired once, H3, damage-preempted before any
cobblestone). Relocation fired in S3/H3; in S3 it ended in water
and the observe/drowning loop that followed is the clearest new
failure shape. Blocked-food yielding fired once (S1). Tripwire
fired in H2/H3/H4 and stopped intent-burning, but H4 shows breaking
out to observe_daylight with no reserve is not survival.

Environment: two VM restarts killed runs mid-flight (matrix S3
~21:36 UTC, held-out H2 ~23:44 UTC); both re-run cleanly on the
same commit, partial attempts not counted. Telemetry/transcript
.gz evidence stays local (connector is text-only).

v1.8 proposals (NOT agreed): water-safe relocation/explore
destinations and dry-land recovery from observe_daylight; tripwire
breakout must not strand the bot observing with no reserve;
forest reserve/shelter sequencing after wooden pickaxe; decide
whether the dig fallback earns its keep.

---

## Appendix: Stage 5 v1.8 (15 Dec 2026)

Scope approved by Rob 15 Dec ~07:42 GMT: the four v1.8 proposals.
General mechanisms only; held-out seeds frozen, measurement only;
same five matrix seeds, same 15 gates, same >=4/5 bar; action cap
NOT raised. Local fix commit `b9c9410`; tests 332/332 (9 new in
test/v1_8_fixes.test.js), `npm run check` clean.

### Fixes

1. **Water-safe relocation/explore destinations + dry-land
   recovery.** v1.7 S3: both stone-relocation legs ended swimming,
   61 drowning escapes, observe_daylight loop in a lake,
   failed_unsafe, died unsheltered (7/15). Now a relocation/explore
   heading whose destination column is positively water is skipped
   for the next heading without spending a leg (unloaded/unknown
   columns still allowed; recovery is the backstop). Passive goals
   (observe_daylight/failed_unsafe) in deep water escape to
   validated shore first; flee attempt exhaustion no longer resumes
   observing while the head is underwater; dry-land search widened
   (4-24 m tiers, bank tops to +5, leaves rejected) and the
   no-destination swim aims at the nearest dry footing instead of
   blind forward. Live: S3 zero drowning escapes, stone pickaxe
   TOD 9079, 15/15. Dry-land recovery itself did not need to fire
   in any of the ten runs — unit-test proven, stated plainly.
2. **Tripwire breakout must not strand the bot.** v1.7 H4: stranded
   on acacia canopy at y=74, dirt targets 5 below instant-failing,
   tripwire broke out to observe_daylight with no reserve, died
   (15/15 -> 6/15). Breakout now relocates to validated standable
   ground (`unstick_relocate`: descend from canopy, climb from
   pit, never leaves; bounded 8/run, failed spots blacklisted)
   then resumes reserve/progression sequencing; observe only when
   genuinely waiting with reserve/shelter timing in hand. Live:
   H4 improved 6 -> 11/15 (shelter enclosed TOD 10359, intact all
   night); H5 unstick fired once (navigate instant-failed
   destination_distance_exceeded) — see held-out notes.
3. **Forest reserve/shelter sequencing.** H2 v1.7 evidence showed
   the same stranded-place mechanism, not a forest-specific
   sequencing bug: bot in a pit at y=62 holding 4 cobblestone,
   crafting-table navigate no-path x3, bare-log and dirt gathers
   instant-failing, tripwire to observe, failed_unsafe, 8/15.
   Addressed by the same unstick mechanism; no forest-specific
   change. Live: H2 15/15, stone pickaxe TOD 1939.
4. **Dig fallback REMOVED (decision from evidence).** The staircase
   dig never succeeded live in three versions: S1 v1.6 dug to
   depth 18 and gained 0 cobblestone; H3 v1.7 fired once,
   damage-preempted after 28 s, gained 0. Unit-test success only,
   while stone relocation demonstrably works live. Planner branch,
   controller dispatch and the ~224-line gather primitive deleted;
   relocation exhausted now returns blocked. Dead code not kept
   by default.

### Matrix: 5/5, 75/75 gates (v1.7: 4/5, 67/75) — first clean sweep

| Seed | Biome | Gates | Stone pickaxe TOD | Final HP/food |
|---|---|---:|---:|---|
| S1 | plains | 15/15 PASS | 2259 | 20/20 |
| S2 | forest | 15/15 PASS | 8599 | 20/20 |
| S3 | desert | 15/15 PASS | 9079 | 17.7/17 |
| S4 | savanna | 15/15 PASS | 2679 | 20/20 |
| S5 | mountainous | 15/15 PASS | 2599 | 20/20 |

Desert passed for the first time in eight rounds. No deaths, no
drowning escapes except one in S2 (escaped, passed). All runs
24,000 ticks on commit b9c9410, no re-runs needed.

### Stress tests: both passed

Death recovery: died 62.8 s, respawned 62.9 s, 47 actions after,
controller running (runId stress-death-1797327393620). Connection
failure: disconnected 139.5 s, reconnected 202.1 s, 2 actions
after, controller running (runId stress-disconnect-1797327670612).
First stress attempt was killed by a VM restart ~09:35 UTC after
the death trigger; both tests re-run cleanly on the same commit,
partial attempt not counted.

### Held-out: 2/5, 64/75 gates (v1.7: 2/5, 58/75; v1.6: 2/5, 62/75)

| Seed | Biome | Gates | Notes |
|---|---|---:|---|
| H1 | plains | 15/15 PASS | held |
| H2 | forest | 15/15 PASS | was 8/15; stone pickaxe TOD 1939, final HP 19.2 |
| H3 | desert | 14/15 FAIL | only Tool Progression; sheltered TOD 10339, dawn exit clean, HP 20/20 (held) |
| H4 | savanna | 11/15 FAIL | was 6/15; stone pickaxe TOD 2299, shelter enclosed TOD 10359, 1,232 enclosure audits zero breaches, but dawn-exit unsafe recovery -> failed_unsafe; survived HP 20/20 |
| H5 | mountainous | 9/15 FAIL | was 15/15; wooden pickaxe TOD 4019, reserve TOD 6119, held 3 cobblestone, unstick fired once, shelter build unsafe recovery at dusk -> failed_unsafe; survived outdoors HP 20/20 |

Honest reading: the matrix is solved this round (5/5, 75/75, up
from 67/75) and the held-out gate total improved 58 -> 64 with
forest fixed on both sets and no deaths in any of the ten runs.
But held-out passes are still 2/5, and H5 regressed 15 -> 9, so
general reliability is NOT yet established. The remaining failure
mode has moved: it is no longer survival or tool progression, it
is the failed_unsafe terminal firing at shelter build (H5) and
dawn exit (H4) on runs where the bot was healthy and, in H4,
sheltered intact all night. Variance warning stands: single runs
per seed, mob spawns differ round to round.

Environment: one VM restart killed the first stress attempt
(above); matrix and held-out ran clean. Telemetry/transcript .gz
evidence stays local (connector is text-only); text evidence in
artifacts/stage5-runs-v1.8/ and artifacts/stage5-heldout-v1.8/.

v1.9 proposals (NOT agreed): failed_unsafe recovery at shelter
build / dawn exit (bounded re-plan exists; why it still terminals
on healthy sheltered runs needs diagnosis first); H3-class desert
tool progression (no stone found, relocation exhausted); repeat
matrix + held-out to measure variance before judging the
deterministic layer done. LLM planner layer still not authorised.

---

## Appendix: Stage 5 v1.9 — failed_unsafe fixes (15 Dec 2026)

Scope approved by Rob 15 Dec ~11:44 GMT, after he chose
generalised reliability over declaring the deterministic layer
done or starting LLM planners: "No I'd like to make sure
reliability is generalised so let's investigate the failed_unsafe
error." All five fixes from the read-only diagnosis were
implemented. General mechanisms only; held-out seeds frozen,
measurement only; same five matrix seeds, same 15 gates, same
>=4/5 bar; action cap not raised.

Correction to the v1.8 appendix above: H4 held-out savanna was
not a dawn-exit failure. It was a night breach at TOD 22699
(~300 ticks before dawn): a roof block was removed (an enderman
was identified 2.23 m away one second later; the actor was not
recorded, so that attribution is strong inference, not proof),
and breach -> terminal took 64 ms with the bot inside a
24/25-intact shelter holding materials.

Diagnosis in one line: two triggers, one terminal mechanism, and
the recovery budget was illusory. In both v1.8 held-out failures
both recovery attempts burned in under 200 ms with zero actions
dispatched, because recovery re-planned the identical goal and
the planner returned the identical deterministic failure. At
night it was structural: recovery set goal `build_shelter` for
TOD in [10000, 23000), but the planner deadline refused
`build_shelter` for TOD in [12000, 23000) unless a simulated
`enclosed` flag was set, which the live path never sets. Any
failed_unsafe entry between TOD 12000 and 22999 was terminal by
construction. Recovery fired in exactly 2 of 10 v1.8 runs; both
terminaled; 0/4 attempts produced an action.

### Fixes (all with WHY comments citing run evidence)

1. Night breach = repair, not recovery. A small breach of an
   enclosed/waiting shelter (1-6 missing coordinates, no foreign
   blocks, held expendable material covers the gap) re-places the
   missing coordinate(s), re-audits and resumes `wait_out_night`;
   repair/degraded placement is deadline-exempt and never goes
   gathering at night. `shelter_breached` telemetry now logs the
   nearest hostile and its distance.
2. Recovery must change something, or not count. The bounded
   identical re-plan is replaced by a strategy ladder spent once
   per run: repair_shelter -> degraded_enclosure ->
   replan_primary / unstick_then_primary (daylight) ->
   wait_for_dawn (last rung at dusk/night). Night recovery never
   sets proper `build_shelter` inside the deadline window.
3. Degraded enclosure fallback. When no valid blueprint site is
   reachable by dusk (nearest safe site >16 blocks at prep, or a
   re-site >12 blocks after the centre proved unreachable), the
   bot builds a minimal enclosure where it stands, counting
   existing solid terrain and placing only the gaps, instead of
   observing outdoors. It is a recovery fallback only and does
   not cannibalise the proper shelter path.
4. Shelter-site viability before dusk. While observing daylight
   with reserve in hand (TOD 7000-9199), the controller verifies
   a valid site exists within radius 8 and relocates one
   water-safe 24-block leg during daylight if not (bounded,
   none starting after TOD 9200). Instrumentation:
   `findSafeShelterSite` fills a rejection-reason histogram;
   navigate failures record start/final position, moved distance
   and duration.
5. Evade navigate range. After an evade navigate fails
   `destination_distance_exceeded` (H4 v1.8: four targets
   11.6-12.3 blocks against a 2.5 cap), the flee picker may use
   nearer distance tiers; the default flee floor and creeper
   flee are unchanged.

Tests 342/342 (10 new in test/v1_9_fixes.test.js), check clean.
Local commits 473701e (fixes) and df7add5 (revision below).

### Attempt 1 discarded; revision; matrix re-run

Attempt 1 on 473701e: S1 14/15 (Final Health only, post-dawn
zombie hits), S2 15/15, S3 6/15 (died in daylight to a drowned
at TOD ~6199 exploring for wood, then stuck in flee_threat after
respawn), S4 13/15 (dawn exit + resumption failed; evade
far-navigate failures and unstick relocates at dawn). S5 then
crashed at TOD 6979 with a TypeError in the new diagnostics
path: the detailed site evaluator's final rejection (candidate
passes floor/interior/walls but no exit landing is valid) still
returned null, and only the diagnostics path dereferenced it.
That is a bug in fix 4, fixed as `reject('no_valid_exit')` plus
a guarded histogram read plus a regression test (df7add5).
Attempt 1 is archived (runs/v1.9-attempt1) and NOT counted; the
full matrix was re-run on df7add5 so all five seeds share one
code state. Two VM restarts also killed runs mid-flight (matrix
S4 attempt 1 at 73%, held-out H2); both re-run cleanly on the
same commit, partials not counted.

### Matrix: 3/5, 68/75 gates (v1.8: 5/5, 75/75)

| Seed | Biome | Gates | Stone pickaxe TOD | Final HP/food |
|---|---|---:|---:|---:|
| S1 | plains | 15/15 PASS | 4179 | 20/20 |
| S2 | forest | 15/15 PASS | 3179 | 20/20 |
| S3 | desert | 14/15 FAIL | — (wooden 8799) | 20/20 |
| S4 | savanna | 15/15 PASS | 3959 | 18.7/17 |
| S5 | mountainous | 9/15 FAIL | — (wooden 4879) | 20/20 |

S3 lost only Natural Tool Progression (sheltered TOD 10499,
night survived, dawn exit clean). S5 never completed reserve or
shelter: repeated gather failures in steep terrain, unstick
relocate spent its 8 attempts, and the bot survived the night
outdoors at HP/food 20/20. No deaths in the matrix.

### Stress tests: both passed

Death recovery: died 63.8 s, respawned 64.2 s, 40 actions after,
controller running (runId stress-death-1797348611537).
Connection failure: disconnected 137.9 s, reconnected 201.0 s,
1 action after, controller running
(runId stress-disconnect-1797348902026).

### Held-out: 4/5, 74/75 gates (v1.8: 2/5, 64/75; v1.7: 58/75; v1.6: 62/75)

| Seed | Biome | Gates | Notes |
|---|---|---:|---|
| H1 | plains | 15/15 PASS | held |
| H2 | forest | 15/15 PASS | held; first attempt VM-killed, re-run clean |
| H3 | desert | 14/15 FAIL | only Tool Progression; sheltered TOD 10339, dawn exit clean, HP 20/20 (held) |
| H4 | savanna | 15/15 PASS | was 11/15; shelter enclosed TOD 10379, intact night, dawn exit clean |
| H5 | mountainous | 15/15 PASS | was 9/15; stone pickaxe TOD 1499, shelter enclosed TOD 10359, dawn exit TOD 23959 |

### Failure-mode account (the point of the round)

Across all ten counted runs there were **zero failed_unsafe
entries** — no recovery ladder invocations, no terminals, and
therefore no terminal on a healthy bot (v1.8: two entries, both
terminal, both on healthy 20/20 bots, 0/4 attempts produced an
action). No deaths in any of the ten runs. The two v1.8 failure
seeds both passed cleanly this round (H4 11 -> 15, H5 9 -> 15).

Live-fire status, stated plainly: night repair (fix 1) did not
fire live — no shelter was breached in ten runs — so it remains
unit/simulated-proven only. The recovery ladder (fix 2) and
degraded enclosure (fix 3) likewise never needed to fire in the
counted runs; they are regression-test proven, not live-proven.
Site viability (fix 4) fired checks in 9 of 10 runs and
relocated once live: S2 forest at TOD 7019 found no viable site
within radius 8 (1,445 candidates checked; rejection histogram
floor_not_solid 969, interior_blocked 431, wall_roof_foreign
45), relocated east during daylight, found a viable site, and
passed 15/15. The evade range fix (fix 5) saw its trigger shape
in discarded attempt 1 (S4 dawn: four
`controller_evade_navigate_failed_far` events) but no evade
far-failure occurred in the ten counted runs.

Honest reading: judged by gate totals + held-out + failure
modes, this is a genuine generalisation step, not redistribution
— held-out 64 -> 74 gates and 2/5 -> 4/5, zero failed_unsafe,
zero deaths — but the matrix went 5/5 -> 3/5 (68/75) on S3 tool
progression and an S5 mountainous gather/terrain failure, so
single-run variance is still large and reliability is not yet
proven sustained. Remaining failure modes are now tool
progression in desert (S3/H3 both 14/15, sheltered and safe)
and steep-terrain gathering/reserve (S5). What "reliability
generalised" means as a bar (held-out >=4/5 once — now met —
sustained over two rounds, a repeat-run variance measure, or a
failure-mode bar) is Rob's decision; the LLM planner layer is
still not authorised.

Environment: two VM restarts killed runs mid-flight (above).
Telemetry/transcript .gz evidence stays local (connector is
text-only); text evidence in artifacts/stage5-runs-v1.9/ and
artifacts/stage5-heldout-v1.9/.

## Appendix — Stage 5 v2.0 (16 Dec 2026)

Scope approved by Rob 16 Dec 2026: desert tool progression,
steep-terrain gathering, and all 14 findings (H1, M1-M5, L1-L8)
from the external code review he shared that morning (M3 partial
only — see below). Same five matrix seeds, same five held-out
seeds (measurement only), same 15 gates, same >=4/5 bar, action
cap not raised. Local commits af26a42 (fixes) and cff1e81
(explore-leg revision, below); tests 381/381 (39 new), npm run
check clean.

Gate-integrity caveat: H1 and L5 make two gates stricter/correct,
so v2.0 gate counts are not strictly comparable with earlier
rounds where those gates were broken. H1: Clean Execution
Lifecycle previously matched controller_preemption +
budget_exceeded, which the controller never emits (it emits
controller_stop), so budget exhaustion passed the gate (v1.9 S5
is the verified case; no earlier verdict changed, as affected
runs failed other gates). It now detects controller_stop budget
exhaustion, any terminal final status, and unhandled error
telemetry, with a regression test shaped on the v1.9 S5 sequence.
L5: reserve/shelter milestones must now be before the first dusk
boundary, not merely timeOfDay < 12000 on a later morning. An
adjacent bug found while fixing L6: lowest hunger was never
sampled, so Critical Starvation Avoidance always passed claiming
20/20; it is now genuinely measured. L6 gate detail strings are
conditional on outcome and name the actual failing condition.

Diagnosis from v1.9 evidence: S3 desert made 21 stone gathers
with 15 drop_not_collected, every failure showing
dropCandidateCount 0 — the drop-entity spawn packet arrives
after bot.dig() resolves, and gather ranked candidates
immediately with the spawn listener already removed. H3 held-out
desert idled in observe_daylight from ~TOD 7779 after its
explore budget was spent and reserve met. S5 mountainous burned
its 150 gather_dirt_reserve cap on instant failures (74
could_not_reach, median 9 ms; 46 cannot_dig, 65 ms) while
stationary, ending budget_exceeded.

Fixes (WHY comments tagged Stage 5 v2.0 throughout):
- Gather waits up to 1 s after dig for the drop entity/inventory
  gain before ranking, candidate radius 6, second pickup chases
  the live drop entity when vertically safe. Live result:
  drop_not_collected nearly eliminated (10 counted runs: 1,2,0,0,
  2 matrix; 1,1,0,2,1 held-out).
- Explore legs lengthen 64,64,128,128 capped at the 128-block
  search radius; phase 2 continues exploring after reserve is met
  until TOD 9000, shelter preparation at 10000 unchanged. Phase 2
  fired live on H3 (reserve TOD 8039, two further legs, shelter
  TOD 10339) but found no wood. Attempt 1 used constant 64-block
  legs: rotating headings form a closed square, and S3 re-searched
  the same ground near spawn with targets repeating verbatim.
  Attempt 1 (S1/S2 both 15/15, S3 killed mid-run by us) archived
  runs/v2.0-attempt1, not counted; full matrix re-run on cff1e81.
- Steep terrain: dirt/grass/sand/gravel targets require a
  standable adjacent cell; column cooldowns extended to
  cannot_dig/drop_not_collected (60 s); instant-fail gathers
  (<250 ms) exempt from budget, parity with v1.4 navigate, cap
  unchanged; relocation leg (48 blocks, rotating heading) when
  unstick is exhausted in daylight. S5 passed 15/15 (stone TOD
  3059, reserve TOD 4479) and H5 15/15 — the v1.9 steep-terrain
  failure did not recur. Relocation fired live on S2 (x3), H2
  (x4), H4 (x2) but did not rescue those runs (below).
- M1 tick/dispatch/process error containment (controller_error
  telemetry, reschedule, stop after 5 consecutive; the
  unhandledRejection handler logs, emits and stops the controller
  without exiting, so the harness can still write evidence — a
  deliberate deviation from the review's log-before-exit). No
  controller_error in any counted run: unit-tested only.
- M2 stuck-action watchdog (force-clear after timeout + grace,
  stuck_action telemetry, exactly-one action_end preserved).
  Never fired live: unit-tested only.
- M4 per-process temporary SHELTER_BLUEPRINT_PATH for all tests
  (test/setup.js via --require); delete-env sites changed to
  capture-and-restore. Full suite creates no repo-root blueprint.
- M5 shared src/agent_config.js; production caps aligned DOWN to
  harness values (150/goal, 300 stone_pickaxe, starting goal
  stone_pickaxe); harness builds via buildAgentStack. Harness
  caps not loosened.
- M3 partial: result.json/metadata/manifest now record
  git describe --dirty --always alongside sourceCommit. The full
  fix is not possible via snapshot pushes: evidence sourceCommit
  is the local commit the runs executed (cff1e81 here), while the
  pushed snapshot creates a new commit with a different SHA, so
  the evidence-to-public-history link remains a documented
  mapping, not an identity. Runs show cff1e81-dirty because
  run-generated files (stage4_live_results.json, blueprint) dirty
  the tree during runs.
- L1 inventory slot_update listener now attaches (inject_allowed,
  spawn fallback): fired live, 75-108 events per completed run
  (0-6 on canopy-stranded runs). L2 telemetry throttle suppresses
  console only, JSONL always written. L3 blueprint cached in
  memory, write-through on save, external writes picked up by
  stat check. L4 exploration/relocation counters reset per
  run/resume/day; dry-run planning consumes nothing. L7 numeric-ID
  attack path runs the eligibility check. L8 runners kill only
  their own server PID (pidfile + /proc verification), matrix
  template writes current spec and git HEAD. README corrected
  through v1.9 (status, file links, test count, gate
  descriptions, resume/REPL, shelter size); .gitignore whitelist
  generalised to all stage5 artifact folders, .gz ignored.

Results (one commit, cff1e81; VM restarts killed S3 matrix and
H1 held-out mid-run — partials discarded and re-run):
- Matrix 2/5, 65/75: plains 15/15 (stone TOD 3739), forest 9/15,
  desert 13/15, savanna 13/15, mountainous 15/15.
- Held-out 2/5, 62/75: H1 15/15, H2 9/15, H3 14/15, H4 9/15,
  H5 15/15.
- Stress: death PASS (died 63.5 s, respawned 63.7 s, 81 actions
  after), disconnect PASS (disconnected 137.2 s, reconnected
  199.7 s, 21 actions after).
- Zero deaths, zero failed_unsafe, zero budget_exceeded in all
  ten counted runs; lifecycle gate passed everywhere under the
  stricter H1 check.

Failure modes this round: (1) Canopy/elevated stranding — S2, H2
and H4 all scored 9/15 with the same shape: bot elevated (y70-74)
above dirt targets it cannot path to (could_not_reach 204, 277,
114), one log or none, reserve never met, night waited out
outdoors at HP 20/20. Attempt 1 passed S2 15/15 on near-identical
code, so spawn/chunk variance decides it, but three of ten runs
hitting one mode makes it the dominant remaining failure, ahead
of desert. The relocation leg fired in all three and did not
descend the bot. (2) Desert tool progression persists: S3 13/15
(tool + resumption; no wood in 8 legs, sand reserve slow —
52 block_not_broken, 41 cannot_dig — reserve TOD 10619 so phase
2 never triggered) and H3 14/15 (tool only; phase 2 fired, still
no wood). Both sheltered and safe at HP 20/20. (3) S4 savanna
13/15: clean run until post-dawn-exit mob damage took HP
20 -> 6.67 in the final seconds, failing both health gates.

Honest reading vs v1.9: by tally this is a step backwards —
matrix 3/5 68/75 -> 2/5 65/75, held-out 4/5 74/75 -> 2/5 62/75,
ten-run passes 7/10 -> 4/10, gates 142/150 -> 127/150 — and the
H1/L5 caveat does not explain it (no counted run failed the
stricter lifecycle or first-dusk checks). The review fixes are
real and mostly fired live or are unit-proven; steep-terrain
gathering and drop collection measurably improved (both
mountainous seeds 15/15, drop_not_collected nearly gone). But
desert tool progression is unsolved and canopy stranding is now
the dominant mode. Reliability has not generalised on this
evidence; the bar decision and any v2.1 scope (canopy descent /
elevated-spawn handling first, then desert wood/sand) are Rob's.
LLM planner layer still not authorised.

Telemetry/transcript .gz evidence stays local (connector is
text-only); text evidence in artifacts/stage5-runs-v2.0/ and
artifacts/stage5-heldout-v2.0/.
