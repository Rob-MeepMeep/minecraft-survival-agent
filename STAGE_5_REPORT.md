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
