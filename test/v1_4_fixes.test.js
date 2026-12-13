'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { GoalPlanner } = require('../src/controller/planner');
const { SurvivalController } = require('../src/controller/survival_controller');
const { ActionManager } = require('../src/actions/manager');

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

// findBlock that honours useExtraInfo: a crafting table at (60,64,0) (only
// visible when maxDistance >= 60), no logs anywhere, no stone.
function farTableFindBlock({ matching, maxDistance, useExtraInfo }) {
  const ids = Array.isArray(matching) ? matching : [matching];
  const pass = (b) => (typeof useExtraInfo === 'function' ? useExtraInfo(b) : true);
  if (ids.includes(58)) {
    if (maxDistance >= 60) {
      const b = { name: 'crafting_table', position: new Vec3(60, 64, 0) };
      return pass(b) ? b : null;
    }
    return null;
  }
  return null;
}

// findBlock that honours useExtraInfo: a crafting table at (2,64,0) (visible
// within 24 blocks), no logs, no stone.
function nearTableFindBlock({ matching, useExtraInfo }) {
  const ids = Array.isArray(matching) ? matching : [matching];
  const pass = (b) => (typeof useExtraInfo === 'function' ? useExtraInfo(b) : true);
  if (ids.includes(58)) {
    const b = { name: 'crafting_table', position: new Vec3(2, 64, 0) };
    return pass(b) ? b : null;
  }
  return null;
}

function makeLongGatherer(manager) {
  return {
    gather: (...args) => manager.run('gather', { block: 'stone' }, 60000, async (signal) => {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 5000);
        signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
      if (signal.aborted) throw new Error('aborted');
      return { outcome: 'success' };
    }),
  };
}

function makePrimitives(manager, gatherer) {
  return {
    gatherer: gatherer || makeLongGatherer(manager),
    navigator: { goto: async () => ({ actionId: 'nav-1', outcome: 'success' }) },
    crafter: { craft: async () => ({ actionId: 'craft-1', outcome: 'success' }) },
    equipper: { equip: async () => ({ actionId: 'equip-1', outcome: 'success' }) },
    eater: { eat: async () => ({ actionId: 'eat-1', outcome: 'success' }) },
    placer: { place: async () => ({ actionId: 'place-1', outcome: 'success' }) },
    attacker: { attack: async () => ({ actionId: 'attack-1', outcome: 'success' }) },
  };
}

// ---------------------------------------------------------------------------
// Fix 1 — Crafting-table fallback: a table the bot has repeatedly failed to
// reach must not be navigated to again; the bot crafts a fresh table where
// it stands instead. And instantly-failed navigates must not burn budget.
// ---------------------------------------------------------------------------

test('v1.4 — planner does NOT navigate to a crafting table blacklisted after 3 failed navigates (S5 v1.3: 280 navigates to (9,66,-116) in ~59 s)', () => {
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'oak_planks', count: 3 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: farTableFindBlock,
  });
  // Control: with no failures recorded, the far table is still navigated to.
  const fresh = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: new FailureTracker() });
  assert.equal(fresh.status, 'action_required');
  assert.equal(fresh.action, 'navigate');
  assert.equal(fresh.reason, 'navigate_to_crafting_table');

  // After 3 consecutive failed navigates to that table, the planner must
  // stop issuing the intent and fall through (no logs in range here, so
  // blocked — the next ticks then gather logs and craft a fresh table).
  const tracker = new FailureTracker();
  const tableKey = FailureTracker.makeKey('navigate', { x: 60, y: 64, z: 0 });
  tracker.recordFailure(tableKey, 'pathfinding_error');
  tracker.recordFailure(tableKey, 'pathfinding_error');
  tracker.recordFailure(tableKey, 'pathfinding_error');
  assert.ok(tracker.isBlacklisted(tableKey), 'setup: the table navigate must be blacklisted');

  const plan = GoalPlanner.planNextAction({ bot, goal: 'stone_pickaxe', failureTracker: tracker });
  assert.notEqual(plan.reason, 'navigate_to_crafting_table', 'a blacklisted table must not be navigated to again');
  assert.equal(plan.status, 'blocked');
  assert.equal(plan.reason, 'no_accessible_log_found');
});

test('v1.4 — an instantly-failed navigate does not consume action budget, but the failure is still recorded (S5 v1.3: ~40 ms failures burned the 300 cap in ~60 s)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({ items: [], time: { timeOfDay: 2000, age: 2000 } });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const failureTracker = new FailureTracker();
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives: {
      navigator: {
        goto: async () => ({ actionId: 'action-1', outcome: 'failed', reason: 'pathfinding_error', durationMs: 40 }),
      },
    },
    telemetry,
    failureTracker,
  });
  controller.active = true;
  controller.currentRunId = 'budget-test-run';
  controller.currentGoal = 'stone_pickaxe';

  const plan = {
    action: 'navigate',
    args: [9, 66, -116, 2],
    reason: 'navigate_to_crafting_table',
    targetKey: FailureTracker.makeKey('navigate', { x: 9, y: 66, z: -116 }),
  };

  await controller._dispatchAction(plan, 'budget-test-run');
  assert.equal(failureTracker.getDispatchedActionsForGoal('stone_pickaxe'), 0, 'a 40 ms navigate failure must not consume budget');
  assert.equal(failureTracker.isBlacklisted(plan.targetKey), false, 'one failure is not yet a blacklist');

  await controller._dispatchAction(plan, 'budget-test-run');
  await controller._dispatchAction(plan, 'budget-test-run');
  assert.equal(failureTracker.getDispatchedActionsForGoal('stone_pickaxe'), 0, 'three instant failures still consume no budget');
  assert.ok(failureTracker.isBlacklisted(plan.targetKey), 'three failures must blacklist the target');

  // Control: a navigate that ran for real (5 s) before failing DOES consume budget.
  controller.primitives.navigator.goto = async () => ({ actionId: 'action-2', outcome: 'failed', reason: 'timed_out', durationMs: 5000 });
  await controller._dispatchAction(plan, 'budget-test-run');
  assert.equal(failureTracker.getDispatchedActionsForGoal('stone_pickaxe'), 1, 'a real 5 s navigate failure must consume budget');
  await controller.stop('test-done');
});

// ---------------------------------------------------------------------------
// Fix 2 — Flee guard: in daylight, flee ONLY when actually damaged; and a
// failed flee destination must never be re-proposed after exhaustion.
// ---------------------------------------------------------------------------

test('v1.4 — a distant threat in daylight with no damage does NOT trigger flee (S4 v1.3 fled at TOD 1279, HP 20/20, then fell -18.9 off a ledge)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'dirt', count: 30 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    // A skeleton at 12 m: ranged, so detected out to 16 m, but beyond the
    // 10 m imminent line — in daylight it must not flee until it actually
    // lands a hit. (A melee mob cannot test this: melee detection caps at
    // 10 m, so any detected melee mob is already imminent.)
    entities: { 1: { id: 1, name: 'skeleton', position: new Vec3(12, 64, 0) } },
    findBlock: nearTableFindBlock,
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
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'flee-guard-test-run';
  controller.currentGoal = 'stone_pickaxe';

  await controller._tick('flee-guard-test-run');
  assert.equal(controller.currentGoal, 'stone_pickaxe', 'a daylight threat beyond 10 m must not flee without damage');
  assert.equal(events.filter((e) => e.event === 'controller_goal_suspended' && e.newGoal === 'flee_threat').length, 0);
  await controller.stop('test-done');
});

test('v1.4 — an imminent threat in daylight DOES trigger flee on proximity (creeper at 4 m; waiting for the damage means taking the explosion)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'dirt', count: 30 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'creeper', position: new Vec3(4, 64, 0) } },
    findBlock: nearTableFindBlock,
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
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'flee-imminent-test-run';
  controller.currentGoal = 'stone_pickaxe';

  await controller._tick('flee-imminent-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'a creeper at 4 m in daylight must flee on proximity');
  await controller.stop('test-done');
});

test('v1.4 — the same threat at night DOES trigger flee (threat-only flee stays at night)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'dirt', count: 30 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'zombie', position: new Vec3(5, 64, 0) } },
    findBlock: nearTableFindBlock,
    time: { timeOfDay: 14000, age: 14000 },
  });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'flee-night-test-run';
  controller.currentGoal = 'stone_pickaxe';

  await controller._tick('flee-night-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'a night threat must still flee');
  await controller.stop('test-done');
});

test('v1.4 — actual damage in daylight DOES trigger flee (skeleton at 12 m: beyond the imminent line, but a hit still flees)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [
      { name: 'wooden_pickaxe', count: 1 },
      { name: 'cobblestone', count: 3 },
      { name: 'stick', count: 2 },
      { name: 'dirt', count: 30 },
    ],
    heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'skeleton', position: new Vec3(12, 64, 0) } },
    findBlock: nearTableFindBlock,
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
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'flee-damage-test-run';
  controller.currentGoal = 'stone_pickaxe';
  controller._lastHealth = 20;
  bot.health = 18;

  await controller._tick('flee-damage-test-run');
  assert.equal(controller.currentGoal, 'flee_threat', 'daylight damage must flee');
  assert.equal(controller.goalStack[0].trigger, 'damage_evasion');
  await controller.stop('test-done');
});

test('v1.4 — failed flee destinations survive exhaustion (S4 v1.3: 227 evade intents re-trying the same unreachable destinations)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }],
    entities: { 1: { id: 1, name: 'zombie', position: new Vec3(5, 64, 0) } },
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
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'flee-exhaust-test-run';
  controller.currentGoal = 'flee_threat';
  controller._fleeAttemptCount = 10;
  controller._failedFleeTargets = new Set(['1,64,1']);
  controller._lastHealth = 20;

  await controller._tick('flee-exhaust-test-run');
  assert.ok(controller._failedFleeTargets.has('1,64,1'), 'exhaustion must NOT clear the failed-destination blacklist');
  assert.equal(controller.currentGoal, 'stone_pickaxe', 'the goal still resumes after exhaustion');
  await controller.stop('test-done');
});

// ---------------------------------------------------------------------------
// Fix 2 (continued) — the busy-branch preemption (section 1) is the second
// flee trigger, and the one that actually fired in S4 v1.3 (the 18:39:02Z
// preemption that cancelled a craft). The first draft of Fix 2 only
// guarded 0B, so the S4 v1.4 validation repeated the pattern in 2 minutes
// (58 evade intents, HP 20/20, flee_threat for the whole first 10%).
// ---------------------------------------------------------------------------

test('v1.4 — a distant daylight threat does NOT preempt an in-flight action (section 1 busy branch; S4 v1.3 entry point)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'wooden_pickaxe', count: 1 }],
    heldItem: { name: 'wooden_pickaxe' },
    // Skeleton at 12 m: detected (ranged, out to 16 m) but beyond the 10 m
    // imminent line — in daylight it must not interrupt the action.
    entities: { 1: { id: 1, name: 'skeleton', position: new Vec3(12, 64, 0) } },
    findBlock: farTableFindBlock,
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
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'busy-preempt-test-run';
  controller.currentGoal = 'stone_pickaxe';
  controller._lastHealth = 20;

  const dispatchPromise = controller._dispatchAction(
    { action: 'gather', args: ['stone', { maxDistance: 32, timeoutMs: 60000 }], reason: 'gather_stone_for_cobblestone', targetKey: 'gather:stone' },
    'busy-preempt-test-run',
  );
  const busyDeadline = Date.now() + 2000;
  while (!manager.isBusy && Date.now() < busyDeadline) await sleep(25);
  assert.ok(manager.isBusy, 'the long gather must be in flight before the tick');

  await controller._tick('busy-preempt-test-run');
  assert.equal(events.filter((e) => e.event === 'controller_preemption' && e.reason === 'hostile_threat_nearby').length, 0,
    'a distant daylight threat must not preempt an in-flight action');
  assert.equal(manager.isBusy, true, 'the gather must keep running');
  assert.equal(controller.currentGoal, 'stone_pickaxe', 'the goal must not switch to flee_threat');
  await controller.stop('test-done');
  await dispatchPromise;
});

test('v1.4 — an imminent daylight threat DOES preempt an in-flight action (creeper at 4 m)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'wooden_pickaxe', count: 1 }],
    heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'creeper', position: new Vec3(4, 64, 0) } },
    findBlock: farTableFindBlock,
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
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'busy-preempt-imminent-test-run';
  controller.currentGoal = 'stone_pickaxe';
  controller._lastHealth = 20;

  const dispatchPromise = controller._dispatchAction(
    { action: 'gather', args: ['stone', { maxDistance: 32, timeoutMs: 60000 }], reason: 'gather_stone_for_cobblestone', targetKey: 'gather:stone' },
    'busy-preempt-imminent-test-run',
  );
  const busyDeadline = Date.now() + 2000;
  while (!manager.isBusy && Date.now() < busyDeadline) await sleep(25);
  assert.ok(manager.isBusy, 'the long gather must be in flight before the tick');

  await controller._tick('busy-preempt-imminent-test-run');
  assert.equal(events.filter((e) => e.event === 'controller_preemption' && e.reason === 'hostile_threat_nearby').length, 1,
    'a creeper at 4 m must preempt an in-flight action even in daylight');
  assert.equal(controller.currentGoal, 'flee_threat', 'the goal must switch to flee_threat');
  await dispatchPromise;
  await controller.stop('test-done');
});

test('v1.4 — a distant threat at night DOES preempt an in-flight action (threat-only preemption stays at night)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'wooden_pickaxe', count: 1 }],
    heldItem: { name: 'wooden_pickaxe' },
    entities: { 1: { id: 1, name: 'skeleton', position: new Vec3(12, 64, 0) } },
    findBlock: farTableFindBlock,
    time: { timeOfDay: 14000, age: 14000 },
  });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'busy-preempt-night-test-run';
  controller.currentGoal = 'stone_pickaxe';
  controller._lastHealth = 20;

  const dispatchPromise = controller._dispatchAction(
    { action: 'gather', args: ['stone', { maxDistance: 32, timeoutMs: 60000 }], reason: 'gather_stone_for_cobblestone', targetKey: 'gather:stone' },
    'busy-preempt-night-test-run',
  );
  const busyDeadline = Date.now() + 2000;
  while (!manager.isBusy && Date.now() < busyDeadline) await sleep(25);
  assert.ok(manager.isBusy, 'the long gather must be in flight before the tick');

  await controller._tick('busy-preempt-night-test-run');
  assert.equal(events.filter((e) => e.event === 'controller_preemption' && e.reason === 'hostile_threat_nearby').length, 1,
    'a distant threat at night must still preempt an in-flight action');
  assert.equal(controller.currentGoal, 'flee_threat', 'the goal must switch to flee_threat');
  await dispatchPromise;
  await controller.stop('test-done');
});

test('v1.4 — goal completion after the night is survived switches to observe_daylight instead of stopping (S1 v1.3: completed 18:10:42.456, stopped 1 ms later, died 18:11:14 with no reaction)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [
      { name: 'stone_pickaxe', count: 1 },
      { name: 'dirt', count: 30 },
    ],
    heldItem: { name: 'stone_pickaxe' },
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
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'post-completion-test-run';
  controller.currentGoal = 'stone_pickaxe';
  controller.milestones.nightSurvived = true;

  await controller._tick('post-completion-test-run');
  assert.equal(controller.active, true, 'the controller must stay alive after post-night completion');
  assert.equal(controller.currentGoal, 'observe_daylight', 'it must switch to the post-completion watch');
  assert.ok(events.some((e) => e.event === 'controller_post_completion_watch'), 'the watch transition must be in telemetry');
  assert.equal(events.filter((e) => e.event === 'controller_stop' && e.reason === 'completed').length, 0, 'it must not stop with reason completed');
  await controller.stop('test-done');
});

// ---------------------------------------------------------------------------
// Fix 4 — Drowning burst: damage must be reacted to synchronously with the
// hurt event, not only at the next 100 ms tick. S2 v1.3: 8 hits in a 31 ms
// wall-time burst while a gather was in flight; the tick loop never got a
// chance to preempt before the connection died.
// ---------------------------------------------------------------------------

test('v1.4 — a real HP drop cancels the in-flight action synchronously on the hurt event (no waiting for the next tick)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'wooden_pickaxe', count: 1 }],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: farTableFindBlock,
    time: { timeOfDay: 2000, age: 2000 },
  });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const cancelCalls = [];
  const origCancel = manager.cancel.bind(manager);
  manager.cancel = (reason) => {
    cancelCalls.push(reason);
    return origCancel(reason);
  };
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'hurt-reaction-test-run';
  controller.currentGoal = 'stone_pickaxe';

  // A long gather in flight.
  const dispatchPromise = controller._dispatchAction(
    { action: 'gather', args: ['stone', { maxDistance: 32, timeoutMs: 60000 }], reason: 'gather_stone_for_cobblestone', targetKey: 'gather:stone' },
    'hurt-reaction-test-run',
  );
  const busyDeadline = Date.now() + 2000;
  while (!manager.isBusy && Date.now() < busyDeadline) await sleep(25);
  assert.ok(manager.isBusy, 'the long gather must be in flight before damage is injected');

  // Prime the HP baseline, then drop it and fire the hurt event.
  controller._lastHealth = 20;
  bot.health = 18;
  controller._onEntityHurt(bot.entity);

  // Synchronous: the cancel must already have happened in the same turn,
  // before any timer or tick could fire.
  assert.deepEqual(cancelCalls, ['damage_received'], 'the hurt event must cancel the in-flight action synchronously');

  // The forced immediate tick then runs the damage preemption: the bot flees.
  const fleeDeadline = Date.now() + 1500;
  while (controller.currentGoal !== 'flee_threat' && Date.now() < fleeDeadline) await sleep(25);
  assert.equal(controller.currentGoal, 'flee_threat', 'the immediate tick must flee on the damage');
  assert.equal(manager.isBusy, false, 'the in-flight gather must have been cancelled');
  await dispatchPromise;
  await controller.stop('test-done');
});

test('v1.4 — the hurt event does NOT cancel when health did not actually drop (regen/no damage)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'wooden_pickaxe', count: 1 }],
    heldItem: { name: 'wooden_pickaxe' },
    findBlock: farTableFindBlock,
    time: { timeOfDay: 2000, age: 2000 },
  });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const cancelCalls = [];
  const origCancel = manager.cancel.bind(manager);
  manager.cancel = (reason) => {
    cancelCalls.push(reason);
    return origCancel(reason);
  };
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'hurt-no-damage-test-run';
  controller.currentGoal = 'stone_pickaxe';

  const dispatchPromise = controller._dispatchAction(
    { action: 'gather', args: ['stone', { maxDistance: 32, timeoutMs: 60000 }], reason: 'gather_stone_for_cobblestone', targetKey: 'gather:stone' },
    'hurt-no-damage-test-run',
  );
  const busyDeadline = Date.now() + 2000;
  while (!manager.isBusy && Date.now() < busyDeadline) await sleep(25);
  assert.ok(manager.isBusy, 'the long gather must be in flight before the hurt event');

  controller._lastHealth = 20;
  // Health unchanged: a hurt event with no HP drop must not cancel.
  controller._onEntityHurt(bot.entity);
  assert.deepEqual(cancelCalls, [], 'no HP drop means no cancellation');
  assert.equal(manager.isBusy, true, 'the gather must keep running');
  await controller.stop('test-done');
  await dispatchPromise;
});

test('v1.4 — the hurt event does NOT cancel a shelter action (shelter damage is owned by the breach handler)', async () => {
  const events = [];
  const telemetry = { emit: (e) => events.push(e) };
  const bot = createMockBot({
    items: [{ name: 'dirt', count: 30 }],
    findBlock: farTableFindBlock,
    time: { timeOfDay: 10500, age: 10500 },
  });
  const manager = new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 'test-session' }),
    telemetry,
  });
  const cancelCalls = [];
  const origCancel = manager.cancel.bind(manager);
  manager.cancel = (reason) => {
    cancelCalls.push(reason);
    return origCancel(reason);
  };
  const controller = new SurvivalController({
    bot,
    actionManager: manager,
    primitives: makePrimitives(manager),
    telemetry,
    failureTracker: new FailureTracker(),
    options: { tickIntervalMs: 100 },
  });
  controller.active = true;
  controller.currentRunId = 'hurt-shelter-test-run';
  controller.currentGoal = 'build_shelter';

  const dispatchPromise = controller._dispatchAction(
    { action: 'gather', args: ['stone', { maxDistance: 32, timeoutMs: 60000 }], reason: 'gather_stone_for_cobblestone', targetKey: 'gather:stone' },
    'hurt-shelter-test-run',
  );
  const busyDeadline = Date.now() + 2000;
  while (!manager.isBusy && Date.now() < busyDeadline) await sleep(25);
  assert.ok(manager.isBusy, 'the long gather must be in flight before the hurt event');

  controller._lastHealth = 20;
  bot.health = 18;
  controller._onEntityHurt(bot.entity);
  assert.deepEqual(cancelCalls, [], 'a shelter goal must not have its action cancelled by the hurt event');
  await controller.stop('test-done');
  await dispatchPromise;
});
