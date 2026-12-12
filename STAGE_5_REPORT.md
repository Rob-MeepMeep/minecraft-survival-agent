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
