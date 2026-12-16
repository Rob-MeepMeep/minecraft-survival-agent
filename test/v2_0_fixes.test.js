'use strict';

// Stage 5 v2.0 regression tests (parent-agent cluster): desert tool
// progression + steep-terrain gathering + review M1/L3/L4.
// Evidence: S3 desert v1.9 21 stone gathers, 15 drop_not_collected,
// dropCandidateCount 0 in every failure; H3 held-out desert idle in
// observe_daylight from TOD ~7779 with goal incomplete; S5
// mountainous v1.9 150 gather_dirt_reserve intents (141 unique),
// 74 could_not_reach + 46 cannot_dig instant fails, budget_exceeded.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vec3 } = require('vec3');

const TEST_BP_PATH = path.join(os.tmpdir(), `mc-agent-v20-${process.pid}`, '.shelter_blueprint.json');
fs.mkdirSync(path.dirname(TEST_BP_PATH), { recursive: true });
process.env.SHELTER_BLUEPRINT_PATH = TEST_BP_PATH;

const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner } = require('../src/controller/planner');
const { SurvivalController } = require('../src/controller/survival_controller');
const { findSafeBlock, createGatherer } = require('../src/actions/gather');
const { saveBlueprint, loadBlueprint, clearBlueprint, getBlueprintFile } = require('../src/actions/shelter');

function mockBot(overrides = {}) {
  const items = overrides.items || [];
  return {
    entity: { position: overrides.playerPos || new Vec3(0.5, 64, 0.5), yaw: 0 },
    entities: overrides.entities || {},
    inventory: { items: () => items },
    registry: {
      blocksByName: {
        oak_log: { id: 17 }, acacia_log: { id: 18 }, stone: { id: 1 }, dirt: { id: 3 },
        sand: { id: 12 }, grass_block: { id: 2 }, crafting_table: { id: 58 },
      },
      itemsByName: { cobblestone: { id: 4 }, stick: { id: 280 } },
    },
    blockAt: overrides.blockAt || ((pos) => {
      const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
      if (y <= 63) return { name: 'dirt', position: new Vec3(x, y, z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(x, y, z), boundingBox: 'empty' };
    }),
    findBlock: overrides.findBlock || (() => null),
    time: overrides.time || { timeOfDay: 1000, age: 1000 },
    health: 20, food: 20, foodSaturation: 5, oxygenLevel: 20,
    heldItem: null,
    game: { dimension: 'overworld' },
    version: '1.21.11',
    on: () => {}, removeListener: () => {},
    clearControlStates: () => {}, setControlState: () => {},
  };
}

// --- L3 blueprint cache -------------------------------------------------

test('v2.0 L3 — blueprint cache: save/load, external write picked up, clear honoured', () => {
  clearBlueprint();
  assert.equal(loadBlueprint(), null);
  const bp = {
    center: { x: 1, y: 64, z: 2 }, material: 'dirt', buildState: 'planning',
    requiredCoordinates: [{ x: 0, y: 64, z: 0 }], verifiedCoordinates: [],
  };
  assert.equal(saveBlueprint(bp).ok, true);
  assert.equal(loadBlueprint().center.x, 1);
  // Mutating the loaded copy must not mutate the cached copy.
  const loaded = loadBlueprint();
  loaded.center.x = 999;
  assert.equal(loadBlueprint().center.x, 1);
  // External write (different size) is picked up via stat check.
  const bp2 = { ...bp, center: { x: 7, y: 64, z: 2 }, verifiedCoordinates: ['0,64,0'] };
  fs.writeFileSync(getBlueprintFile(), JSON.stringify(bp2, null, 2));
  assert.equal(loadBlueprint().center.x, 7);
  clearBlueprint();
  assert.equal(loadBlueprint(), null);
});

// --- Desert explore: phase 2 + constant leg + dry-run -------------------

function exploreBot({ tod, attempts, items }) {
  return mockBot({
    time: { timeOfDay: tod, age: tod },
    items,
    findBlock: () => null,
  });
}

test('v2.0 desert — explore continues after reserve met until TOD 9000 (H3 idle daylight)', () => {
  const bot = exploreBot({ tod: 8000, attempts: 8, items: [{ name: 'dirt', count: 30 }] });
  bot._exploreForWoodAttempts = 8;
  const plan = GoalPlanner.planNextAction({ bot, goal: 'wooden_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'action_required');
  assert.equal(plan.reason, 'explore_for_wood');
  assert.equal(plan.details.legLength, 128, 'legs lengthen then cap at search radius (attempt-1 closed-square bug)');
  assert.equal(bot._exploreForWoodAttempts, 9);
});

test('v2.0 desert — no explore phase 2 without reserve, none after TOD 9000', () => {
  const noReserve = exploreBot({ tod: 8000, attempts: 8, items: [] });
  noReserve._exploreForWoodAttempts = 8;
  const p1 = GoalPlanner.planNextAction({ bot: noReserve, goal: 'wooden_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(p1.status, 'blocked');

  const late = exploreBot({ tod: 9500, attempts: 8, items: [{ name: 'dirt', count: 30 }] });
  late._exploreForWoodAttempts = 8;
  const p2 = GoalPlanner.planNextAction({ bot: late, goal: 'wooden_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(p2.status, 'blocked');
});

test('v2.0 L4 — dry-run planning does not consume explore budget', () => {
  const bot = exploreBot({ tod: 1000, attempts: 0, items: [] });
  bot._exploreForWoodAttempts = 3;
  bot._exploreWaterSkips = 1;
  const plan = GoalPlanner.planNextAction({
    bot, goal: 'wooden_pickaxe', failureTracker: new FailureTracker(), dryRun: true,
  });
  assert.equal(plan.reason, 'explore_for_wood');
  assert.equal(bot._exploreForWoodAttempts, 3);
  assert.equal(bot._exploreWaterSkips, 1);
});

// --- L4 counter reset ----------------------------------------------------

test('v2.0 L4 — run-scoped counters reset (start/resume/dawn helper)', () => {
  const bot = mockBot();
  bot._exploreForWoodAttempts = 8;
  bot._exploreWaterSkips = 2;
  bot._stoneRelocateAttempts = 3;
  bot._minedColumns = new Set(['1,2', '3,4']);
  const controller = new SurvivalController({
    bot,
    actionManager: { isBusy: false },
    primitives: {},
    telemetry: { emit: () => {} },
    failureTracker: new FailureTracker(),
    options: {},
  });
  controller._resetRunScopedBotCounters();
  assert.equal(bot._exploreForWoodAttempts, 0);
  assert.equal(bot._exploreWaterSkips, 0);
  assert.equal(bot._stoneRelocateAttempts, 0);
  assert.equal(bot._minedColumns.size, 0);
});

// --- M1 tick containment -------------------------------------------------

test('v2.0 M1 — tick exception is contained, telemetered, tick rescheduled', async () => {
  const events = [];
  const bot = mockBot();
  const controller = new SurvivalController({
    bot,
    actionManager: { isBusy: false, cancel: () => {}, waitForIdle: async () => {} },
    primitives: {},
    telemetry: { emit: (e) => events.push(e) },
    failureTracker: new FailureTracker(),
    options: {},
  });
  controller.active = true;
  controller.currentRunId = 'controller-run-test';
  controller._tickInner = async () => { throw new TypeError('boom'); };
  await controller._tick('controller-run-test');
  const err = events.find(e => e.event === 'controller_error');
  assert.ok(err, 'controller_error emitted');
  assert.equal(err.source, 'tick');
  assert.equal(controller.active, true, 'controller survives one tick error');
  if (controller.tickTimer) clearTimeout(controller.tickTimer);
  controller.active = false;
});

test('v2.0 M1 — five consecutive tick errors stop controller cleanly', async () => {
  const events = [];
  const bot = mockBot();
  const controller = new SurvivalController({
    bot,
    actionManager: { isBusy: false, cancel: () => {}, waitForIdle: async () => {} },
    primitives: {},
    telemetry: { emit: (e) => events.push(e) },
    failureTracker: new FailureTracker(),
    options: {},
  });
  controller.active = true;
  controller.currentRunId = 'controller-run-test';
  controller._tickInner = async () => { throw new Error('persistent'); };
  for (let i = 0; i < 5; i++) await controller._tick('controller-run-test');
  assert.equal(controller.active, false);
  assert.equal(controller.status, 'controller_error');
  if (controller.tickTimer) clearTimeout(controller.tickTimer);
});

// --- Steep terrain: standable-adjacent target selection ------------------

test('v2.0 steep — findSafeBlock rejects slope-face dirt with no standable neighbour', () => {
  // Dirt at (5,63,0) embedded in a cliff: every adjacent column is
  // solid from y=60..66 (no feet/head air), so nowhere to stand.
  const slopeDirt = { name: 'dirt', position: new Vec3(5, 63, 0), boundingBox: 'block' };
  const flatDirt = { name: 'dirt', position: new Vec3(2, 63, 0), boundingBox: 'block' };
  const bot = mockBot({
    blockAt: (pos) => {
      const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
      if (x >= 4 && y >= 60 && y <= 66) return { name: 'stone', position: new Vec3(x, y, z), boundingBox: 'block' };
      if (x === 5 && y === 63 && z === 0) return slopeDirt;
      if (y <= 63) return { name: 'dirt', position: new Vec3(x, y, z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(x, y, z), boundingBox: 'empty' };
    },
    findBlock: ({ matching, useExtraInfo }) => {
      for (const cand of [slopeDirt, flatDirt]) {
        const ids = Array.isArray(matching) ? matching : null;
        const matches = ids ? ids.includes(3) : matching(cand);
        if (matches && (!useExtraInfo || useExtraInfo(cand))) return cand;
      }
      return null;
    },
  });
  const chosen = findSafeBlock(bot, 'dirt', 24, new FailureTracker());
  assert.ok(chosen, 'a gatherable dirt is chosen');
  assert.equal(chosen.position.x, 2, 'slope-face dirt skipped for flat dirt');
});

// --- Gather drop-entity wait ---------------------------------------------

test('v2.0 desert/steep — gather waits for late drop entity and collects it', async () => {
  const items = [{ name: 'wooden_pickaxe', count: 1 }];
  let blockName = 'stone';
  const listeners = {};
  const bot = mockBot({
    items,
    playerPos: new Vec3(0.5, 64, 0.5),
    blockAt: (pos) => {
      const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
      if (x === 2 && y === 64 && z === 0) {
        return { name: blockName, position: new Vec3(x, y, z), boundingBox: blockName === 'air' ? 'empty' : 'block', canHarvest: () => true };
      }
      if (y <= 63) return { name: 'dirt', position: new Vec3(x, y, z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(x, y, z), boundingBox: 'empty' };
    },
  });
  bot.canDigBlock = () => true;
  bot.pathfinder = { setMovements: () => {}, goto: async () => {}, stop: () => {} };
  bot.stopDigging = () => {};
  bot.on = (ev, fn) => { listeners[ev] = fn; };
  bot.removeListener = (ev) => { delete listeners[ev]; };
  bot.dig = async () => {
    blockName = 'air';
    // Drop entity packet arrives 200 ms after dig resolves (the
    // v1.9 S3 race); inventory gain follows at 350 ms.
    setTimeout(() => {
      const ent = { id: 99, name: 'item', position: new Vec3(2.5, 63.5, 0.5), isValid: true };
      bot.entities[99] = ent;
      if (listeners.entitySpawn) listeners.entitySpawn(ent);
    }, 200);
    setTimeout(() => { items.push({ name: 'cobblestone', count: 1 }); }, 350);
  };
  const actionManager = {
    getState: () => ({ sessionId: 1 }),
    run: async (name, target, timeoutMs, fn) => {
      const result = await fn(new AbortController().signal, 'action-1');
      return { actionId: 'action-1', ...result };
    },
  };
  const gatherer = createGatherer(bot, actionManager);
  const started = Date.now();
  const result = await gatherer.gather({ x: 2, y: 64, z: 0 }, { maxDistance: 32, timeoutMs: 10000 });
  assert.equal(result.outcome, 'success', JSON.stringify(result));
  assert.ok(Date.now() - started >= 200, 'gather waited for the drop entity');
});
