'use strict';

// Stage 5 v1.6 regression tests. Rob's direction (14 Dec): general
// fixes only, no seed-tailoring. Each test names the run evidence:
// S3/S5 v1.5 wood scarcity + east-leg explore, S2 drowning (v1.2/
// v1.3/v1.5, same spot), S3/S4 v1.5 post-dawn deaths at low HP,
// S4 v1.5 creeper blast during a timed-out flee, S5 v1.5 285
// bare-log gather intents.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner } = require('../src/controller/planner');
const { SurvivalController } = require('../src/controller/survival_controller');
const { ActionManager } = require('../src/actions/manager');

function createMockBot(overrides = {}) {
  const items = overrides.items || [];
  const controls = {};
  return {
    entity: { position: overrides.playerPos || new Vec3(0.5, 64, 0.5) },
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
    gatherer: { gather: async () => ({ actionId: 'g1', outcome: 'success' }), digStaircaseForStone: async () => ({ actionId: 'd1', outcome: 'success' }) },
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
  controller.currentRunId = 'v16-test-run';
  controller._lastHealth = bot.health;
  return controller;
}

const workItems = [
  { name: 'wooden_pickaxe', count: 1 },
  { name: 'cobblestone', count: 3 },
  { name: 'stick', count: 2 },
  { name: 'dirt', count: 30 },
];

// --- Fix 1: budgeted spiral wood search -------------------------------------

test('v1.6 — wood search spirals through all headings with a finite budget (v1.5 east legs found no wood in ~320 blocks; direction was seed geography, not a mechanism)', () => {
  const bot = createMockBot({ items: [], findBlock: () => null, time: { timeOfDay: 1000, age: 1000 } });
  const headings = [];
  for (let leg = 0; leg < 8; leg++) {
    const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
    assert.equal(plan.reason, 'explore_for_wood', `leg ${leg} explores`);
    headings.push(`${plan.details.heading.x},${plan.details.heading.z}`);
    // Simulate arriving at the leg target before the next search.
    bot.entity.position = new Vec3(plan.details.target.x, 64, plan.details.target.z);
  }
  assert.deepEqual([...new Set(headings)].sort(), ['-1,0', '0,-1', '0,1', '1,0'],
    'all four headings are searched, not one seed-specific direction');
  const capped = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(capped.status, 'blocked', 'budget spent: gives up gracefully, reserve/shelter proceed');
  assert.equal(capped.reason, 'no_accessible_log_found');
});

test('v1.6 — wood search does not start late morning (reserve/shelter own the afternoon)', () => {
  const bot = createMockBot({ items: [], findBlock: () => null, time: { timeOfDay: 7000, age: 7000 } });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'blocked');
});

// --- Fix 5: bare-log loop tripwire ------------------------------------------

test('v1.6 — blacklisted bare-log gather is not re-issued (S5 v1.5: 285 gather_wood_for_table intents never started, no shelter)', () => {
  const logBlock = { name: 'oak_log', position: new Vec3(5, 64, 0), boundingBox: 'block' };
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    // A log exists within 32 (existence check passes) but no table.
    findBlock: (opts) => (opts.matching === 58 ? null : logBlock),
    time: { timeOfDay: 2000, age: 2000 },
  });
  const tracker = new FailureTracker();
  const key = FailureTracker.makeKey('gather', 'oak_log');
  tracker.recordFailure(key, 'could_not_reach_block');
  tracker.recordFailure(key, 'could_not_reach_block');
  tracker.recordFailure(key, 'could_not_reach_block');
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: tracker });
  assert.equal(plan.status, 'blocked', 'must not dispatch the 286th identical intent');
  assert.equal(plan.reason, 'no_accessible_log_found');
});

// --- Fix 2: drowning escape ---------------------------------------------------

test('v1.6 — head underwater + air draining escapes before HP drops (S2 drowned v1.2/v1.3/v1.5; damage burst outran tick loop)', async () => {
  const events = [];
  const bot = createMockBot({
    items: workItems,
    oxygenLevel: 12,
    blockAt: (pos) => {
      if (pos.y >= 65) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
    },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot, events);
  controller.currentGoal = 'stone_pickaxe';
  await controller._tick('v16-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'routes to dry-land flee destination picker');
  assert.equal(bot._controls.jump, true, 'swim-up held immediately');
  assert.ok(events.some(e => e.event === 'controller_drowning_escape'));
  await controller.stop('test-done');
});

test('v1.6 — brief head dip with full air does not abort work (pathing through a stream is not drowning)', async () => {
  const bot = createMockBot({
    items: workItems,
    oxygenLevel: 20,
    blockAt: (pos) => {
      if (pos.y >= 65) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
    },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'stone_pickaxe';
  await controller._tick('v16-test-run');
  assert.notEqual(controller.currentGoal, 'flee_threat');
  await controller.stop('test-done');
});

// --- Fix 3: low-HP safety + eat-to-regen --------------------------------------

test('v1.6 — low HP flees a daylight hostile at 13 m; healthy bot does not (S3/S4 v1.5 post-dawn deaths)', async () => {
  const hurt = createMockBot({
    items: workItems, health: 10,
    entities: { 1: { id: 1, name: 'husk', position: new Vec3(13, 64, 0) } },
    time: { timeOfDay: 23500, age: 23500 },
  });
  const c1 = makeController(hurt);
  c1.currentGoal = 'stone_pickaxe';
  await c1._tick('v16-test-run');
  assert.equal(c1.currentGoal, 'flee_threat', 'hurt bot treats 13 m hostile as imminent post-dawn');
  await c1.stop('test-done');

  const healthy = createMockBot({
    items: workItems, health: 20,
    entities: { 1: { id: 1, name: 'husk', position: new Vec3(13, 64, 0) } },
    time: { timeOfDay: 23500, age: 23500 },
  });
  const c2 = makeController(healthy);
  c2.currentGoal = 'stone_pickaxe';
  await c2._tick('v16-test-run');
  assert.notEqual(c2.currentGoal, 'flee_threat', 'healthy bot keeps the v1.4 10 m daylight line');
  await c2.stop('test-done');
});

test('v1.6 — low HP eats held safe food to top up regen (S4 v1.5: HP 7.48, food 17, never ate, died post-dawn)', async () => {
  let eaten = null;
  const bot = createMockBot({
    items: [...workItems, { name: 'bread', count: 2 }],
    health: 8, food: 18,
    time: { timeOfDay: 23500, age: 23500 },
  });
  const controller = makeController(bot, [], {
    eater: { eat: async (name) => { eaten = name; return { actionId: 'eat1', outcome: 'success' }; }, isFood: () => false },
  });
  controller.currentGoal = 'stone_pickaxe';
  await controller._tick('v16-test-run');
  assert.equal(eaten, 'bread', 'food 18 at HP 8 still eats: regen drains saturation as it heals');
  await controller.stop('test-done');
});

// --- Fix 4: creeper escape speed ----------------------------------------------

test('v1.6 — creeper flee is reachable, sprinted, loose arrival (S4 v1.5: 16-24 m / 6 s navigate timed out at ~9 m, blast -17.9 HP)', async () => {
  let gotoArgs = null;
  let sprintDuringGoto = null;
  const bot = createMockBot({
    items: workItems,
    entities: { 1: { id: 1, name: 'creeper', position: new Vec3(6, 64, 0) } },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot, [], {
    navigator: {
      goto: async (target, timeoutMs) => {
        gotoArgs = { target, timeoutMs };
        sprintDuringGoto = bot._controls.sprint;
        return { actionId: 'n1', outcome: 'success' };
      },
    },
  });
  controller.currentGoal = 'flee_threat';
  controller._fleeAttemptCount = 0;
  await controller._tick('v16-test-run');
  assert.ok(gotoArgs, 'flee navigate dispatched');
  const dist = Math.hypot(gotoArgs.target.x - 0.5, gotoArgs.target.z - 0.5);
  assert.ok(dist <= 17, `destination ${dist.toFixed(1)} m must be reachable, not the v1.5 16-24 m`);
  assert.equal(gotoArgs.target.range, 3.0, 'loose arrival: distance from creeper is the goal');
  assert.equal(gotoArgs.timeoutMs, 9000, 'timeout scaled to the escape');
  assert.equal(sprintDuringGoto, true, 'sprint held during escape');
  assert.equal(bot._controls.sprint, false, 'sprint released afterwards');
  await controller.stop('test-done');
});

// --- Matrix attempt 1 revisions (S3: mineshaft logs + drowning loop) --------

test('v1.6 — underground mineshaft logs are not reachable wood (S3 attempt 1: oak_log at y=-15 under desert, bot travelled 140 blocks and drowned above it)', () => {
  const bot = createMockBot({
    items: [],
    // Only "log" in range is 79 blocks underground.
    findBlock: (opts) => {
      if (opts.matching === 58) return null;
      const candidate = { name: 'oak_log', position: new Vec3(-140, -15, -4), boundingBox: 'block' };
      if (opts.useExtraInfo && !opts.useExtraInfo(candidate)) return null;
      return candidate;
    },
    time: { timeOfDay: 1000, age: 1000 },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.notEqual(plan.reason, 'gather_logs_for_planks', 'must not chase mineshaft timbers');
  assert.equal(plan.reason, 'explore_for_wood', 'keeps searching the surface instead');
});

test('v1.6 — drowning flee does not clear while head underwater (S3 attempt 1: flee/resume loop 2x/sec in the water until death)', async () => {
  const bot = createMockBot({
    items: workItems, oxygenLevel: 10,
    blockAt: (pos) => {
      if (pos.y >= 65) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'flee_threat';
  controller._fleeAttemptCount = 1;
  controller.goalStack = [{ goal: 'stone_pickaxe', args: [], trigger: 'drowning_escape', completionPredicate: { type: 'damage_cleared' }, controllerRunId: 'v16-test-run' }];
  await controller._tick('v16-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'still escaping: head is underwater');
  await controller.stop('test-done');
});

test('v1.6 — critical health in water does not terminal-stop the controller (S3 attempt 1: stopped 3 s before drowning death, death-resume disabled)', async () => {
  const bot = createMockBot({
    items: [], health: 5, food: 10, oxygenLevel: 8,
    entities: { 1: { id: 1, name: 'zombie', position: new Vec3(5, 64, 0) } },
    blockAt: (pos) => {
      if (pos.y >= 65) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'stone_pickaxe';
  await controller._tick('v16-test-run');
  assert.equal(controller.active, true, 'controller stays alive to escape and to resume after any death');
  assert.notEqual(controller.status, 'critical_health_no_recovery');
  await controller.stop('test-done');
});
