'use strict';

// Stage 5 v2.0 harness regression tests (H1, L5, L6). Rob approved the
// v2.0 scope 16 Dec 2026 from the external code review. These tests
// exercise only the pure gate functions exported by
// scripts/live-stage4-natural-night.js — requiring that file must not
// launch the harness (require.main guard) and must not need
// src/agent_config.js (required lazily by the harness entry point), so
// this file passes standalone before integration.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  lifecycleFailureForEvent,
  evaluateLifecycle,
  firstDuskBoundaryAge,
  milestoneBeforeFirstDusk,
  buildGates,
} = require('../scripts/live-stage4-natural-night');

// ---------------------------------------------------------------------------
// H1: Clean Execution Lifecycle must detect budget exhaustion
// ---------------------------------------------------------------------------

test('H1: real controller budget-stop sequence fails lifecycle (v1.9 S5 shape)', () => {
  // Exactly what survival_controller.js emits on budget exhaustion: an
  // explicit controller_stop, then stop('budget_exceeded') emits a
  // second controller_stop carrying status. The old harness matched
  // controller_preemption + budget_exceeded, which is never emitted.
  const events = [
    {
      event: 'controller_stop',
      controllerRunId: 'run-1',
      generation: 1,
      reason: 'budget_exceeded',
      dispatchedActions: 500,
      goalDispatched: 300,
    },
    {
      event: 'controller_stop',
      controllerRunId: 'run-1',
      generation: 1,
      reason: 'budget_exceeded',
      status: 'budget_exceeded',
    },
  ];
  const result = evaluateLifecycle(events, 'budget_exceeded');
  assert.equal(result.passed, false);
  assert.equal(result.failure, 'budget_exceeded');
});

test('H1: budget stop fails lifecycle even if final status was overwritten', () => {
  // e.g. a death-respawn restart after the budget stop leaves status
  // 'running'; the event layer must still catch it.
  const result = evaluateLifecycle(
    [{ event: 'controller_stop', reason: 'budget_exceeded', status: 'budget_exceeded' }],
    'running',
  );
  assert.equal(result.passed, false);
  assert.equal(result.failure, 'budget_exceeded');
});

test('H1: terminal final status fails lifecycle even with no matching event', () => {
  for (const status of ['failed_unsafe', 'critical_health_no_recovery', 'budget_exceeded']) {
    const result = evaluateLifecycle([], status);
    assert.equal(result.passed, false, status);
    assert.equal(result.failure, status);
  }
});

test('H1: failed_unsafe telemetry fails lifecycle', () => {
  const events = [
    { event: 'controller_failure', status: 'failed_unsafe', reason: 'plan_failed' },
    { event: 'controller_observation_tick', status: 'failed_unsafe', safetyClaim: false },
  ];
  const result = evaluateLifecycle(events, 'failed_unsafe');
  assert.equal(result.passed, false);
  assert.equal(result.failure, 'failed_unsafe');
});

test('H1: critical_health_no_recovery event fails lifecycle', () => {
  const result = evaluateLifecycle(
    [{ event: 'controller_critical_health_no_recovery', health: 4, reason: 'flee_exhausted_at_terminal_health' }],
    'critical_health_no_recovery',
  );
  assert.equal(result.passed, false);
  assert.equal(result.failure, 'critical_health_no_recovery');
});

test('H1: unhandled error telemetry fails lifecycle', () => {
  // connection.js bot 'error' handler shape.
  const result = evaluateLifecycle(
    [{ event: 'error', errorCode: 'CONNECTION_ERROR', message: 'socket hang up' }],
    'running',
  );
  assert.equal(result.passed, false);
  assert.match(result.failure, /^unhandled_error:/);
});

test('H1: routine handled failures do not fail lifecycle', () => {
  const events = [
    // Handled action failures are normal; the controller recovers.
    { event: 'action_end', action: 'gather', outcome: 'failed', reason: 'no_path' },
    { event: 'action_end', action: 'navigate', outcome: 'failed', reason: 'timeout' },
    { event: 'controller_preemption', reason: 'hostile_threat_nearby' },
    // Caught-and-logged observer snapshot failure (connection.js).
    { event: 'error', errorCode: 'SNAPSHOT_FAILED', message: 'no entity' },
    { event: 'controller_stop', reason: 'verification_completed', status: 'verification_completed' },
  ];
  const result = evaluateLifecycle(events, 'completed');
  assert.equal(result.passed, true);
  assert.equal(result.failure, null);
});

test('H1: enclosure breach fails lifecycle', () => {
  const result = evaluateLifecycle([], 'running', { enclosureBreached: true });
  assert.equal(result.passed, false);
  assert.equal(result.failure, 'enclosure_breached');
});

test('H1: lifecycleFailureForEvent ignores junk input', () => {
  assert.equal(lifecycleFailureForEvent(null), null);
  assert.equal(lifecycleFailureForEvent(undefined), null);
  assert.equal(lifecycleFailureForEvent('budget_exceeded'), null);
  assert.equal(lifecycleFailureForEvent({}), null);
});

// ---------------------------------------------------------------------------
// L5: reserve/shelter milestones pinned to before FIRST dusk
// ---------------------------------------------------------------------------

const START_AGE = 100000;
const START_TOD = 1000; // morning window

test('L5: first dusk boundary derives from start age/TOD', () => {
  assert.equal(firstDuskBoundaryAge(START_AGE, START_TOD), START_AGE + 11000);
  assert.equal(firstDuskBoundaryAge(START_AGE, 0), START_AGE + 12000);
  // Evening start: first deadline crossing is the next day's dusk.
  assert.equal(firstDuskBoundaryAge(START_AGE, 13000), START_AGE + 23000);
});

test('L5: milestone before first dusk passes, at/after dusk fails', () => {
  assert.equal(
    milestoneBeforeFirstDusk({ worldAge: START_AGE + 5000, timeOfDay: 6000 }, START_AGE, START_TOD),
    true,
  );
  // Exactly at the boundary: TOD 12000 is not < 12000.
  assert.equal(
    milestoneBeforeFirstDusk({ worldAge: START_AGE + 11000, timeOfDay: 12000 }, START_AGE, START_TOD),
    false,
  );
  assert.equal(
    milestoneBeforeFirstDusk({ worldAge: START_AGE + 12000, timeOfDay: 13000 }, START_AGE, START_TOD),
    false,
  );
});

test('L5: next-morning milestone fails despite timeOfDay < 12000', () => {
  // The old gate (worldAge >= startAge && timeOfDay < 12000) passed this:
  // reserve first acquired on day two, TOD 500.
  const nextMorning = { worldAge: START_AGE + 23500, timeOfDay: 500 };
  assert.equal(milestoneBeforeFirstDusk(nextMorning, START_AGE, START_TOD), false);
  assert.equal(milestoneBeforeFirstDusk(null, START_AGE, START_TOD), false);
  // Before the run started never counts.
  assert.equal(
    milestoneBeforeFirstDusk({ worldAge: START_AGE - 1, timeOfDay: 999 }, START_AGE, START_TOD),
    false,
  );
});

// ---------------------------------------------------------------------------
// L6: gate details must not contradict results (via buildGates)
// ---------------------------------------------------------------------------

function passingFacts(overrides = {}) {
  return {
    startAge: START_AGE,
    startTimeOfDay: START_TOD,
    shelterDeadline: 12000,
    productionSlashCommands: 0,
    harnessSlashCommandsPostBoundary: 0,
    preflightClean: true,
    playerDiedDuringRun: false,
    botDead: false,
    finalHealth: 20,
    minHealth: 18,
    minAcceptanceHealth: 10,
    minFinalHealth: 14,
    totalAdvancingTicks: 24000,
    targetTicks: 24000,
    timeInconsistency: null,
    toolProgressionPassed: true,
    buildingReserveMilestone: { worldAge: START_AGE + 4000, timeOfDay: 5000 },
    shelterEnclosedMilestone: { worldAge: START_AGE + 9000, timeOfDay: 10000 },
    shelterEnclosedBeforeDusk: true,
    controllerShelterEnclosed: true,
    enclosureBreached: false,
    controllerBreachDetected: false,
    nightEnclosureAuditsPassed: 500,
    nightSurvivedMilestone: { worldAge: START_AGE + 22000, timeOfDay: 23000 },
    lowestHunger: 15,
    dawnExitMilestone: { worldAge: START_AGE + 23500, timeOfDay: 500 },
    dawnExitVerified: true,
    progressionResumedVerified: true,
    lifecycleEvents: [],
    finalControllerStatus: 'completed',
    ...overrides,
  };
}

function gateByName(gates, name) {
  const gate = gates.find(g => g.gate === name);
  assert.ok(gate, `gate ${name} exists`);
  return gate;
}

test('L6: fully passing facts pass all 15 gates', () => {
  const gates = buildGates(passingFacts());
  assert.equal(gates.length, 15);
  assert.deepEqual(gates.filter(g => !g.passed), []);
});

test('L6: failed Zero Player Deaths does not claim the player survived', () => {
  const gates = buildGates(passingFacts({
    playerDiedDuringRun: true, finalHealth: 0, botDead: true, minHealth: 0,
  }));
  const gate = gateByName(gates, 'Zero Player Deaths');
  assert.equal(gate.passed, false);
  assert.doesNotMatch(gate.detail, /survived/);
  assert.match(gate.detail, /died/);
});

test('L6: failed Night Enclosure does not claim intact / zero breaches', () => {
  const gates = buildGates(passingFacts({
    enclosureBreached: true, nightEnclosureAuditsPassed: 12,
  }));
  const gate = gateByName(gates, 'Night Enclosure Integrity Maintained');
  assert.equal(gate.passed, false);
  assert.doesNotMatch(gate.detail, /Intact/);
  assert.doesNotMatch(gate.detail, /zero breaches/);
  assert.match(gate.detail, /breach/);
  assert.match(gate.detail, /12/);
});

test('L5+L6: next-morning reserve/shelter milestones fail with honest details', () => {
  const gates = buildGates(passingFacts({
    buildingReserveMilestone: { worldAge: START_AGE + 23500, timeOfDay: 500 },
    shelterEnclosedMilestone: { worldAge: START_AGE + 23800, timeOfDay: 800 },
  }));
  const reserve = gateByName(gates, '30-Block Building Reserve');
  const shelter = gateByName(gates, 'Complete Shelter Before Dusk (timeOfDay < 12000)');
  assert.equal(reserve.passed, false);
  assert.equal(shelter.passed, false);
  assert.match(reserve.detail, /NOT before first dusk/);
  assert.match(shelter.detail, /NOT before first dusk/);
  // Downstream causal chain must fail too.
  assert.equal(gateByName(gates, 'Night Enclosure Integrity Maintained').passed, false);
  assert.equal(gateByName(gates, 'Safe Dawn Exit').passed, false);
  assert.equal(gateByName(gates, 'Progression Resumption').passed, false);
});

test('H1+L6: budget-exceeded run fails Clean Execution Lifecycle gate', () => {
  const gates = buildGates(passingFacts({
    lifecycleEvents: [
      { event: 'controller_stop', reason: 'budget_exceeded', dispatchedActions: 500, goalDispatched: 300 },
      { event: 'controller_stop', reason: 'budget_exceeded', status: 'budget_exceeded' },
    ],
    finalControllerStatus: 'budget_exceeded',
  }));
  const gate = gateByName(gates, 'Clean Execution Lifecycle & Safety');
  assert.equal(gate.passed, false);
  assert.match(gate.detail, /budget_exceeded/);
});

test('L6: other failed gates name the actual failing condition', () => {
  const gates = buildGates(passingFacts({
    productionSlashCommands: 2,
    totalAdvancingTicks: 9000,
    timeInconsistency: 'Unexplained time jump: deltaAge=5000, deltaTimeOfDay=10',
    lowestHunger: 4,
    minHealth: 6,
  }));
  assert.match(gateByName(gates, 'Zero Production Slash Commands').detail, /Issued 2/);
  const ticks = gateByName(gates, 'Continuous Game Tick Advancement');
  assert.equal(ticks.passed, false);
  assert.doesNotMatch(ticks.detail, /without skips/);
  assert.match(ticks.detail, /time inconsistency/);
  const starvation = gateByName(gates, 'Critical Starvation Avoidance');
  assert.equal(starvation.passed, false);
  assert.doesNotMatch(starvation.detail, /maintained above/);
  assert.match(starvation.detail, /Lowest hunger was 4\/20/);
  const minHealth = gateByName(gates, 'Minimum Health Safety Margin');
  assert.equal(minHealth.passed, false);
  assert.match(minHealth.detail, /NOT met/);
  const acquisition = gateByName(gates, 'Natural Resource Acquisition');
  assert.equal(acquisition.passed, false);
  assert.doesNotMatch(acquisition.detail, /all resources gathered naturally/);
});
