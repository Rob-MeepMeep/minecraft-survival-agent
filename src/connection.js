'use strict';

const mineflayer = require('mineflayer');
const { pathfinder } = require('mineflayer-pathfinder');
const { snapshot, round1 } = require('./observer');

/**
 * Attaches the inventory 'updateSlot' listener once bot.inventory exists.
 *
 * Stage 5 v2.0 (L1) WHY: this used to be a bare
 * `bot.inventory?.on('updateSlot', ...)` right after createBot().
 * Mineflayer 4.39 does not inject its internal plugins (inventory
 * included) synchronously: lib/loader.js emits 'inject_allowed' from a
 * setTimeout after version negotiation, and lib/plugin_loader.js
 * injects the queued plugins from its own once('inject_allowed')
 * handler. At createAgent() time bot.inventory is therefore still
 * undefined, the optional chain silently no-opped, and slot_update
 * inventory_change telemetry never fired for the whole session.
 * Fix: try immediately (covers an already-injected bot), otherwise
 * attach on 'inject_allowed' — the plugin loader registered its
 * handler inside createBot(), before createAgent() runs, so listeners
 * fire in registration order and bot.inventory exists by the time ours
 * runs. 'spawn' is a belt-and-braces fallback in case a future
 * mineflayer changes the injection event. Trade-off: the fallback
 * once('spawn') listener lingers until first spawn; the attached flag
 * makes every path after the first a no-op, so the listener can never
 * double-attach (which would double-emit inventory_change).
 *
 * @param {object} bot
 * @param {(trigger: string) => void} onChange
 * @returns {() => boolean} Whether the listener has attached yet.
 */
function attachInventoryChangeListener(bot, onChange) {
  let attached = false;
  const tryAttach = () => {
    if (attached || typeof bot.inventory?.on !== 'function') return;
    attached = true;
    bot.inventory.on('updateSlot', () => onChange('slot_update'));
  };

  tryAttach();
  if (!attached && typeof bot.once === 'function') {
    bot.once('inject_allowed', tryAttach);
    bot.once('spawn', tryAttach);
  }
  return () => attached;
}

/**
 * Creates a mineflayer bot, loads plugins, wires lifecycle events,
 * and returns control handles.
 *
 * @param {object} config        Frozen config from config.js.
 * @param {object} telemetry     Telemetry instance from telemetry.js.
 * @returns {{ bot: import('mineflayer').Bot, shutdown: () => void }}
 */
function createAgent(config, telemetry) {
  const bot = mineflayer.createBot({
    host: config.host,
    port: config.port,
    username: config.username,
    auth: config.auth,
    version: config.version,
    profilesFolder: config.profilesFolder,
    // Stage 5 v1.1 — auto-respawn after death. Without this, mineflayer
    // emits 'death' and waits: the player stays on the death screen and
    // no 'spawn' ever fires, so the controller's respawn-and-resume hook
    // would never run. (v1 observed a respawn anyway; this makes it
    // explicit instead of relying on server behaviour.)
    respawn: true,
  });

  // Load pathfinder plugin (used later in Stage 2+, cheap to load now).
  bot.loadPlugin(pathfinder);

  let active = false;
  let ready = false;
  let sessionId = 0;

  // --- Periodic snapshot timer ---
  let snapshotInterval = null;

  function startSnapshots() {
    stopSnapshots();
    snapshotInterval = setInterval(() => {
      if (!active) return;
      try {
        const snap = snapshot(bot);
        telemetry.emit({ event: 'snapshot', state: snap });
      } catch (err) {
        telemetry.emit({
          event: 'error',
          errorCode: 'SNAPSHOT_FAILED',
          message: err.message,
        });
      }
    }, 10_000);
    // Allow the process to exit even if the interval is running.
    if (snapshotInterval.unref) snapshotInterval.unref();
  }

  function stopSnapshots() {
    if (snapshotInterval) {
      clearInterval(snapshotInterval);
      snapshotInterval = null;
    }
  }

  // --- Negotiated version (Fix 1) ---

  bot.once('login', () => {
    const mcVersion = bot.version || 'unknown';
    const protocolVersion = bot.protocolVersion || 'unknown';
    telemetry.emit({
      event: 'login',
      mcVersion,
      protocolVersion,
      requestedVersion: config.version || '(auto-detect)',
    });
  });

  // --- Lifecycle events ---

  bot.on('spawn', () => {
    active = true;
    ready = false;
    sessionId++;
    const currentSession = sessionId;

    // Health/food may not be populated yet at spawn time.
    // Wait briefly for the server to send them, then emit the spawn event.
    const readyCheck = setInterval(() => {
      // Session changed — this spawn is stale.
      if (currentSession !== sessionId) {
        clearInterval(readyCheck);
        return;
      }
      if (bot.health !== undefined && bot.health !== null) {
        clearInterval(readyCheck);
        ready = true;
        const snap = snapshot(bot);
        telemetry.emit({
          event: 'spawn',
          sessionId: currentSession,
          ready: true,
          position: snap.position,
          dimension: snap.dimension,
          health: snap.health,
          food: snap.food,
          saturation: snap.saturation,
          inventory: snap.inventory,
          gameTime: snap.gameTime,
          isNight: snap.isNight,
        });
        startSnapshots();
      }
    }, 100);
    readyCheck.unref?.();

    // Safety timeout — emit spawn even if health never arrives.
    const readyTimeout = setTimeout(() => {
      if (currentSession !== sessionId || ready) return;
      clearInterval(readyCheck);
      ready = true;
      const snap = snapshot(bot);
      telemetry.emit({
        event: 'spawn',
        sessionId: currentSession,
        ready: false,
        note: 'Health was not populated within 2 seconds of spawn.',
        position: snap.position,
        dimension: snap.dimension,
        health: snap.health,
        food: snap.food,
        saturation: snap.saturation,
        inventory: snap.inventory,
        gameTime: snap.gameTime,
        isNight: snap.isNight,
      });
      startSnapshots();
    }, 2000);
    readyTimeout.unref?.();
  });

  bot.on('death', () => {
    active = false;
    ready = false;
    stopSnapshots();
    try {
      if (bot.pathfinder) {
        bot.pathfinder.stop();
        bot.pathfinder.setGoal(null);
      }
    } catch { /* may not be initialized */ }
    try { bot.clearControlStates(); } catch { /* ok */ }
    telemetry.emit({ event: 'death', sessionId });
  });

  bot.on('end', (reason) => {
    active = false;
    ready = false;
    stopSnapshots();
    telemetry.emit({ event: 'end', reason: reason || 'disconnected', sessionId });
  });

  bot.on('kicked', (reason) => {
    telemetry.emit({ event: 'kicked', reason, sessionId });
  });

  bot.on('error', (error) => {
    telemetry.emit({
      event: 'error',
      errorCode: 'CONNECTION_ERROR',
      message: error.message,
    });
  });

  // --- Real-time change tracking (Fix 3) ---

  let lastHealth = null;
  let lastFood = null;

  bot.on('health', () => {
    const hp = bot.health;
    const food = bot.food;
    const sat = bot.foodSaturation;

    const healthChanged = lastHealth !== null && hp !== lastHealth;
    const foodChanged = lastFood !== null && food !== lastFood;

    if (healthChanged || foodChanged) {
      telemetry.emit({
        event: 'vital_change',
        sessionId,
        health: hp,
        healthDelta: lastHealth !== null ? round1(hp - lastHealth) : null,
        food,
        foodDelta: lastFood !== null ? food - lastFood : null,
        saturation: sat,
        source: 'unknown',
      });
    }

    lastHealth = hp;
    lastFood = food;
  });

  // Track damage from known entities.
  bot.on('entityHurt', (entity) => {
    if (entity === bot.entity) {
      telemetry.emit({
        event: 'damage_received',
        sessionId,
        health: bot.health,
        source: 'unknown',
      });
    }
  });

  // Track inventory changes.
  let lastInventoryHash = '';

  function inventoryHash() {
    if (!bot.inventory) return '';
    return bot.inventory.items()
      .map(i => `${i.name}:${i.count}`)
      .sort()
      .join(',');
  }

  function checkInventoryChange(trigger) {
    const newHash = inventoryHash();
    if (newHash !== lastInventoryHash) {
      const items = bot.inventory
        ? bot.inventory.items().map(i => ({ name: i.name, count: i.count }))
        : [];
      telemetry.emit({
        event: 'inventory_change',
        sessionId,
        trigger,
        items,
      });
      lastInventoryHash = newHash;
    }
  }

  // Stage 5 v2.0 (L1): attach via the helper — bot.inventory does not
  // exist yet at this point (plugins inject on 'inject_allowed'), so a
  // direct optional-chained .on() here would silently never attach.
  // Event name and 'slot_update' trigger payload are unchanged.
  attachInventoryChangeListener(bot, checkInventoryChange);
  bot.on('playerCollect', () => {
    // Delay slightly so inventory reflects the pickup.
    setTimeout(() => checkInventoryChange('player_collect'), 100);
  });

  // --- Shutdown ---

  function shutdown() {
    active = false;
    ready = false;
    stopSnapshots();
    try {
      if (bot.pathfinder) {
        bot.pathfinder.stop();
        bot.pathfinder.setGoal(null);
      }
    } catch { /* ok */ }
    try { bot.clearControlStates(); } catch { /* ok */ }
    try { bot.quit(); } catch { /* ok */ }
  }

  return {
    bot,
    shutdown,
    /** Whether the bot is currently spawned and active. */
    get active() { return active; },
    /** Whether health/food have been received since last spawn. */
    get ready() { return ready; },
    /** Current session counter; increments on each spawn. */
    get sessionId() { return sessionId; },
  };
}

// attachInventoryChangeListener is exported for unit tests with a fake
// bot (Stage 5 v2.0, L1); production code uses createAgent.
module.exports = { createAgent, attachInventoryChangeListener };
