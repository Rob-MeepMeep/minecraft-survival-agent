# Changelog — minecraft-survival-agent

Short, factual entries: what changed, why, and the result. The full
evidence for each Stage 5 round lives in `STAGE_5_REPORT.md`.

## Stage 5 v2.0 — 16 Dec 2026

- Scope approved by Rob 16 Dec 2026: desert tool progression,
  steep-terrain gathering, and all 14 findings (H1, M1-M5,
  L1-L8) from the external code review he shared (M3 partial:
  git describe recorded; snapshot pushes cannot make evidence
  SHAs identical to public history). Same seeds, gates, >=4/5
  bar; cap not raised. Local commits af26a42 + cff1e81; tests
  381/381 (39 new), check clean.
- H1/L5 make lifecycle and reserve/shelter gates stricter/
  correct (budget exhaustion and error events now detected;
  milestones pinned before first dusk; lowest hunger genuinely
  sampled), so gate counts are not strictly comparable where
  those gates were previously broken. No counted v2.0 run failed
  the stricter checks.
- Results: matrix 2/5, 65/75 (15/9/13/13/15); held-out 2/5,
  62/75 (15/9/14/9/15); both stress tests PASS (death 81 actions
  after respawn; disconnect reconnected 199.7 s, 21 actions).
  Zero deaths, zero failed_unsafe, zero budget_exceeded in ten
  counted runs. Attempt 1 archived not counted (constant
  64-block explore legs formed a closed square); VM restarts
  killed S3/H1 partials, discarded and re-run.
- Steep-terrain gathering and drop collection improved (both
  mountainous seeds 15/15; drop_not_collected nearly
  eliminated), but desert tool progression persists (S3 13/15,
  H3 14/15, sheltered/safe) and canopy/elevated stranding is
  the dominant new mode (S2/H2/H4 all 9/15, night outdoors
  HP 20/20). Tally is a step backwards from v1.9 (7/10 ->
  4/10 passes); reliability bar and next scope are Rob's
  decision; LLM layer not authorised.
- Push: staged, awaiting Rob confirming he is present; snapshot
  SHA [to be added] (expect a two-part split over the ~5 MiB
  limit; telemetry/transcript .gz stay local).

## Stage 5 v1.9 — 15 Dec 2026

- Scope approved by Rob 15 Dec ~11:44 GMT: the five failed_unsafe
  fixes from the read-only diagnosis, after he chose generalised
  reliability over declaring the deterministic layer done or
  starting LLM planners. General mechanisms only; held-out seeds
  frozen, measurement only; same five matrix seeds, same 15
  gates, same >=4/5 bar. Action cap NOT raised.
- Diagnosis: two triggers, one terminal mechanism, illusory
  recovery budget. Both v1.8 held-out failures burned both
  recovery attempts in <200 ms with zero actions (identical
  re-plan, identical deterministic failure); at night recovery
  set `build_shelter` inside the planner deadline window
  [12000, 23000), so any failed_unsafe entry there was terminal
  by construction. Correction: H4 v1.8 was a night breach at
  TOD 22699 (roof block removed, enderman 2.23 m away 1 s later;
  actor unrecorded, strong inference), not dawn exit.
- Bot fixes, all with WHY comments citing run evidence:
  1. Night breach = repair: small breach of an enclosed/waiting
     shelter re-places missing coordinates from held materials,
     re-audits, resumes wait_out_night; deadline-exempt, never
     gathers at night. shelter_breached logs nearest hostile.
  2. Recovery strategy ladder (repair -> degraded enclosure ->
     replan/unstick in daylight -> wait_for_dawn), each strategy
     spent once; night recovery never sets proper build_shelter
     in the deadline window; zero-action identical failures no
     longer consume the budget.
  3. Degraded enclosure fallback: no reachable blueprint site by
     dusk -> minimal enclosure where the bot stands, counting
     existing terrain, placing only gaps. Recovery fallback only.
  4. Pre-dusk shelter-site viability check while observing
     daylight (TOD 7000-9199, radius 8), bounded daylight
     relocation if no viable site; rejection-reason histogram
     from findSafeShelterSite; navigate failure detail
     (start/final/moved/duration).
  5. Evade range: after destination_distance_exceeded, flee
     picker may use nearer tiers (H4 v1.8 targets 11.6-12.3
     blocks vs 2.5 cap); default floor/creeper flee unchanged.
- Tests 342/342 (10 new in test/v1_9_fixes.test.js), check clean.
- Attempt 1 discarded: S5 crashed at TOD 6979 on a bug in fix 4
  (detailed evaluator's final rejection returned null; only the
  diagnostics path dereferenced it). Fixed as
  reject('no_valid_exit') + guarded read + regression test
  (df7add5); attempt 1 (S1 14, S2 15, S3 6, S4 13, S5 crash)
  archived, not counted; full matrix re-run on df7add5. Two VM
  restarts killed runs mid-flight (matrix S4 attempt 1, held-out
  H2); re-run clean same commit, partials not counted.
- Result: matrix **3/5 passed, 68/75 gates** (v1.8 5/5, 75/75):
  plains/forest/savanna 15/15, desert 14/15 (Tool Progression
  only, sheltered, HP 20/20), mountainous 9/15 (gather failures
  in steep terrain, no reserve/shelter, survived outdoors
  HP 20/20). Both stress tests **passed** (death: respawned
  64.2 s, 40 actions after; disconnect: reconnected 201.0 s, 1
  action after). Held-out **4/5 passed, 74/75 gates** (v1.8
  2/5, 64/75): plains/forest/savanna/mountainous 15/15 (H4 was
  11/15, H5 was 9/15), desert 14/15 (Tool Progression only).
  **Zero failed_unsafe entries and zero deaths across all ten
  runs** (v1.8: two entries, both terminal on healthy bots).
  Live-fire: site viability relocated once live (S2 TOD 7019, no
  viable site in radius 8, relocated, passed); night repair,
  recovery ladder and degraded enclosure never needed to fire —
  regression-proven only, stated plainly. Honest judgement:
  genuine generalisation step by held-out + failure modes, but
  matrix 3/5 shows variance is still large; reliability bar is
  Rob's decision; LLM layer not authorised.
- Push: landed on main as `f1e434e496c084e250a0f52174044f370da1211c`
  (2026-12-15 ~19:14 UTC, approved by Rob; 791 text files,
  telemetry/transcript `.gz` stay local). The full 8.82 MiB
  snapshot exceeds the ~5 MiB request limit, so it landed as two
  pre-split snapshot commits (part 1 313328fb, part 2 f1e434e4
  head). Verified by reading back (list_commits new head;
  STAGE_5_REPORT.md at that head contains the v1.9 appendix, blob
  SHA matches local). The pushed snapshot's own copy of this file
  still says "[to be added]" for the SHA line — a snapshot cannot
  contain its own push SHA; filled in locally afterwards, same
  pattern as v1.2–v1.8.

## Stage 5 v1.8 — 15 Dec 2026

- Scope approved by Rob 15 Dec ~07:42 GMT: the four v1.8 proposals.
  General mechanisms only, no seed-tailoring or overengineering;
  held-out seeds frozen, measurement only. Same five matrix seeds,
  same 15 gates, same >=4/5 bar. Action cap NOT raised.
- Bot fixes, all with WHY comments citing run evidence:
  1. Water-safe relocation/explore destinations: a heading whose
     destination column is positively water is skipped for the next
     heading (S3 v1.7 both relocation legs ended swimming; 61
     drowning escapes, died unsheltered, 7/15). Dry-land recovery:
     passive goals (observe_daylight/failed_unsafe) in deep water
     escape to validated shore first; flee attempt exhaustion no
     longer resumes observing while head underwater; shore search
     widened (4-24 m tiers, bank tops to +5) and swim heading aims
     at nearest dry footing instead of blind forward.
  2. Tripwire breakout must not strand the bot: breakout relocates
     to validated standable ground (unstick_relocate — descend from
     canopy, climb from pit, never leaves) then resumes reserve/
     progression sequencing (H4 v1.7 stranded on acacia at y=74,
     breakout to observe_daylight with no reserve, died, 15/15 ->
     6/15).
  3. Forest sequencing: H2 v1.7 evidence showed the same stranded-
     place mechanism (pit at y=62, table navigate no-path, instant-
     fail gathers, tripwire to observe) — addressed by the same
     unstick mechanism, not a forest-specific change.
  4. Dig fallback REMOVED: never succeeded live in three versions
     (S1 v1.6 depth 18 gained 0; H3 v1.7 preempted gained 0) while
     relocation demonstrably works. Planner branch, controller
     dispatch and gather primitive all deleted; relocation
     exhausted now returns blocked.
- Tests 332/332 (9 new in test/v1_8_fixes.test.js, dig test
  removed with the dig), check clean.
- Result: matrix **5/5 passed, 75/75 gates** — first clean sweep
  (plains/forest/desert/savanna/mountainous all 15/15; desert first
  pass ever, was 7/15 in v1.7; zero drowning escapes in S3, stone
  pickaxe TOD 9079). Both stress tests **passed** (death: respawned
  62.9 s, 47 actions after; disconnect: reconnected 202.1 s, 2
  actions after; first attempt killed by a VM restart, re-run clean
  on the same commit). Held-out **2/5 passed, 64/75 gates** (up
  from 58/75): plains 15/15, forest 15/15 (was 8/15), desert 14/15
  (Tool Progression only), savanna 11/15 (was 6/15; shelter intact
  all night, dawn-exit unsafe recovery -> failed_unsafe),
  mountainous 9/15 (was 15/15; unstick fired once, shelter build
  unsafe recovery at dusk -> failed_unsafe, survived outdoors).
  No deaths in any of the ten runs. Honest judgement: matrix
  solved this round and held-out gate total improved, but held-out
  still 2/5 — remaining failure mode is failed_unsafe terminal at
  shelter build / dawn exit, not survival. Not yet general
  reliability; LLM layer not authorised.
- Pushed to main as `ed4a13bdab6edc2d81e2463148aaad4e2604eff1`
  (2026-12-15 ~11:37 UTC, 678 text files; telemetry/transcript
  `.gz` stay local — connector takes UTF-8 only). The full
  6.74 MiB snapshot was rejected (HTTP 413 request body too
  large), so v1.8 landed as two snapshot commits: part 1
  `e7cc4118c1f1d98504d99c7d57fe428afc2b2000`, part 2 the head
  above. The pushed snapshot's own copy of this file says
  "to be added" for the SHA line, filled in locally afterwards,
  as before. Verified by reading back: list_commits shows the
  new head and STAGE_5_REPORT.md at that head contains the v1.8
  appendix (blob SHA matches local). Pre-push head verified as
  3f8068db (v1.7); sync-base spot checks passed (remote
  CHANGELOG blob matched the v1.7 pushed version; a new v1.8
  evidence path confirmed absent remotely).

## Stage 5 v1.7 — 14-15 Dec 2026

- Scope approved by Rob 14 Dec ~20:42 GMT: the six tool-progression
  fixes from the read-only diagnosis. General mechanisms only, no
  seed-tailoring or overengineering; held-out seeds frozen,
  measurement only. Same five matrix seeds, same 15 gates, same
  >=4/5 bar. Action cap NOT raised.
- Bot fixes, all with WHY comments citing run evidence:
  1. Retry stone later the same day: no exposed stone + reserve met
     + morning/midday relocates (max 3 legs of 48 blocks, rotating
     headings, no leg starts at/after TOD 9000 so shelter prep at
     10000 stays hard) and re-searches, instead of observe_daylight
     until dusk (S1 v1.6 switched at TOD 6819; S3 at 8979).
  2. Dig fallback: wider stone shell (dx/dz -2..2), cobble-yielding
     variants (stone/cobblestone), per-block dig telemetry
     (dugBlockTypes, candidates seen/mined, start/end Y) returned
     on every exit (S1 v1.6 depth 18, gained 0, no record why).
  3. Blocked sub-goal yielding: any blocked acquire_food yields to
     the goal below with a 60 s yield window (S4 v1.6 blocked on
     raw chicken 377x, stone_pickaxe buried, never crafted planks);
     blocked reserve yields too when there is time slack; stack
     resume paths audited with tests.
  4. Stone-site safety: findExposedStone requires a dry
     standing/approach cell; a drowning escape cools down the exact
     gather site + column for 10 minutes (S2 v1.6 drowned twice at
     the same site); deep-water flee destination search looks up
     (+2/+3) for shore.
  5. Gather tripwire generalised: 5 consecutive instant-fail
     gathers across targets break out to reserve/shelter sequencing
     (H2 held-out forest: 300 intents in place); drop collection
     gets a bounded second pickup attempt + drop telemetry
     (H2 drop_not_collected x5 at the trunk column).
  6. Wood found beyond gather range is navigated to first
     (S3 v1.6 log at ~68 blocks, gather capped at 48, never
     gathered).
- Tests 324/324 (11 new in test/v1_7_fixes.test.js), check clean.
- Result: MATRIX 4/5 — >=4/5 bar met for the first time, 67/75
  gates (S1/S2/S4/S5 15/15; S3 desert 7/15, relocation ended in
  water, died, no shelter). Both stress tests passed (48 actions
  after death, 2 after reconnect). Held-out 2/5, 58/75 (H1/H5
  15/15, H3 14/15, H2 8/15, H4 6/15) — down from 62/75, so
  general reliability not yet established. Dig fallback fired
  once live (H3), damage-preempted, still never succeeded live.
  Two VM restarts killed S3/H2 mid-flight; re-run same commit.
- Pushed to main as `3f8068dbb05eec265f9a2a8d72a371239986aa40`
  (2026-12-15 ~07:40 UTC, 569 text files; telemetry/transcript
  `.gz` stay local — connector takes UTF-8 only). The pushed
  snapshot's own copy of this file says "to be added" for the SHA
  line, filled in locally afterwards, as before. Verified by
  reading back: list_commits shows the new head and
  STAGE_5_REPORT.md at that head contains the v1.7 appendix
  (blob SHA matches local). Pre-push head verified as 73bf3ccd
  (v1.6); sync-base spot checks passed (remote CHANGELOG blob
  matched the v1.6 pushed version; a new held-out evidence path
  confirmed absent remotely). Push was staged overnight and held
  past the 00:30 GMT cutoff, then landed once Rob confirmed he
  was present on the morning of 15 Dec.

## Stage 5 v1.6 — 14 Dec 2026

- Scope approved by Rob 14 Dec after his generalisation question
  ("are we tailoring solutions to these 5 specific seeds?"): general
  fixes only, no seed-tailoring or overengineering, PLUS a held-out
  generalisation check on fresh seeds (one per biome, spawn verified
  on the 1.21.11 server, never used to tune fixes). Same five matrix
  seeds, same 15 gates, same >=4/5 bar. Action cap NOT raised.
- Bot fixes, all with WHY comments citing run evidence:
  1. Wood acquisition: v1.5's one-direction east legs (seed
     geography, still no wood in ~320 blocks) replaced with a
     budgeted expanding square spiral — all four headings, legs
     lengthen, morning only, max 8 legs, then blocked and the bot
     shelters with what it has.
  2. Drowning escape: head-in-water + draining air (oxygenLevel)
     triggers swim-up + cancel + dry-land flee every tick and
     synchronously on hurt, instead of damage alone (S2 drowned at
     the same spot v1.2/v1.3/v1.5; burst outran the tick loop).
  3. Post-dawn/low-HP safety: HP <= 14 widens melee detection and
     the daylight imminent radius to 16 m (S3/S4 v1.5 post-dawn
     deaths), and held safe food is eaten to top up regen whenever
     food < 20 at low HP (S4 sat at HP 7.48, food 17).
  4. Creeper escape speed: destination 12-16 m (reachable) instead
     of 16-24 m, arrival range 3 m, timeout 9 s, sprint held
     (S4 v1.5 navigate timed out at ~9 m, blast -17.9 HP).
  5. Bare-log gather loop: planner consults the blacklist before
     re-issuing a bare-log gather (S5 v1.5: 285 intents, never
     started, no shelter).
  6. Shelter re-site live validation: checked in matrix evidence.
- Matrix attempt 1 killed and discarded: S1/S2 passed, but S3's wood
  search found mineshaft logs at y=-15 under the desert, the bot
  travelled ~140 blocks to stand above them, fell into a water hole,
  the drowning flee cleared/resumed in a loop, and the controller
  critical-stopped in the water 3 s before the drowning death
  (disabling death-resume). Revision (local commit 55a4682): reject
  logs >12 below the bot, drowning flee never clears underwater,
  swim forward+up when no dry destination validates, never
  critical-stop while drowning. +3 regression tests; 313/313 pass.
- Result (full matrix re-run on revised code): **1/5 passed** (bar
  >=4/5 not met), gates 52/75 -> 67/75 — plains 14/15 (Tool
  Progression only; 15/15 in attempt 1, variance), forest 12/15
  (drowning escape worked once, planner re-sent bot to same water
  stone site, drowned; death recovery worked), desert 12/15 (spiral
  found surface wood, sheltered, died near run end to one -8.5 hit),
  savanna 14/15 (no death, min HP 13.33; Tool only), mountainous
  **15/15** (first pass, HP 20/20, bare-log loop gone; first attempt
  killed by VM restart at 75%, re-run same commit). Shelter re-site
  did not fire live (centre reachable) — still unit-test only.
- Both stress tests **passed** (death: respawn 63.7 s, 47 actions
  after; disconnect: reconnect 200.9 s, 15 actions after).
- Held-out generalisation check (fresh verified seeds, never tuned
  against; same 15 gates, reported separately): **2/5 passed**,
  62/75 gates — plains 13/15, forest 7/15 (died, no shelter
  sequence), desert 12/15, savanna 15/15, mountainous 15/15.
  Comparable to the matrix: not seed memorisation, not yet general
  reliability. Forest weakest on both sets.
- Pushed to main as `73bf3ccddc92ac2cc15a4bf0af1e25f146191cdb`
  (2026-12-14 ~15:54 UTC, 449 text files; telemetry/transcript
  `.gz` stay local — connector takes UTF-8 only). The pushed
  snapshot's own copy of this file says "to be added" for the SHA
  line, filled in locally afterwards, as before. Verified by
  reading back: list_commits shows the new head and
  STAGE_5_REPORT.md at that head contains the v1.6 appendix. The
  first push attempt's approval card expired unanswered (~15:10
  UTC); the retry landed once Rob confirmed he was present.

## Stage 5 v1.5 — 13 Dec 2026

- Scope approved by Rob 13 Dec: core three fixes PLUS creeper guard
  and desert stone. Same five seeds, same 15 gates, same >=4/5 bar.
  Action cap NOT raised.
- Bot fixes, all with WHY comments citing the v1.4 run evidence:
  1. Flee persistence (S4 killer): the v1.4 guard fixed the trigger
     but not persistence — 1,197 evades ping-ponging in a ~4x4 pen.
     Now: a flee episode exits into a 60 s stand-ground window after
     4 attempts without the threat clearing (resume work, attack
     melee threats in reach; never at low health, never vs creeper);
     3 flee episodes in 90 s also enter stand-ground; both flee
     triggers honour it. Failed-destination blacklist entries expire
     after 60 s (run-long blacklist may have corralled S4). Minimum
     flee distance is a floor: short tiers removed (no-threat tier
     proposed 4 m hops, still inside the trigger radius).
  2. Unreachable-target fallback generalised (S5 killer): a
     blacklisted navigate_to_shelter_center now abandons the shelter
     and re-sites where the bot stands (old centre cooled down, max
     3 re-sites), instead of failing ~7x/sec into failed_unsafe at
     dusk. Exit landing tries alternative doorways when blacklisted.
     Reserve/stone gathers already cool targets down; table done v1.4.
  3. Forest EPIPE diagnosis (S2): run-matrix/run-seeds now preserve
     each seed's server.log + infra diagnostics before the next seed
     truncates it (S2 aborted at 2,020 ticks v1.3 and 1,820 v1.4,
     bot healthy, evidence overwritten both times).
  4. Creeper guard: flee sooner/further, chosen over
     attack-and-retreat (attacking keeps the bot in blast radius
     while the fuse burns; S4 v1.4 validation -18.77, attacker None,
     was a point-blank creeper). Creepers detected at 12 m, flee on
     proximity within 7 m regardless of daylight/cooldown/
     stand-ground, flee destinations 16-24 m and >=10 m from creeper.
  5. Desert stone: no exposed stone within 64 blocks caps S3 at
     14/15. When reserve is met and it is morning, the bot digs a
     1-wide staircase down to buried stone (max 18 deep, fluid/void
     aborts, gravity refills re-dug), mines cobblestone from the
     stair walls, and climbs the stairs back up — the staircase is
     its own way out, no shaft to get trapped in.
- Validation-driven addition: desert validation showed no logs
  within 128 blocks of spawn either (no wooden pickaxe, so the dig
  could never start). Explore-for-wood added: morning only, 5 legs
  of 64 blocks east, re-searching 128 after each. Bot travelled
  ~320 blocks east in validation/matrix and still found no wood.
- Tests: 302/302 pass (10 new in test/v1_5_fixes.test.js; v1.2 and
  controller expectations updated for dig/explore, intent preserved),
  check clean.
- Matrix: **1/5 passed — bar NOT met** (same tally as v1.4).
  S1 plains 15/15 PASS (HP 20/20), S2 forest 5/15 (drowned, EPIPE
  client-side; preserved server log proves server stayed alive),
  S3 desert 12/15 (shelter/night clean at explored site, husk death
  post-dawn, tool progression still blocked by wood), S4 savanna
  11/15 (flee loop broken: 30 evades vs 1,197; creeper blast during
  timed-out flee, death post-dawn), S5 mountainous 9/15 (explore
  loop, no shelter attempted, re-site unexercised live).
- Stress tests: **both PASSED** (death: 48 actions after;
  disconnect: reconnected 199.6 s, running at end).
- Pushed to main as `de25e82e15ad41b738759d1d07466ffa328cac3c` (362 text
  files; the telemetry / transcript `.gz` files stay local — the GitHub
  connector takes UTF-8 only). Note: the pushed snapshot's own copy of
  this file still says "[to be added]" for the SHA line — a snapshot
  cannot contain its own push SHA; this line was filled in locally
  afterwards.

## Stage 5 v1.4 — 13 Dec 2026

- Bot fixes, all with WHY comments citing the v1.3 run evidence:
  1. Crafting-table fallback (S5 killer): the planner now consults the
     navigate blacklist before issuing a navigate-to-table intent, so a
     table the bot has failed to reach 3+ times is never navigated to
     again — the bot gathers logs and crafts a fresh table where it
     stands instead. Plus: a navigate that fails in under 100 ms no
     longer consumes action budget (S5's navigates failed in ~40 ms
     without the bot moving, yet each STARTED navigate consumed budget
     until 331 of them exhausted the 300-action cap in ~60 s). The
     failure is still recorded, so the blacklist accrues. The action cap
     is NOT raised (Rob's decision, 12 Dec 2026): fix the waste, not
     the cap.
  2. Flee guard (S4 killer): in daylight, flee on proximity only for an
     imminent threat (nearest hostile within 10 m — a creeper about to
     fuse, a pillager/skeleton already in range); beyond 10 m, flee only
     when actually damaged. Damage still always flees; the threat-only
     trigger stays at night. The 10 m line keeps the Stage 4 Recovery
     3/6 behaviour (pillager at 8 m, creeper at 4 m still flee on
     proximity). **The guard applies to BOTH flee triggers**: 0B (idle)
     and section 1 (busy-branch preemption). The first draft only guarded
     0B, and the S4 validation run repeated the v1.3 pattern within 2
     minutes (58 evade intents, HP 20/20, flee_threat for the whole first
     10%, zero damage) — section 1 is the trigger that actually fired in
     S4 v1.3 (the 18:39:02Z preemption cancelling a craft), so it was
     guarded too, the validation was aborted, and it is being re-run.
     Matrix Scenario 1 was updated to the new behaviour: a skeleton at
     15 m in daylight no longer interrupts work until it lands a hit,
     then the damage preempts immediately (the evasion itself is
     unchanged). And failed flee destinations are no longer cleared when
     flee ends by exhaustion — S4 v1.3 spun 227 evade intents re-trying
     the same unreachable destinations; the blacklist now survives for
     the run and is cleared only when the threat genuinely clears.
  3. Post-exit threat response (S1 killer): the controller no longer
     stops when the primary goal completes after the night is survived
     (S1 v1.3 completed at 18:10:42.456, stopped 1 ms later, and the bot
     stood idle while a hostile hit it −3 HP/s until death at 18:11:14
     with no reaction — no tick loop was running). It now switches to
     observe_daylight, keeping the tick loop, damage check and threat
     preemption live until the harness ends the run at 24,000 ticks.
     Pre-night completion is unchanged.
  4. Drowning burst (S2 killer): the entityHurt handler now reacts
     synchronously with the damage packet — a real HP drop cancels the
     in-flight action and forces an immediate tick, instead of waiting
     up to 100 ms for the next tick (S2 v1.3: 8 hits in a 31 ms wall-time
     burst while a gather was in flight; the tick loop never got a
     chance to preempt before the connection died). Fleeing and shelter
     goals are excluded (the flee navigate IS the escape; shelter damage
     is owned by the breach handler).
- Refinement found by the test suite: the first draft of Fix 2
  (daylight flee only on damage, no exceptions) broke two Stage 4
  tests — Recovery 3 (pillager at 8 m) and Recovery 6 (creeper at 4 m).
  Both encode the designed behaviour that a close ranged/explosive
  threat in daylight must flee on proximity; waiting for the damage
  there means taking a crossbow volley / the full explosion. The 10 m
  imminent line above is the fix, backed by the S4 snapshots (no
  threats within 16 m 5 s before or after the flee — the trigger was a
  transient edge-of-range mob, most plausibly a burning undead at dawn).
- Tests 292/292 (was 278/278); `npm run check` clean. New
  `test/v1_4_fixes.test.js` (14 tests, incl. 3 for the section-1
  busy-branch flee guard); `test/matrix_scenarios.test.js` Scenario 1
  updated to the v1.4 flee rule (see Fix 2 above).
- Result: matrix **1/5** (S1 plains 15/15 PASS — first clean plains pass in
  Stage 5; S2 forest 8/15, infra abort on EPIPE at 1,820 ticks, same as
  v1.3, bot healthy; S3 desert 14/15, only Tool Progression — the known
  stone gap, out of scope; S4 savanna 9/15, the flee loop returned in a
  new form — 1,197 evade intents, bot ping-ponged in a ~4x4 area all day
  and never worked; S5 mountainous 9/15, the table loop is gone but the
  shelter-return navigate has the same shape and tripped failed_unsafe
  at dusk). Every seed improved or held except S5 (10/15 → 9/15).
  S4 validation before the matrix was 13/15: the flee cycle was broken
  (16 evades) but one −18.77 hit (most likely a point-blank creeper
  explosion, not the ledge fall the v1.3 report assumed) cost both
  health gates. Full per-run root causes in `STAGE_5_REPORT.md`.
- Both stress tests PASSED (death: died 63.8 s, respawned 64.2 s, 33
  actions after; disconnect: disconnected 98.8 s, reconnected 145.9 s,
  13 actions after). A VM restart killed the combined stress script
  between the two tests; the disconnect test was re-run alone and
  passed.
- Pushed to main as `3eb15b4066596639a348f13b4b664f798ff2ff29` (317 text
  files; the telemetry / transcript `.gz` files stay local — the GitHub
  connector takes UTF-8 only). Note: the pushed snapshot's own
  copy of this file still says "[to be added]" for the SHA line — a
  snapshot cannot contain its own push SHA; this line was filled in
  locally afterwards. Retry: the first attempt failed after approval
  with "failed to update reference: Object does not exist" (nothing
  landed, main stayed at `1117438a`); the identical second attempt
  landed in ~11 s.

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
- Pushed to main as `1117438a0891e46837b5b753d31e68471dcd3254` (270 text
  files; the telemetry / transcript `.gz` files stay local — the GitHub
  connector takes UTF-8 only). Note: the pushed snapshot's own
  copy of this file still says "[to be added]" for the SHA line — a
  snapshot cannot contain its own push SHA; this line was filled in
  locally afterwards (local commit `d54e7f9`, amended).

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
