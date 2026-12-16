'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Vec3 } = require('vec3');

const {
  GoalPlanner,
  getExpendableBuildingBlocks,
  selectShelterMaterial,
  SHELTER_PREP_TIME,
  SHELTER_DEADLINE,
  DAWN_TIME,
} = require('../src/controller/planner');
const {
  checkExitSafety,
  createShelterBlueprint,
  saveBlueprint,
} = require('../src/actions/shelter');
const { findSafeBlock, canDigUnderGravityOverhead } = require('../src/actions/gather');
const { SurvivalController } = require('../src/controller/survival_controller');
const { FailureTracker } = require('../src/controller/failure_tracker');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fix 5 — sand as a last resort
// ---------------------------------------------------------------------------

test('v1.2 — getExpendableBuildingBlocks counts sand as fallback expendable', () => {
  const items = [
    { name: 'dirt', count: 10 },
    { name: 'cobblestone', count: 5 }, // 5 - 3 = 2 expendable
    { name: 'oak_planks', count: 20 }, // planks not expendable
    { name: 'sand', count: 15 }, // Stage 5 v1.2: fallback expendable
  ];
  assert.equal(getExpendableBuildingBlocks(items), 27);
});

test('v1.2 — selectShelterMaterial prefers dirt, then cobblestone, sand only as last resort (v1.3: only when it can cover the shelter)', () => {
  // v1.3 refinement: a material is preferred only when the bot holds
  // enough of it to build the shelter (25 blocks). S3 v1.3 validation
  // held dirt:3 + sand:27 and picked dirt — then stalled on the 4th
  // block with item_not_in_inventory. Small holdings fall through to
  // the material that can cover it, or the largest holding.
  assert.equal(selectShelterMaterial([{ name: 'dirt', count: 30 }, { name: 'sand', count: 30 }]), 'dirt');
  assert.equal(selectShelterMaterial([{ name: 'dirt', count: 5 }, { name: 'sand', count: 30 }]), 'sand');
  assert.equal(selectShelterMaterial([{ name: 'grass_block', count: 2 }]), 'dirt');
  assert.equal(selectShelterMaterial([{ name: 'cobblestone', count: 30 }, { name: 'sand', count: 30 }]), 'cobblestone');
  assert.equal(selectShelterMaterial([{ name: 'cobblestone', count: 10 }, { name: 'sand', count: 30 }]), 'sand');
  // Exactly 3 cobblestone is reserved for the stone pickaxe: not enough to build with.
  assert.equal(selectShelterMaterial([{ name: 'cobblestone', count: 3 }, { name: 'sand', count: 30 }]), 'sand');
  assert.equal(selectShelterMaterial([{ name: 'sand', count: 30 }]), 'sand');
  assert.equal(selectShelterMaterial([]), 'dirt');
  assert.equal(selectShelterMaterial(null), 'dirt');
});

// ---------------------------------------------------------------------------
// Fix 4 — dirt under sand is gatherable
// ---------------------------------------------------------------------------

test('v1.2 — canDigUnderGravityOverhead allows dirt/grass/sand under sand, not stone', () => {
  assert.equal(canDigUnderGravityOverhead('dirt'), true);
  assert.equal(canDigUnderGravityOverhead('grass_block'), true);
  assert.equal(canDigUnderGravityOverhead('sand'), true);
  assert.equal(canDigUnderGravityOverhead('gravel'), true);
  assert.equal(canDigUnderGravityOverhead('stone'), false);
  assert.equal(canDigUnderGravityOverhead('cobblestone'), false);
  assert.equal(canDigUnderGravityOverhead('oak_log'), false);
});

test('v1.2 — findSafeBlock returns dirt under a sand layer', () => {
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    blockAt: (pos) => {
      if (pos.x === 0 && pos.y === 65 && pos.z === 2) return { name: 'sand', boundingBox: 'block' };
      if (pos.y === 63) return { name: 'dirt', boundingBox: 'block' };
      return { name: 'air', boundingBox: 'empty' };
    },
    findBlock: ({ matching }) => {
      const underSand = { name: 'dirt', position: new Vec3(0, 64, 2) };
      if (typeof matching === 'function' && matching(underSand)) return underSand;
      return null;
    },
  };

  const chosen = findSafeBlock(bot, 'dirt', 10);
  assert.notEqual(chosen, null);
  assert.deepEqual(chosen.position, { x: 0, y: 64, z: 2 });
});

test('v1.2 — maintain_building_reserve gathers sand when no dirt is reachable', () => {
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    blockAt: (pos) => {
      // The only dirt is buried under solid stone (not gatherable);
      // surface sand is available at (3, 64, 0).
      if (pos.x === 5 && pos.y === 65 && pos.z === 0) return { name: 'stone', boundingBox: 'block' };
      if (pos.y === 63) return { name: 'dirt', boundingBox: 'block' };
      return { name: 'air', boundingBox: 'empty' };
    },
    findBlock: ({ matching, useExtraInfo }) => {
      const candidates = [
        { name: 'dirt', position: new Vec3(5, 64, 0) },
        { name: 'sand', position: new Vec3(3, 64, 0) },
      ];
      for (const c of candidates) {
        if (typeof matching === 'function' && matching(c)) {
          if (!useExtraInfo || useExtraInfo(c)) return c;
        }
      }
      return null;
    },
    inventory: { items: () => [] },
    time: { timeOfDay: 5000 },
    food: 20,
    health: 20,
    entities: {},
  };

  const plan = GoalPlanner.planNextAction({
    bot,
    goal: 'maintain_building_reserve',
    failureTracker: new FailureTracker(),
  });
  assert.equal(plan.status, 'action_required');
  assert.equal(plan.reason, 'gather_sand_reserve');
  assert.deepEqual(plan.args[0], { x: 3, y: 64, z: 0 });
});

// ---------------------------------------------------------------------------
// Fix 1 — stale _dawnWaitStartTime, dropped items, safety reason
// ---------------------------------------------------------------------------

test('v1.2 — checkExitSafety ignores dropped item entities at the exit', () => {
  const center = new Vec3(10, 64, 10);
  const bp = createShelterBlueprint(center, { x: 0, y: 0, z: 1 }, 'dirt');
  const blockAt = (pos) => (pos.y < 64
    ? { name: 'dirt', boundingBox: 'block' }
    : { name: 'air', boundingBox: 'empty' });

  // A dropped item sitting in the doorway must not block the exit.
  const botWithItem = {
    blockAt,
    entity: { position: new Vec3(10.5, 64, 10.5) },
    entities: {
      1: { id: 1, name: 'item', type: 'item', position: new Vec3(10, 64, 12) },
    },
    time: { timeOfDay: 23100 },
  };
  const resItem = checkExitSafety(botWithItem, bp);
  assert.equal(resItem.safe, true);
  assert.equal(resItem.reason, 'exit_safe');

  // A passive mob in the same spot still blocks the exit — the
  // exemption is item-specific.
  const botWithCow = {
    blockAt,
    entity: { position: new Vec3(10.5, 64, 10.5) },
    entities: {
      1: { id: 1, name: 'cow', type: 'cow', position: new Vec3(10, 64, 12) },
    },
    time: { timeOfDay: 23100 },
  };
  const resCow = checkExitSafety(botWithCow, bp);
  assert.equal(resCow.safe, false);
  assert.equal(resCow.reason, 'entity_obstruction_at_exit');
});

test('v1.2 — _dawnWaitStartTime resets on wait_out_night → leave_shelter', async () => {
  const tmpBp = path.join(process.cwd(), `.test_bp_v12_a_${Date.now()}.json`);
  // Stage 5 v2.0 (M4): capture the setup-provided blueprint
  // path (test/setup.js) so it can be restored below. Deleting
  // the variable instead would send later tests in this file
  // back to the real ./.shelter_blueprint.json.
  const prevBpPath = process.env.SHELTER_BLUEPRINT_PATH;
  process.env.SHELTER_BLUEPRINT_PATH = tmpBp;
  try {
    const events = [];
    const telemetry = { emit: (e) => events.push(e) };
    const bot = {
      time: { timeOfDay: 20000, age: 30000 },
      food: 20,
      health: 20,
      inventory: { items: () => [{ name: 'dirt', count: 30 }] },
      entity: { position: new Vec3(0, 64, 0) },
      findBlock: () => null,
      entities: {},
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    };
    const controller = new SurvivalController({
      bot,
      actionManager: { isBusy: false },
      telemetry,
      failureTracker: new FailureTracker(),
      options: { targetReserve: 30 },
    });

    await controller.start('wait_out_night');
    await sleep(60);
    if (controller.tickTimer) clearTimeout(controller.tickTimer);

    // Simulate the stale-timer bug: the timer is long expired.
    controller._dawnWaitStartTime = Date.now() - 60000;
    bot.time.timeOfDay = 23100; // dawn arrives
    await controller._tick(controller.currentRunId);
    if (controller.tickTimer) clearTimeout(controller.tickTimer);

    assert.equal(controller.currentGoal, 'leave_shelter');
    assert.strictEqual(controller._dawnWaitStartTime, null);
    controller.active = false;
  } finally {
    // Stage 5 v2.0 (M4): restore, do not delete (see above).
    if (prevBpPath === undefined) delete process.env.SHELTER_BLUEPRINT_PATH;
    else process.env.SHELTER_BLUEPRINT_PATH = prevBpPath;
    try { if (fs.existsSync(tmpBp)) fs.unlinkSync(tmpBp); } catch {}
  }
});

test('v1.2 — _dawnWaitStartTime resets on successful leave_shelter', async () => {
  const tmpBp = path.join(process.cwd(), `.test_bp_v12_b_${Date.now()}.json`);
  const prevBpPath = process.env.SHELTER_BLUEPRINT_PATH;
  process.env.SHELTER_BLUEPRINT_PATH = tmpBp;
  try {
    const events = [];
    const telemetry = { emit: (e) => events.push(e) };
    const bot = {
      time: { timeOfDay: 23100, age: 30000 },
      food: 20,
      health: 20,
      inventory: { items: () => [{ name: 'dirt', count: 30 }] },
      entity: { position: new Vec3(0, 64, 0) },
      findBlock: () => null,
      entities: {},
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    };
    const controller = new SurvivalController({
      bot,
      actionManager: { isBusy: false },
      telemetry,
      failureTracker: new FailureTracker(),
      options: {},
    });
    controller.currentRunId = 'test-run';
    controller.active = true;
    controller.currentGoal = 'leave_shelter';
    controller._dawnWaitStartTime = Date.now() - 60000; // stale from a previous episode
    await controller._tick('test-run');
    if (controller.tickTimer) clearTimeout(controller.tickTimer);

    assert.strictEqual(controller._dawnWaitStartTime, null);
    // No blueprint on disk: the exit completes and progression resumes.
    assert.equal(controller.currentGoal, 'stone_pickaxe');
    controller.active = false;
  } finally {
    // Stage 5 v2.0 (M4): restore, do not delete (see above).
    if (prevBpPath === undefined) delete process.env.SHELTER_BLUEPRINT_PATH;
    else process.env.SHELTER_BLUEPRINT_PATH = prevBpPath;
    try { if (fs.existsSync(tmpBp)) fs.unlinkSync(tmpBp); } catch {}
  }
});

test('v1.2 — exit_blocked controller_stop logs the safety reason', async () => {
  const tmpBp = path.join(process.cwd(), `.test_bp_v12_c_${Date.now()}.json`);
  const prevBpPath = process.env.SHELTER_BLUEPRINT_PATH;
  process.env.SHELTER_BLUEPRINT_PATH = tmpBp;
  try {
    const events = [];
    const telemetry = { emit: (e) => events.push(e) };
    const center = { x: 10, y: 64, z: 10 };
    const blueprint = createShelterBlueprint(center, { x: 0, y: 0, z: 1 }, 'dirt');
    blueprint.buildState = 'waiting';
    saveBlueprint(blueprint);

    const bot = {
      blockAt: (pos) => (pos.y < 64
        ? { name: 'dirt', boundingBox: 'block' }
        : { name: 'air', boundingBox: 'empty' }),
      entity: { position: new Vec3(10.5, 64, 10.5) },
      entities: {
        1: { id: 1, name: 'creeper', type: 'creeper', position: new Vec3(10, 64, 12) },
      },
      inventory: { items: () => [{ name: 'bread', count: 2 }] },
      food: 20,
      health: 20,
      time: { timeOfDay: 23100, age: 30000 },
    };
    const controller = new SurvivalController({
      bot,
      actionManager: { isBusy: false },
      telemetry,
      options: { dawnWaitTimeoutMs: 50, exitTimeoutMs: 100 },
    });

    await controller.start('leave_shelter');
    await sleep(60);
    controller._unsafeRecoveryStrategiesUsed = new Set(['repair_shelter', 'degraded_enclosure', 'replan_primary', 'unstick_then_primary', 'wait_for_dawn']); // Stage 5 v1.9: ladder exhausted
    controller._dawnWaitStartTime = Date.now() - 150; // force timeout expiry
    await controller._tick(controller.currentRunId);
    if (controller.tickTimer) clearTimeout(controller.tickTimer);
    controller.active = false;

    assert.strictEqual(controller.status, 'failed_unsafe');
    const stopEvent = events.find((e) => e.event === 'controller_stop' && e.reason === 'exit_blocked');
    assert.ok(stopEvent, 'Expected exit_blocked controller_stop event');
    assert.strictEqual(stopEvent.safetyReason, 'hostile_threat_creeper_at_exit');
  } finally {
    // Stage 5 v2.0 (M4): restore, do not delete (see above).
    if (prevBpPath === undefined) delete process.env.SHELTER_BLUEPRINT_PATH;
    else process.env.SHELTER_BLUEPRINT_PATH = prevBpPath;
    try { if (fs.existsSync(tmpBp)) fs.unlinkSync(tmpBp); } catch {}
  }
});

// ---------------------------------------------------------------------------
// Fix 2 — stone-before-reserve sequencing
// ---------------------------------------------------------------------------

function makeStoneBot({ stoneDistance, returnAt }) {
  const stonePos = new Vec3(stoneDistance, 64, 0);
  return {
    registry: {
      blocksByName: {
        stone: { id: 1, name: 'stone' },
        dirt: { id: 3, name: 'dirt' },
        grass_block: { id: 2, name: 'grass_block' },
      },
    },
    entity: { position: new Vec3(0, 64, 0) },
    // Stage 5 v1.7 — ground at y<=63 so the stone has a dry
    // standing cell (all-air mock modelled stone floating in void).
    blockAt: (pos) => (pos.y <= 63
      ? { name: 'dirt', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'block' }
      : { name: 'air', position: new Vec3(pos.x, pos.y, pos.z), boundingBox: 'empty' }),
    findBlock: ({ maxDistance, useExtraInfo }) => {
      if (maxDistance < returnAt) return null;
      const stone = { name: 'stone', position: stonePos };
      if (useExtraInfo && !useExtraInfo(stone)) return null;
      return stone;
    },
    inventory: {
      items: () => [
        { name: 'wooden_pickaxe', count: 1 },
        { name: 'dirt', count: 30 },
      ],
    },
    heldItem: { name: 'wooden_pickaxe' },
    time: { timeOfDay: 5000 },
    food: 20,
    health: 20,
    entities: {},
  };
}

test('v1.2 — stone_pickaxe finds exposed stone at 64 blocks and scales the gather', () => {
  const bot = makeStoneBot({ stoneDistance: 40, returnAt: 64 });
  const plan = GoalPlanner.planNextAction({
    bot,
    goal: 'stone_pickaxe',
    failureTracker: new FailureTracker(),
  });
  assert.equal(plan.status, 'action_required');
  assert.equal(plan.reason, 'gather_stone_for_cobblestone');
  assert.deepEqual(plan.args[0], { x: 40, y: 64, z: 0 });
  assert.equal(plan.args[1].maxDistance, 64);
  assert.equal(plan.args[1].timeoutMs, 60000);
});

test('v1.2 — stone_pickaxe still uses the 32-block search when stone is near', () => {
  const bot = makeStoneBot({ stoneDistance: 20, returnAt: 32 });
  const plan = GoalPlanner.planNextAction({
    bot,
    goal: 'stone_pickaxe',
    failureTracker: new FailureTracker(),
  });
  assert.equal(plan.status, 'action_required');
  assert.equal(plan.reason, 'gather_stone_for_cobblestone');
  assert.equal(plan.args[1].maxDistance, 32);
  assert.equal(plan.args[1].timeoutMs, 30000);
});

test('v1.2 — stone blocked in daytime with reserve met waits for dusk instead of building a shelter', async () => {
  const tmpBp = path.join(process.cwd(), `.test_bp_v12_d_${Date.now()}.json`);
  const prevBpPath = process.env.SHELTER_BLUEPRINT_PATH;
  process.env.SHELTER_BLUEPRINT_PATH = tmpBp;
  try {
    const events = [];
    const telemetry = { emit: (e) => events.push(e) };
    const bot = {
      registry: {
        blocksByName: {
          stone: { id: 1, name: 'stone' },
          dirt: { id: 3, name: 'dirt' },
          grass_block: { id: 2, name: 'grass_block' },
        },
      },
      entity: { position: new Vec3(0, 64, 0) },
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
      findBlock: () => null, // no exposed stone anywhere
      inventory: {
        items: () => [
          { name: 'wooden_pickaxe', count: 1 },
          { name: 'dirt', count: 30 },
        ],
      },
      heldItem: { name: 'wooden_pickaxe' },
      time: { timeOfDay: 5000 },
      food: 20,
      health: 20,
      entities: {},
    };
    const controller = new SurvivalController({
      bot,
      actionManager: { isBusy: false },
      telemetry,
      failureTracker: new FailureTracker(),
      options: { targetReserve: 30 },
    });

    await controller.start('stone_pickaxe');
    await sleep(60);
    if (controller.tickTimer) clearTimeout(controller.tickTimer);
    controller.active = false;

    // Stage 5 v1.5 — expectation changed with the desert-stone dig:
    // no exposed stone + reserve met + morning now digs a staircase
    // to buried stone (S3 desert was capped at 14/15) instead of
    // waiting for dusk. The v1.2 intent still holds: no morning
    // shelter build (asserted below).
    // Stage 5 v1.7 — relocation/re-search comes before the dig
    // (S1 v1.6 blocked stone observed until dusk; dig never yet
    // observed succeeding live), so the first intent is now a
    // relocate navigate, still not a morning shelter build and
    // still not observe-until-dusk.
    assert.equal(controller.currentGoal, 'stone_pickaxe');
    assert.ok(events.some((e) => e.event === 'controller_intent' && e.reason === 'relocate_for_stone'),
      'Expected a relocate-for-stone intent, not a morning shelter build');
    assert.ok(!events.some((e) => e.event === 'controller_goal_switched' && e.to === 'build_shelter'),
      'Must not switch to build_shelter in the morning');
  } finally {
    // Stage 5 v2.0 (M4): restore, do not delete (see above).
    if (prevBpPath === undefined) delete process.env.SHELTER_BLUEPRINT_PATH;
    else process.env.SHELTER_BLUEPRINT_PATH = prevBpPath;
    try { if (fs.existsSync(tmpBp)) fs.unlinkSync(tmpBp); } catch {}
  }
});

// ---------------------------------------------------------------------------
// Fix 3 — post-dawn shelter deadline
// ---------------------------------------------------------------------------

test('v1.2 — build_shelter deadline only fails inside the night window', () => {
  // Inside the night window (TOD 13000): the deadline bites.
  const night = GoalPlanner.planNextAction({
    goal: 'build_shelter',
    simulatedState: { timeOfDay: 13000 },
  });
  assert.equal(night.status, 'failed');
  assert.equal(night.reason, 'shelter_deadline_missed');

  // Just before the deadline (TOD 11999): no failure.
  const evening = GoalPlanner.planNextAction({
    goal: 'build_shelter',
    simulatedState: { timeOfDay: 11999 },
  });
  assert.notEqual(evening.reason, 'shelter_deadline_missed');

  // After dawn (TOD 23700, the S2 v1.1 case): the bot has a full day
  // to build for the coming night — must not fail instantly.
  const morning = GoalPlanner.planNextAction({
    goal: 'build_shelter',
    simulatedState: { timeOfDay: 23700 },
  });
  assert.notEqual(morning.reason, 'shelter_deadline_missed');
});
