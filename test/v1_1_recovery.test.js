'use strict';

// Stage 5 v1.1 regression coverage for the three fixes that killed runs in
// v1: the action budget (S2/S5), the no-progress loop (S5), and death
// recovery (S2 died and the run aborted). The failed_unsafe recovery and
// wood-scarcity planner behaviour are covered where they live:
// test/shelter.test.js, test/stage4.test.js, test/release_hardening.test.js,
// test/matrix_scenarios.test.js (recovery) and test/controller.test.js
// (planner returns blocked with no log in range).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { SurvivalController } = require('../src/controller/survival_controller');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockBot(overrides = {}) {
  const handlers = {};
  const mock = {
    entity: { position: overrides.playerPos || new Vec3(0, 64, 0) },
    entities: overrides.entities || {},
    inventory: { items: () => overrides.items || [] },
    registry: {
      blocksByName: {
        oak_log: { id: 17, name: 'oak_log' },
        oak_planks: { id: 5, name: 'oak_planks' },
        stick: { id: 280, name: 'stick' },
        crafting_table: { id: 58, name: 'crafting_table' },
        wooden_pickaxe: { id: 270, name: 'wooden_pickaxe' },
      },
    },
    blockAt: overrides.blockAt || ((pos) => ({
      name: 'air',
      position: new Vec3(pos.x, pos.y, pos.z),
      boundingBox: 'empty',
    })),
    findBlock: overrides.findBlock || (() => null),
    time: overrides.time || { timeOfDay: 1000, day: 1 },
    health: overrides.health ?? 20,
    food: overrides.food ?? 20,
    foodSaturation: overrides.foodSaturation ?? 5,
    isDead: overrides.isDead ?? false,
    on: (event, fn) => { handlers[event] = fn; },
    removeListener: (event) => { delete handlers[event]; },
    clearControlStates: () => {},
    _handlers: handlers,
    ...overrides,
  };
  // Keep the handler map on the object even when overrides replace on().
  if (!mock._handlers) mock._handlers = handlers;
  return mock;
}

const LOG_POS = new Vec3(5, 64, 0);
function logFindBlock({ matching }) {
  const ids = Array.isArray(matching) ? matching : [matching];
  if (ids.includes(17)) return { name: 'oak_log', position: LOG_POS };
  return null;
}
function solidGroundBlockAt(pos) {
  if (pos.y <= 63) {
    return { name: 'stone', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
  }
  return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

// ---------------------------------------------------------------------------
// 1. Action budget — per-goal cap override (S2/S5: stone_pickaxe legitimately
//    needs more than 150 started actions in forest/mountainous)
// ---------------------------------------------------------------------------

test('Stage 5 v1.1 — FailureTracker per-goal cap override raises the stone_pickaxe cap only', () => {
  const tracker = new FailureTracker({
    maxDispatchedActions: 500,
    maxDispatchedPerGoal: 150,
    maxDispatchedPerGoalByGoal: { stone_pickaxe: 300 },
  });

  assert.equal(tracker.getBudgetCapForGoal('stone_pickaxe'), 300);
  assert.equal(tracker.getBudgetCapForGoal('wooden_pickaxe'), 150);
  assert.equal(tracker.getBudgetCapForGoal('build_shelter'), 150);

  for (let i = 0; i < 200; i++) tracker.incrementDispatchedActions('stone_pickaxe');
  assert.equal(tracker.isBudgetExceeded('stone_pickaxe'), false,
    '200 started actions must not exceed the 300 stone_pickaxe cap');
  assert.equal(tracker.isBudgetExceeded('wooden_pickaxe'), false);

  for (let i = 0; i < 200; i++) tracker.incrementDispatchedActions('wooden_pickaxe');
  assert.equal(tracker.isBudgetExceeded('wooden_pickaxe'), true,
    '200 started actions must exceed the default 150 cap for other goals');
  assert.equal(tracker.isBudgetExceeded('stone_pickaxe'), false,
    'stone_pickaxe must still be under its own cap');
});

// ---------------------------------------------------------------------------
// 2. Budget counts started actions only + no-progress detector (S5: the
//    150-action budget burned on gather intents that never started)
// ---------------------------------------------------------------------------

test('Stage 5 v1.1 — repeated intents that never start consume no budget and trip the no-progress detector', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const failureTracker = new FailureTracker({ maxDispatchedActions: 500, maxDispatchedPerGoal: 150 });
  const bot = createMockBot({ items: [], findBlock: logFindBlock, blockAt: solidGroundBlockAt });

  // The gatherer refuses before starting (no matching block at the target
  // when it runs): actionId null, so nothing was ever dispatched.
  const primitives = {
    gatherer: {
      gather: async () => ({ outcome: 'failed', reason: 'no_matching_block_nearby', actionId: null }),
    },
  };

  const controller = new SurvivalController({
    bot,
    actionManager: { isBusy: false },
    primitives,
    telemetry,
    failureTracker,
    options: { tickIntervalMs: 10 },
  });

  await controller.start('wooden_pickaxe');
  const sawNoProgress = await waitFor(
    () => events.some(e => e.event === 'controller_no_progress'),
    8000,
  );

  assert.ok(sawNoProgress, 'Expected a controller_no_progress event after repeated non-starting intents');
  const noProgress = events.find(e => e.event === 'controller_no_progress');
  assert.ok(noProgress.streak >= 10, `Expected streak >= 10, got ${noProgress.streak}`);
  assert.equal(failureTracker.getDispatchedActions(), 0,
    'Intents that never started must not consume the action budget');
  assert.equal(failureTracker.isOnCooldown('gather:col:5,0'), true,
    'The looped column must be cooled down so the next plan picks another target');

  await controller.stop('test_cleanup');
});

// ---------------------------------------------------------------------------
// 3. Death recovery — respawn-and-resume (S2: the run aborted at 16,010
//    ticks when the bot died; the controller must restart and continue)
// ---------------------------------------------------------------------------

test('Stage 5 v1.1 — controller resumes the same run after death and preserves the action budget', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const failureTracker = new FailureTracker({ maxDispatchedActions: 500, maxDispatchedPerGoal: 150 });
  const bot = createMockBot({ items: [], findBlock: logFindBlock, blockAt: solidGroundBlockAt });

  const controller = new SurvivalController({
    bot,
    actionManager: { isBusy: false },
    primitives: {},
    telemetry,
    failureTracker,
  });

  // Simulate an in-progress run with budget already spent: a resume must
  // not silently grant a fresh allowance.
  for (let i = 0; i < 42; i++) failureTracker.incrementDispatchedActions('stone_pickaxe');
  controller.active = true;
  controller.status = 'running';
  controller.currentRunId = 'test-run';
  controller.primaryGoal = 'stone_pickaxe';
  controller.currentGoal = 'stone_pickaxe';
  controller.milestones.stonePickaxeAchieved = true;
  controller._recordedMilestones.add('stone_pickaxe');

  // Death: the controller stops, as before.
  bot.isDead = true;
  bot.health = 0;
  bot._handlers.death();
  assert.equal(controller.active, false, 'Controller must stop on death');
  assert.equal(controller.status, 'died');

  // Respawn: mineflayer emits 'spawn' again; the controller restarts in
  // the same run instead of staying stopped.
  bot.isDead = false;
  bot.health = 20;
  bot._handlers.spawn();
  const resumed = await waitFor(
    () => events.some(e => e.event === 'controller_resumed'),
    5000,
  );

  assert.ok(resumed, 'Expected a controller_resumed event after respawn');
  const resumeEvent = events.find(e => e.event === 'controller_resumed');
  assert.equal(resumeEvent.goal, 'stone_pickaxe', 'Resume must restart from the primary goal');
  assert.equal(resumeEvent.dispatchedActionsPreserved, 42,
    'The per-run action budget must be preserved across a death, not reset');
  assert.equal(controller.active, true);
  assert.equal(controller.status, 'running');
  assert.equal(controller.currentGoal, 'stone_pickaxe');
  assert.equal(failureTracker.getDispatchedActions(), 42);
  // Life-scoped state resets; the death itself is not forgotten by the
  // run (the harness keeps playerDiedDuringRun sticky — see the harness).
  assert.equal(controller.milestones.stonePickaxeAchieved, false,
    'Life-scoped milestones reset on resume');

  await controller.stop('test_cleanup');
});
