'use strict';

// Stage 5 v1.8 regression tests. Rob approved the four v1.8
// proposals (15 Dec): general mechanisms only, no seed-tailoring.
// Evidence: S3 v1.7 desert relocation legs ended swimming in a
// lake, 61 drowning escapes, died unsheltered (7/15); H4 held-out
// savanna stranded on a canopy, tripwire breakout to
// observe_daylight with no reserve, died (15/15 -> 6/15); H2
// held-out forest same shape from a pit (8/15); dig fallback never
// succeeded live in three versions.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner, destinationWaterState } = require('../src/controller/planner');
const {
  SurvivalController, findDryLandDestination, findUnstickDestination, findShoreDirection,
} = require('../src/controller/survival_controller');
const { ActionManager } = require('../src/actions/manager');
const { createGatherer } = require('../src/actions/gather');

function createMockBot(overrides = {}) {
  const items = overrides.items || [];
  const controls = {};
  return {
    entity: { position: overrides.playerPos || new Vec3(0.5, 64, 0.5), yaw: 0 },
    entities: overrides.entities || {},
    inventory: { items: () => items },
    registry: {
      blocksByName: {
        oak_log: { id: 17 }, stone: { id: 1 }, dirt: { id: 3 },
        sand: { id: 12 }, grass_block: { id: 2 }, crafting_table: { id: 58 },
      },
      itemsByName: { cobblestone: { id: 4 }, stick: { id: 280 } },
    },
    blockAt: overrides.blockAt || ((pos) => {
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    }),
    findBlock: overrides.findBlock || (() => null),
    time: overrides.time || { timeOfDay: 1000, age: 1000 },
    health: overrides.health ?? 20,
    food: overrides.food ?? 20,
    foodSaturation: 5,
    oxygenLevel: overrides.oxygenLevel ?? 20,
    heldItem: overrides.heldItem || null,
    game: { dimension: 'overworld' },
    version: '1.21.11',
    attack: overrides.attack || (() => {}),
    lookAt: async () => {},
    look: async () => {},
    on: () => {},
    removeListener: () => {},
    clearControlStates: () => {},
    setControlState: (name, held) => { controls[name] = held; },
    _controls: controls,
  };
}

function makeController(bot, events = [], primitiveOverrides = {}) {
  const telemetry = { emit: (e) => events.push(e) };
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const primitives = {
    gatherer: { gather: async () => ({ actionId: 'g1', outcome: 'success' }) },
    navigator: { goto: async () => ({ actionId: 'n1', outcome: 'success' }) },
    crafter: { craft: async () => ({ actionId: 'c1', outcome: 'success' }) },
    equipper: { equip: async () => ({ actionId: 'e1', outcome: 'success' }) },
    eater: { eat: async () => ({ actionId: 'eat1', outcome: 'success' }), isFood: () => false },
    placer: { place: async () => ({ actionId: 'p1', outcome: 'success' }) },
    attacker: { attack: async () => ({ actionId: 'a1', outcome: 'success' }) },
    ...primitiveOverrides,
  };
  const controller = new SurvivalController({
    bot, actionManager: manager, primitives, telemetry,
    failureTracker: new FailureTracker(), options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'v18-test-run';
  controller._lastHealth = bot.health;
  return controller;
}

const stoneReadyItems = [
  { name: 'wooden_pickaxe', count: 1 },
  { name: 'dirt', count: 30 },
];

// --- Fix 1: water-safe relocation/explore destinations -----------------------

test('v1.8 — destinationWaterState: lake column is water, land column dry, unloaded unknown (S3 v1.7 legs ended swimming)', () => {
  const bot = createMockBot({
    blockAt: (pos) => {
      if (pos.x >= 40) return null; // unloaded chunk
      if (pos.x >= 10) { // lake: water surface y=62, bed y=58
        if (pos.y <= 58) return { name: 'sand', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
        if (pos.y <= 62) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
        return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      }
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  assert.equal(destinationWaterState(bot, 20, 0, 64), 'water');
  assert.equal(destinationWaterState(bot, 0, 0, 64), 'dry');
  assert.equal(destinationWaterState(bot, 48, 0, 64), 'unknown', 'unloaded is unknown, not dry');
});

test('v1.8 — stone relocation skips a water heading for the next heading without spending a leg (S3 v1.7)', () => {
  const bot = createMockBot({
    items: stoneReadyItems,
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: () => null,
    time: { timeOfDay: 7000, age: 7000 },
    blockAt: (pos) => {
      // East destination column (x=48) is a lake; everything else dry land.
      if (pos.x >= 40 && pos.z >= -4 && pos.z <= 4) {
        if (pos.y <= 58) return { name: 'sand', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
        if (pos.y <= 62) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
        return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      }
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.reason, 'relocate_for_stone');
  assert.deepEqual(plan.details.heading, { x: 0, z: -1 }, 'east (water) skipped, north leg dispatched');
  assert.equal(bot._stoneRelocateAttempts, 1, 'only the dispatched leg spends budget');
});

test('v1.8 — explore spiral skips a water heading (S3 v1.7 explore drowning escape mid-leg)', () => {
  const bot = createMockBot({
    items: [],
    findBlock: () => null,
    time: { timeOfDay: 1000, age: 1000 },
    blockAt: (pos) => {
      if (pos.x >= 56 && pos.z >= -4 && pos.z <= 4) {
        if (pos.y <= 58) return { name: 'sand', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
        if (pos.y <= 62) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
        return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      }
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'wooden_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.reason, 'explore_for_wood');
  assert.deepEqual(plan.details.heading, { x: 0, z: -1 }, 'east (water) skipped');
  assert.equal(bot._exploreForWoodAttempts, 1);
});

// --- Fix 1b: dry-land recovery -----------------------------------------------

test('v1.8 — dry-land destination validates shore above swim level at close range (S3 v1.7 picker found nothing)', () => {
  const bot = createMockBot({
    playerPos: new Vec3(0.5, 61, 0.5),
    blockAt: (pos) => {
      // Water everywhere except a bank to the east: top y=65.
      if (pos.x >= 5) {
        if (pos.y <= 65) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
        return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      }
      if (pos.y <= 58) return { name: 'sand', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      if (pos.y <= 62) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  const target = findDryLandDestination(bot, new Map());
  assert.ok(target, 'shore found');
  assert.ok(target.x >= 5, 'destination is on the bank');
  assert.equal(Math.floor(target.y), 66, 'stands on bank top, above swim level');
  const angle = findShoreDirection(bot);
  assert.ok(angle !== null && Math.cos(angle) > 0.5, 'shore heading points east');
});

test('v1.8 — observe_daylight in deep water routes to dry-land recovery, not passive treading (S3 v1.7: 61 drowning escapes)', async () => {
  const bot = createMockBot({
    playerPos: new Vec3(0.5, 61, 0.5),
    items: stoneReadyItems,
    time: { timeOfDay: 9500, age: 9500 },
    blockAt: (pos) => {
      if (pos.y <= 58) return { name: 'sand', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      if (pos.y <= 62) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  const events = [];
  const controller = makeController(bot, events);
  controller.currentGoal = 'observe_daylight';
  await controller._tick('v18-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'passive goal in deep water escapes first');
  assert.ok(events.some(e => e.event === 'controller_dry_land_recovery'));
  await controller.stop('test-done');
});

test('v1.8 — flee attempt exhaustion does not resume observing while head underwater (S3 v1.7 loop)', async () => {
  const bot = createMockBot({
    playerPos: new Vec3(0.5, 60, 0.5),
    items: stoneReadyItems,
    oxygenLevel: 10,
    time: { timeOfDay: 9500, age: 9500 },
    blockAt: (pos) => {
      if (pos.y <= 58) return { name: 'sand', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      if (pos.y <= 62) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'flee_threat';
  controller._fleeAttemptCount = 10;
  controller.goalStack = [{
    goal: 'observe_daylight', args: [], trigger: 'dry_land_recovery',
    completionPredicate: { type: 'damage_cleared' }, controllerRunId: 'v18-test-run',
  }];
  await controller._tick('v18-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'still escaping, not resumed into the lake');
  await controller.stop('test-done');
});

// --- Fix 2/3: unstick breakout ------------------------------------------------

test('v1.8 — unstick destination descends from canopy to real ground, never leaves (H4 v1.7 y=74 acacia)', () => {
  const bot = createMockBot({
    playerPos: new Vec3(3.5, 74, -5.5),
    blockAt: (pos) => {
      if (pos.y <= 68) return { name: 'grass_block', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      // Canopy only around the tree the bot is stranded on.
      if (pos.y <= 73 && Math.hypot(pos.x - 3, pos.z + 5) <= 4) {
        return { name: 'acacia_leaves', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      }
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  const target = findUnstickDestination(bot, new Map());
  assert.ok(target, 'ground destination found below canopy');
  assert.equal(Math.floor(target.y), 69, 'stands on ground (floor y=68), not on leaves');
});

test('v1.8 — tripwire breakout from reserve unsticks and resumes reserve, never observes with nothing (H4 v1.7 15/15 -> 6/15)', async () => {
  const events = [];
  const bot = createMockBot({ items: [], time: { timeOfDay: 5000, age: 5000 } });
  const controller = makeController(bot, events, {
    gatherer: {
      gather: async () => ({ actionId: 'g', outcome: 'failed', reason: 'could_not_reach_block', durationMs: 20 }),
    },
  });
  controller.currentGoal = 'maintain_building_reserve';
  for (let i = 0; i < 5; i++) {
    await controller._dispatchAction({
      action: 'gather',
      args: [{ x: i, y: 69, z: 0 }, { maxDistance: 24 }],
      reason: 'gather_dirt_reserve',
      targetKey: FailureTracker.makeKey('gather', { x: i, y: 69, z: 0 }),
    }, 'v18-test-run');
  }
  assert.equal(controller.currentGoal, 'unstick_relocate', 'breakout relocates instead of observing');
  assert.equal(controller._unstickResumeGoal, 'maintain_building_reserve');
  // Unstick tick navigates (mock succeeds) and resumes reserve.
  await controller._tick('v18-test-run');
  assert.equal(controller.currentGoal, 'maintain_building_reserve', 'productive goal resumes after unstick');
  assert.ok(events.some(e => e.event === 'controller_unstick_relocate'));
  await controller.stop('test-done');
});

// --- Fix 4: dig fallback removed ----------------------------------------------

test('v1.8 — dig fallback removed: planner never emits dig, gatherer has no dig primitive (never succeeded live)', () => {
  const bot = createMockBot({
    items: stoneReadyItems,
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: () => null,
    time: { timeOfDay: 7000, age: 7000 },
  });
  bot._stoneRelocateAttempts = 3; // relocation exhausted
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'blocked');
  assert.equal(plan.reason, 'no_exposed_stone_found');
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry: { emit: () => {} },
  });
  const gatherer = createGatherer(bot, manager);
  assert.equal(gatherer.digStaircaseForStone, undefined, 'dead primitive removed, not kept by default');
});
