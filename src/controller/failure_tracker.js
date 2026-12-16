'use strict';

// Stage 5 v2.0 (M5): defaults come from the shared AGENT_CONFIG so a
// bare `new FailureTracker()` gets the harness-measured caps, not a
// second, looser set of numbers. agent_config imports nothing, so this
// cannot create a cycle.
const { AGENT_CONFIG } = require('../agent_config');

/**
 * Tracks failures, fine-grained target cooldowns, and dispatched action budgets
 * for a SurvivalController instance.
 */
class FailureTracker {
  /**
   * @param {object} [options]
   * @param {number} [options.defaultCooldownMs=10000] - Default cooldown duration when an action fails.
   * @param {number} [options.maxDispatchedActions=500] - Max dispatched actions allowed before budget exhaustion.
   * @param {number} [options.maxDispatchedPerGoal=150] - Max dispatched actions allowed per goal.
   * @param {object} [options.maxDispatchedPerGoalByGoal={stone_pickaxe: 300}] - Per-goal overrides of
   *   maxDispatchedPerGoal. Goals not listed here use maxDispatchedPerGoal.
   *   The stone_pickaxe goal covers the whole early game (wood -> wooden
   *   pickaxe -> stone -> stone pickaxe plus reserve gathering), so a
   *   gather-heavy biome legitimately needs more started actions than a
   *   single-purpose goal; the no-progress detector in the controller is
   *   the loop protection, not the raw cap.
   */
  constructor(options = {}) {
    // Stage 5 v2.0 (M5) WHY: the old defaults (500 per goal, no
    // overrides) were looser than the harness caps (500 total / 150
    // per goal / 300 stone_pickaxe), so production could run a looping
    // goal far past the point the measured configuration stops it; the
    // docstring also claimed maxDispatchedActions=20 while the code
    // used 500. Align DOWN to AGENT_CONFIG (caps are never loosened).
    // Trade-off: tests/callers relying on a bare tracker allowing >150
    // actions on one goal now hit the cap — that is the measured
    // behaviour. The by-goal map is copied so an instance can never
    // mutate (or throw against) the frozen shared config.
    this.defaultCooldownMs = options.defaultCooldownMs ?? 10000;
    this.maxDispatchedActions = options.maxDispatchedActions ?? AGENT_CONFIG.failureTracker.maxDispatchedActions;
    this.maxDispatchedPerGoal = options.maxDispatchedPerGoal ?? AGENT_CONFIG.failureTracker.maxDispatchedPerGoal;
    this.maxDispatchedPerGoalByGoal = options.maxDispatchedPerGoalByGoal
      ?? { ...AGENT_CONFIG.failureTracker.maxDispatchedPerGoalByGoal };

    /** @type {Map<string, { count: number, lastFailedAt: number, cooldownUntil: number, lastReason: string }>} */
    this.failures = new Map();

    /** @type {number} */
    this.dispatchedCount = 0;

    /** @type {Map<string, number>} */
    this.goalDispatched = new Map();
  }

  /**
   * Constructs an action signature scoped by action name and specific target coordinate/identifier.
   *
   * @param {string} action
   * @param {string|object} [target]
   * @returns {string}
   */
  static makeKey(action, target) {
    if (!target) return action;
    if (typeof target === 'string') return `${action}:${target}`;
    if (target.x !== undefined && target.y !== undefined && target.z !== undefined) {
      const coord = `${Math.floor(target.x)},${Math.floor(target.y)},${Math.floor(target.z)}`;
      return `${action}:${coord}`;
    }
    return `${action}:${JSON.stringify(target)}`;
  }

  /**
   * Records a successful action completion, resetting consecutive failure streak for the key.
   *
   * @param {string} key
   */
  recordSuccess(key) {
    this.failures.delete(key);
  }

  /**
   * Records a failed action and sets a temporary cooldown.
   *
   * @param {string} key
   * @param {string} [reason='failed']
   * @param {number} [cooldownMs]
   */
  recordFailure(key, reason = 'failed', cooldownMs = this.defaultCooldownMs) {
    const now = Date.now();
    const existing = this.failures.get(key) || { count: 0, lastFailedAt: 0, cooldownUntil: 0, lastReason: '' };
    this.failures.set(key, {
      count: existing.count + 1,
      lastFailedAt: now,
      cooldownUntil: now + cooldownMs,
      lastReason: reason,
    });
  }

  /**
   * Checks whether an action key is currently on cooldown.
   *
   * @param {string} key
   * @param {number} [now=Date.now()]
   * @returns {boolean}
   */
  isOnCooldown(key, now = Date.now()) {
    const entry = this.failures.get(key);
    if (!entry) return false;
    return now < entry.cooldownUntil;
  }

  /**
   * Checks whether an action key has exceeded a consecutive failure limit.
   *
   * @param {string} key
   * @param {number} [threshold=3]
   * @returns {boolean}
   */
  isBlacklisted(key, threshold = 3) {
    const entry = this.failures.get(key);
    return Boolean(entry && entry.count >= threshold);
  }

  /**
   * Increments the count of actual dispatched actions against the step budget.
   * Observation cycles and cooldown waiting do not increment this counter.
   *
   * @param {string} [goal]
   * @returns {number}
   */
  incrementDispatchedActions(goal = null) {
    this.dispatchedCount += 1;
    if (goal) {
      this.goalDispatched.set(goal, (this.goalDispatched.get(goal) || 0) + 1);
    }
    return this.dispatchedCount;
  }

  /**
   * @returns {number}
   */
  getDispatchedActions() {
    return this.dispatchedCount;
  }

  /**
   * @param {string} [goal]
   * @returns {number}
   */
  getDispatchedActionsForGoal(goal) {
    return goal ? (this.goalDispatched.get(goal) || 0) : 0;
  }

  /**
   * Budget cap for one goal: a per-goal override when configured, otherwise
   * the shared per-goal cap.
   *
   * @param {string} [goal]
   * @returns {number}
   */
  getBudgetCapForGoal(goal) {
    if (goal && Object.prototype.hasOwnProperty.call(this.maxDispatchedPerGoalByGoal, goal)) {
      return this.maxDispatchedPerGoalByGoal[goal];
    }
    return this.maxDispatchedPerGoal;
  }

  /**
   * @param {string} [goal]
   * @returns {boolean}
   */
  isBudgetExceeded(goal = null) {
    if (this.dispatchedCount >= this.maxDispatchedActions) return true;
    if (goal && (this.goalDispatched.get(goal) || 0) >= this.getBudgetCapForGoal(goal)) return true;
    return false;
  }

  /**
   * Resets all tracking state.
   */
  reset() {
    this.failures.clear();
    this.dispatchedCount = 0;
    this.goalDispatched.clear();
  }
}

module.exports = { FailureTracker };
