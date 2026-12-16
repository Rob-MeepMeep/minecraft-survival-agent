'use strict';

// Stage 5 v1.5 regression tests. Each test names the run evidence it
// guards: S4 v1.4 flee loop (1,197 evades), S5 v1.4 shelter-return
// navigate loop, S4 v1.4 validation creeper hit (-18.77), S3 desert
// stone gap (14/15, only Tool Progression, v1.3 + v1.4).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner } = require('../src/controller/planner');
const { SurvivalController, findSafeFleeDestination } = require('../src/controller/survival_controller');
const { ActionManager } = require('../src/actions/manager');

function createMockBot(overrides = {}) {
  const items = overrides.items || [];
  return {
    entity: { position: overrides.playerPos || new Vec3(0, 64, 0) },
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
    food: 20,
    foodSaturation: 5,
    heldItem: overrides.heldItem || null,
    game: { dimension: 'overworld' },
    version: '1.21.11',
    attack: overrides.attack || (() => {}),
    lookAt: async () => {},
    on: () => {},
    removeListener: () => {},
    clearControlStates: () => {},
  };
}

function makeController(bot, events = []) {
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
    eater: { eat: async () => ({ actionId: 'eat1', outcome: 'success' }) },
    placer: { place: async () => ({ actionId: 'p1', outcome: 'success' }) },
    attacker: { attack: async () => ({ actionId: 'a1', outcome: 'success' }) },
  };
  const controller = new SurvivalController({
    bot, actionManager: manager, primitives, telemetry,
    failureTracker: new FailureTracker(), options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'v15-test-run';
  controller._lastHealth = bot.health;
  return controller;
}

const workItems = [
  { name: 'wooden_pickaxe', count: 1 },
  { name: 'cobblestone', count: 3 },
  { name: 'stick', count: 2 },
  { name: 'dirt', count: 30 },
];

// --- Fix 1: flee persistence -------------------------------------------------

test('v1.5 — flee episode exits into stand-ground after 4 attempts (S4 v1.4: 1,197 evades ping-ponging in a 4x4 pen)', async () => {
  const events = [];
  const bot = createMockBot({
    items: workItems, heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'zombie', position: new Vec3(5, 64, 0) } },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot, events);
  controller.currentGoal = 'flee_threat';
  controller._fleeAttemptCount = 4;
  controller.goalStack = [{ goal: 'stone_pickaxe', args: [], trigger: 'threat_evasion', completionPredicate: { type: 'threat_cleared' }, controllerRunId: 'v15-test-run' }];
  await controller._tick('v15-test-run');
  assert.equal(controller.currentGoal, 'stone_pickaxe', 'work resumes instead of fleeing a 5th time');
  assert.ok(controller._standGroundUntil > Date.now(), 'stand-ground window entered');
  await controller.stop('test-done');
});

test('v1.5 — stand-ground suppresses re-flee and attacks melee in reach (S4 v1.4 did no work all day)', async () => {
  let attacked = null;
  const bot = createMockBot({
    items: workItems, heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'zombie', position: new Vec3(3, 64, 0) } },
    time: { timeOfDay: 2000, age: 2000 },
    attack: (e) => { attacked = e; },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'stone_pickaxe';
  controller._standGroundUntil = Date.now() + 60000;
  await controller._tick('v15-test-run');
  assert.notEqual(controller.currentGoal, 'flee_threat', 'must not re-flee during stand-ground');
  assert.ok(attacked && attacked.name === 'zombie', 'melee threat in reach is attacked');
  await controller.stop('test-done');
});

test('v1.5 — flee blacklist entries expire after 60 s (v1.4 run-long blacklist may have corralled S4)', async () => {
  const bot = createMockBot({ items: workItems });
  const controller = makeController(bot);
  controller._failedFleeTargets = new Map([['1,64,1', Date.now() - 61000], ['2,64,2', Date.now()]]);
  const pruned = controller._pruneFleeBlacklist();
  assert.equal(pruned.has('1,64,1'), false, 'stale entry expired');
  assert.equal(pruned.has('2,64,2'), true, 'fresh entry kept');
  await controller.stop('test-done');
});

test('v1.5 — flee destination is never a 4 m hop (S4 v1.4 no-threat tier proposed 4 m, still inside trigger radius)', () => {
  const bot = createMockBot({});
  const dest = findSafeFleeDestination(bot, [], 12, 18, new Map());
  assert.ok(dest, 'a destination exists on flat ground');
  const dist = Math.hypot(dest.x - 0, dest.z - 0);
  assert.ok(dist >= 7.5, `destination ${dist.toFixed(1)} m away must clear the trigger radius`);
});

// --- Fix 4: creeper guard ----------------------------------------------------

test('v1.5 — creeper within 7 m flees even during stand-ground (S4 v1.4 validation -18.77 point-blank creeper)', async () => {
  const bot = createMockBot({
    items: workItems, heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'creeper', position: new Vec3(6, 64, 0) } },
    time: { timeOfDay: 2000, age: 2000 },
  });
  const controller = makeController(bot);
  controller.currentGoal = 'stone_pickaxe';
  controller._standGroundUntil = Date.now() + 60000;
  controller._fleeCooldownUntil = Date.now() + 60000;
  await controller._tick('v15-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'creeper overrides stand-ground and cooldown');
  await controller.stop('test-done');
});

test('v1.5 — creeper is detected at 11 m, beyond the melee cap (react before the fuse, not after the blast)', async () => {
  const bot = createMockBot({
    entities: { 1: { id: 1, name: 'creeper', position: new Vec3(11, 64, 0) } },
  });
  const controller = makeController(bot);
  const threats = controller._getNearbyThreats(16.0);
  assert.equal(threats.length, 1, 'creeper at 11 m is a tracked threat');
  await controller.stop('test-done');
});

// --- Fix 2: unreachable shelter centre re-sites ------------------------------

test('v1.5 — blacklisted shelter-centre navigate re-sites near the bot (S5 v1.4: navigate failed ~7x/sec, failed_unsafe at dusk)', () => {
  const fs = require('fs');
  const path = require('path');
  // Stage 5 v2.0 (M4): read back wherever saveBlueprint actually
  // wrote — the per-process temporary path from test/setup.js when
  // the suite provides one. Hard-coding the repo-root blueprint
  // here both broke under that isolation and read/wrote (then
  // deleted) the real ./.shelter_blueprint.json.
  const bpPath = process.env.SHELTER_BLUEPRINT_PATH
    || path.join(__dirname, '..', '.shelter_blueprint.json');
  const { createShelterBlueprint, saveBlueprint } = require('../src/actions/shelter');
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }],
    playerPos: new Vec3(0.5, 64, 0.5),
    time: { timeOfDay: 10500, age: 10500 },
  });
  // Old shelter centre 13 blocks away through "mountain" terrain.
  const old = createShelterBlueprint({ x: 13, y: 64, z: 0 }, { x: 0, y: 0, z: 1 }, 'dirt', {
    server: 'test', dimension: 'overworld', mcVersion: '1.21.11',
  });
  // Identity validation must accept it: mirror what save/load checks by
  // using the bot fingerprint the planner will compute.
  const { getServerFingerprint } = require('../src/actions/shelter');
  old.server = getServerFingerprint(bot);
  saveBlueprint(old);
  try {
    const tracker = new FailureTracker();
    const navKey = FailureTracker.makeKey('navigate', old.center);
    tracker.recordFailure(navKey, 'destination_distance_exceeded');
    tracker.recordFailure(navKey, 'destination_distance_exceeded');
    tracker.recordFailure(navKey, 'destination_distance_exceeded');
    const plan = GoalPlanner.planNextAction({ bot, goal: 'build_shelter', failureTracker: tracker });
    assert.notEqual(plan.reason, 'navigate_to_shelter_center', 'must not re-issue the blacklisted navigate');
    assert.ok(
      plan.reason === 'navigate_to_resited_shelter_center' || plan.action === 'place',
      `expected re-site plan, got ${plan.action}/${plan.reason}`,
    );
    const saved = JSON.parse(fs.readFileSync(bpPath, 'utf8'));
    assert.ok(Math.abs(saved.center.x) < 13, 'new centre is near the bot, not the unreachable one');
  } finally {
    try { fs.unlinkSync(bpPath); } catch {}
  }
});

// --- Fix 5: desert stone ------------------------------------------------------

test('v1.5 — no exposed stone + reserve met + morning: relocation first, then blocked (dig removed in v1.8)', () => {
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'sand', count: 30 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: () => null,
    time: { timeOfDay: 2000, age: 2000 },
  });
  // Stage 5 v1.7 — relocation/re-search comes first (S1 v1.6:
  // blocked stone observed until dusk).
  // Stage 5 v1.8 — the staircase dig that used to follow was
  // removed: it never succeeded live in three versions, so once
  // the 3 relocation legs are spent the honest answer is blocked.
  bot._stoneRelocateAttempts = 3;
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'blocked');
  assert.equal(plan.reason, 'no_exposed_stone_found');
});

test('v1.5 — no staircase dig near dusk (must climb back and shelter before night)', () => {
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'sand', count: 30 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: () => null,
    time: { timeOfDay: 9000, age: 9000 },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.notEqual(plan.action, 'dig_staircase');
  assert.equal(plan.status, 'blocked');
});

test('v1.5 — no logs within 128 in the morning explores outward for wood (S3 validation: desert has no wood either, dig needs a pickaxe)', () => {
  const bot = createMockBot({
    items: [],
    findBlock: () => null,
    time: { timeOfDay: 1000, age: 1000 },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.action, 'navigate');
  assert.equal(plan.reason, 'explore_for_wood');
  // Cap: after the leg budget it gives up and returns blocked
  // (reserve/shelter proceed). v1.6: budget is 8 spiral legs, was
  // 5 east legs in v1.5 — see test/v1_6_fixes.test.js.
  bot._exploreForWoodAttempts = 8;
  const capped = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(capped.status, 'blocked');
});
