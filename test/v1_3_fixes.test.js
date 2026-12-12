'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner } = require('../src/controller/planner');
const { SurvivalController } = require('../src/controller/survival_controller');
const { ActionManager } = require('../src/actions/manager');
const {
  createShelterBlueprint,
  saveBlueprint,
  clearBlueprint,
} = require('../src/actions/shelter');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createMockBot(overrides = {}) {
  const items = overrides.items || [];
  const bot = {
    entity: { position: overrides.playerPos || new Vec3(0, 64, 0) },
    entities: overrides.entities || {},
    inventory: { items: () => items },
    registry: {
      blocksByName: {
        oak_log: { id: 17, name: 'oak_log' },
        birch_log: { id: 18, name: 'birch_log' },
        stone: { id: 1, name: 'stone' },
        dirt: { id: 3, name: 'dirt' },
        sand: { id: 12, name: 'sand' },
        crafting_table: { id: 58, name: 'crafting_table' },
        cobblestone: { id: 4, name: 'cobblestone' },
      },
      itemsByName: {
        oak_log: { id: 17 },
        cobblestone: { id: 4 },
        stick: { id: 280 },
        stone_pickaxe: { id: 274 },
      },
    },
    blockAt: overrides.blockAt || ((pos) => {
      if (pos.y <= 63) return { name: 'stone', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' };
      return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
    }),
    findBlock: overrides.findBlock || (() => null),
    time: overrides.time || { timeOfDay: 1000, age: 1000 },
    health: overrides.health ?? 20,
    food: overrides.food ?? 20,
    foodSaturation: 5,
    heldItem: overrides.heldItem || null,
    on: () => {},
    removeListener: () => {},
    clearControlStates: () => {},
  };
  return bot;
}

// findBlock that honours useExtraInfo: exposed stone at (10,64,0), a
// crafting table at (60,64,0) (only visible when maxDistance >= 60),
// no logs anywhere.
function stoneAndFarTableFindBlock({ matching, maxDistance, useExtraInfo }) {
  const ids = Array.isArray(matching) ? matching : [matching];
  const pass = (b) => (typeof useExtraInfo === 'function' ? useExtraInfo(b) : true);
  if (ids.includes(58)) {
    if (maxDistance >= 60) {
      const b = { name: 'crafting_table', position: new Vec3(60, 64, 0) };
      return pass(b) ? b : null;
    }
    return null;
  }
  if (ids.includes(1)) {
    const b = { name: 'stone', position: new Vec3(10, 64, 0) };
    return pass(b) ? b : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fix 1 — Stone craft handoff
// ---------------------------------------------------------------------------

test('v1.3 — planner navigates back to the placed crafting table when the bot holds cobble + sticks but no table is near', () => {
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'oak_planks', count: 3 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: stoneAndFarTableFindBlock,
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'action_required');
  assert.equal(plan.action, 'navigate');
  assert.equal(plan.reason, 'navigate_to_crafting_table');
  assert.equal(plan.args[0], 60);
  assert.equal(plan.args[2], 0);
});

test('v1.3 — planner still crafts the stone pickaxe directly when a table is within 24 blocks', () => {
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'oak_planks', count: 3 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: ({ matching, useExtraInfo }) => {
      const ids = Array.isArray(matching) ? matching : [matching];
      if (ids.includes(58)) {
        const b = { name: 'crafting_table', position: new Vec3(2, 64, 0) };
        return typeof useExtraInfo === 'function' ? (useExtraInfo(b) ? b : null) : b;
      }
      return stoneAndFarTableFindBlock({ matching, maxDistance: 32, useExtraInfo });
    },
  });
  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(plan.status, 'action_required');
  assert.equal(plan.action, 'craft');
  assert.equal(plan.reason, 'craft_stone_pickaxe');
});

test('v1.3 — blocked stone goal is suspended on the stack (not abandoned) and resumes when the reserve completes', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'oak_planks', count: 3 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    // No table anywhere, no logs anywhere: the planner must return blocked.
    findBlock: () => null,
    time: { timeOfDay: 2000, age: 2000 },
  });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives: {},
    telemetry,
    failureTracker: new FailureTracker(),
  });
  controller.active = true;
  controller.currentRunId = 'suspend-test-run';
  controller.currentGoal = 'stone_pickaxe';

  await controller._tick('suspend-test-run');
  assert.equal(controller.currentGoal, 'maintain_building_reserve');
  assert.equal(controller.goalStack.length, 1);
  assert.equal(controller.goalStack[0].goal, 'stone_pickaxe');
  assert.equal(controller.goalStack[0].completionPredicate.type, 'has_expendable_blocks');

  // Reserve completes: the suspended stone goal must resume.
  bot.inventory.items = () => [
    { name: 'wooden_pickaxe', count: 1 },
    { name: 'cobblestone', count: 3 },
    { name: 'stick', count: 2 },
    { name: 'oak_planks', count: 3 },
    { name: 'dirt', count: 30 },
  ];
  await controller._tick('suspend-test-run');
  assert.equal(controller.currentGoal, 'stone_pickaxe');
  assert.equal(controller.goalStack.length, 0);
  await controller.stop('test-done');
});

// ---------------------------------------------------------------------------
// Fix 2 — Daylight-death escape: the tick loop must keep running during a
// long in-flight action so damage preemption fires live.
// ---------------------------------------------------------------------------

test('v1.3 — damage during a long in-flight gather preempts it live (S2 daylight death)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'wooden_pickaxe', count: 1 }],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: stoneAndFarTableFindBlock,
    time: { timeOfDay: 2000, age: 2000 },
  });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  // A gather that takes 5 seconds unless aborted — the S2 action-21 shape.
  const gatherer = {
    gather: (...args) => manager.run('gather', { block: 'stone' }, 60000, async (signal) => {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 5000);
        signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
      if (signal.aborted) throw new Error('aborted');
      return { outcome: 'success' };
    }),
  };
  const primitives = {
    gatherer,
    navigator: { goto: async () => ({ actionId: 'nav-1', outcome: 'success' }) },
    crafter: { craft: async () => ({ actionId: 'craft-1', outcome: 'success' }) },
    equipper: { equip: async () => ({ actionId: 'equip-1', outcome: 'success' }) },
    eater: { eat: async () => ({ actionId: 'eat-1', outcome: 'success' }) },
    placer: { place: async () => ({ actionId: 'place-1', outcome: 'success' }) },
    attacker: { attack: async () => ({ actionId: 'attack-1', outcome: 'success' }) },
  };
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives,
    telemetry,
    failureTracker: new FailureTracker(),
  });

  await controller.start('stone_pickaxe');

  // Wait until the long gather is in flight.
  const busyDeadline = Date.now() + 2000;
  while (!manager.isBusy && Date.now() < busyDeadline) await sleep(25);
  assert.ok(manager.isBusy, 'the long gather must be in flight before damage is injected');

  // Drowning damage: health drops with no attacker.
  bot.health = 18;

  // The preemption must fire while the gather is still running.
  const preemptDeadline = Date.now() + 1500;
  let preemption = null;
  while (Date.now() < preemptDeadline) {
    preemption = events.find((e) => e.event === 'controller_preemption' && e.reason === 'damage_received');
    if (preemption) break;
    await sleep(25);
  }
  assert.ok(preemption, 'damage during a long in-flight action must preempt it');
  assert.equal(manager.isBusy, false, 'the in-flight gather must have been cancelled');
  await controller.stop('test-done');
});

// ---------------------------------------------------------------------------
// Fix 3 — Desert sand-shelter stall
// ---------------------------------------------------------------------------

test('v1.3 — sand blueprints omit the doorway-roof block and the roof center (a gravity block can never be placed over the open doorway or the interior air)', () => {
  const center = { x: 10, y: 64, z: 20 };
  const exitDirection = { x: 0, y: 0, z: 1 };
  const dirtBp = createShelterBlueprint(center, exitDirection, 'dirt');
  assert.equal(dirtBp.requiredCoordinates.length, 25);
  const lintel = dirtBp.requiredCoordinates.find((c) => c.x === 10 && c.y === 66 && c.z === 21);
  assert.ok(lintel, 'dirt blueprint keeps the doorway-roof block');
  const roofCenter = dirtBp.requiredCoordinates.find((c) => c.x === 10 && c.y === 66 && c.z === 20);
  assert.ok(roofCenter, 'dirt blueprint keeps the roof center block');

  // 25 - doorway-roof lintel - roof center (both sit over air).
  const sandBp = createShelterBlueprint(center, exitDirection, 'sand');
  assert.equal(sandBp.requiredCoordinates.length, 23);
  const sandLintel = sandBp.requiredCoordinates.find((c) => c.x === 10 && c.y === 66 && c.z === 21);
  assert.equal(sandLintel, undefined, 'sand blueprint must not require the doorway-roof block');
  const sandRoofCenter = sandBp.requiredCoordinates.find((c) => c.x === 10 && c.y === 66 && c.z === 20);
  assert.equal(sandRoofCenter, undefined, 'sand blueprint must not require the roof center block (S3 v1.3 validation stalled on it after the lintel fix)');

  const gravelBp = createShelterBlueprint(center, exitDirection, 'gravel');
  assert.equal(gravelBp.requiredCoordinates.length, 23);
});

test('v1.3 — build_shelter bails out fast when the next block is blacklisted instead of re-issuing the same place intent forever', () => {
  const center = { x: 10, y: 64, z: 20 };
  const bp = createShelterBlueprint(center, { x: 0, y: 0, z: 1 }, 'dirt');
  saveBlueprint(bp);
  try {
    const firstCoord = bp.requiredCoordinates[0];
    const bot = createMockBot({
      playerPos: new Vec3(10.5, 64, 20.5),
      items: [{ name: 'dirt', count: 30 }],
      time: { timeOfDay: 10500, age: 10500 },
    });
    const failureTracker = new FailureTracker();
    const key = FailureTracker.makeKey('place', firstCoord);
    failureTracker.recordFailure(key, 'gravity_block_unsupported_below');
    failureTracker.recordFailure(key, 'gravity_block_unsupported_below');
    failureTracker.recordFailure(key, 'gravity_block_unsupported_below');
    assert.ok(failureTracker.isBlacklisted(key), 'setup: the coordinate must be blacklisted');

    const plan = GoalPlanner.planNextAction({ bot, goal: 'build_shelter', failureTracker });
    assert.equal(plan.status, 'failed');
    assert.equal(plan.reason, 'shelter_block_unplaceable');
  } finally {
    clearBlueprint();
  }
});

test('v1.3 — build_shelter still places the first block normally when nothing is blacklisted', () => {
  const center = { x: 10, y: 64, z: 20 };
  const bp = createShelterBlueprint(center, { x: 0, y: 0, z: 1 }, 'dirt');
  saveBlueprint(bp);
  try {
    const bot = createMockBot({
      playerPos: new Vec3(10.5, 64, 20.5),
      items: [{ name: 'dirt', count: 30 }],
      time: { timeOfDay: 10500, age: 10500 },
    });
    const plan = GoalPlanner.planNextAction({ bot, goal: 'build_shelter', failureTracker: new FailureTracker() });
    assert.equal(plan.status, 'action_required');
    assert.equal(plan.action, 'place');
    assert.equal(plan.reason, 'place_shelter_block');
  } finally {
    clearBlueprint();
  }
});

// ---------------------------------------------------------------------------
// Fix 3 (continued) — shelter material must cover the whole shelter
// S3 v1.3 validation: bot held dirt:3 + sand:27, the old selector picked
// dirt (any dirt > 0), the bot placed its 3 dirt and stalled on the 4th
// block with item_not_in_inventory although 27 sand sat in inventory.
// ---------------------------------------------------------------------------

test('v1.3 — selectShelterMaterial picks the material that can cover the shelter (S3: dirt:3 + sand:27 builds from sand)', () => {
  const { selectShelterMaterial } = require('../src/controller/planner');
  // The exact S3 v1.3 validation inventory: 3 dirt cannot build a
  // 25-block shelter, 27 sand can (sand blueprint needs 23).
  assert.equal(selectShelterMaterial([{ name: 'dirt', count: 3 }, { name: 'sand', count: 27 }]), 'sand');
  // Priority still holds when the preferred material suffices.
  assert.equal(selectShelterMaterial([{ name: 'dirt', count: 25 }, { name: 'sand', count: 27 }]), 'dirt');
  assert.equal(selectShelterMaterial([{ name: 'dirt', count: 24 }, { name: 'sand', count: 27 }]), 'sand');
  // Cobblestone keeps 3 aside for the stone pickaxe: 28 total = 25 usable.
  assert.equal(selectShelterMaterial([{ name: 'cobblestone', count: 28 }, { name: 'sand', count: 5 }]), 'cobblestone');
  assert.equal(selectShelterMaterial([{ name: 'cobblestone', count: 27 }, { name: 'sand', count: 30 }]), 'sand');
  // Nothing covers it alone: largest holding wins, gather tops it up.
  assert.equal(selectShelterMaterial([{ name: 'dirt', count: 24 }]), 'dirt');
  assert.equal(selectShelterMaterial([{ name: 'dirt', count: 2 }, { name: 'sand', count: 10 }]), 'sand');
});

// ---------------------------------------------------------------------------
// Fix 3 (continued) — dawn exit: step off the lower exit block before
// digging it. S3 v1.3 validation: after clearing the upper exit block
// the bot ended up standing on the lower one, and gather.js refuses any
// target directly underfoot — 778 identical clear_lower_exit_doorway
// intents, dawn exit never verified, run expired inside its own shelter.
// ---------------------------------------------------------------------------

test('v1.3 — leave_shelter steps off the lower exit block instead of re-issuing an impossible clear (S3 dawn exit)', () => {
  const center = { x: 10, y: 64, z: 20 };
  const bp = createShelterBlueprint(center, { x: 0, y: 0, z: 1 }, 'sand');
  bp.buildState = 'waiting';
  saveBlueprint(bp);
  // Upper exit block already cleared (air); lower exit block still sand.
  // Exterior footing outside the exit must be solid for the safety check.
  const blockAt = (pos) => {
    if (pos.x === 10 && pos.y === 64 && pos.z === 21) {
      return { name: 'sand', position: new Vec3(10, 64, 21), boundingBox: 'block' };
    }
    if (pos.x === 10 && pos.y === 63 && pos.z === 22) {
      return { name: 'sand', position: new Vec3(10, 63, 22), boundingBox: 'block' };
    }
    return { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' };
  };
  try {
    // Bot standing ON the lower exit block (feet y=65 above it).
    const standingBot = createMockBot({
      playerPos: new Vec3(10.5, 65, 21.5),
      time: { timeOfDay: 23200, age: 23200 },
      blockAt,
    });
    const stepOff = GoalPlanner.planNextAction({ bot: standingBot, goal: 'leave_shelter', failureTracker: new FailureTracker() });
    assert.equal(stepOff.status, 'action_required');
    assert.equal(stepOff.action, 'navigate');
    assert.equal(stepOff.reason, 'step_off_exit_block');
    assert.deepEqual([stepOff.args[0], stepOff.args[1], stepOff.args[2]], [10.5, 64, 20.5]);

    // Bot back at the shelter center: the clear can proceed normally.
    const clearBot = createMockBot({
      playerPos: new Vec3(10.5, 64, 20.5),
      time: { timeOfDay: 23200, age: 23200 },
      blockAt,
    });
    const clear = GoalPlanner.planNextAction({ bot: clearBot, goal: 'leave_shelter', failureTracker: new FailureTracker() });
    assert.equal(clear.status, 'action_required');
    assert.equal(clear.action, 'gather');
    assert.equal(clear.reason, 'clear_lower_exit_doorway');
  } finally {
    clearBlueprint();
  }
});
