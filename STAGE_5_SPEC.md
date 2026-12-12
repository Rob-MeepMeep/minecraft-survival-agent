# Stage 5 Spec — v0.1 (approved by Rob, 11 Dec 2026)

> **Approved by Rob, 11 Dec 2026:** 5 seeds; keep Stage 4 thresholds unchanged
> for v1; stress tests run separately on top of the five gate tests.
>
> **Outcome (12 Dec 2026):** matrix ran, **1/5 passed** — below the ≥4/5
> threshold, so Stage 5 as defined here **failed**. See `STAGE_5_REPORT.md`.

Multi-Seed Repeatability Matrix for minecraft-survival-agent.
Sources: `ANTIGRAVITY_HANDOFF.md` (Stage 5 brief), `STAGE_4_VERIFICATION_REPORT.md` §6,
`README.md` (Stage 4 gates).

## 1. Goal

Prove Stage 4's single-seed result was not luck: the same agent, same code,
same gates, survives a full natural day/night across different terrain.

## 2. Seed matrix — 5 seeds, one per biome

| Run | Biome | Why this biome |
|-----|-------|----------------|
| S1 | Plains | Baseline — closest to Stage 4 conditions |
| S2 | Forest | Wood plentiful, but mobs, line-of-sight and navigation harder |
| S3 | Desert | Wood and food scarce — tests the "missing local wood / food scarcity" stress |
| S4 | Savanna | Open terrain, different food/mob mix |
| S5 | Mountainous | Awkward terrain — steep drops, pathfinding, shelter-site selection |

Reasoning: 5 is the minimum the handoff brief requires, and it makes the
80% threshold arithmetic clean (4/5). Each run is ~20 minutes of game time
plus setup, so 5 runs is roughly 2 hours of live testing — a sensible first
matrix. More seeds can be added later, but the pass threshold is defined
against these 5, so adding seeds later means redefining the threshold, not
quietly extending the matrix.
Each seed must be a documented world seed whose *spawn point* is actually in
the named biome — verified by generating the world and checking the spawn
biome, not assumed from the seed number. Seed, spawn coordinates and verified
spawn biome are recorded per run.

## 3. Per-run pass bar — all 15 Stage 4 gates, unchanged

A seed run passes only if it passes all 15 Stage 4 gates, with the same
thresholds: 0 deaths, health never below 8.0, final health ≥ 12.0, ≥ 24,000
natural ticks, 0 slash commands, 0 harness injections, natural tool
progression, ≥ 30 building blocks before dusk, 25-block shelter enclosed
before dusk, night enclosure integrity, safe dawn exit, progression resumed
after dawn, hunger never below 6, clean execution lifecycle, continuous
telemetry.

Reasoning: changing the gates for Stage 5 would make the runs incomparable
with Stage 4 and with each other. The Stage 4 report asks whether health
gates should tighten — I propose *not* for v1. Instead, record the health
margin (lowest health, final health) for every run. If all 5 pass with a
comfortable margin, tightening becomes a data-driven Stage 5.1 decision,
not a guess made before any multi-seed data exists.

## 4. Matrix pass threshold — ≥ 4 of 5 seeds pass all 15 gates (80%)

Reasoning: this is exactly the ≥ 80% survival target in the Stage 4 report,
and it allows one failure while still supporting a repeatability claim.
One failure is not ignored: a failed run must be root-caused, fixed with
regression coverage, and *that same seed* re-run. Swapping in a new, easier
seed after a failure would be seed-shopping and would invalidate the result.

## 5. Stress / recovery tests — separate from the survival rate

The handoff brief lists six distinct tests: missing local wood, awkward
terrain, food scarcity, hostile encounters, death, and a connection failure.
The first three are covered by the biome choice above (desert, mountainous,
desert/savanna). The last three are *event* tests, not survival runs, so
they are run separately and reported separately:

- **Hostile encounter:** covered inside the 5 seed runs (night mobs are
  unavoidable); also covered by the existing `matrix_scenarios` unit tests.
- **Death recovery:** deliberately let the agent die in a throwaway world,
  verify it respawns, recovers its blueprint state and resumes without
  manual intervention. Pass = recovery behaviour, not survival.
- **Connection failure:** drop the connection mid-run, verify reconnect /
  resume from the persisted shelter blueprint. Pass = clean resume, not
  survival.

Reasoning: a forced-death test is *designed* to end in a death. Counting
it in the survival rate would corrupt the ≥ 80% statistic, so it must sit
outside the 5-seed matrix while still being tested and reported.

## 6. Evidence — same standard as Stage 4, plus a matrix summary

Per run, the same package as Stage 4: `result.json`, `manifest.json`
(SHA-256), `config_fingerprint.json`, `milestones.json`,
`damage_timeline.json`, `actions_summary.json`, telemetry `.gz` and
transcript `.gz`, keyed by run ID and source commit.
Plus one `stage5_matrix.json` comparing all 5 runs: seed, spawn biome/coords,
per-gate results, lowest/final health, deaths, run duration, and a
dominant-failure analysis.

Reasoning: Stage 4's evidence standard is what made its sign-off credible.
Reusing it unchanged means a Stage 5 claim is auditable in the same way.

## 7. Exclusions (to be documented in the report)

- Overworld only. No Nether / End.
- Spawn must be a land biome. Deep-ocean or sheer-peak spawns where the
  nearest tree is > 64 m away are excluded — the README already lists these
  as a known limitation — and the exclusion is recorded, not hidden.
- Same bot commit and same config for all 5 runs, except seed and port.

## 8. Run procedure

1. Fresh world per seed; no operator intervention after the run boundary.
2. 24,000 natural ticks per run, same harness pattern as
   `scripts/live-stage4-natural-night.js` (a Stage 5 harness wraps it per
   seed, it does not replace the Stage 4 gates).
3. Any failure → root cause, regression test, fix, re-run the same seed.

## Open decisions for Rob

Decided 11 Dec 2026: 5 seeds; keep Stage 4 health thresholds for v1;
stress tests run separately on top of the five gate tests.

## Verified seeds (12 Dec 2026, all verified on server 1.21.11)

| Run | Biome | Seed | Spawn |
|-----|-------|------|-------|
| S1 | plains | 7 | 199.5, 64, 523.5 |
| S2 | forest | 2 | -23.5, 71, -9.5 |
| S3 | desert | -1004380134897917446 | -9.5, 64, 40.5 |
| S4 | savanna | 9039730026618633103 | 2.5, 72, -8.5 |
| S5 | mountainous (windswept_hills) | 20 | -0.5, 98, -3.5 |

Large seeds are stored as strings (they exceed 2^53). Desert and savanna
came from published seeds, verified first try; plains/forest/mountainous
came from sequential probing (seeds 1–45).
