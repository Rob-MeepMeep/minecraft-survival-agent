'use strict';

/**
 * Stage 5 v2.0 — review-fix regression tests (M5, M2, L1, L2, L7).
 *
 * Each test pins the behaviour a review finding said was broken:
 *  - M5: production defaults drifted from the harness-measured config.
 *  - M2: a never-settling primitive wedged ActionManager forever.
 *  - L1: inventory updateSlot listener attached before plugins injected.
 *  - L2: error throttle deleted JSONL evidence, not just console lines.
 *  - L7: numeric-ID attack skipped the eligibility check.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { AGENT_CONFIG } = require('../src/agent_config');
const { FailureTracker } = require('../src/controller/failure_tracker');
const { ActionManager } = require('../src/actions/manager');
const { createTelemetry } = require('../src/telemetry');
// Require the real connection module BEFORE stubbing it in the require
// cache for the buildAgentStack test below.
const { attachInventoryChangeListener } = require('../src/connection');
const { createAttacker } = require('../src/actions/attack');

// ---------------------------------------------------------------------------
// M5 — shared config
// ---------------------------------------------------------------------------

test('Stage 5 v2.0 M5 — AGENT_CONFIG holds the harness values, frozen', () => {
  assert.equal(AGENT_CONFIG.primaryGoal, 'stone_pickaxe');
  assert.deepEqual(AGENT_CONFIG.failureTracker, {
    maxDispatchedActions: 500,
    maxDispatchedPerGoal: 150,
    maxDispatchedPerGoalByGoal: { stone_pickaxe: 300 },
  });
  assert.deepEqual(AGENT_CONFIG.controllerOptions, {
    targetReserve: 30,
    criticalFood: 6,
    eatThreshold: 14,
    foodReserveNutrition: 10,
    dawnWaitTimeoutMs: 10000,
    exitTimeoutMs: 60000,
    tickIntervalMs: 100,
  });
  assert.ok(Object.isFrozen(AGENT_CONFIG));
  assert.ok(Object.isFrozen(AGENT_CONFIG.failureTracker));
  assert.ok(Object.isFrozen(AGENT_CONFIG.failureTracker.maxDispatchedPerGoalByGoal));
  assert.ok(Object.isFrozen(AGENT_CONFIG.controllerOptions));
});

test('Stage 5 v2.0 M5 — bare FailureTracker defaults align DOWN to harness caps', () => {
  const tracker = new FailureTracker();
  assert.equal(tracker.maxDispatchedActions, 500);
  assert.equal(tracker.maxDispatchedPerGoal, 150);
  assert.equal(tracker.getBudgetCapForGoal('stone_pickaxe'), 300);
  assert.equal(tracker.getBudgetCapForGoal('wooden_pickaxe'), 150);
  assert.equal(tracker.getBudgetCapForGoal('build_shelter'), 150);
  // The instance map is a copy: mutating it must not touch shared config.
  tracker.maxDispatchedPerGoalByGoal.stone_pickaxe = 999;
  assert.equal(AGENT_CONFIG.failureTracker.maxDispatchedPerGoalByGoal.stone_pickaxe, 300);
});

test('Stage 5 v2.0 M5 — explicit FailureTracker options still override', () => {
  const tracker = new FailureTracker({
    maxDispatchedActions: 10,
    maxDispatchedPerGoal: 5,
    maxDispatchedPerGoalByGoal: { stone_pickaxe: 7 },
  });
  assert.equal(tracker.maxDispatchedActions, 10);
  assert.equal(tracker.getBudgetCapForGoal('stone_pickaxe'), 7);
  assert.equal(tracker.getBudgetCapForGoal('wooden_pickaxe'), 5);
});

test('Stage 5 v2.0 M5 — buildAgentStack defaults to AGENT_CONFIG, explicit params override', () => {
  // Stub the bot-creating / primitive modules so buildAgentStack can run
  // without a Minecraft server; capture what the controller receives.
  const stub = (relPath, exports) => {
    const filename = require.resolve(relPath);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
  };
  let controllerArgs = null;
  stub('../src/connection', {
    createAgent: () => ({
      bot: { entity: { position: { x: 0, y: 64, z: 0 } } },
      active: true,
      ready: true,
      sessionId: 1,
      shutdown() {},
    }),
  });
  stub('../src/actions/navigate', { createNavigator: () => ({}) });
  stub('../src/actions/gather', { createGatherer: () => ({}) });
  stub('../src/actions/craft', { createCrafter: () => ({}) });
  stub('../src/actions/equip', { createEquipper: () => ({}) });
  stub('../src/actions/eat', { createEater: () => ({}) });
  stub('../src/actions/place', { createPlacer: () => ({}) });
  stub('../src/actions/attack', { createAttacker: () => ({}) });
  stub('../src/controller/survival_controller', {
    SurvivalController: class {
      constructor(args) { controllerArgs = args; }
      destroy() {}
    },
  });
  delete require.cache[require.resolve('../src/agent_stack')];
  const { buildAgentStack } = require('../src/agent_stack');

  const telemetry = { emit() {} };
  const stack = buildAgentStack({ config: {}, telemetry });
  assert.deepEqual(controllerArgs.options, AGENT_CONFIG.controllerOptions);
  assert.equal(stack.failureTracker.maxDispatchedActions, 500);
  assert.equal(stack.failureTracker.maxDispatchedPerGoal, 150);
  assert.equal(stack.failureTracker.getBudgetCapForGoal('stone_pickaxe'), 300);
  assert.equal(controllerArgs.failureTracker, stack.failureTracker);

  const myTracker = new FailureTracker({ maxDispatchedPerGoal: 42 });
  const myOptions = { tickIntervalMs: 5 };
  const stack2 = buildAgentStack({
    config: {},
    telemetry,
    failureTracker: myTracker,
    controllerOptions: myOptions,
  });
  assert.equal(stack2.failureTracker, myTracker);
  assert.equal(controllerArgs.options, myOptions);
});

// ---------------------------------------------------------------------------
// M2 — stuck-action watchdog
// ---------------------------------------------------------------------------

function makeManager(events, movement) {
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    pathfinder: {
      stop() { movement.stops++; },
      setGoal() {},
    },
    clearControlStates() { movement.clears++; },
    stopDigging() {},
  };
  return new ActionManager({
    bot,
    getState: () => ({ active: true, ready: true, sessionId: 1 }),
    telemetry: { emit: (e) => events.push(e) },
    // Short timeouts so the test does not wait out production values
    // (500ms cleanup + 2000ms grace).
    cleanupWaitMs: 20,
    stuckGraceMs: 60,
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('Stage 5 v2.0 M2 — never-settling primitive is force-cleared, manager recovers', async () => {
  const events = [];
  const movement = { stops: 0, clears: 0 };
  const manager = makeManager(events, movement);

  // Primitive that ignores its abort signal and never settles.
  const result = await manager.run('gather', { block: 'oak_log' }, 30, () => new Promise(() => {}));
  assert.equal(result.outcome, 'timed_out');

  // Within bounded time the watchdog must clear isBusy and report it.
  await waitFor(() => !manager.isBusy);
  const stuck = events.filter((e) => e.event === 'stuck_action');
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].actionId, result.actionId);
  assert.equal(stuck[0].action, 'gather');
  assert.ok(typeof stuck[0].elapsedMs === 'number' && stuck[0].elapsedMs >= 30);
  assert.ok(movement.clears > 0, 'watchdog stops bot movement');

  // Exactly one action_end for the stuck action, watchdog or not.
  assert.equal(
    events.filter((e) => e.event === 'action_end' && e.actionId === result.actionId).length,
    1,
  );

  // A subsequent run succeeds instead of action_in_flight forever.
  const next = await manager.run('equip', { item: 'wooden_pickaxe' }, 1000,
    async () => ({ outcome: 'success' }));
  assert.equal(next.outcome, 'success');
  assert.equal(manager.isBusy, false);
});

test('Stage 5 v2.0 M2 — cancelled never-settling primitive is also force-cleared', async () => {
  const events = [];
  const movement = { stops: 0, clears: 0 };
  const manager = makeManager(events, movement);

  const runPromise = manager.run('navigate', { x: 1, y: 64, z: 1 }, 60_000,
    () => new Promise(() => {}));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(manager.cancel('user_cancel'), true);
  const result = await runPromise;
  assert.equal(result.outcome, 'cancelled');

  await waitFor(() => !manager.isBusy);
  assert.equal(events.filter((e) => e.event === 'stuck_action').length, 1);
  assert.equal(
    events.filter((e) => e.event === 'action_end' && e.actionId === result.actionId).length,
    1,
  );
});

test('Stage 5 v2.0 M2 — normal settle path emits no stuck_action', async () => {
  const events = [];
  const movement = { stops: 0, clears: 0 };
  const manager = makeManager(events, movement);

  const result = await manager.run('equip', { item: 'stone_pickaxe' }, 1000,
    async () => ({ outcome: 'success' }));
  assert.equal(result.outcome, 'success');
  assert.equal(manager.isBusy, false);

  // Wait past cleanup + grace: no watchdog may fire for a settled action.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(events.filter((e) => e.event === 'stuck_action').length, 0);
});

// ---------------------------------------------------------------------------
// L1 — inventory listener attaches after plugin injection
// ---------------------------------------------------------------------------

test('Stage 5 v2.0 L1 — updateSlot listener attaches on inject_allowed, exactly once', () => {
  const bot = new EventEmitter();
  const triggers = [];
  const isAttached = attachInventoryChangeListener(bot, (t) => triggers.push(t));

  // bot.inventory does not exist yet (plugins not injected).
  assert.equal(isAttached(), false);

  // Mineflayer injects plugins, then our inject_allowed listener runs.
  bot.inventory = new EventEmitter();
  bot.emit('inject_allowed');
  assert.equal(isAttached(), true);
  assert.equal(bot.inventory.listenerCount('updateSlot'), 1);

  bot.inventory.emit('updateSlot');
  assert.deepEqual(triggers, ['slot_update']);

  // Fallback events must not double-attach.
  bot.emit('spawn');
  bot.emit('inject_allowed');
  assert.equal(bot.inventory.listenerCount('updateSlot'), 1);
  bot.inventory.emit('updateSlot');
  assert.deepEqual(triggers, ['slot_update', 'slot_update']);
});

test('Stage 5 v2.0 L1 — attaches immediately when inventory already exists', () => {
  const bot = new EventEmitter();
  bot.inventory = new EventEmitter();
  const triggers = [];
  const isAttached = attachInventoryChangeListener(bot, (t) => triggers.push(t));
  assert.equal(isAttached(), true);
  bot.inventory.emit('updateSlot');
  assert.deepEqual(triggers, ['slot_update']);
});

// ---------------------------------------------------------------------------
// L2 — error throttle gates console only, never JSONL
// ---------------------------------------------------------------------------

test('Stage 5 v2.0 L2 — repeated errorCode writes every JSONL line, console once', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-telemetry-'));
  const originalCwd = process.cwd();
  const originalLog = console.log;
  const consoleLines = [];
  let telemetry;
  try {
    process.chdir(tmpDir);
    console.log = (...args) => consoleLines.push(args.join(' '));
    telemetry = createTelemetry('v2-l2-test');
    telemetry.emit({ event: 'error', errorCode: 'CONNECTION_ERROR', message: 'first' });
    telemetry.emit({ event: 'error', errorCode: 'CONNECTION_ERROR', message: 'second' });
    telemetry.emit({ event: 'error', errorCode: 'CONNECTION_ERROR', message: 'third' });
    telemetry.emit({ event: 'error', errorCode: 'SNAPSHOT_FAILED', message: 'other code' });
    await telemetry.close();
  } finally {
    console.log = originalLog;
    process.chdir(originalCwd);
  }

  try {
    const lines = fs.readFileSync(telemetry.getFilePath(), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l));
    // All four events are in the JSONL evidence, throttled or not.
    assert.equal(lines.length, 4);
    assert.deepEqual(
      lines.map((l) => l.message),
      ['first', 'second', 'third', 'other code'],
    );
    // Console: one line per errorCode inside the window.
    assert.equal(consoleLines.length, 2);
    assert.ok(consoleLines[0].includes('first'));
    assert.ok(consoleLines[1].includes('other code'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// L7 — numeric-ID attack runs the eligibility check
// ---------------------------------------------------------------------------

function makeAttackHarness(targetEntity) {
  // Three eligible adult cows nearby, so the population check passes and
  // only the eligibility check can protect the target.
  const entities = {
    10: { id: 10, name: 'cow', position: { x: 2, y: 64, z: 0 } },
    11: { id: 11, name: 'cow', position: { x: 3, y: 64, z: 0 } },
    12: { id: 12, name: 'cow', position: { x: 4, y: 64, z: 0 } },
    [targetEntity.id]: targetEntity,
  };
  let attackCalls = 0;
  const bot = {
    entities,
    entity: { position: { x: 0, y: 64, z: 0 } },
    inventory: { items: () => [] },
    pathfinder: { stop() {}, setGoal() {} },
    async attack() { attackCalls++; },
  };
  const manager = {
    async run(actionName, target, timeoutMs, executeFn) {
      const abortController = new AbortController();
      const result = await executeFn(abortController.signal, 'action-1', {});
      return {
        actionId: 'action-1',
        action: actionName,
        outcome: result.outcome || 'failed',
        reason: result.reason || 'ok',
        details: result.details || {},
      };
    },
  };
  return { attacker: createAttacker(bot, manager), attackCalls: () => attackCalls };
}

test('Stage 5 v2.0 L7 — numeric ID of baby/named/leashed/non-food animal is refused', async () => {
  const ineligible = [
    { id: 99, name: 'cow', isBaby: true, position: { x: 1, y: 64, z: 0 } },
    { id: 98, name: 'cow', customName: 'Bessie', position: { x: 1, y: 64, z: 0 } },
    { id: 97, name: 'cow', leashed: true, position: { x: 1, y: 64, z: 0 } },
    { id: 96, name: 'zombie', position: { x: 1, y: 64, z: 0 } },
  ];
  for (const target of ineligible) {
    const { attacker, attackCalls } = makeAttackHarness(target);
    const result = await attacker.attack(target.id, { timeoutMs: 1000 });
    assert.equal(result.outcome, 'failed', `entity ${target.id}`);
    assert.equal(result.reason, 'ineligible_target', `entity ${target.id}`);
    assert.equal(attackCalls(), 0, `entity ${target.id} must not be attacked`);
  }
});

test('Stage 5 v2.0 L7 — eligible numeric ID still passes eligibility (population check next)', async () => {
  // Only the target adult exists besides... use harness adults removed:
  // target is eligible, so the next gate (population) is what fails it
  // when fewer than 3 adults are present.
  const target = { id: 50, name: 'pig', position: { x: 1, y: 64, z: 0 } };
  const { attacker, attackCalls } = makeAttackHarness(target);
  // Harness cows do not count toward the pig population.
  const result = await attacker.attack(50, { timeoutMs: 1000 });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.reason, 'population_preservation_limit');
  assert.equal(attackCalls(), 0);
});
