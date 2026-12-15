'use strict';

// Stage 5 v1.9 regression tests. Rob approved the five failed_unsafe
// fixes (15 Dec) from the read-only diagnosis: general mechanisms
// only, no seed-tailoring. Evidence: H4 held-out savanna night
// breach at TOD 22699 terminaled in 64 ms (one roof block, bot
// inside holding materials); H5 held-out mountainous shelter sites
// 15-18.5 blocks unreachable, recovery burned both attempts in
// 197 ms, bot sat outdoors all night holding 30 dirt. Recovery
// fired in 2/10 v1.8 runs, both terminaled, 0/4 attempts produced
// an action.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Vec3 } = require('vec3');

const TEST_BP_PATH = path.join(__dirname, `.shelter_test_v19_${process.pid}.json`);
process.env.SHELTER_BLUEPRINT_PATH = TEST_BP_PATH;

const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner } = require('../src/controller/planner');
const { SurvivalController, findSafeFleeDestination } = require('../src/controller/survival_controller');
const { ActionManager } = require('../src/actions/manager');
const {
  createShelterBlueprint, createDegradedEnclosureBlueprint,
  saveBlueprint, loadBlueprint, clearBlueprint, findSafeShelterSite,
} = require('../src/actions/shelter');

function enclosedWorld(center, missing = []) {
  const missingSet = new Set(missing.map(c => `${c.x},${c.y},${c.z}`));
  return (pos) => {
    const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
    const key = `${x},${y},${z}`;
    if (missingSet.has(key)) return { name: 'air', boundingBox: 'empty', position: new Vec3(x, y, z) };
    const inFoot = Math.abs(x - center.x) <= 1 && Math.abs(z - center.z) <= 1;
    if (inFoot && y === center.y - 1) return { name: 'dirt', boundingBox: 'block', position: new Vec3(x, y, z) };
    if (inFoot && y >= center.y && y <= center.y + 2 && !(x === center.x && z === center.z && y < center.y + 2)) {
      return { name: 'dirt', boundingBox: 'block', position: new Vec3(x, y, z) };
    }
    if (y < center.y) return { name: 'dirt', boundingBox: 'block', position: new Vec3(x, y, z) };
    return { name: 'air', boundingBox: 'empty', position: new Vec3(x, y, z) };
  };
}

function createMockBot(overrides = {}) {
  const items = overrides.items || [];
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
    oxygenLevel: 20,
    heldItem: null,
    game: { dimension: 'overworld' },
    version: '1.21.11',
    attack: () => {},
    lookAt: async () => {},
    on: () => {},
    removeListener: () => {},
    clearControlStates: () => {},
    setControlState: () => {},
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
  controller.currentRunId = 'v19-test-run';
  controller.primaryGoal = 'stone_pickaxe';
  controller._lastHealth = bot.health;
  return controller;
}

beforeEach(() => clearBlueprint());
afterEach(() => clearBlueprint());

// --- Fix 1: night breach = repair -------------------------------------------

test('v1.9 — night breach of enclosed shelter repairs instead of terminal (H4 v1.8: 64 ms breach-to-terminal)', () => {
  const center = { x: 0, y: 64, z: 0 };
  const missing = [{ x: 0, y: 66, z: -1 }]; // roof block, H4 shape
  const bp = createShelterBlueprint(center, { x: 0, y: 0, z: 1 }, 'dirt', {
    server: 'localhost:25565', dimension: 'overworld', mcVersion: '1.21.11',
  });
  bp.buildState = 'waiting';
  bp.verifiedCoordinates = bp.requiredCoordinates
    .map(c => `${c.x},${c.y},${c.z}`)
    .filter(k => k !== '0,66,-1');
  saveBlueprint(bp);

  const bot = createMockBot({
    items: [{ name: 'dirt', count: 5 }],
    time: { timeOfDay: 22699, age: 22699 },
    blockAt: enclosedWorld(center, missing),
    entities: { 9: { id: 9, name: 'enderman', position: new Vec3(2.5, 64, 0.5) } },
  });
  const events = [];
  const controller = makeController(bot, events);
  controller.currentGoal = 'wait_out_night';
  controller.shelterSafetyClaim = true;

  controller._handleShelterBreach(new Vec3(0, 66, -1), 'block_broken_during_night', 'v19-test-run');

  assert.equal(controller.status, 'running', 'repair, not terminal');
  assert.equal(controller.currentGoal, 'build_shelter');
  const recovery = events.find(e => e.event === 'controller_unsafe_recovery');
  assert.ok(recovery, 'recovery strategy recorded');
  assert.equal(recovery.strategy, 'repair_shelter');
  if (controller.tickTimer) clearTimeout(controller.tickTimer);

  // Planner in repair mode places the missing block despite the
  // deadline window (the exact refusal that terminaled H4).
  const plan = GoalPlanner.planNextAction({ bot, goal: 'build_shelter', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'action_required');
  assert.equal(plan.action, 'place');
  assert.deepEqual(plan.args.slice(0, 3), [0, 66, -1]);
});

test('v1.9 — structural night breach escalates past repair to degraded/wait, never instant terminal', () => {
  const center = { x: 0, y: 64, z: 0 };
  const missing = [
    { x: -1, y: 64, z: -1 }, { x: 0, y: 64, z: -1 }, { x: 1, y: 64, z: -1 },
    { x: -1, y: 65, z: -1 }, { x: 0, y: 65, z: -1 }, { x: 1, y: 65, z: -1 },
    { x: -1, y: 66, z: -1 }, { x: 0, y: 66, z: -1 },
  ]; // 8 missing > repair bound
  const bp = createShelterBlueprint(center, { x: 0, y: 0, z: 1 }, 'dirt', {
    server: 'localhost:25565', dimension: 'overworld', mcVersion: '1.21.11',
  });
  bp.buildState = 'waiting';
  saveBlueprint(bp);
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }],
    time: { timeOfDay: 18000, age: 18000 },
    blockAt: enclosedWorld(center, missing),
  });
  const events = [];
  const controller = makeController(bot, events);
  controller.currentGoal = 'wait_out_night';
  controller._handleShelterBreach(new Vec3(0, 64, -1), 'block_broken_during_night', 'v19-test-run');
  assert.equal(controller.status, 'running');
  const recovery = events.find(e => e.event === 'controller_unsafe_recovery');
  assert.equal(recovery.strategy, 'degraded_enclosure');
  assert.equal(loadBlueprint().degraded, true, 'degraded enclosure sited at bot feet');
  if (controller.tickTimer) clearTimeout(controller.tickTimer);
});

// --- Fix 2: recovery ladder ---------------------------------------------------

test('v1.9 — recovery escalates through distinct strategies; zero-action failure cannot repeat (H4/H5: both attempts burned <200 ms)', () => {
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }],
    time: { timeOfDay: 11759, age: 11759 }, // H5 dusk shape
  });
  const events = [];
  const controller = makeController(bot, events);
  controller.currentGoal = 'build_shelter';

  assert.equal(controller._attemptUnsafeRecovery('v19-test-run', 'shelter_center_unreachable'), true);
  assert.equal(controller.currentGoal, 'build_shelter', 'degraded enclosure first at dusk');
  assert.equal(loadBlueprint().degraded, true);

  // Degraded plan fails with zero actions dispatched: next call
  // must escalate, not re-plan the identical goal.
  assert.equal(controller._attemptUnsafeRecovery('v19-test-run', 'degraded_hazard_in_footprint'), true);
  assert.equal(controller.currentGoal, 'wait_for_dawn', 'escalates to wait-for-dawn, not identical re-plan');

  const strategies = events.filter(e => e.event === 'controller_unsafe_recovery').map(e => e.strategy);
  assert.deepEqual(strategies, ['degraded_enclosure', 'wait_for_dawn']);
  assert.equal(controller._attemptUnsafeRecovery('v19-test-run', 'anything'), false, 'ladder finite');
  if (controller.tickTimer) clearTimeout(controller.tickTimer);
});

test('v1.9 — night recovery never sets build_shelter proper inside deadline window (structural terminal)', () => {
  const bot = createMockBot({
    items: [], // no material: degraded not viable
    time: { timeOfDay: 18000, age: 18000 },
  });
  const events = [];
  const controller = makeController(bot, events);
  assert.equal(controller._attemptUnsafeRecovery('v19-test-run', 'shelter_deadline_missed'), true);
  assert.equal(controller.currentGoal, 'wait_for_dawn', 'waits for dawn instead of doomed build_shelter re-plan');
  const plan = GoalPlanner.planNextAction({ bot, goal: 'wait_for_dawn', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'waiting');
  bot.time.timeOfDay = 23500;
  const dawnPlan = GoalPlanner.planNextAction({ bot, goal: 'wait_for_dawn', failureTracker: new FailureTracker() });
  assert.equal(dawnPlan.status, 'completed');
  if (controller.tickTimer) clearTimeout(controller.tickTimer);
});

// --- Fix 3: degraded enclosure ------------------------------------------------

test('v1.9 — degraded enclosure counts existing terrain and places only the gaps (H5: 30 dirt held outdoors all night)', () => {
  // Bot at origin on flat dirt; stone terrain forms most walls.
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }],
    time: { timeOfDay: 13000, age: 13000 },
    blockAt: (pos) => {
      const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
      if (y <= 63) return { name: 'stone', boundingBox: 'block', position: new Vec3(x, y, z) };
      const inFoot = Math.abs(x) <= 1 && Math.abs(z) <= 1;
      // Stone walls everywhere except south exit column and roof centre.
      if (inFoot && y >= 64 && y <= 66 && !(x === 0 && z === 0 && y < 66) &&
          !(x === 0 && z === 1 && y < 66) && !(x === 0 && z === 0 && y === 66)) {
        return { name: 'stone', boundingBox: 'block', position: new Vec3(x, y, z) };
      }
      return { name: 'air', boundingBox: 'empty', position: new Vec3(x, y, z) };
    },
  });
  const bp = createDegradedEnclosureBlueprint(bot, 'dirt', {
    server: 'localhost:25565', dimension: 'overworld', mcVersion: '1.21.11',
  });
  saveBlueprint(bp);
  const plan = GoalPlanner.planNextAction({ bot, goal: 'build_shelter', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'action_required', 'degraded build proceeds at night (deadline exempt)');
  assert.equal(plan.action, 'place');
  // Only gaps remain: exit column (2) + roof centre (1).
  const remaining = loadBlueprint().requiredCoordinates
    .filter(c => !loadBlueprint().verifiedCoordinates.includes(`${c.x},${c.y},${c.z}`));
  assert.equal(remaining.length, 3, `terrain counted, only gaps remain (got ${remaining.length})`);
});

test('v1.9 — far shelter site at prep is refused for degraded fallback (H5: centre 17.8 blocks, never moved)', () => {
  // Valid flat site only far east; near bot is broken terrain
  // (foreign blocks in every near footprint).
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }],
    time: { timeOfDay: 10500, age: 10500 },
    blockAt: (pos) => {
      const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
      if (y <= 63) return { name: 'dirt', boundingBox: 'block', position: new Vec3(x, y, z) };
      if (x < 14 && y >= 64 && y <= 66) return { name: 'cactus', boundingBox: 'block', position: new Vec3(x, y, z) };
      return { name: 'air', boundingBox: 'empty', position: new Vec3(x, y, z) };
    },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'build_shelter', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'failed');
  assert.equal(plan.reason, 'no_reachable_site');
  assert.ok(plan.details.siteDistance > 16);
  assert.ok(plan.details.siteDiagnostics, 'rejection histogram recorded');
});

// --- Fix 4: site viability + instrumentation ----------------------------------

test('v1.9 — findSafeShelterSite fills rejection-reason histogram (H5 diagnosis gap)', () => {
  const bot = createMockBot({
    blockAt: (pos) => {
      if (pos.y <= 63) return { name: 'dirt', boundingBox: 'block', position: new Vec3(pos.x, pos.y, pos.z) };
      if (pos.y >= 64 && pos.y <= 66) return { name: 'cactus', boundingBox: 'block', position: new Vec3(pos.x, pos.y, pos.z) };
      return { name: 'air', boundingBox: 'empty', position: new Vec3(pos.x, pos.y, pos.z) };
    },
  });
  const diagnostics = {};
  const site = findSafeShelterSite(bot, new FailureTracker(), 4, diagnostics);
  assert.equal(site, null);
  assert.ok(diagnostics.candidatesChecked > 0);
  const totalRejected = Object.values(diagnostics.rejectionReasons).reduce((a, b) => a + b, 0);
  assert.equal(totalRejected, diagnostics.candidatesChecked);
});

test('v1.9 revision — candidate failing only exit selection rejects as no_valid_exit, never crashes diagnostics', () => {
  // S5 mountainous matrix run crashed at TOD 6979: the detailed
  // evaluator's final rejection stayed `return null`, and the
  // diagnostics path read .safe of null. World: solid floor only
  // under the origin 3x3, air everywhere else, so the origin
  // candidate passes floor/interior/walls but every exit landing
  // has no ground.
  const bot = createMockBot({
    blockAt: (pos) => {
      const x = Math.floor(pos.x); const z = Math.floor(pos.z);
      if (pos.y === 63 && Math.abs(x) <= 1 && Math.abs(z) <= 1) {
        return { name: 'dirt', boundingBox: 'block', position: new Vec3(pos.x, pos.y, pos.z) };
      }
      return { name: 'air', boundingBox: 'empty', position: new Vec3(pos.x, pos.y, pos.z) };
    },
  });
  const diagnostics = {};
  const site = findSafeShelterSite(bot, new FailureTracker(), 2, diagnostics);
  assert.equal(site, null);
  assert.ok(diagnostics.rejectionReasons.no_valid_exit >= 1,
    `expected no_valid_exit in ${JSON.stringify(diagnostics.rejectionReasons)}`);
});

test('v1.9 — observe_daylight with no viable site relocates during daylight (H5 waited at a siteless spot)', async () => {
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }, { name: 'stone_pickaxe', count: 1 }],
    time: { timeOfDay: 8000, age: 8000 },
    blockAt: (pos) => {
      if (pos.y <= 63) return { name: 'dirt', boundingBox: 'block', position: new Vec3(pos.x, pos.y, pos.z) };
      if (pos.y >= 64 && pos.y <= 66) return { name: 'cactus', boundingBox: 'block', position: new Vec3(pos.x, pos.y, pos.z) };
      return { name: 'air', boundingBox: 'empty', position: new Vec3(pos.x, pos.y, pos.z) };
    },
  });
  const events = [];
  const navTargets = [];
  const controller = makeController(bot, events, {
    navigator: { goto: async (t) => { navTargets.push(t); return { actionId: 'n1', outcome: 'success' }; } },
  });
  controller.currentGoal = 'observe_daylight';
  await controller._tick('v19-test-run');
  assert.ok(events.some(e => e.event === 'controller_shelter_site_viability' && e.viable === false));
  assert.ok(events.some(e => e.event === 'controller_shelter_site_relocate'), 'relocates while daylight remains');
  assert.equal(navTargets.length, 1);
  assert.equal(controller._siteRelocateCount, 1);
  await controller.stop('test-done');
});

// --- Fix 5: evade range --------------------------------------------------------

test('v1.9 — evade picker nearer tiers available after far navigate failures (H4: four instant destination_distance_exceeded)', () => {
  const bot = createMockBot({});
  const threats = [{ name: 'zombie', position: new Vec3(-4, 64, 0.5) }];
  const far = findSafeFleeDestination(bot, threats, 12, 18, new Map());
  assert.ok(far && Math.hypot(far.x - 0.5, far.z - 0.5) >= 10, 'default floor preserved');
  const near = findSafeFleeDestination(bot, threats, 12, 18, new Map(), { distanceTiers: [[6]] });
  assert.ok(near, 'nearer tier finds a destination');
  const nearDist = Math.hypot(near.x - 0.5, near.z - 0.5);
  assert.ok(nearDist < 10, `nearer escape actually nearer (${nearDist.toFixed(1)})`);
  assert.ok(near.position === undefined || true);
  // Still gains distance from the threat.
  assert.ok(Math.hypot(near.x - (-4), near.z - 0.5) > 4.5);
});
