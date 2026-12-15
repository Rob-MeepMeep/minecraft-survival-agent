'use strict';

// Stage 5 v1.7 regression tests. Rob approved the six tool-progression
// fixes from the read-only diagnosis (14 Dec): general mechanisms
// only, no seed-tailoring. Each test names the v1.6 run evidence:
// S1 stone blocked -> observe-until-dusk; S4 acquire_food blocked
// 377x burying stone_pickaxe; S2 water stone site drowned twice;
// S3 log found at ~68 blocks, gather capped at 48; H2 held-out
// forest 300 instant-fail gathers + drop_not_collected x5.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner, findExposedStone, hasDryStandingCell } = require('../src/controller/planner');
const { SurvivalController, findSafeFleeDestination } = require('../src/controller/survival_controller');
const { ActionManager } = require('../src/actions/manager');
const { createGatherer } = require('../src/actions/gather');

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
  controller.currentRunId = 'v17-test-run';
  controller._lastHealth = bot.health;
  return controller;
}

const stoneReadyItems = [
  { name: 'wooden_pickaxe', count: 1 },
  { name: 'dirt', count: 30 },
];

// --- Fix 1: retry stone later the same day -----------------------------------

test('v1.7 — no exposed stone + reserve met relocates and re-searches instead of observing until dusk (S1 v1.6 switched at TOD 6819, ~145 awaiting_dusk intents)', () => {
  const bot = createMockBot({
    items: stoneReadyItems,
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: () => null,
    time: { timeOfDay: 7000, age: 7000 },
  });
  const headings = [];
  for (let leg = 0; leg < 3; leg++) {
    const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
    assert.equal(plan.reason, 'relocate_for_stone', `leg ${leg} relocates`);
    headings.push(`${plan.details.heading.x},${plan.details.heading.z}`);
    bot.entity.position = new Vec3(plan.details.target.x, 64, plan.details.target.z);
  }
  assert.equal(new Set(headings).size, 3, 'each leg tries a fresh heading');
  const after = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(after.reason, 'dig_staircase_for_stone', 'relocation exhausted: dig is the last resort, still same day');
});

test('v1.7 — stone relocation never starts late enough to threaten shelter prep (deadline stays hard)', () => {
  const bot = createMockBot({
    items: stoneReadyItems,
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: () => null,
    time: { timeOfDay: 9500, age: 9500 },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'blocked', 'TOD 9500: no 48-block leg before shelter prep at 10000');
  assert.equal(plan.reason, 'no_exposed_stone_found');
});

// --- Fix 4: stone-site water safety + drowning cooldown ----------------------

test('v1.7 — stone ringed by water has no dry standing cell and is rejected (S2 v1.6 drowned twice at the chosen site)', () => {
  const stonePos = new Vec3(5, 64, 0);
  const wetBot = createMockBot({
    blockAt: (pos) => {
      if (pos.x === 5 && pos.y === 64 && pos.z === 0) return { name: 'stone', position: stonePos, boundingBox: 'block' };
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      if (pos.y === 64) return { name: 'water', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
    findBlock: (opts) => {
      const candidate = { name: 'stone', position: stonePos, boundingBox: 'block' };
      if (opts.useExtraInfo && !opts.useExtraInfo(candidate)) return null;
      return candidate;
    },
  });
  assert.equal(hasDryStandingCell(wetBot, stonePos), false);
  assert.equal(findExposedStone(wetBot, new FailureTracker(), 64), null);

  const dryBot = createMockBot({
    findBlock: (opts) => {
      const candidate = { name: 'stone', position: stonePos, boundingBox: 'block' };
      if (opts.useExtraInfo && !opts.useExtraInfo(candidate)) return null;
      return candidate;
    },
  });
  assert.equal(hasDryStandingCell(dryBot, stonePos), true);
  assert.equal(findExposedStone(dryBot, new FailureTracker(), 64)?.position, stonePos);
});

test('v1.7 — drowning escape cools down the exact gather site (S2 v1.6: escape worked, planner re-sent bot to same site, drowned)', () => {
  const bot = createMockBot({ items: stoneReadyItems });
  const controller = makeController(bot);
  const targetKey = FailureTracker.makeKey('gather', { x: 9, y: 60, z: 28 });
  controller._lastDispatchedPlan = {
    action: 'gather',
    args: [{ x: 9, y: 60, z: 28 }, { maxDistance: 64 }],
    reason: 'gather_stone_for_cobblestone',
    targetKey,
  };
  controller._coolDownDrowningSite();
  assert.equal(controller.failureTracker.isOnCooldown(targetKey), true, 'site cooled down');
  assert.equal(controller.failureTracker.isOnCooldown('gather:col:9,28'), true, 'column cooled down');
});

test('v1.7 — deep-water flee looks up for shore (S2 v1.6 flee picker found no dry destination from deep water)', () => {
  const bot = createMockBot({
    playerPos: new Vec3(0.5, 60, 0.5),
    blockAt: (pos) => {
      // Bank top at y=63 everywhere; water/air above, dirt below.
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  const target = findSafeFleeDestination(bot, [{ name: 'zombie', position: new Vec3(-5, 60, 0) }], 12, 18, new Map());
  assert.ok(target, 'a shore destination exists 3 blocks above swim level');
  assert.equal(Math.floor(target.y), 64, 'destination stands on the bank, not in the water');
});

// --- Fix 3: blocked sub-goal yielding + stack resume -------------------------

test('v1.7 — acquire_food blocked on raw chicken yields to stone_pickaxe and is not re-pushed next tick (S4 v1.6: 377 blocked intents, never crafted planks)', async () => {
  const chickens = {};
  for (let i = 1; i <= 3; i++) {
    chickens[i] = { id: i, name: 'chicken', position: new Vec3(5 + i, 64, 0) };
  }
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'dirt', count: 30 },
      { name: 'crafting_table', count: 1 },
    ],
    entities: chickens,
    food: 12,
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'acquire_food';
  controller.goalStack = [{
    goal: 'stone_pickaxe', args: [], trigger: 'food_reserve_preemption',
    completionPredicate: { type: 'nutrition_reserve', value: 10 },
    controllerRunId: 'v17-test-run',
  }];
  await controller._tick('v17-test-run');
  assert.equal(controller.currentGoal, 'stone_pickaxe', 'blocked food goal yields to progression');
  assert.ok(controller._foodYieldUntil > Date.now(), 'yield window set');
  await controller._tick('v17-test-run');
  assert.equal(controller.currentGoal, 'stone_pickaxe', 'arbitration does not re-push food during yield window');
  await controller.stop('test-done');
});

test('v1.7 — blocked maintain_building_reserve yields to suspended stone_pickaxe (stack resume audit)', async () => {
  const bot = createMockBot({
    items: [{ name: 'wooden_pickaxe', count: 1 }],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: () => null,
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'maintain_building_reserve';
  controller.goalStack = [{
    goal: 'stone_pickaxe', args: [], trigger: 'reserve_preemption',
    completionPredicate: { type: 'has_expendable_blocks', count: 30 },
    controllerRunId: 'v17-test-run',
  }];
  await controller._tick('v17-test-run');
  assert.equal(controller.currentGoal, 'stone_pickaxe', 'progression resumes instead of ticking blocked');
  assert.ok(controller._reserveYieldUntil > Date.now());
  await controller.stop('test-done');
});

test('v1.7 — reserve completion resumes suspended stone_pickaxe (predicate path still fires)', async () => {
  const bot = createMockBot({
    items: stoneReadyItems,
    heldItem: { name: 'wooden_pickaxe' },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'maintain_building_reserve';
  controller.goalStack = [{
    goal: 'stone_pickaxe', args: [], trigger: 'stone_blocked_gathering_reserve',
    completionPredicate: { type: 'has_expendable_blocks', count: 30 },
    controllerRunId: 'v17-test-run',
  }];
  await controller._tick('v17-test-run');
  assert.equal(controller.currentGoal, 'stone_pickaxe');
  await controller.stop('test-done');
});

// --- Fix 5: generalised instant-fail gather tripwire -------------------------

test('v1.7 — five instant-fail gathers across different targets break out to reserve (H2 held-out forest: 300 intents, never moved)', async () => {
  const events = [];
  const bot = createMockBot({ items: [], time: { timeOfDay: 2000, age: 2000 } });
  const controller = makeController(bot, events, {
    gatherer: {
      gather: async () => ({ actionId: 'g', outcome: 'failed', reason: 'could_not_reach_block', durationMs: 55 }),
      digStaircaseForStone: async () => ({ actionId: 'd', outcome: 'failed', reason: 'x', durationMs: 10 }),
    },
  });
  controller.currentGoal = 'stone_pickaxe';
  for (let i = 0; i < 5; i++) {
    await controller._dispatchAction({
      action: 'gather',
      args: [{ x: i, y: 64, z: 0 }, { maxDistance: 48 }],
      reason: 'gather_logs_for_planks',
      targetKey: FailureTracker.makeKey('gather', { x: i, y: 64, z: 0 }),
    }, 'v17-test-run');
  }
  assert.equal(controller.currentGoal, 'maintain_building_reserve', 'breaks out to reserve/shelter sequencing');
  assert.equal(controller.goalStack[controller.goalStack.length - 1].goal, 'stone_pickaxe', 'progression suspended, not abandoned');
  assert.ok(events.some(e => e.event === 'controller_gather_tripwire'));
  await controller.stop('test-done');
});

// --- Fix 6: navigate to found wood beyond gather range -----------------------

test('v1.7 — log found at ~68 blocks is navigated to before gathering (S3 v1.6: gather capped at 48, log never gathered)', () => {
  const logPos = new Vec3(68, 64, 0);
  const bot = createMockBot({
    items: [],
    findBlock: (opts) => {
      if (!opts.maxDistance || opts.maxDistance < 68) return null;
      const candidate = { name: 'oak_log', position: logPos, boundingBox: 'block' };
      if (opts.useExtraInfo && !opts.useExtraInfo(candidate)) return null;
      return candidate;
    },
    time: { timeOfDay: 1000, age: 1000 },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.action, 'navigate');
  assert.equal(plan.reason, 'navigate_to_found_wood');
});

// --- Fix 2: dig wider shell + telemetry --------------------------------------

test('v1.7 — staircase dig mines cobble-yielding stone in the wider shell and reports dig telemetry (S1 v1.6: depth 18, gained 0, no record why)', async () => {
  const cobble = { name: 'cobblestone', count: 0 };
  const items = [{ name: 'wooden_pickaxe', count: 1 }, cobble];
  const stones = new Set(['2,64,-1', '2,64,0', '2,64,1']);
  const bot = createMockBot({
    items,
    heldItem: { name: 'wooden_pickaxe' },
    blockAt: (pos) => {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      if (stones.has(key)) return { name: 'stone', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      if (pos.y <= 63) return { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    },
  });
  bot.pathfinder = { setMovements: () => {}, goto: async () => {} };
  bot.canDigBlock = () => true;
  bot.equip = async () => {};
  bot.dig = async (block) => {
    const key = `${block.position.x},${block.position.y},${block.position.z}`;
    if (stones.delete(key)) cobble.count += 1;
  };
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry: { emit: () => {} },
  });
  const gatherer = createGatherer(bot, manager);
  const result = await gatherer.digStaircaseForStone({ neededCobblestone: 3, maxDepth: 18, timeoutMs: 30000 });
  assert.equal(result.outcome, 'success', 'stone 2 blocks away in the shell is mined (old 12-cell set missed it)');
  assert.equal(result.details.gained, 3);
  assert.equal(result.details.stoneBlocksMined, 3);
  assert.ok(result.details.stoneCandidatesSeen >= 3);
  assert.equal(result.details.dugBlockTypes.stone, 3, 'per-block dig telemetry recorded');
  assert.equal(result.details.startY, 64);
});
