'use strict';

/**
 * Stage 5 v2.0 (M5) — single source of truth for the agent's run
 * configuration, shared by production (src/main.js via
 * src/agent_stack.js) and the Stage 5 test harness.
 *
 * WHY: production and the harness had drifted apart. `npm start`
 * defaulted to the wooden_pickaxe goal with FailureTracker defaults of
 * 500 dispatched actions per goal and no per-goal overrides, while the
 * harness measured stone_pickaxe under caps of 500 total / 150 per goal
 * / 300 for stone_pickaxe and explicit controller options. Evidence
 * from the matrix therefore did not describe the shipped defaults, and
 * the looser production cap could mask a looping goal the harness
 * would have stopped. Trade-off: aligning production DOWN to the
 * harness values (never loosening the caps) means a production run can
 * now exhaust its budget where the old defaults would have kept going —
 * that is the measured behaviour, and it is the point.
 *
 * The controllerOptions below are the harness's current explicit
 * values, copied verbatim so both entry points run the same policy.
 *
 * Frozen (deeply, for the nested objects) so no caller can mutate the
 * shared defaults for every later stack rebuild; callers that need
 * different values pass explicit overrides instead.
 */
const AGENT_CONFIG = Object.freeze({
  primaryGoal: 'stone_pickaxe',
  failureTracker: Object.freeze({
    maxDispatchedActions: 500,
    maxDispatchedPerGoal: 150,
    maxDispatchedPerGoalByGoal: Object.freeze({ stone_pickaxe: 300 }),
  }),
  controllerOptions: Object.freeze({
    targetReserve: 30,
    criticalFood: 6,
    eatThreshold: 14,
    foodReserveNutrition: 10,
    dawnWaitTimeoutMs: 10000,
    exitTimeoutMs: 60000,
    tickIntervalMs: 100,
  }),
});

module.exports = { AGENT_CONFIG };
