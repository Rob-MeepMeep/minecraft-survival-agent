'use strict';

const { Vec3 } = require('vec3');
const { snapshot } = require('../observer');
const { FailureTracker } = require('./failure_tracker');
const {
  GoalPlanner,
  findHarvestableCrop,
  findFoodAnimal,
  getExpendableBuildingBlocks,
  getLatestSafeGatherStart,
  getFoodNutrition,
  calculateHeldNutrition,
  selectShelterMaterial,
  destinationWaterState,
  SHELTER_PREP_TIME,
  SHELTER_DEADLINE,
  DAWN_TIME,
  SAFE_FOODS,
} = require('./planner');
const {
  loadBlueprint,
  saveBlueprint,
  validateBlueprintIdentity,
  checkExitSafety,
  findAlternativeSafeExit,
  auditEnclosure,
  findSafeShelterSite,
  createDegradedEnclosureBlueprint,
  getServerFingerprint,
} = require('../actions/shelter');
const {
  hasHostileThreatNearby,
  RANGED_HOSTILES,
  MELEE_HOSTILES,
} = require('../actions/gather');

/**
 * Sensible Health and Nutrition Thresholds for Autonomous Survival
 */
const HEALTH_THRESHOLDS = {
  OPTIMAL: 20,                // 10 full hearts (full health)
  REGEN_FOOD_THRESHOLD: 18,   // Vanilla Minecraft 1.21 mechanic: natural passive health regen requires food >= 18
  SAFE_MINIMUM: 14,           // 7 hearts: warning threshold, pause progression, prioritize recovery/shelter
  DANGER: 10,                 // 5 hearts: danger threshold, strict evasion, disengage from combat
  MIN_ACCEPTANCE_HEALTH: 8,   // 4 hearts: minimum health allowed at any point during acceptance run
  MIN_FINAL_HEALTH: 12,       // 6 hearts: minimum final health required at end of acceptance run
  TERMINAL_CRITICAL: 6,       // 3 hearts: critical threshold, enter critical_health_no_recovery if unrecoverable
};

/**
 * Checks whether a given position corresponds to one of the 34 solid enclosure coordinates.
 * Excludes the 2 interior vertical air cells.
 *
 * @param {{x: number, y: number, z: number}} pos
 * @param {object} bp
 * @returns {boolean}
 */
function isShelterCoordinate(pos, bp) {
  if (!pos || !bp || !bp.center) return false;
  const cx = bp.center.x;
  const cy = bp.center.y;
  const cz = bp.center.z;
  const px = Math.floor(pos.x);
  const py = Math.floor(pos.y);
  const pz = Math.floor(pos.z);
  if (px >= cx - 1 && px <= cx + 1 && pz >= cz - 1 && pz <= cz + 1 && py >= cy - 1 && py <= cy + 2) {
    if (px === cx && pz === cz && (py === cy || py === cy + 1)) {
      return false; // Interior air cells
    }
    return true;
  }
  return false;
}

/**
 * Checks whether a position is one of the designated exit doorway coordinates.
 *
 * @param {import('vec3').Vec3|object} pos
 * @param {object} bp
 * @returns {boolean}
 */
function isExitCoordinate(pos, bp) {
  if (!pos || !bp || !Array.isArray(bp.exitCoordinates)) return false;
  const px = Math.floor(pos.x);
  const py = Math.floor(pos.y);
  const pz = Math.floor(pos.z);
  return bp.exitCoordinates.some(c => c.x === px && c.y === py && c.z === pz);
}



/**
 * Selects a pathfinding-validated destination for daytime threat evasion:
 * - safe footing (solid block beneath)
 * - no fluid (not water or lava)
 * - no cliff (not falling >2 blocks)
 * - clear body and head space
 * - does not bring the agent closer to any nearby hostile mob
 *
 * @param {import('mineflayer').Bot} bot
 * @param {Array<object>} threats
 * @param {number} [minFleeDist=12]
 * @param {number} [maxFleeDist=18]
 * @returns {import('vec3').Vec3 | null}
 */
function findSafeFleeDestination(bot, threats, minFleeDist = 12, maxFleeDist = 18, blacklist = null, opts = {}) {
  if (!bot.entity?.position) return null;
  const botPos = bot.entity.position;

  const validThreats = (threats || []).filter(t => t && t.position);

  let baseAngle = 0;
  let nearestThreat = null;
  let nearestDist = Infinity;

  if (validThreats.length > 0) {
    for (const t of validThreats) {
      const d = botPos.distanceTo(t.position);
      if (d < nearestDist) {
        nearestDist = d;
        nearestThreat = t;
      }
    }

    // Calculate weighted vector away from threats (weighted inversely by distance so closer threats dominate)
    let awayX = 0;
    let awayZ = 0;
    for (const t of validThreats) {
      const dx = botPos.x - t.position.x;
      const dz = botPos.z - t.position.z;
      const d = Math.hypot(dx, dz) || 1;
      const weight = 1 / Math.max(d, 1);
      awayX += (dx / d) * weight;
      awayZ += (dz / d) * weight;
    }
    const awayLen = Math.hypot(awayX, awayZ) || 1;
    baseAngle = Math.atan2(awayZ / awayLen, awayX / awayLen);
  } else {
    // Environmental damage / hazard evasion: move away from current position in any clear direction
    baseAngle = typeof bot.entity.yaw === 'number' ? -bot.entity.yaw : 0;
  }

  // Progressive angle offsets (including lateral escape vectors)
  const angleOffsets = [0, 0.44, -0.44, 0.87, -0.87, 1.3, -1.3, 1.74, -1.74, 2.18, -2.18, Math.PI];
  // Vertical offsets covering natural jumpable inclines (0, +1) and descents (-1 to -3).
  // Stage 5 v1.7 — also look UP (+2, +3) for shore: in deep water the
  // bot's feet are well below bank level, so every candidate at
  // dy <= +1 is still water footing and the picker returned null
  // while the bot drowned (S2 v1.6 deep-water flee found no dry
  // destination). A bank 2-3 blocks above swim level is a real
  // escape; pathfinder swims/climbs to it.
  // Stage 5 v1.8 — opts.verticalOffsets lets callers search a wider
  // column: dry-land recovery from deep water needs bank tops up to
  // +5 above swim level, and unstick relocation must be able to
  // DESCEND from a treetop (H4 v1.7 stranded at y=74 over ground at
  // y=69) or climb out of a pit (H2 v1.7 at y=62, targets at y=64).
  const verticalOffsets = opts.verticalOffsets || [0, 1, -1, 2, -2, 3, -3];

  // Stage 5 v1.5 — minimum flee distance is a floor, not a suggestion.
  // S4 v1.4 ping-ponged between four spots ~4 blocks apart for 1,197
  // evades: when the threat momentarily left range the no-threats tier
  // [6,8,4,10] proposed 4 m hops, and the threat tier fell back to
  // [10,8,6], so each "escape" landed still inside the 10 m imminent
  // radius and immediately re-triggered flee. A flee that does not clear
  // the trigger radius is not an escape. Short tiers are gone: with
  // threats present the shortest hop is 10 m (and it must still gain
  // distance from the nearest threat, checked below); with no threats
  // (environmental hazard) the shortest is 8 m. If terrain offers
  // nothing that far, return null and let the controller stand ground /
  // defend instead of hopping in a pen.
  // Stage 5 v1.8 — opts.distanceTiers: the v1.5 minimum-distance
  // floor is about clearing a threat's trigger radius; it must not
  // apply to environmental escape. S3 v1.7 treaded water through 61
  // drowning escapes because the no-threat tiers [8,10,12] with
  // dy<=+3 found no validated shore from swim level, the flee
  // exhausted its attempts, resumed observe_daylight still in the
  // lake, and looped until death. Dry-land/unstick searches pass
  // their own tiers (closer AND farther); threat flee is unchanged.
  const distanceTiers = opts.distanceTiers || (validThreats.length > 0
    ? [
        [minFleeDist, 14, (minFleeDist + maxFleeDist) / 2, 16, maxFleeDist],
        [10],
      ]
    : [
        [8, 10, 12],
      ]);

  for (const distances of distanceTiers) {
    for (const dist of distances) {
      for (const ang of angleOffsets) {
        const angle = baseAngle + ang;
        const targetX = Math.floor(botPos.x + Math.cos(angle) * dist) + 0.5;
        const targetZ = Math.floor(botPos.z + Math.sin(angle) * dist) + 0.5;

        for (const dy of verticalOffsets) {
          const floorY = Math.floor(botPos.y) + dy;
          const candidatePos = new Vec3(targetX, floorY + 1, targetZ);
          const candKey = `${Math.floor(targetX)},${floorY + 1},${Math.floor(targetZ)}`;
          if (blacklist && blacklist.has(candKey)) continue;
          const floorBlock = bot.blockAt ? bot.blockAt(new Vec3(targetX, floorY, targetZ)) : null;
          const bodyBlock = bot.blockAt ? bot.blockAt(candidatePos) : null;
          const headBlock = bot.blockAt ? bot.blockAt(new Vec3(targetX, floorY + 2, targetZ)) : null;

          if (!floorBlock || floorBlock.boundingBox !== 'block') continue;
          if (['water', 'flowing_water', 'lava', 'flowing_lava'].includes(floorBlock.name)) continue;
          // Stage 5 v1.8 — unstick destinations must not be canopy:
          // landing on leaves is the stranded state being escaped
          // (H4 v1.7 on an acacia at y=74), not dry ground.
          if (opts.rejectLeaves && floorBlock.name.endsWith('_leaves')) continue;
          if (bodyBlock && ['water', 'flowing_water', 'lava', 'flowing_lava'].includes(bodyBlock.name)) continue;
          if (headBlock && ['water', 'flowing_water', 'lava', 'flowing_lava'].includes(headBlock.name)) continue;
          if (bodyBlock && bodyBlock.boundingBox === 'block') continue;
          if (headBlock && headBlock.boundingBox === 'block') continue;

          const subFloor = bot.blockAt ? bot.blockAt(new Vec3(targetX, floorY - 1, targetZ)) : null;
          if (!subFloor || subFloor.name === 'lava' || subFloor.name === 'flowing_lava') continue;

          // Must gain distance from the primary/nearest threat
          if (nearestThreat) {
            const candNearestDist = candidatePos.distanceTo(nearestThreat.position);
            if (candNearestDist <= nearestDist + 0.5) continue;
          }

          // Must not run into immediate danger reach of any threat
          let bringsCloser = false;
          for (const t of validThreats) {
            const currentDist = botPos.distanceTo(t.position);
            const candidateDist = candidatePos.distanceTo(t.position);
            const isRanged = RANGED_HOSTILES.has(t.name || t.type);
            // Stage 5 v1.5 — creeper danger reach is its blast radius,
            // not melee reach. The S4 v1.4 validation -18.77 hit (and
            // S4 v1.3's -18.9) had attacker None, bot at y~71-73 with no
            // ~22-block drop: a point-blank creeper explosion, not a
            // ledge fall. A flee destination 5 m from a creeper is still
            // inside lethal blast range, so candidates must clear 10 m
            // from any creeper (or at least gain distance, checked above).
            const dangerReach = (t.name || t.type) === 'creeper' ? 10.0 : (isRanged ? 8.0 : 4.5);

            // If candidate is within danger reach and gets closer, reject
            if (candidateDist < dangerReach && candidateDist <= currentDist) {
              bringsCloser = true;
              break;
            }
          }
          if (bringsCloser) continue;

          return candidatePos;
        }
      }
    }
  }

  // If no validated candidate found, return null to avoid moving into unvalidated hazards
  return null;
}

/**
 * Stage 5 v1.8 — dry-land recovery destination: validated dry
 * footing at any range a swim can plausibly reach, bank tops well
 * above swim level included. Used when the bot is in deep water
 * with no threat (S3 v1.7 lake loop). General mechanism: escape
 * the water first, whatever the biome or goal.
 */
function findDryLandDestination(bot, blacklist = null) {
  return findSafeFleeDestination(bot, [], 4, 24, blacklist, {
    distanceTiers: [[4, 6, 8, 10, 12, 16, 20, 24]],
    verticalOffsets: [0, 1, 2, 3, 4, 5, -1, -2],
    rejectLeaves: true,
  });
}

/**
 * Stage 5 v1.8 — unstick destination: validated dry ground the bot
 * can descend to from a treetop or climb to from a pit. H4 v1.7
 * stranded on an acacia canopy (y=74, every ground gather
 * could_not_reach_block); H2 v1.7 stranded in a pit at y=62 with
 * every target unreachable. Moving somewhere standable is the
 * recovery; the goal that was failing resumes afterwards.
 */
function findUnstickDestination(bot, blacklist = null) {
  return findSafeFleeDestination(bot, [], 6, 20, blacklist, {
    distanceTiers: [[6, 8, 10, 12, 16, 20]],
    verticalOffsets: [0, 1, -1, 2, -2, 3, -3, -4, -5, -6, -8, 4],
    rejectLeaves: true,
  });
}

/**
 * Stage 5 v1.8 — heading toward the nearest validated dry footing,
 * for swimming when no destination validates for pathfinding.
 * S3 v1.7 swam forward blind (drifting -185 -> -189, away from any
 * shore it might have reached) because forward was held with no
 * heading. Scan rings for solid floor with clear body/head space
 * and return the angle of the nearest; null if none in range.
 */
function findShoreDirection(bot) {
  const pos = bot?.entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return null;
  for (const dist of [6, 10, 14, 18, 24, 32]) {
    for (let i = 0; i < 16; i++) {
      const angle = (i / 16) * Math.PI * 2;
      const tx = Math.floor(pos.x + Math.cos(angle) * dist);
      const tz = Math.floor(pos.z + Math.sin(angle) * dist);
      for (let dy = 5; dy >= -2; dy--) {
        const floorY = Math.floor(pos.y) + dy;
        const floor = bot.blockAt(new Vec3(tx, floorY, tz));
        if (!floor || floor.boundingBox !== 'block') continue;
        if (['water', 'flowing_water', 'lava', 'flowing_lava'].includes(floor.name)) continue;
        if (floor.name.endsWith('_leaves')) continue;
        const body = bot.blockAt(new Vec3(tx, floorY + 1, tz));
        const head = bot.blockAt(new Vec3(tx, floorY + 2, tz));
        const wet = (b) => b && ['water', 'flowing_water', 'lava', 'flowing_lava'].includes(b.name);
        if (wet(body) || wet(head)) continue;
        if (body && body.boundingBox === 'block') continue;
        if (head && head.boundingBox === 'block') continue;
        return angle;
      }
    }
  }
  return null;
}

/**
 * Evaluates a serializable completion predicate descriptor against bot state.
 *
 * @param {{ type: string, value?: any, item?: string, count?: number, meleeDistance?: number, rangedDistance?: number }} predicate
 * @param {import('mineflayer').Bot} bot
 * @returns {boolean}
 */
function evaluatePredicate(predicate, bot) {
  if (!predicate) return true;
  if (predicate.type === 'food_at_least') {
    return (bot?.food ?? 20) >= (predicate.value ?? 18);
  }
  if (predicate.type === 'nutrition_reserve') {
    const items = bot?.inventory?.items?.() || [];
    return calculateHeldNutrition(items, bot) >= (predicate.value ?? 10);
  }
  if (predicate.type === 'has_item') {
    const items = bot?.inventory?.items?.() || [];
    const count = items.filter(i => i.name === predicate.item).reduce((s, i) => s + i.count, 0);
    return count >= (predicate.count ?? 1);
  }
  if (predicate.type === 'has_expendable_blocks') {
    const items = bot?.inventory?.items?.() || [];
    return getExpendableBuildingBlocks(items) >= (predicate.count ?? 25);
  }
  if (predicate.type === 'daylight') {
    const tod = bot?.time?.timeOfDay ?? 0;
    return tod >= DAWN_TIME || tod < SHELTER_PREP_TIME;
  }
  if (predicate.type === 'threat_cleared') {
    return !hasHostileThreatNearby(bot, predicate.meleeDistance || 10.0, null, predicate.rangedDistance || 16.0);
  }
  return true;
}


/**
 * Deterministic Survival Controller scoped per agent instance.
 * Manages autonomous goal progression, preemption, step budgets,
 * fine-grained failure cooldowns, and dry-run execution.
 */
class SurvivalController {
  /**
   * @param {object} params
   * @param {import('mineflayer').Bot} params.bot
   * @param {import('../actions/manager').ActionManager} params.actionManager
   * @param {object} params.primitives - { navigator, gatherer, crafter, equipper, eater, placer }
   * @param {object} params.telemetry
   * @param {FailureTracker} [params.failureTracker]
   * @param {object} [params.options]
   */
  constructor({
    bot,
    actionManager,
    primitives,
    telemetry,
    failureTracker = new FailureTracker(),
    options = {},
  }) {
    this.bot = bot;
    this.actionManager = actionManager;
    this.primitives = primitives;
    this.telemetry = telemetry;
    this.failureTracker = failureTracker;

    this.options = {
      threatDistance: null,
      criticalFood: 6,
      eatThreshold: 14,
      targetReserve: 30,
      foodReserveNutrition: 10,
      exitTimeoutMs: 60000,
      dawnWaitTimeoutMs: 10000,
      tickIntervalMs: 100,
      ...options,
    };

    /** @type {boolean} */
    this.active = false;

    /** @type {string} */
    this.primaryGoal = 'stone_pickaxe';

    /** @type {string} */
    this.status = 'idle';

    /** @type {number} */
    this.generation = 0;

    /** @type {string|null} */
    this.currentRunId = null;

    /** @type {Array<{ goal: string, args: any[], trigger: string, completionPredicate: object, controllerRunId: string }>} LIFO Goal Stack */
    this.goalStack = [];

    /** @type {NodeJS.Timeout|null} */
    this.tickTimer = null;

    /** @type {boolean} */
    this.shelterSafetyClaim = false;

    /** @type {number|null} */
    this._dawnWaitStartTime = null;

    /** @type {number} */
    this._shelteredTickCount = 0;

    this.breachDetected = false;
    // Stage 5 v1.5 — failed flee destinations are timestamped (Map
    // key -> failedAt) so entries expire. v1.4 kept them for the whole
    // run to stop re-proposing unreachable destinations (S4 v1.3), but
    // in S4 v1.4 the ever-growing blacklist may have corralled the bot:
    // every failed spot stayed banned, the valid set shrank to nearby
    // spots, and the bot ping-ponged in a ~4x4 pen for 1,197 evades.
    // 60 s expiry keeps the v1.3 protection (no instant re-proposal)
    // without permanently fencing the bot in.
    this._failedFleeTargets = new Map();
    /** Stage 5 v1.5 — flee persistence: episode start times + stand-ground window. */
    this._fleeEpisodeStarts = [];
    this._standGroundUntil = 0;
    /** Stage 5 v1.6 — swim-up (jump) held during drowning escape. */
    this._swimUpHeld = false;

    /** No-progress detector state (Stage 5 v1.1): consecutive dispatches of
     * the same plan signature that never start an action. */
    this._lastDispatchedSignature = null;
    this._noProgressStreak = 0;
    this._foodYieldUntil = 0;
    this._reserveYieldUntil = 0;
    this._instantGatherFailStreak = 0;
    this._lastDispatchedPlan = null;

    /** Stage 5 v1.7 — blocked sub-goal yielding: after acquire_food /
     * maintain_building_reserve yields, arbitration must not re-push it
     * on the very next tick (that loop is what buried stone_pickaxe in
     * S4 v1.6). Yield windows are wall-clock ms. */
    this._foodYieldUntil = 0;
    this._reserveYieldUntil = 0;
    /** Stage 5 v1.7 — consecutive instant-fail gathers across targets
     * (H2 held-out forest: 300 instant-fail gather intents in place). */
    this._instantGatherFailStreak = 0;
    /** Stage 5 v1.7 — last dispatched plan, so a drowning escape can
     * cool down the exact gather site that put the bot in the water. */
    this._lastDispatchedPlan = null;
    /** Stage 5 v1.8 — unstick relocation state: goal to resume after
     * moving to standable ground, per-run count and failed spots. */
    this._unstickResumeGoal = null;
    this._unstickCount = 0;
    this._failedUnstickTargets = new Map();

    /** Death-recovery state (Stage 5 v1.1): set on death, consumed on respawn. */
    this._diedAt = null;
    this._wasActiveAtDeath = false;
    this._resumePending = false;

    /** Bounded failed_unsafe recovery attempts (Stage 5 v1.1), per run. */
    this._unsafeRecoveryAttempts = 0;
    /** Stage 5 v1.9 — recovery strategy ladder state: strategies
     * already spent this run, so recovery never re-plans the
     * identical doomed goal (H4/H5 v1.8: both attempts burned in
     * <200 ms with zero actions dispatched). */
    this._unsafeRecoveryStrategiesUsed = new Set();
    this._recoveryDispatchBaseline = null;
    /** Stage 5 v1.9 — pre-dusk shelter-site viability check state. */
    this._siteViabilityCheckedAtTod = null;
    this._siteRelocateCount = 0;
    /** Stage 5 v1.9 — consecutive evade navigates that resolved far
     * from their destination (H4 v1.8: four instant
     * destination_distance_exceeded failures at 11.6-12.3 blocks). */
    this._evadeNavFailures = 0;

    /** Stage 4 progression milestones */
    this.milestones = {
      woodenPickaxeAchieved: false,
      stonePickaxeAchieved: false,
      foodReserveAcquired: false,
      buildingReserveAcquired: false,
      shelterEnclosed: false,
      nightSurvived: false,
      dawnExitCompleted: false,
    };
    this._recordedMilestones = new Set();

    /** Damage and Threat Emergency Tracking */
    this.damageTimeline = [];
    this._activeAggressors = new Map();
    this._lastDamageTime = 0;
    this._lastHealth = undefined;
    if (this.bot && !this.bot._activeAggressors) {
      this.bot._activeAggressors = new Set();
    }

    // Attach lifecycle listeners to cleanly stop controller on death or disconnect
    this._onDeath = () => {
      const bp = loadBlueprint();
      if (bp && bp.buildState !== 'completed') {
        bp.buildState = 'abandoned';
        saveBlueprint(bp);
      }
      this.shelterSafetyClaim = false;
      // Stage 5 v1.1 — record that a death happened while the controller
      // was running, so the respawn handler can resume the run. (A
      // completed blueprint is left alone here: validateBlueprintIdentity
      // already rejects completed/stale blueprints when the bot next plans
      // a shelter, so the old shelter is never silently reused.)
      this._diedAt = Date.now();
      this._wasActiveAtDeath = this.active;
      if (this.active) this.stop('died');
    };
    // Stage 5 v1.1 — respawn-and-resume. Mineflayer emits 'spawn' again
    // after a respawn; the controller restarts in the same run instead of
    // staying stopped. The FailureTracker counts are preserved (a fresh
    // budget per life would silently raise the per-run cap); life-scoped
    // state resets in resume().
    this._onSpawn = () => {
      if (!this._diedAt || !this._wasActiveAtDeath || this.active || this._resumePending) return;
      this._resumePending = true;
      const waitedSince = Date.now();
      const tryResume = () => {
        if (this.active) {
          this._resumePending = false;
          return;
        }
        // Wait until the bot is actually alive with health populated:
        // 'spawn' fires before the health packet arrives.
        const alive = this.bot && !this.bot.isDead && (this.bot.health ?? 0) > 0;
        if (alive) {
          this._resumePending = false;
          this.resume();
          return;
        }
        if (Date.now() - waitedSince > 10000) {
          // Respawn did not complete; give up this attempt (a later
          // spawn event can retry).
          this._resumePending = false;
          return;
        }
        const t = setTimeout(tryResume, 100);
        if (t.unref) t.unref();
      };
      tryResume();
    };
    this._onEnd = () => {
      if (this.active) this.stop('disconnected');
    };

    // Attach entityHurt listener for damage recording AND immediate reaction.
    this._onEntityHurt = (entity) => {
      if (!this.active || !this.bot) return;
      if (entity === this.bot.entity) {
        // Stage 5 v1.4 — react synchronously with the damage packet, do not
        // wait for the next 100 ms tick. S2 v1.3: 8 damage hits arrived in a
        // 31 ms wall-time burst (18:15:23.394–.425Z) while a gather was in
        // flight; the tick-start HP check alone never got a chance to
        // preempt — the connection died ~230 ms later and the harness
        // aborted on the stall. Damage can arrive faster than the tick
        // interval (and the tick loop can be frozen inside the 0A flee
        // navigate await for up to 6 s), so a real HP drop now cancels the
        // in-flight action and forces an immediate tick, which runs the
        // damage/threat preemption. Fleeing is excluded — the flee navigate
        // IS the escape, cancelling it would stop the getaway — and so are
        // shelter goals / the shelter safety claim, whose damage is owned by
        // the breach handler, not by fleeing.
        const record = this._checkAndRecordDamage('entity_hurt_event');
        // Stage 5 v1.6 — drowning burst: if the head is underwater and
        // air is draining, swim up NOW, synchronously with the damage
        // packet, and force a tick. S2 v1.5 took -2 HP hits compressed
        // into ~20 ms and died before any tick ran; waiting for the
        // tick loop is exactly what failed. The tick's drowning check
        // then routes the bot to a dry flee destination.
        if (this._drowningRisk()) {
          this._setSwimUp(true);
          if (this.currentGoal !== 'flee_threat' && this.actionManager?.isBusy) {
            this.actionManager.cancel('drowning_escape');
          }
          this._scheduleTick(0, this.currentRunId);
          return;
        }
        if (record && this.currentGoal !== 'flee_threat' && !this.shelterSafetyClaim) {
          const isShelterGoal = this.currentGoal === 'build_shelter' ||
            this.currentGoal === 'wait_out_night' ||
            this.currentGoal === 'leave_shelter';
          if (!isShelterGoal && this.actionManager?.isBusy) {
            this.actionManager.cancel('damage_received');
            this._scheduleTick(0, this.currentRunId);
          }
        }
      }
    };

    // Attach blockUpdate listener for instantaneous shelter breach detection
    this._onBlockUpdate = (oldBlock, newBlock) => {
      if (!this.active) return;
      if (this.currentGoal === 'wait_out_night' && this.shelterSafetyClaim) {
        const bp = loadBlueprint();
        if (!bp || !bp.center) return;
        const pos = newBlock?.position || oldBlock?.position;
        if (pos && isShelterCoordinate(pos, bp)) {
          if (isExitCoordinate(pos, bp)) return;
          if (!newBlock || newBlock.boundingBox !== 'block') {
            this.telemetry?.emit({
              event: 'shelter_breached',
              controllerRunId: this.currentRunId,
              generation: this.generation,
              position: { x: pos.x, y: pos.y, z: pos.z },
              oldBlock: oldBlock?.name,
              newBlock: newBlock?.name,
              reason: 'block_broken_during_night',
              // Stage 5 v1.9 — instrumentation gap: H4 v1.8's roof
              // block vanished and an enderman was identified 1 s
              // later, but the breach event recorded no actor.
              nearestHostile: this._nearestHostileTelemetry(),
            });
            this._handleShelterBreach(pos, 'block_broken_during_night', this.currentRunId);
          }
        }
      }
    };

    if (this.bot && typeof this.bot.on === 'function') {
      this.bot.on('death', this._onDeath);
      this.bot.on('spawn', this._onSpawn);
      this.bot.on('end', this._onEnd);
      this.bot.on('blockUpdate', this._onBlockUpdate);
      this.bot.on('entityHurt', this._onEntityHurt);
    }
  }

  /**
   * Categorizes bot health into human-readable policy states.
   *
   * @param {number} [hp]
   * @returns {string}
   */
  _getHealthThresholdState(hp) {
    const health = hp ?? 20;
    if (health >= HEALTH_THRESHOLDS.OPTIMAL) return 'optimal';
    if (health > HEALTH_THRESHOLDS.SAFE_MINIMUM) return 'good';
    if (health > HEALTH_THRESHOLDS.DANGER) return 'warning';
    if (health > HEALTH_THRESHOLDS.TERMINAL_CRITICAL) return 'danger';
    return 'terminal_critical';
  }

  /**
   * Synchronizes active aggressors and purges expired entries.
   */
  _syncActiveAggressors() {
    const now = Date.now();
    for (const [key, expires] of this._activeAggressors.entries()) {
      if (now > expires) {
        this._activeAggressors.delete(key);
      }
    }
    if (this.bot) {
      if (!this.bot._activeAggressors) this.bot._activeAggressors = new Set();
      this.bot._activeAggressors.clear();
      for (const key of this._activeAggressors.keys()) {
        this.bot._activeAggressors.add(key);
      }
    }
  }

  /**
   * Stage 5 v1.5 — prune expired flee-blacklist entries (60 s). Accepts
   * the legacy Set shape (tests / older state) by converting it.
   */
  _pruneFleeBlacklist(now = Date.now()) {
    if (this._failedFleeTargets instanceof Set) {
      const converted = new Map();
      for (const k of this._failedFleeTargets) converted.set(k, now);
      this._failedFleeTargets = converted;
    }
    if (this._failedFleeTargets instanceof Map) {
      for (const [k, ts] of this._failedFleeTargets.entries()) {
        if (now - ts > 60000) this._failedFleeTargets.delete(k);
      }
    }
    return this._failedFleeTargets;
  }

  /**
   * Stage 5 v1.5 — record a flee episode and decide whether fleeing has
   * become the failure mode. S4 v1.4: the v1.4 guard fixed the trigger
   * but not persistence — mobs persistently chased, the bot fled,
   * resumed, immediately re-fled (threat still within 10 m), 1,197
   * evades, no work done all day. Three flee episodes inside 90 s
   * without the threat clearing means fleeing is not working: enter a
   * 60 s stand-ground window (resume work, attack melee threats in
   * reach, flee only for a creeper or at low health — see the trigger
   * guards). Returns true when stand-ground was entered.
   */
  _noteFleeEpisode(now = Date.now()) {
    this._fleeEpisodeStarts = (this._fleeEpisodeStarts || []).filter(t => now - t < 90000);
    this._fleeEpisodeStarts.push(now);
    if (this._fleeEpisodeStarts.length >= 3) {
      this._standGroundUntil = now + 60000;
      this._fleeEpisodeStarts = [];
      this.telemetry?.emit({
        event: 'controller_stand_ground',
        controllerRunId: this.currentRunId,
        generation: this.generation,
        reason: 'flee_persistence',
        standGroundMs: 60000,
      });
      return true;
    }
    return false;
  }

  /** Stage 5 v1.5 — is the stand-ground window active and safe to honour? */
  _standGroundActive(threats) {
    if (!this._standGroundUntil || Date.now() >= this._standGroundUntil) return false;
    // Never stand ground at low health, and never against a creeper:
    // a creeper blast is the one hit fleeing reliably prevents
    // (S4 v1.4 validation -18.77, attacker None — point-blank creeper).
    if ((this.bot.health ?? 20) <= HEALTH_THRESHOLDS.DANGER) return false;
    const pos = this.bot.entity?.position;
    if (pos && (threats || []).some(t => (t.name || t.type) === 'creeper' && pos.distanceTo(t.position) <= 7)) return false;
    return true;
  }

  /**
   * Stage 5 v1.7 — cool down the gather site that put the bot in the
   * water. S2 v1.6: drowning escape worked once, the planner then
   * re-sent the bot to the SAME water stone site, and it drowned.
   * The site (exact target key + its column, both consulted by
   * findExposedStone / findSafeBlock) is cooled down for 10 minutes
   * — effectively the rest of the morning — so the next stone search
   * picks somewhere else. General rule: a site that nearly drowned
   * the bot is not retried today, whatever the biome.
   */
  _coolDownDrowningSite() {
    const plan = this._lastDispatchedPlan;
    if (!plan || plan.action !== 'gather') return;
    if (plan.targetKey) {
      this.failureTracker.recordFailure(plan.targetKey, 'drowning_escape_at_site', 600000);
    }
    const arg = plan.args?.[0];
    if (arg && typeof arg.x === 'number' && typeof arg.z === 'number') {
      const colKey = `gather:col:${Math.floor(arg.x)},${Math.floor(arg.z)}`;
      this.failureTracker.recordFailure(colKey, 'drowning_escape_at_site', 600000);
    }
    this.telemetry?.emit({
      event: 'controller_drowning_site_cooldown',
      controllerRunId: this.currentRunId,
      generation: this.generation,
      targetKey: plan.targetKey || null,
      reason: plan.reason || null,
    });
  }

  /**
   * Stage 5 v1.6 — is the bot's head underwater? Eye height is ~1.62,
   * so the head block is floor(y + 1.62). Drowning damage only starts
   * once air runs out, so head-in-water is the early signal; damage
   * events are the late one (S2 drowned at (9.5,58,28.5) in v1.2,
   * v1.3 and v1.5, with damage arriving as a wall-time burst that
   * outran the 100 ms tick loop and the v1.4 synchronous hurt handler
   * alike — by the time HP drops in a burst, there may be no tick
   * left to react in).
   */
  _isHeadInWater() {
    const pos = this.bot?.entity?.position;
    if (!pos || typeof this.bot.blockAt !== 'function') return false;
    const head = this.bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y + 1.62), Math.floor(pos.z)));
    return Boolean(head && (head.name === 'water' || head.name === 'flowing_water'));
  }

  /**
   * Stage 5 v1.6 — drowning risk: head underwater AND air actually
   * draining (oxygenLevel < 20, mineflayer's breath plugin) or HP
   * already dropping. Head-in-water alone can be a brief dip while
   * pathing through a stream, which must not abort every action; air
   * below full means the bot is staying under.
   */
  _drowningRisk() {
    if (!this._isHeadInWater()) return false;
    const oxygen = this.bot?.oxygenLevel;
    if (typeof oxygen === 'number' && oxygen < 20) return true;
    const recentDamage = this._lastDamageTime && (Date.now() - this._lastDamageTime < 2500);
    return Boolean(recentDamage);
  }

  /**
   * Stage 5 v1.8 — standing/swimming in a real body of water (feet
   * and below-feet both water), as opposed to a one-block stream.
   * Passive goals must not idle here: S3 v1.7 observe_daylight
   * treaded a desert lake all afternoon. A shallow stream at a
   * shelter door is not this.
   */
  _inDeepWater() {
    const pos = this.bot?.entity?.position;
    if (!pos || typeof this.bot.blockAt !== 'function') return false;
    const wet = (b) => Boolean(b && (b.name === 'water' || b.name === 'flowing_water'));
    const feet = this.bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)));
    const below = this.bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y) - 1, Math.floor(pos.z)));
    return wet(feet) && wet(below);
  }

  /** Stage 5 v1.6 — hold/release swim-up (jump) control. */
  _setSwimUp(held) {
    if (held === Boolean(this._swimUpHeld)) return;
    this._swimUpHeld = held;
    try { this.bot?.setControlState?.('jump', held); } catch {}
  }

  /**
   * Finds nearby hostile threats, including active aggressors and ranged mobs.
   *
   * @param {number} [maxDist=18.0]
   * @returns {Array<object>}
   */
  _getNearbyThreats(maxDist = 18.0) {
    if (!this.bot?.entity?.position) return [];
    this._syncActiveAggressors();
    const botPos = this.bot.entity.position;
    const isDaylight = this.bot.time ? (this.bot.time.timeOfDay < 12000 || this.bot.time.timeOfDay >= 23000) : false;
    const threats = Object.values(this.bot.entities || {}).filter(e => {
      if (!e || !e.position || e === this.bot.entity) return false;
      const type = e.name || e.type;
      const isRanged = RANGED_HOSTILES.has(type);
      const isMelee = MELEE_HOSTILES.has(type);
      if (!isRanged && !isMelee) return false;
      const d = botPos.distanceTo(e.position);
      const isAggressor = Boolean(
        this.bot._activeAggressors && (this.bot._activeAggressors.has(e.id) || this.bot._activeAggressors.has(type))
      );
      // Spiders are neutral in daylight unless provoked or within 3m
      if ((type === 'spider' || type === 'cave_spider') && isDaylight && !isAggressor) {
        return d <= 3.0;
      }
      if (isMelee && Math.abs(botPos.y - e.position.y) > 4.5) {
        return false;
      }
      // Stage 5 v1.5 — creepers are detected further out (12 m): the
      // guard must react BEFORE the fuse starts (~3 m, 1.5 s to blast).
      // S4 v1.4 validation took -18.77 in one hit with no attacker
      // recorded — by the time damage registers, a creeper has already
      // detonated. Other melee hostiles keep the 10 m cap.
      if (type === 'creeper') return d <= Math.min(12.0, Math.max(maxDist, 12.0));
      // Stage 5 v1.6 — melee detection widens at low health. The 10 m
      // melee cap meant the low-HP imminent-radius widening in the
      // flee triggers could never fire for a melee mob: a husk at
      // 13 m was not even a tracked threat, so a hurt bot resumed
      // gathering beside it (S3 v1.5 husk kill after dawn exit).
      // Healthy bots keep the 10 m cap (night flee behaviour
      // unchanged); at HP <= 14 melee hostiles are tracked to 16 m.
      const meleeCap = (this.bot.health ?? 20) <= HEALTH_THRESHOLDS.SAFE_MINIMUM ? 16.0 : 10.0;
      return d <= (isRanged ? Math.max(16.0, maxDist) : meleeCap);
    });
    return threats.sort((a, b) => botPos.distanceTo(a.position) - botPos.distanceTo(b.position));
  }

  /**
   * Health-Aware Damage Detection & Telemetry Recording.
   * Records attacker, damage amount, position, time, current goal, and nearby threats.
   *
   * @param {string} [reason='tick_check']
   * @param {object} [forcedAttacker=null]
   * @returns {object|null}
   */
  _checkAndRecordDamage(reason = 'tick_check', forcedAttacker = null) {
    if (!this.bot) return null;
    const currentHealth = this.bot.health ?? 20;
    if (this._lastHealth === undefined) {
      this._lastHealth = currentHealth;
      return null;
    }

    if (currentHealth < this._lastHealth) {
      const damageAmount = this._lastHealth - currentHealth;
      const prevHealth = this._lastHealth;
      this._lastHealth = currentHealth;
      this._lastDamageTime = Date.now();
      // Immediately clear flee cooldown on damage so the agent can react
      this._fleeCooldownUntil = 0;

      let attacker = forcedAttacker;
      const threats = this._getNearbyThreats(18.0);
      if (!attacker && threats.length > 0) {
        attacker = threats[0];
      }

      if (attacker) {
        const attackerId = attacker.id || attacker.name || 'unknown';
        this._activeAggressors.set(attackerId, Date.now() + 60000);
        if (attacker.name) this._activeAggressors.set(attacker.name, Date.now() + 60000);
        this._syncActiveAggressors();
      }

      const botPos = this.bot.entity?.position;
      const damageRecord = {
        timestamp: new Date().toISOString(),
        timeOfDay: this.bot.time?.timeOfDay ?? null,
        worldAge: this.bot.time?.age ?? null,
        controllerRunId: this.currentRunId,
        generation: this.generation,
        currentGoal: this.currentGoal,
        damageAmount: Math.round(damageAmount * 100) / 100,
        previousHealth: Math.round(prevHealth * 100) / 100,
        currentHealth: Math.round(currentHealth * 100) / 100,
        position: botPos ? {
          x: Math.round(botPos.x * 100) / 100,
          y: Math.round(botPos.y * 100) / 100,
          z: Math.round(botPos.z * 100) / 100,
        } : null,
        attacker: attacker ? {
          id: attacker.id,
          name: attacker.name || attacker.type || 'unknown',
          position: attacker.position ? {
            x: Math.round(attacker.position.x * 100) / 100,
            y: Math.round(attacker.position.y * 100) / 100,
            z: Math.round(attacker.position.z * 100) / 100,
          } : null,
          distance: attacker.position && botPos
            ? Math.round(botPos.distanceTo(attacker.position) * 100) / 100
            : null,
        } : null,
        nearbyThreats: threats.map(t => ({
          id: t.id,
          name: t.name || t.type,
          distance: t.position && botPos ? Math.round(botPos.distanceTo(t.position) * 100) / 100 : null,
        })),
        reason,
        healthState: this._getHealthThresholdState(currentHealth),
      };

      this.damageTimeline.push(damageRecord);

      this.telemetry?.emit({
        event: 'damage_taken',
        controllerRunId: this.currentRunId,
        generation: this.generation,
        ...damageRecord,
      });

      return damageRecord;
    }

    this._lastHealth = currentHealth;
    return null;
  }

  /** Stage 5 v1.9 — nearest hostile for breach telemetry. */
  _nearestHostileTelemetry() {
    try {
      const threats = this._getNearbyThreats(18.0);
      if (!threats.length || !this.bot?.entity?.position) return null;
      const t = threats[0];
      return {
        name: t.name || t.type || 'unknown',
        distance: Math.round(this.bot.entity.position.distanceTo(t.position) * 100) / 100,
      };
    } catch {
      return null;
    }
  }

  /**
   * Stage 5 v1.9 — is a night breach a small repair rather than a
   * structural loss? H4 v1.8 held-out savanna: one roof block
   * removed at TOD 22699 from a 24/25-intact shelter, bot inside
   * holding materials — and the controller went terminal in 64 ms
   * because recovery re-planned build_shelter inside the planner's
   * deadline window. Repair is viable when the bot is inside, the
   * interior is clear, few coordinates are missing, nothing foreign
   * occupies the footprint, and held material covers the gap.
   */
  _shelterRepairViable(bp) {
    if (!bp || !this.bot?.blockAt) return null;
    if (!['enclosed', 'waiting'].includes(bp.buildState)) return null;
    const audit = auditEnclosure(this.bot, bp);
    if (!audit.playerInside || !audit.interiorClear) return null;
    if (audit.missingCoordinates.length === 0 || audit.missingCoordinates.length > 6) return null;
    if (audit.foreignBlocks.length > 0) return null;
    const items = this.bot.inventory?.items?.() || [];
    if (getExpendableBuildingBlocks(items) < audit.missingCoordinates.length) return null;
    return audit;
  }

  /**
   * Explicit state transition handling when a shelter breach occurs.
   *
   * @param {import('vec3').Vec3|object} [pos]
   * @param {string} [reason='shelter_breached']
   * @param {string} [runId]
   */
  _handleShelterBreach(pos, reason = 'shelter_breached', runId = this.currentRunId) {
    this.shelterSafetyClaim = false;
    this.breachDetected = true;
    const timeOfDay = this.bot?.time?.timeOfDay ?? 0;
    const isNight = timeOfDay >= 12000 && timeOfDay < 23000;

    const bp = loadBlueprint();
    if (bp && Array.isArray(bp.verifiedCoordinates) && pos) {
      const posKey = `${pos.x},${pos.y},${pos.z}`;
      bp.verifiedCoordinates = bp.verifiedCoordinates.filter(c => c !== posKey);
      if (Array.isArray(bp.requiredCoordinates)) {
        const rc = bp.requiredCoordinates.find(c => c.x === pos.x && c.y === pos.y && c.z === pos.z);
        if (rc) rc.verified = false;
      }
      saveBlueprint(bp);
    }

    if (!isNight && timeOfDay < 12000) {
      // Before dusk: transition to build_shelter for bounded repair
      this.currentGoal = 'build_shelter';
      this._scheduleTick(0, runId);
    } else {
      // Stage 5 v1.9 — night breach = repair first, recovery ladder
      // second, terminal last. The repair path goes through the
      // recovery ladder's repair_shelter strategy so it is bounded
      // and recorded like every other strategy; only when the
      // ladder is exhausted does the controller go terminal.
      if (this._attemptUnsafeRecovery(runId, 'shelter_breach_night')) return;
      this.status = 'failed_unsafe';
      this.active = false;
      this.telemetry?.emit({
        event: 'shelter_breach_terminal',
        controllerRunId: runId,
        reason: 'breach_during_night_unrecoverable',
        timeOfDay,
      });
    }
  }

  /**
   * Stage 5 v1.9 — recovery strategy ladder (replaces the v1.1
   * bounded re-plan). Diagnosis of v1.8: recovery fired in exactly
   * 2 of 10 runs (H4/H5 held-out) and both terminaled; 0 of 4
   * attempts produced an action, because recovery re-planned the
   * identical goal with the same blacklists/deadline/site state and
   * the planner returned the identical deterministic failure
   * instantly. At night it was structural: recovery set goal
   * build_shelter for TOD in [10000, 23000) while the planner
   * deadline refuses build_shelter in [12000, 23000) — terminal by
   * construction, however healthy the bot.
   *
   * Now each attempt is a genuinely different strategy, spent once
   * per run, ordered by context:
   *   repair_shelter       — re-place missing blocks in the existing
   *                          enclosed shelter (night breach).
   *   degraded_enclosure   — build a minimal enclosure where the
   *                          bot stands (proper site unreachable /
   *                          none reachable by dusk).
   *   replan_primary       — daylight: abandon blueprint, clear
   *                          stack, resume primary goal (the v1.1
   *                          behaviour, which demonstrably worked in
   *                          daylight when the re-plan was not doomed).
   *   unstick_then_primary — daylight: the place is wrong, move to
   *                          standable ground, then primary goal.
   *   wait_for_dawn        — last rung at dusk/night: wait in place
   *                          (inside the shelter if enclosed, else
   *                          outdoors with flee/eat still live)
   *                          instead of terminal observing.
   * A zero-action identical failure cannot repeat: the strategy
   * that produced it is already spent, so the next call escalates.
   * The ladder is finite, so it cannot loop forever — that is what
   * the old bound was for. Returns true when a strategy started;
   * false when the ladder is exhausted and the caller goes terminal.
   *
   * @param {string} runId
   * @param {string} trigger - what put the controller into failed_unsafe.
   * @returns {boolean}
   */
  _attemptUnsafeRecovery(runId, trigger) {
    const rid = runId || this.currentRunId;
    if (!rid) return false;
    if (!this._unsafeRecoveryStrategiesUsed) this._unsafeRecoveryStrategiesUsed = new Set();
    const used = this._unsafeRecoveryStrategiesUsed;
    const tod = this.bot?.time?.timeOfDay ?? 0;
    const isNight = tod >= SHELTER_DEADLINE && tod < DAWN_TIME;
    const isDuskPrep = tod >= SHELTER_PREP_TIME && tod < SHELTER_DEADLINE;
    const bp = loadBlueprint();
    const items = this.bot?.inventory?.items?.() || [];
    const expendable = getExpendableBuildingBlocks(items);
    const shelterTrigger = /shelter|breach|exit_blocked|no_safe_site|no_reachable_site|enclosure|degraded|repair/.test(trigger || '');

    const strategies = [];
    if (this._shelterRepairViable(bp)) strategies.push('repair_shelter');
    if ((isNight || isDuskPrep) && expendable >= 4 && !bp?.degraded) strategies.push('degraded_enclosure');
    if (!isNight && !isDuskPrep) strategies.push('replan_primary', 'unstick_then_primary');
    if (isDuskPrep && !shelterTrigger) strategies.push('replan_primary');
    if (isNight || isDuskPrep) strategies.push('wait_for_dawn');
    if (!isNight && !isDuskPrep && shelterTrigger) strategies.push('wait_for_dawn');

    // wait_for_dawn is the last rung: once spent, the ladder is
    // exhausted whatever the next trigger claims to be.
    if (used.has('wait_for_dawn')) return false;
    const strategy = strategies.find(st => !used.has(st));
    if (!strategy) return false;
    used.add(strategy);
    this._unsafeRecoveryAttempts = (this._unsafeRecoveryAttempts || 0) + 1;
    this._recoveryDispatchBaseline = this.failureTracker?.getDispatchedActions?.() ?? null;

    this.goalStack = [];
    this.currentRunId = rid;
    this.active = true;
    this.status = 'running';
    this.shelterSafetyClaim = false;

    if (strategy === 'repair_shelter') {
      // Keep the enclosed blueprint; planner repair mode places the
      // missing coordinates and completion returns to wait_out_night.
      this.currentGoal = 'build_shelter';
    } else if (strategy === 'degraded_enclosure') {
      const material = selectShelterMaterial(items, 25);
      const degraded = createDegradedEnclosureBlueprint(this.bot, material, {
        server: getServerFingerprint(this.bot),
        dimension: this.bot?.game?.dimension || 'overworld',
        mcVersion: this.bot?.version || '1.20',
      });
      if (!degraded) {
        // Cannot even site a degraded enclosure (no position):
        // escalate immediately rather than counting a non-attempt.
        return this._attemptUnsafeRecovery(rid, trigger);
      }
      saveBlueprint(degraded);
      this.currentGoal = 'build_shelter';
    } else if (strategy === 'replan_primary') {
      if (bp && bp.buildState !== 'completed' && bp.buildState !== 'enclosed' && bp.buildState !== 'waiting') {
        bp.buildState = 'abandoned';
        saveBlueprint(bp);
      }
      this.currentGoal = this.primaryGoal || 'stone_pickaxe';
    } else if (strategy === 'unstick_then_primary') {
      this._unstickResumeGoal = this.primaryGoal || 'stone_pickaxe';
      this.currentGoal = 'unstick_relocate';
    } else if (strategy === 'wait_for_dawn') {
      // Inside an enclosed/waiting shelter, wait_out_night is the
      // right goal (no fleeing out of cover); outdoors, wait_for_dawn
      // keeps threat/damage preemption live.
      const insideShelter = bp && ['enclosed', 'waiting'].includes(bp.buildState) &&
        auditEnclosure(this.bot, bp).playerInside;
      this.currentGoal = insideShelter ? 'wait_out_night' : 'wait_for_dawn';
    }

    this.telemetry?.emit({
      event: 'controller_unsafe_recovery',
      controllerRunId: rid,
      generation: this.generation,
      trigger,
      strategy,
      attempt: this._unsafeRecoveryAttempts,
      maxAttempts: strategies.length,
      goal: this.currentGoal,
      timeOfDay: tod,
      expendableBlocks: expendable,
      health: this.bot?.health ?? null,
    });
    this._scheduleTick(0, rid);
    return true;
  }

  /**
   * Starts the controller with the specified goal.
   *
   * @param {string} [goal='wooden_pickaxe']
   * @param {object} [runOptions]
   * @param {boolean|string} [runOptions.dryRun=false] - false | 'simulate' | 'step' | true
   * @param {boolean} [runOptions.preserveBudget=false] - Stage 5 v1.1: when
   *   restarting after a reconnect, keep the FailureTracker counts instead
   *   of resetting them — the budget is per run, and a reconnect must not
   *   silently grant a fresh allowance. (Death-resume uses resume(),
   *   which never resets the tracker.)
   * @returns {Promise<object>|object}
   */
  async start(goal = 'wooden_pickaxe', runOptions = {}) {
    // If already active, stop previous run first
    if (this.active) {
      await this.stop('restarted');
    }

    // Reset FailureTracker and run-scoped state (unless this is a
    // reconnect restart preserving the per-run budget — see above).
    if (!runOptions.preserveBudget && this.failureTracker && typeof this.failureTracker.reset === 'function') {
      this.failureTracker.reset();
    }
    this.milestones = {
      woodenPickaxeAchieved: false,
      stonePickaxeAchieved: false,
      foodReserveAcquired: false,
      buildingReserveAcquired: false,
      shelterEnclosed: false,
      nightSurvived: false,
      dawnExitCompleted: false,
    };
    this._recordedMilestones = new Set();
    this._dawnWaitStartTime = null;
    this._shelteredTickCount = 0;
    this._fleeAttemptCount = 0;
    this._failedFleeTargets = new Map();
    this._fleeEpisodeStarts = [];
    this._standGroundUntil = 0;
    this.breachDetected = false;
    this._lastDispatchedSignature = null;
    this._noProgressStreak = 0;
    this._foodYieldUntil = 0;
    this._reserveYieldUntil = 0;
    this._instantGatherFailStreak = 0;
    this._lastDispatchedPlan = null;
    this._diedAt = null;
    this._wasActiveAtDeath = false;
    this._resumePending = false;
    this._unsafeRecoveryAttempts = 0;
    this._unsafeRecoveryStrategiesUsed = new Set();
    this._recoveryDispatchBaseline = null;
    this._siteViabilityCheckedAtTod = null;
    this._siteRelocateCount = 0;
    this._evadeNavFailures = 0;
    this.goalStack = [];
    this._resetRunScopedBotCounters(); // Stage 5 v2.0 (L4)
    this._installProcessErrorHandler(); // Stage 5 v2.0 (M1)

    // Validate any persisted blueprint identity
    const existingBp = loadBlueprint();
    if (existingBp && existingBp.buildState !== 'completed' && existingBp.buildState !== 'abandoned') {
      if (!validateBlueprintIdentity(existingBp, this.bot)) {
        existingBp.buildState = 'abandoned';
        saveBlueprint(existingBp);
      }
    }

    this.generation += 1;
    const runId = `controller-run-${this.generation}`;
    this.currentRunId = runId;
    this.active = true;
    this.status = 'running';
    this.primaryGoal = goal;
    this.currentGoal = goal;
    this.shelterSafetyClaim = false;

    const dryRun = runOptions.dryRun ?? this.options.dryRun ?? false;

    this.telemetry?.emit({
      event: 'controller_start',
      controllerRunId: runId,
      generation: this.generation,
      goal,
      dryRun,
    });

    // 1. Dry Run: One-Step Mode
    if (dryRun === 'step') {
      const plan = GoalPlanner.planNextAction({
        bot: this.bot,
        goal,
        failureTracker: this.failureTracker,
        dryRun: true, // Stage 5 v2.0 (L4) — planning must not spend search budget
      });

      this.telemetry?.emit({
        event: 'controller_intent',
        controllerRunId: runId,
        generation: this.generation,
        goal,
        dryRun: 'step',
        simulated: false,
        plan,
      });

      this.active = false;
      this.status = 'idle';
      this.currentRunId = null;
      return { controllerRunId: runId, mode: 'step', plan };
    }

    // 2. Dry Run: Projected-State Simulation Trace
    if (dryRun === 'simulate' || dryRun === true) {
      const snap = snapshot(this.bot);
      const initialInventory = snap?.inventory || [];
      const hasCraftingTable = Boolean(this.bot?.findBlock && this.bot.findBlock({
        matching: this.bot.registry?.blocksByName?.crafting_table?.id,
        maxDistance: 24,
      }));

      const trace = GoalPlanner.simulatePlan({
        initialInventory,
        hasCraftingTable,
        goal,
        maxSteps: 30,
      });


      for (const entry of trace) {
        this.telemetry?.emit({
          event: 'controller_intent',
          controllerRunId: runId,
          generation: this.generation,
          goal,
          dryRun: 'simulate',
          simulated: true,
          ...entry,
        });
      }

      this.active = false;
      this.status = 'idle';
      this.currentRunId = null;
      return { controllerRunId: runId, mode: 'simulate', trace };
    }

    // 3. Live Autonomous Execution Loop
    this._scheduleTick(0, runId);
    return { controllerRunId: runId, status: 'running' };
  }

  /**
   * Stops the controller, clears any scheduled ticks, and settles any active action.
   *
   * @param {string} [reason='stopped']
   * @returns {Promise<void>}
   */
  async stop(reason = 'stopped') {
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }

    const prevRunId = this.currentRunId;
    this.active = false;
    this.status = reason;
    this.currentRunId = null;
    this.goalStack = [];

    if (this.actionManager && this.actionManager.isBusy) {
      this.actionManager.cancel(`controller_${reason}`);
      await this.actionManager.waitForIdle(2000);
    }

    this.telemetry?.emit({
      event: 'controller_stop',
      controllerRunId: prevRunId,
      generation: this.generation,
      reason,
      status: this.status,
    });
  }

  /**
   * Resumes autonomous execution after a respawn, in the SAME run.
   * Stage 5 v1.1 (death recovery): the bot died and respawned — inventory
   * is gone (vanilla, no keepInventory), the shelter is abandoned, and the
   * bot is back at the world spawn, so the run restarts from the primary
   * goal and re-derives progression from the post-respawn inventory.
   * Deliberately NOT a fresh start(): the FailureTracker dispatched
   * counts are preserved, so a death does not silently grant a new
   * 150-action budget per life, and the damage timeline is kept so the
   * death stays on the record. Milestones reset (the shelter/night ones
   * are void after death; the inventory-derived ones re-derive in _tick).
   *
   * @returns {object|null} Run handle, or null if the bot is not alive.
   */
  resume() {
    if (this.active) return { controllerRunId: this.currentRunId, status: 'running' };
    if (!this.bot || this.bot.isDead || (this.bot.health ?? 0) <= 0) return null;

    this._diedAt = null;
    this._wasActiveAtDeath = false;
    this._resumePending = false;

    // Reset life-scoped state (same set start() resets).
    this.milestones = {
      woodenPickaxeAchieved: false,
      stonePickaxeAchieved: false,
      foodReserveAcquired: false,
      buildingReserveAcquired: false,
      shelterEnclosed: false,
      nightSurvived: false,
      dawnExitCompleted: false,
    };
    this._recordedMilestones = new Set();
    this._dawnWaitStartTime = null;
    this._shelteredTickCount = 0;
    this._fleeAttemptCount = 0;
    this._failedFleeTargets = new Map();
    this._fleeEpisodeStarts = [];
    this._standGroundUntil = 0;
    this.breachDetected = false;
    this._lastDispatchedSignature = null;
    this._noProgressStreak = 0;
    this._foodYieldUntil = 0;
    this._reserveYieldUntil = 0;
    this._instantGatherFailStreak = 0;
    this._lastDispatchedPlan = null;
    this._unsafeRecoveryAttempts = 0;
    this._unsafeRecoveryStrategiesUsed = new Set();
    this._recoveryDispatchBaseline = null;
    this._siteViabilityCheckedAtTod = null;
    this._siteRelocateCount = 0;
    this._evadeNavFailures = 0;
    this.goalStack = [];
    this._lastHealth = undefined;
    this._lastDamageTime = 0;
    this._activeAggressors.clear();
    if (this.bot._activeAggressors) this.bot._activeAggressors.clear();
    this._resetRunScopedBotCounters(); // Stage 5 v2.0 (L4) — new life, fresh search budget

    this.generation += 1;
    const runId = `controller-run-${this.generation}`;
    this.currentRunId = runId;
    this.active = true;
    this.status = 'running';
    this.currentGoal = this.primaryGoal;
    this.shelterSafetyClaim = false;

    this.telemetry?.emit({
      event: 'controller_resumed',
      controllerRunId: runId,
      generation: this.generation,
      goal: this.currentGoal,
      reason: 'respawn_after_death',
      dispatchedActionsPreserved: this.failureTracker.getDispatchedActions(),
    });

    this._scheduleTick(0, runId);
    return { controllerRunId: runId, status: 'running' };
  }

  /**
   * Records a milestone achieved and emits full telemetry payload.
   *
   * @param {string} milestoneName
   * @param {string} runId
   */
  _recordMilestone(milestoneName, runId) {
    if (milestoneName === 'wooden_pickaxe') this.milestones.woodenPickaxeAchieved = true;
    if (milestoneName === 'stone_pickaxe') this.milestones.stonePickaxeAchieved = true;
    if (milestoneName === 'building_reserve_acquired') this.milestones.buildingReserveAcquired = true;
    if (milestoneName === 'food_reserve_acquired') this.milestones.foodReserveAcquired = true;
    if (milestoneName === 'shelter_enclosed') this.milestones.shelterEnclosed = true;
    if (milestoneName === 'dawn_exit_completed') this.milestones.dawnExitCompleted = true;
    if (milestoneName === 'night_survived') {
      if (this.breachDetected) return;
      this.milestones.nightSurvived = true;
    }

    if (this._recordedMilestones.has(milestoneName)) return;
    this._recordedMilestones.add(milestoneName);

    this.telemetry?.emit({
      event: 'milestone_achieved',
      controllerRunId: runId,
      generation: this.generation,
      milestone: milestoneName,
      timestamp: new Date().toISOString(),
      worldAge: this.bot?.time?.age ?? null,
      timeOfDay: this.bot?.time?.timeOfDay ?? null,
      position: this.bot?.entity?.position ? {
        x: Math.round(this.bot.entity.position.x * 10) / 10,
        y: Math.round(this.bot.entity.position.y * 10) / 10,
        z: Math.round(this.bot.entity.position.z * 10) / 10,
      } : null,
      health: this.bot?.health ?? null,
      food: this.bot?.food ?? null,
      saturation: this.bot?.foodSaturation ?? null,
      currentGoal: this.currentGoal,
      goalStackDepth: this.goalStack ? this.goalStack.length : 0,
    });
  }

  /**
   * Internal scheduler for controller ticks bound to a specific generation token.
   *
   * @param {number} delayMs
   * @param {string} runId
   */
  _scheduleTick(delayMs, runId) {
    if (!this.active || this.currentRunId !== runId) return;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
    }
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      this._tick(runId);
    }, delayMs);
    if (this.tickTimer.unref) this.tickTimer.unref();
  }

  /**
   * Stage 5 v2.0 (review M1) — tick error containment. _tick runs
   * from a setTimeout callback and _dispatchAction is deliberately
   * not awaited; both are async with (previously) no surrounding
   * try/catch and no process unhandledRejection handler anywhere,
   * so one TypeError in ~1,540 lines of tick logic (planner, sync
   * blueprint I/O, mineflayer lookups) killed the whole process —
   * auto-reconnect cannot cover a dead process. Now: a tick
   * exception emits controller_error telemetry (the H1 lifecycle
   * gate fails on it, so the run is honestly failed, not silently
   * passed), reschedules the tick, and only stops the controller
   * cleanly after 5 consecutive tick errors (a persistent fault,
   * not a transient one). Trade-off: containing errors can mask a
   * bug that would have crashed loudly — mitigated by the
   * telemetry event + gate failure + consecutive-error stop.
   */
  async _tick(runId) {
    try {
      await this._tickInner(runId);
      this._consecutiveTickErrors = 0;
    } catch (err) {
      this._consecutiveTickErrors = (this._consecutiveTickErrors || 0) + 1;
      this.telemetry?.emit({
        event: 'controller_error',
        controllerRunId: runId,
        generation: this.generation,
        source: 'tick',
        error: err?.message || String(err),
        stack: err?.stack || null,
        consecutiveErrors: this._consecutiveTickErrors,
      });
      console.error(`[SurvivalController] tick error (${this._consecutiveTickErrors} consecutive):`, err);
      if (!this.active || this.currentRunId !== runId) return;
      if (this._consecutiveTickErrors >= 5) {
        await this.stop('controller_error');
        return;
      }
      this._scheduleTick(500, runId);
    }
  }

  /**
   * Stage 5 v2.0 (review L4) — reset run/day-scoped bot counters.
   * _exploreForWoodAttempts/_exploreWaterSkips limited wood search
   * to 8 legs per CONNECTION (never reset by start/resume/dawn, so
   * after a death or on day two there was no search budget left);
   * _minedColumns grew for the life of the connection. These are
   * per-run/per-day budgets, so start(), resume() and dawn reset
   * them. Stone-relocate counters are the same class and reset too.
   */
  _resetRunScopedBotCounters() {
    if (!this.bot) return;
    this.bot._exploreForWoodAttempts = 0;
    this.bot._exploreWaterSkips = 0;
    this.bot._stoneRelocateAttempts = 0;
    this.bot._stoneRelocateWaterSkips = 0;
    this.bot._stoneRelocateDawnReset = false;
    this.bot._minedColumns = new Set();
    this._unstickCount = 0;
    this._relocateLegCount = 0;
    this._consecutiveTickErrors = 0;
  }

  /**
   * Stage 5 v2.0 (review M1) — process-level unhandledRejection
   * handler, installed once. Previously nothing registered one, so
   * Node's default (process exit) applied to any rejection escaping
   * the tick/dispatch containment — no telemetry, no evidence, bot
   * dead. This handler logs, emits controller_error (lifecycle
   * gate fails the run honestly) and stops the controller cleanly
   * instead of exiting: the harness must survive to write its
   * evidence, and auto-reconnect/main can decide what happens
   * next. Trade-off vs exiting: a wedged process could linger —
   * bounded by the harness timeout and the controller stop.
   */
  _installProcessErrorHandler() {
    if (SurvivalController._processErrorHandlerInstalled) return;
    SurvivalController._processErrorHandlerInstalled = true;
    process.on('unhandledRejection', (err) => {
      console.error('[SurvivalController] unhandled rejection contained:', err);
      try {
        this.telemetry?.emit({
          event: 'controller_error',
          controllerRunId: this.currentRunId,
          generation: this.generation,
          source: 'unhandled_rejection',
          error: err?.message || String(err),
          stack: err?.stack || null,
        });
      } catch { /* telemetry must not throw inside the handler */ }
      if (this.active) {
        this.stop('controller_error').catch(() => {});
      }
    });
  }

  /**
   * Main controller execution tick.
   *
   * @param {string} runId
   */
  async _tickInner(runId) {
    if (!this.active || this.currentRunId !== runId) return;

    // Stage 5 v2.0 (L4) — dawn transition resets per-day search
    // budgets (see _resetRunScopedBotCounters). TOD wraps through
    // 23000 (dawn) to 0; a large backward jump in TOD is a new day.
    const todNow = this.bot?.time?.timeOfDay;
    if (typeof todNow === 'number') {
      if (typeof this._lastTod === 'number' && todNow < this._lastTod - 12000) {
        this._resetRunScopedBotCounters();
        this.telemetry?.emit({
          event: 'controller_day_reset',
          controllerRunId: runId,
          generation: this.generation,
          timeOfDay: todNow,
        });
      }
      this._lastTod = todNow;
    }

    this._syncActiveAggressors();
    const damageRecord = this._checkAndRecordDamage('tick');
    const tookDamage = Boolean(damageRecord || (this._lastDamageTime && Date.now() - this._lastDamageTime < 2500));

    // Stage 5 v1.6 — drowning escape, checked every tick BEFORE the
    // busy branch, on head-in-water + draining air rather than on
    // damage alone. S2 drowned at the same forest spot in v1.2, v1.3
    // and v1.5: the bot walked down a slope into deep water while
    // gathering stone and damage arrived as a burst that beat both
    // the tick loop and the synchronous hurt handler. Air draining is
    // detectable seconds before HP drops, so: hold swim-up, cancel
    // whatever non-flee action walked the bot in, and route to
    // flee_threat, whose destination picker already rejects water
    // footing — the escape goes to dry land. Shelter goals keep their
    // goal (a flooded shelter is the breach handler's problem) but
    // still swim up. Jump is released as soon as the head is clear.
    if (this._drowningRisk()) {
      this._setSwimUp(true);
      const shelterGoal = this.currentGoal === 'build_shelter' ||
        this.currentGoal === 'wait_out_night' ||
        this.currentGoal === 'leave_shelter';
      if (!shelterGoal && this.currentGoal !== 'flee_threat') {
        this._coolDownDrowningSite();
        if (this.actionManager?.isBusy) this.actionManager.cancel('drowning_escape');
        this.goalStack.push({
          goal: this.currentGoal,
          args: [],
          trigger: 'drowning_escape',
          completionPredicate: { type: 'damage_cleared' },
          controllerRunId: runId,
        });
        this.telemetry?.emit({
          event: 'controller_drowning_escape',
          controllerRunId: runId,
          generation: this.generation,
          oxygenLevel: this.bot?.oxygenLevel ?? null,
          health: this.bot?.health ?? null,
        });
        this.currentGoal = 'flee_threat';
        this._fleeAttemptCount = 0;
        this._scheduleTick(0, runId);
        return;
      }
    } else if (!this._isHeadInWater()) {
      if (this._swimUpHeld) this._setSwimUp(false);
      if (this._swimForwardHeld) {
        this._swimForwardHeld = false;
        try { this.bot?.setControlState?.('forward', false); } catch {}
      }
    }

    // Stage 5 v1.8 — dry-land recovery: a passive goal must not
    // idle in deep water. S3 v1.7: relocation legs ended swimming,
    // stone search found nothing, goal switched to observe_daylight,
    // and the bot treaded the lake through 61 drowning escapes
    // (each flee exhausted its attempts and resumed observing still
    // in the water) until it died unsheltered. Drowning escape only
    // fires once air drains; treading at the surface refills air, so
    // the loop never broke. If a passive goal finds itself in deep
    // water, escape to dry land first, then resume.
    if (!this.actionManager?.isBusy &&
        (this.currentGoal === 'observe_daylight' || this.currentGoal === 'failed_unsafe') &&
        this._inDeepWater()) {
      this.goalStack.push({
        goal: this.currentGoal,
        args: [],
        trigger: 'dry_land_recovery',
        completionPredicate: { type: 'damage_cleared' },
        controllerRunId: runId,
      });
      this.telemetry?.emit({
        event: 'controller_dry_land_recovery',
        controllerRunId: runId,
        generation: this.generation,
        from: this.currentGoal,
      });
      this.currentGoal = 'flee_threat';
      this._fleeAttemptCount = 0;
      this._scheduleTick(0, runId);
      return;
    }

    // 1. Single-Flight Concurrency Guarantee: Yield if action is in progress, but preempt on urgent danger
    if (this.actionManager && this.actionManager.isBusy) {
      const isShelterGoal = this.currentGoal === 'build_shelter' ||
        this.currentGoal === 'wait_out_night' ||
        this.currentGoal === 'leave_shelter';

      // Check for urgent threat or damage during in-flight actions
      if (!isShelterGoal && !this.shelterSafetyClaim && this.bot?.entities && this.bot?.entity?.position) {
        const threats = this._getNearbyThreats(14.0);

        // Stage 5 v1.4 — the SAME flee guard as 0B below: in daylight, a
        // nearby threat preempts an in-flight action ONLY if it is imminent
        // (nearest hostile within 10 m) or the bot was actually damaged.
        // This branch is the one that fired in S4 v1.3 — the 18:39:02Z
        // preemption that cancelled a craft and started the all-day flee —
        // and the first draft of Fix 2 only guarded 0B (the idle trigger),
        // so the S4 v1.4 validation run repeated the pattern within 2
        // minutes: 58 evade intents, HP 20/20 throughout, goal flee_threat
        // for the whole first 10% of the run, zero damage. A distant
        // daylight threat is not urgent danger: the action finishes, and if
        // the threat then lands a hit, tookDamage preempts immediately
        // (and Fix 4's synchronous hurt handler cancels even faster).
        const tod = this.bot?.time?.timeOfDay ?? null;
        const isDaylight = tod !== null && (tod < 12000 || tod >= 23000);
        const nearestThreatDist = threats.length > 0
          ? this.bot.entity.position.distanceTo(threats[0].position)
          : null;
        // Stage 5 v1.6 — low health widens "imminent" to the full
        // 16 m detection radius. The 10 m daylight line assumes a
        // healthy bot can afford one hit while finishing an action;
        // at HP <= 14 it cannot (S4 v1.5 died post-dawn gathering at
        // HP 7.48; S3 v1.5 was husk-killed just after dawn exit).
        // Post-dawn is not safe just because the night is survived.
        const imminentRadius = (this.bot.health ?? 20) <= HEALTH_THRESHOLDS.SAFE_MINIMUM ? 16 : 10;
        const imminentThreat = nearestThreatDist !== null && nearestThreatDist <= imminentRadius;
        // Stage 5 v1.5 — stand-ground suppresses this preemption too
        // (S4 v1.4's loop ran through BOTH triggers; guarding only the
        // idle trigger would repeat the v1.4 section-1 mistake). A
        // creeper within 7 m always preempts: flee sooner/further is
        // the chosen creeper guard — attack-and-retreat keeps the bot
        // inside blast radius while the fuse burns, and the evidence
        // hit (-18.77, attacker None) is what standing near a creeper
        // costs. _standGroundActive already returns false for that case.
        const creeperClose = threats.some(t => (t.name || t.type) === 'creeper' &&
          this.bot.entity.position.distanceTo(t.position) <= 7);
        if (!this._standGroundActive(threats) &&
            (creeperClose || tookDamage || (threats.length > 0 && (!isDaylight || imminentThreat)))) {
          const actionName = this.actionManager.currentAction?.actionName;
          const isEvading = this.currentGoal === 'flee_threat' && actionName === 'navigate';
          if (!isEvading) {
            this.telemetry?.emit({
              event: 'controller_preemption',
              controllerRunId: runId,
              generation: this.generation,
              action: actionName,
              reason: threats.length > 0 ? 'hostile_threat_nearby' : 'damage_received',
            });
            this.actionManager.cancel('hostile_threat_nearby');

            const frame = {
              goal: this.currentGoal,
              args: [],
              trigger: tookDamage ? 'damage_evasion' : 'threat_evasion',
              completionPredicate: threats.length > 0
                ? { type: 'threat_cleared', meleeDistance: 12.0, rangedDistance: 18.0 }
                : { type: 'damage_cleared' },
              controllerRunId: runId,
            };
            this.goalStack.push(frame);

            this.currentGoal = 'flee_threat';
            this._fleeAttemptCount = 0;
            this._noteFleeEpisode();
            this._scheduleTick(0, runId);
            return;
          }
        }
      }

      this._scheduleTick(100, runId);
      return;
    }

    const snap = snapshot(this.bot);

    // 2. Preemption Check: Hostile Mob Threat within danger threshold
    const threat = this.options.threatDistance
      ? snap.nearbyThreats?.find(t => t.distance <= this.options.threatDistance)
      : null;
    if (threat) {
      const bp = loadBlueprint();
      const isSheltered = (this.currentGoal === 'wait_out_night' || this.currentGoal === 'leave_shelter') &&
        bp && (bp.buildState === 'enclosed' || bp.buildState === 'waiting' || bp.buildState === 'exiting');

      if (!isSheltered || threat.distance < 0.8) {
        this.telemetry?.emit({
          event: 'controller_preemption',
          controllerRunId: runId,
          generation: this.generation,
          reason: 'blocked_by_threat',
          threat,
        });
        await this.stop('blocked_by_threat');
        return;
      }

    }

    const timeOfDay = snap.timeOfDay !== null && snap.timeOfDay !== undefined
      ? snap.timeOfDay
      : (this.bot?.time?.timeOfDay !== undefined ? this.bot.time.timeOfDay : null);

    const isShelterGoal = this.currentGoal === 'build_shelter' ||
      this.currentGoal === 'wait_out_night' ||
      this.currentGoal === 'leave_shelter';

    const items = snap.inventory || [];

    // Update Stage 4 milestones
    if (items.some(i => i.name === 'wooden_pickaxe')) {
      this._recordMilestone('wooden_pickaxe', runId);
    }
    if (items.some(i => i.name === 'stone_pickaxe')) {
      this._recordMilestone('stone_pickaxe', runId);
    }
    const currentExpendable = getExpendableBuildingBlocks(items);
    if (currentExpendable >= (this.options.targetReserve || 30)) {
      this._recordMilestone('building_reserve_acquired', runId);
    }
    const currentNutrition = calculateHeldNutrition(items, this.bot);
    if (currentNutrition >= (this.options.foodReserveNutrition || 10)) {
      this._recordMilestone('food_reserve_acquired', runId);
    }

    // 0A. Daytime Hostile Threat Evasion Active Goal Handler
    if (this.currentGoal === 'flee_threat') {
      const currentHealth = this.bot.health ?? 20;
      const threats = this._getNearbyThreats(18.0);
      const recentDamage = this._lastDamageTime && (Date.now() - this._lastDamageTime < 5000);
      const fleeAttempts = this._fleeAttemptCount || 0;
      // Stage 5 v1.6 — a drowning flee is not "cleared" while the
      // head is still underwater. S3 matrix attempt 1: threats=0 and
      // no recent damage yet, so the flee exited after one attempt,
      // resumed stone_pickaxe, re-triggered drowning escape, and
      // looped ~2x/sec in the water until the bot drowned. The
      // hazard is the water, not a mob: cleared means head clear.
      const isCleared = threats.length === 0 && !recentDamage && fleeAttempts >= 1 &&
        !this._isHeadInWater();

      // Stage 5 v1.5 — persistence cap inside one episode: 4 flee
      // navigates without the threat clearing is enough (v1.4 allowed
      // 10, then a 2 s cooldown, then re-entry — 1,197 evades in S4).
      // Exit into stand-ground instead of exhausting: resume work for
      // 60 s, attacking melee threats in reach. Low health keeps the
      // old behaviour (fleeing is still right when hurt).
      const persistenceExit = !isCleared && fleeAttempts >= 4 &&
        currentHealth > HEALTH_THRESHOLDS.SAFE_MINIMUM &&
        !this._isHeadInWater() &&
        !threats.some(t => (t.name || t.type) === 'creeper');
      if (persistenceExit) { this._noteFleeEpisode(); this._standGroundUntil = Date.now() + 60000; }
      // Stage 5 v1.8 — attempt exhaustion must not resume a passive
      // goal while the head is still underwater (S3 v1.7: 10 flee
      // attempts with no validated shore, resume observe_daylight in
      // the lake, drowning escape re-fires, 61 cycles, death).
      // Underwater, the escape continues until the head is clear;
      // the attempt counter resets so shore search keeps running.
      const exhaustedUnderwater = fleeAttempts >= 10 && this._isHeadInWater();
      if (exhaustedUnderwater) this._fleeAttemptCount = 0;
      if (isCleared || (fleeAttempts >= 10 && !this._isHeadInWater()) || persistenceExit) {
        // Stage 5 v1.4 — only clear the failed-destination blacklist when
        // the threat genuinely cleared. On exhaustion the destinations
        // FAILED (unreachable); clearing here re-proposed the same ones
        // next cycle — S4 v1.3 spun 227 evade intents re-trying unreachable
        // flee destinations all day. Keeping them blacklisted for the run
        // is safe: candidates are generated near the bot's current position,
        // so a stale entry is simply never proposed again, while a fresh
        // flee cycle is forced to pick somewhere new.
        if (isCleared && this._failedFleeTargets) this._failedFleeTargets.clear();
        this._fleeCooldownUntil = Date.now() + 2000;
        if (this.goalStack.length > 0) {
          const restored = this.goalStack.pop();
          this.currentGoal = restored.goal;
          this._fleeAttemptCount = 0;
          this.telemetry?.emit({
            event: 'controller_goal_resumed',
            controllerRunId: runId,
            generation: this.generation,
            goal: restored.goal,
            predicate: restored.completionPredicate,
            stackDepth: this.goalStack.length,
            reason: isCleared ? 'threat_cleared' : (persistenceExit ? 'flee_persistence_stand_ground' : 'flee_attempts_exhausted'),
          });
          this._scheduleTick(0, runId);
          return;
        } else {
          this.currentGoal = 'stone_pickaxe';
          this._fleeAttemptCount = 0;
          this._scheduleTick(0, runId);
          return;
        }
      }

      this._fleeAttemptCount = fleeAttempts + 1;
      // Stage 5 v1.6 — creeper flee destination is REACHABLE first,
      // far second. v1.5 sent the bot 16-24 m with a 6 s navigate
      // timeout; in S4 the navigate timed out after ~9 m and the
      // creeper detonated for -17.9 HP — a far destination the bot
      // cannot reach before the fuse (1.5 s) plus follow time is
      // worse than a nearer one it actually arrives at, because the
      // timeout stops it mid-escape. 12-16 m still clears the 10 m
      // blast-reach the destination picker enforces from any creeper,
      // the arrival range is looser (3 m: distance from the creeper
      // is the goal, not the exact spot), the timeout scales to the
      // escape (9 s), and sprint is held during the navigate. Other
      // threats keep 12-18 m / 6 s.
      const creeperThreat = threats.some(t => (t.name || t.type) === 'creeper');
      // Stage 5 v1.8 — in deep water with no threat, this flee IS
      // the dry-land recovery: use the wide shore search (closer and
      // farther tiers, bank tops to +5) instead of the threat-flee
      // tiers that found nothing from swim level in S3 v1.7.
      // Stage 5 v1.9 — evade destination range mismatch. H4 v1.8:
      // four evade navigates targeted 11.6-12.3 blocks and all
      // instant-failed destination_distance_exceeded (arrival cap
      // 2.5) without the bot moving; the picker kept proposing the
      // same ~12-block tier because the v1.5 minimum-distance floor
      // forbade anything nearer. The floor exists to clear the
      // threat trigger radius, but a nearer escape that actually
      // moves beats a far one that resolves in place: after an
      // evade navigate fails far from its destination, later
      // attempts in the episode may use nearer tiers (still gaining
      // distance from the threat, still blacklisting failures).
      const evadeOpts = (this._evadeNavFailures || 0) > 0 && !creeperThreat
        ? { distanceTiers: [[10], [8], [6]] }
        : {};
      const safeTarget = (threats.length === 0 && (this._isHeadInWater() || this._inDeepWater()))
        ? findDryLandDestination(this.bot, this._pruneFleeBlacklist())
        : findSafeFleeDestination(this.bot, threats,
            creeperThreat ? 12 : 12, creeperThreat ? 16 : 18, this._pruneFleeBlacklist(), evadeOpts);

      if (safeTarget && this.primitives?.navigator) {
        this.telemetry?.emit({
          event: 'controller_intent',
          controllerRunId: runId,
          generation: this.generation,
          action: 'navigate',
          reason: 'evade_hostile_threat',
          details: { attempt: this._fleeAttemptCount, target: safeTarget },
        });
        let navResult = null;
        const fleeRange = creeperThreat ? 3.0 : 2.0;
        const fleeTimeoutMs = creeperThreat ? 9000 : 6000;
        try {
          // Stage 5 v1.6 — sprint the escape (see destination note
          // above). Pathfinder may set sprint itself on straight
          // segments; holding it covers the rest. Released in finally
          // so normal work never inherits a stuck sprint key.
          if (creeperThreat) { try { this.bot?.setControlState?.('sprint', true); } catch {} }
          if (this.primitives.navigator.goto) {
            navResult = await this.primitives.navigator.goto({ x: safeTarget.x, y: safeTarget.y, z: safeTarget.z, range: fleeRange }, fleeTimeoutMs);
          } else if (this.primitives.navigator.navigate) {
            navResult = await this.primitives.navigator.navigate(safeTarget.x, safeTarget.y, safeTarget.z, fleeRange, fleeTimeoutMs);
          }
        } catch (err) {
          this.telemetry?.emit({
            event: 'controller_warning',
            controllerRunId: runId,
            warning: 'evasion_navigation_failed',
            error: err.message,
          });
        } finally {
          if (creeperThreat) { try { this.bot?.setControlState?.('sprint', false); } catch {} }
        }
        if (!navResult || navResult.outcome !== 'success') {
          this._pruneFleeBlacklist();
          const candKey = `${Math.floor(safeTarget.x)},${Math.floor(safeTarget.y)},${Math.floor(safeTarget.z)}`;
          this._failedFleeTargets.set(candKey, Date.now());
          if (navResult?.reason === 'destination_distance_exceeded') {
            this._evadeNavFailures = (this._evadeNavFailures || 0) + 1;
            this.telemetry?.emit({
              event: 'controller_evade_navigate_failed_far',
              controllerRunId: runId,
              generation: this.generation,
              target: safeTarget,
              details: navResult.details || null,
              evadeNavFailures: this._evadeNavFailures,
            });
          }
        } else {
          this._evadeNavFailures = 0;
        }
        if (!this.active || this.currentRunId !== runId) return;
        this._scheduleTick(100, runId);
        return;
      } else {
        // Safe destination could not be found
        // If at terminal critical health with no recovery options, enter explicit bounded critical_health_no_recovery
        if (!this._isHeadInWater() && currentHealth <= HEALTH_THRESHOLDS.TERMINAL_CRITICAL) {
          const expendable = getExpendableBuildingBlocks(items);
          const safeFood = items.find(i => SAFE_FOODS.has(i.name) && i.count > 0);
          if (!safeFood && (this.bot.food ?? 20) < HEALTH_THRESHOLDS.REGEN_FOOD_THRESHOLD && expendable < 25) {
            this.status = 'critical_health_no_recovery';
            this.active = false;
            this.telemetry?.emit({
              event: 'controller_critical_health_no_recovery',
              controllerRunId: runId,
              generation: this.generation,
              health: currentHealth,
              reason: 'flee_exhausted_at_terminal_health',
            });
            await this.stop('critical_health_no_recovery');
            return;
          }
        }

        // Avoid re-engaging threats after taking damage or when health is unsafe!
        const canDefend = currentHealth > HEALTH_THRESHOLDS.SAFE_MINIMUM && !recentDamage;
        if (canDefend) {
          const nearestThreat = threats[0];
          const dist = nearestThreat ? this.bot.entity.position.distanceTo(nearestThreat.position) : Infinity;
          if (nearestThreat && dist <= 3.5 && nearestThreat.name !== 'creeper' && typeof this.bot.attack === 'function') {
            try {
              if (typeof this.bot.lookAt === 'function') {
                const eyeY = nearestThreat.height ? nearestThreat.height * 0.8 : 1.4;
                await this.bot.lookAt(nearestThreat.position.offset(0, eyeY, 0));
              }
              this.bot.attack(nearestThreat);
            } catch {}
          }
        }

        // Stage 5 v1.6 — no validated dry destination while drowning
        // (S3 attempt 1: water hole, picker returned null repeatedly):
        // swim forward and up rather than treading water in place.
        // Forward is released by the tick's drowning check once the
        // head is clear.
        if (this._isHeadInWater()) {
          this._setSwimUp(true);
          // Stage 5 v1.8 — swim TOWARD shore, not blind forward
          // (S3 v1.7 drifted away from land holding forward with no
          // heading). If a dry footing validates anywhere in scan
          // range, face it; forward is released once the head clears.
          const shoreAngle = findShoreDirection(this.bot);
          if (shoreAngle !== null && typeof this.bot.look === 'function') {
            const pos = this.bot.entity.position;
            try {
              await this.bot.lookAt(new Vec3(
                pos.x + Math.cos(shoreAngle) * 8, pos.y + 1, pos.z + Math.sin(shoreAngle) * 8));
            } catch {}
          }
          try { this.bot?.setControlState?.('forward', true); } catch {}
          this._swimForwardHeld = true;
        }
        this.telemetry?.emit({
          event: 'controller_warning',
          controllerRunId: runId,
          generation: this.generation,
          warning: 'no_safe_flee_destination',
          threatCount: threats.length,
          reEngagePrevented: !canDefend,
        });
        if (!this.active || this.currentRunId !== runId) return;
        this._scheduleTick(500, runId);
        return;
      }
    }

    // Stage 5 v1.8 — unstick relocation. The instant-fail tripwire
    // (v1.7) stopped intent-burning, but its breakout could strand
    // the bot: H4 held-out savanna collapsed 15/15 -> 6/15 stranded
    // on an acacia canopy at y=74 (every ground gather
    // could_not_reach_block), tripwire fired 5x, final breakout from
    // maintain_building_reserve went to observe_daylight with no
    // reserve, dusk build failed, failed_unsafe, died. H2 held-out
    // forest: same shape from a pit at y=62. Breaking out to passive
    // observing with nothing is not survival — the bot is not stuck
    // on a goal, it is stuck in a PLACE. Move to validated standable
    // ground (descend from canopy, climb from pit), then resume the
    // productive goal. Bounded per run; failed spots blacklisted.
    if (this.currentGoal === 'unstick_relocate') {
      const resumeGoal = this._unstickResumeGoal || this.primaryGoal || 'stone_pickaxe';
      const now = Date.now();
      for (const [k, t] of this._failedUnstickTargets) {
        if (now - t > 120000) this._failedUnstickTargets.delete(k);
      }
      const target = findUnstickDestination(this.bot, this._failedUnstickTargets);
      this._unstickCount = (this._unstickCount || 0) + 1;
      if (target && this.primitives?.navigator && this._unstickCount <= 8) {
        this.telemetry?.emit({
          event: 'controller_unstick_relocate',
          controllerRunId: runId,
          generation: this.generation,
          attempt: this._unstickCount,
          target,
          resumeGoal,
        });
        let navResult = null;
        try {
          if (this.primitives.navigator.goto) {
            navResult = await this.primitives.navigator.goto(
              { x: target.x, y: target.y, z: target.z, range: 2 }, 20000);
          } else if (this.primitives.navigator.navigate) {
            navResult = await this.primitives.navigator.navigate(target.x, target.y, target.z, 2, 20000);
          }
        } catch (err) {
          this.telemetry?.emit({
            event: 'controller_warning',
            controllerRunId: runId,
            warning: 'unstick_navigation_failed',
            error: err.message,
          });
        }
        if (!navResult || navResult.outcome !== 'success') {
          const candKey = `${Math.floor(target.x)},${Math.floor(target.y)},${Math.floor(target.z)}`;
          this._failedUnstickTargets.set(candKey, Date.now());
        }
      } else {
        this.telemetry?.emit({
          event: 'controller_unstick_no_destination',
          controllerRunId: runId,
          generation: this.generation,
          attempt: this._unstickCount,
          resumeGoal,
        });
        // Stage 5 v2.0 — steep-terrain gathering: when local
        // unstick is exhausted (8 attempts) or finds no validated
        // destination, resuming the same goal in the same place
        // just re-fires the tripwire (S5 v1.9: tripwire/unstick
        // cycled from 15:15:42 until the budget stopped the
        // controller, bot stationary on a slope pocket). The place
        // is wrong at a larger scale than unstick searches, so
        // walk a relocation leg — 48 blocks in a rotating heading,
        // the same general mechanism as stone/wood search — then
        // resume. Bounded to 4 legs per run/day; daylight only
        // (night relocation is the recovery ladder's job).
        const todForRelocate = this.bot?.time?.timeOfDay ?? null;
        if (this.primitives?.navigator && this.bot?.entity?.position &&
            (this._relocateLegCount || 0) < 4 &&
            todForRelocate !== null && todForRelocate < 10000) {
          const headings = [{ x: 1, z: 0 }, { x: 0, z: -1 }, { x: -1, z: 0 }, { x: 0, z: 1 }];
          const leg = this._relocateLegCount || 0;
          const d = headings[leg % 4];
          const pos = this.bot.entity.position;
          const target = {
            x: Math.floor(pos.x) + d.x * 48 + 0.5,
            y: Math.floor(pos.y),
            z: Math.floor(pos.z) + d.z * 48 + 0.5,
          };
          this._relocateLegCount = leg + 1;
          this.telemetry?.emit({
            event: 'controller_relocate_leg',
            controllerRunId: runId,
            generation: this.generation,
            attempt: this._relocateLegCount,
            target,
            resumeGoal,
            reason: 'unstick_exhausted',
          });
          try {
            if (this.primitives.navigator.goto) {
              await this.primitives.navigator.goto(
                { x: target.x, y: target.y, z: target.z, range: 2 }, 60000);
            } else if (this.primitives.navigator.navigate) {
              await this.primitives.navigator.navigate(target.x, target.y, target.z, 2, 60000);
            }
          } catch (err) {
            this.telemetry?.emit({
              event: 'controller_warning',
              controllerRunId: runId,
              warning: 'relocate_leg_failed',
              error: err.message,
            });
          }
          // Fresh ground gets a fresh local-unstick budget.
          this._unstickCount = 0;
        }
      }
      if (!this.active || this.currentRunId !== runId) return;
      this._unstickResumeGoal = null;
      this.currentGoal = resumeGoal;
      this._scheduleTick(0, runId);
      return;
    }

    // 0AA. Terminal Critical Health Check: Bounded transition to critical_health_no_recovery if unrecoverable
    // Stage 5 v1.6 — never while drowning: S3 attempt 1 stopped the
    // controller critical_health_no_recovery at HP<=6 in the water
    // 3 s before death, which also disabled death-resume (controller
    // was already inactive at death, so the respawned bot idled).
    // Escaping the water is always a recovery option; the terminal
    // check can run once the head is clear.
    if (!this._isHeadInWater() && snap.health !== null && snap.health <= HEALTH_THRESHOLDS.TERMINAL_CRITICAL) {
      const currentExpendable = getExpendableBuildingBlocks(items);
      const safeFood = items.find(i => SAFE_FOODS.has(i.name) && i.count > 0);
      const bp = loadBlueprint();
      const isEnclosed = bp && (bp.buildState === 'enclosed' || bp.buildState === 'waiting');
      const threats = this._getNearbyThreats(16.0);
      const safeFleeDest = findSafeFleeDestination(this.bot, threats, 12, 18, this._pruneFleeBlacklist());

      if (!isEnclosed && !safeFood && (snap.food ?? 20) < HEALTH_THRESHOLDS.REGEN_FOOD_THRESHOLD && currentExpendable < 25 && (threats.length > 0 && !safeFleeDest)) {
        this.status = 'critical_health_no_recovery';
        this.active = false;
        this.telemetry?.emit({
          event: 'controller_critical_health_no_recovery',
          controllerRunId: runId,
          generation: this.generation,
          health: snap.health,
          food: snap.food,
          reason: 'critical_health_no_recovery_possible',
        });
        await this.stop('critical_health_no_recovery');
        return;
      }
    }

    // 0B. Threat or Damage Detection: suspend current goal onto stack and flee
    if (!isShelterGoal && this.currentGoal !== 'flee_threat' && !this.shelterSafetyClaim && this.bot.entity?.position) {
      const threats = this._getNearbyThreats(16.0);
      const canFlee = !this._fleeCooldownUntil || Date.now() >= this._fleeCooldownUntil || tookDamage;

      // Stage 5 v1.4 — flee guard: in daylight, flee on mere proximity ONLY
      // for an imminent threat (nearest hostile within 10 m — a creeper
      // about to fuse, a pillager/skeleton already in range). Beyond 10 m,
      // flee ONLY when actually damaged. S4 v1.3 fled on threat proximity
      // at TOD 1279 with HP 20/20, walked off a ledge 58 s later (single
      // -18.9 fall at 18:40:02Z, no attacker, no threats nearby), then spent
      // the day stuck in flee_threat at critical HP — 227 evade intents in
      // the run. The trigger was transient: the snapshots 5 s before and
      // after the flee list no threats within 16 m, and a creeper only shows
      // at 11 m a minute later — an edge-of-range mob (a burning undead at
      // dawn fits: it dies within seconds) that the bot then kept
      // re-fleeing from all day as new mobs wandered into the 16 m radius.
      // Daytime hostiles (zombies/skeletons burn, spiders go neutral)
      // rarely justify abandoning the goal from beyond 10 m; damage still
      // always flees, and the threat-only trigger stays at night, when the
      // bot may be caught outside the shelter. The 10 m line is deliberate:
      // it keeps the Stage 4 Recovery 3/6 behaviour (pillager at 8 m,
      // creeper at 4 m must still flee on proximity — waiting for the damage
      // there means taking a crossbow volley / the full explosion).
      const isDaylight = timeOfDay !== null && (timeOfDay < 12000 || timeOfDay >= 23000);
      const nearestThreatDist = threats.length > 0 && this.bot.entity?.position
        ? this.bot.entity.position.distanceTo(threats[0].position)
        : null;
      // Stage 5 v1.6 — same low-health widening as the busy branch:
      // HP <= 14 treats any detected hostile (16 m) as imminent in
      // daylight, so a hurt bot does not resume gathering next to a
      // mob that then kills it (S3/S4 v1.5 post-dawn deaths).
      const imminentRadius = (this.bot.health ?? 20) <= HEALTH_THRESHOLDS.SAFE_MINIMUM ? 16 : 10;
      const imminentThreat = nearestThreatDist !== null && nearestThreatDist <= imminentRadius;
      // Stage 5 v1.5 — creeper guard + stand-ground (see busy branch).
      // A creeper within 7 m flees on proximity regardless of daylight,
      // cooldown or stand-ground; stand-ground otherwise suppresses
      // flee and the bot attacks a melee threat in reach, then falls
      // through to normal planning so work resumes (S4 v1.4 did no
      // work all day). Attacking a creeper is never chosen: it keeps
      // the bot in blast radius while the fuse burns.
      const creeperClose = threats.some(t => (t.name || t.type) === 'creeper' &&
        this.bot.entity.position.distanceTo(t.position) <= 7);
      if (this._standGroundActive(threats) && !creeperClose) {
        const nearestMelee = threats.find(t => (t.name || t.type) !== 'creeper' &&
          this.bot.entity.position.distanceTo(t.position) <= 3.5);
        if (nearestMelee && typeof this.bot.attack === 'function') {
          try {
            if (typeof this.bot.lookAt === 'function' && nearestMelee.position.offset) {
              const eyeY = nearestMelee.height ? nearestMelee.height * 0.8 : 1.4;
              await this.bot.lookAt(nearestMelee.position.offset(0, eyeY, 0));
            }
            this.bot.attack(nearestMelee);
          } catch {}
          this.telemetry?.emit({
            event: 'controller_stand_ground_attack',
            controllerRunId: runId,
            generation: this.generation,
            threat: nearestMelee.name || nearestMelee.type,
          });
        }
      } else if (creeperClose || (threats.length > 0 && canFlee && (!isDaylight || imminentThreat)) || tookDamage) {
        const nearest = threats[0];
        const nearestDist = nearest ? this.bot.entity.position.distanceTo(nearest.position) : null;

        const frame = {
          goal: this.currentGoal,
          args: [],
          trigger: tookDamage ? 'damage_evasion' : 'threat_evasion',
          completionPredicate: threats.length > 0
            ? { type: 'threat_cleared', meleeDistance: 12.0, rangedDistance: 18.0 }
            : { type: 'damage_cleared' },
          controllerRunId: runId,
        };
        this.goalStack.push(frame);

        this.telemetry?.emit({
          event: 'controller_goal_suspended',
          controllerRunId: runId,
          generation: this.generation,
          goal: frame.goal,
          trigger: tookDamage ? 'damage_evasion' : 'threat_evasion',
          newGoal: 'flee_threat',
          threat: nearest?.name || 'environmental_hazard',
          distance: nearestDist,
          stackDepth: this.goalStack.length,
        });

        this.currentGoal = 'flee_threat';
        this._fleeAttemptCount = 0;
        this._noteFleeEpisode();
        this._scheduleTick(0, runId);
        return;
      }
    }

    // 1. Arbitration: Emergency & Natural Regeneration Eating
    // Note: Eating does NOT directly restore health; it restores food/saturation to enable vanilla Minecraft natural regeneration.
    const needsEmergencyFood = snap.food !== null && snap.food <= (this.options.eatThreshold || 14);
    const needsRegenFood = snap.food !== null && snap.food < HEALTH_THRESHOLDS.REGEN_FOOD_THRESHOLD && (snap.health ?? 20) < HEALTH_THRESHOLDS.OPTIMAL;
    // Stage 5 v1.6 — eat-to-regen top-up at low health. Regen needs
    // food >= 18 and drains saturation/food as it heals, so a hurt
    // bot sitting at food 17-18 stalls below the threshold and never
    // recovers (S4 v1.5: HP stuck at 7.48, food 17, died post-dawn;
    // S4 v1.4 validation: food 17, final HP 6.40). At HP <= 14, eat
    // held safe food whenever food < 20 — topping saturation is what
    // keeps regen running until HP is safe. Still gated below on no
    // immediate threat and on actually holding safe food.
    const needsRegenTopUp = snap.food !== null && snap.food < 20 &&
      (snap.health ?? 20) <= HEALTH_THRESHOLDS.SAFE_MINIMUM;
    if (needsEmergencyFood || needsRegenFood || needsRegenTopUp) {
      const nearbyImmediateThreat = snap.nearbyThreats?.some(t => t.distance <= 3.0);
      if (!nearbyImmediateThreat) {
        const safeFood = items.find(i => SAFE_FOODS.has(i.name) && i.count > 0);
        if (safeFood && this.primitives?.eater) {
          this.telemetry?.emit({
            event: 'controller_intent',
            controllerRunId: runId,
            generation: this.generation,
            action: 'eat',
            args: [safeFood.name],
            reason: (needsRegenFood || needsRegenTopUp) ? 'natural_regeneration_food_threshold' : (this.status === 'failed_unsafe' ? 'emergency_eat_in_failed_unsafe' : 'emergency_eat_low_hunger'),
            details: { food: snap.food, health: snap.health, item: safeFood.name },
          });
          try {
            await this.primitives.eater.eat(safeFood.name);
          } catch {
            // ignore eat error in emergency loop
          }
          if (!this.active || this.currentRunId !== runId) return;
        }
      }
    }

    // 1B. Health Safety Preemption: If health is unsafe (<= 14), prioritize shelter immediately if materials exist
    if (!isShelterGoal && snap.health !== null && snap.health <= HEALTH_THRESHOLDS.SAFE_MINIMUM) {
      const currentExpendable = getExpendableBuildingBlocks(items);
      if (currentExpendable >= 25) {
        this.telemetry?.emit({
          event: 'controller_preemption',
          controllerRunId: runId,
          generation: this.generation,
          reason: 'emergency_shelter_due_to_low_health',
          health: snap.health,
          expendableBlocks: currentExpendable,
        });
        this.currentGoal = 'build_shelter';
        this._scheduleTick(0, runId);
        return;
      }
    }

    // If in failed_unsafe state: halt construction and safety claims, maintain observation, and schedule next tick
    if (this.status === 'failed_unsafe') {
      this.shelterSafetyClaim = false;
      this.telemetry?.emit({
        event: 'controller_observation_tick',
        controllerRunId: runId,
        generation: this.generation,
        status: 'failed_unsafe',
        safetyClaim: false,
        health: snap.health,
        food: snap.food,
        timeOfDay,
      });
      this._scheduleTick(1000, runId);
      return;
    }

    // Optional legacy halt behavior
    if (this.options.haltOnDusk && (timeOfDay !== null && timeOfDay >= 12500 && timeOfDay < 23500)) {
      this.telemetry?.emit({
        event: 'controller_preemption',
        controllerRunId: runId,
        generation: this.generation,
        reason: 'night_fell',
        timeOfDay,
      });
      await this.stop('night_fell');
      return;
    }

    // 2. Arbitration: Active Shelter Completion / Dusk Preemption (10000 <= timeOfDay < 23000)
    if (timeOfDay !== null && timeOfDay >= SHELTER_PREP_TIME && timeOfDay < DAWN_TIME && !isShelterGoal && this.currentGoal !== 'wait_for_dawn') {
      const suspendedGoal = (this.currentGoal === 'observe_daylight') ? (this.primaryGoal || 'stone_pickaxe') : this.currentGoal;
      const frame = {
        goal: suspendedGoal,
        args: [],
        trigger: 'dusk_preemption',
        completionPredicate: { type: 'daylight' },
        controllerRunId: runId,
      };
      this.goalStack.push(frame);

      this.telemetry?.emit({
        event: 'controller_goal_suspended',
        controllerRunId: runId,
        generation: this.generation,
        goal: frame.goal,
        trigger: 'dusk_preemption',
        newGoal: 'build_shelter',
        timeOfDay,
        stackDepth: this.goalStack.length,
      });

      this.currentGoal = 'build_shelter';
      this._scheduleTick(0, runId);
      return;
    }

    // 3. Arbitration: Reserve Preemption at latestSafeStart (daylight: timeOfDay < 10000)
    const targetReserve = this.options.targetReserve || 30;
    const latestSafeStart = getLatestSafeGatherStart(items, targetReserve);

    if (timeOfDay !== null && timeOfDay < SHELTER_PREP_TIME && !isShelterGoal) {
      // Stage 5 v1.7 — honour the reserve yield window (see 7C): a
      // reserve goal that just yielded as blocked must not be
      // re-pushed on the next tick, or the goal below it never plans.
      if (currentExpendable < targetReserve && timeOfDay >= latestSafeStart && this.currentGoal !== 'maintain_building_reserve' && Date.now() >= (this._reserveYieldUntil || 0)) {
        const frame = {
          goal: this.currentGoal,
          args: [],
          trigger: 'reserve_preemption',
          completionPredicate: { type: 'has_expendable_blocks', count: targetReserve },
          controllerRunId: runId,
        };
        this.goalStack.push(frame);

        this.telemetry?.emit({
          event: 'controller_goal_suspended',
          controllerRunId: runId,
          generation: this.generation,
          goal: frame.goal,
          trigger: 'reserve_preemption',
          newGoal: 'maintain_building_reserve',
          expendable: currentExpendable,
          targetReserve,
          timeOfDay,
          latestSafeStart,
          stackDepth: this.goalStack.length,
        });

        this.currentGoal = 'maintain_building_reserve';
        this._scheduleTick(0, runId);
        return;
      }
    }

    // 4. Arbitration: Bounded Food Acquisition
    // Food acquisition must stop when reserve preemption or shelter deadline takes precedence!
    if (this.currentGoal === 'acquire_food') {
      if (timeOfDay !== null && (timeOfDay >= latestSafeStart || timeOfDay >= SHELTER_PREP_TIME)) {
        this.telemetry?.emit({
          event: 'controller_preemption',
          controllerRunId: runId,
          generation: this.generation,
          reason: 'food_acquisition_yields_to_reserve_or_shelter',
          timeOfDay,
          latestSafeStart,
        });
        if (timeOfDay >= SHELTER_PREP_TIME) {
          this.currentGoal = 'build_shelter';
        } else {
          this.currentGoal = 'maintain_building_reserve';
        }
        this._scheduleTick(0, runId);
        return;
      }
    } else if (timeOfDay !== null && timeOfDay < SHELTER_PREP_TIME && timeOfDay < latestSafeStart && !isShelterGoal && this.currentGoal !== 'maintain_building_reserve' && Date.now() >= (this._foodYieldUntil || 0)) {
      const targetNutrition = this.options.foodReserveNutrition || 10;
      if (currentNutrition < targetNutrition) {
        const hasFoodSource =
          findHarvestableCrop(this.bot, this.failureTracker, 24) ||
          findFoodAnimal(this.bot, this.failureTracker, 16);

        if (hasFoodSource) {
          const frame = {
            goal: this.currentGoal,
            args: [],
            trigger: 'food_reserve_preemption',
            completionPredicate: { type: 'nutrition_reserve', value: targetNutrition },
            controllerRunId: runId,
          };
          this.goalStack.push(frame);

          this.telemetry?.emit({
            event: 'controller_goal_suspended',
            controllerRunId: runId,
            generation: this.generation,
            goal: frame.goal,
            trigger: 'food_reserve_preemption',
            newGoal: 'acquire_food',
            heldNutrition: currentNutrition,
            targetNutrition,
            timeOfDay,
            stackDepth: this.goalStack.length,
          });

          this.currentGoal = 'acquire_food';
          this._scheduleTick(0, runId);
          return;
        }
      }
    }

    // Starvation without held food or food sources.
    // Stage 5 v1.7 — while a food yield window is active, fall
    // through to planning the goal below instead of re-pushing
    // acquire_food (or stopping starving_no_food) every tick: the
    // food goal just proved blocked (e.g. only raw chicken, S4
    // v1.6), and progression work is better than a blocked loop.
    if (snap.food !== null && snap.food <= this.options.criticalFood && Date.now() >= (this._foodYieldUntil || 0)) {
      const hasFood = items.some(i => this.primitives?.eater?.isFood?.(i.name));
      if (!hasFood) {
        const isFoodGoalActive = this.currentGoal === 'acquire_food' ||
          (this.goalStack.length > 0 && this.goalStack[this.goalStack.length - 1].goal === 'acquire_food');

        if (!isFoodGoalActive) {
          const hasFoodSource =
            findHarvestableCrop(this.bot, this.failureTracker, 24) ||
            findFoodAnimal(this.bot, this.failureTracker, 16);

          if (hasFoodSource) {
            const frame = {
              goal: this.currentGoal,
              args: [],
              trigger: 'starvation',
              completionPredicate: { type: 'food_at_least', value: 18 },
              controllerRunId: runId,
            };
            this.goalStack.push(frame);

            this.telemetry?.emit({
              event: 'controller_goal_suspended',
              controllerRunId: runId,
              generation: this.generation,
              goal: frame.goal,
              trigger: 'starvation',
              newGoal: 'acquire_food',
              stackDepth: this.goalStack.length,
            });

            this.currentGoal = 'acquire_food';
            this._scheduleTick(0, runId);
            return;
          }

          this.telemetry?.emit({
            event: 'controller_preemption',
            controllerRunId: runId,
            generation: this.generation,
            reason: 'starving_no_food',
            food: snap.food,
          });
          await this.stop('starving_no_food');
          return;
        }
      }
    }


    // 6. Budget Check: Only actual dispatched actions count against budget
    if (this.failureTracker.isBudgetExceeded(this.currentGoal)) {
      this.telemetry?.emit({
        event: 'controller_stop',
        controllerRunId: runId,
        generation: this.generation,
        reason: 'budget_exceeded',
        dispatchedActions: this.failureTracker.getDispatchedActions(),
        goalDispatched: this.failureTracker.getDispatchedActionsForGoal(this.currentGoal),
      });
      await this.stop('budget_exceeded');
      return;
    }

    // Generation check before planning
    if (!this.active || this.currentRunId !== runId) return;

    // Check if any suspended goal's completion predicate is now satisfied
    if (this.goalStack.length > 0) {
      const isShelterGoal = ['build_shelter', 'wait_out_night', 'leave_shelter'].includes(this.currentGoal);
      if (!isShelterGoal) {
        const topFrame = this.goalStack[this.goalStack.length - 1];
        if (evaluatePredicate(topFrame.completionPredicate, this.bot)) {
          const restored = this.goalStack.pop();
          this.telemetry?.emit({
            event: 'controller_goal_resumed',
            controllerRunId: runId,
            generation: this.generation,
            goal: restored.goal,
            predicate: restored.completionPredicate,
            stackDepth: this.goalStack.length,
          });
          this.currentGoal = restored.goal;
          this._scheduleTick(0, runId);
          return;
        }
      }
    }

    const activeFoodTrigger = this.goalStack.find(f => f.trigger === 'food_reserve_preemption');
    const targetNutrition = (this.currentGoal === 'acquire_food' && activeFoodTrigger)
      ? (activeFoodTrigger.completionPredicate?.value || this.options.foodReserveNutrition || 10)
      : null;

    // Stage 5 v1.9 — pre-dusk shelter-site viability. H5 v1.8
    // waited from ~TOD 9479 at a spot with no valid shelter site
    // within ring 12; at dusk every chosen site was 15+ blocks away
    // through unreachable terrain and the run terminaled. While
    // observing daylight with reserve in hand, check (throttled)
    // that a valid site exists within a small radius; if not,
    // relocate one water-safe leg during daylight while there is
    // time to fix it. Bounded legs, none starting after TOD 9200,
    // so shelter prep stays hard; a viable site is recorded and
    // not re-checked every tick.
    if (this.currentGoal === 'observe_daylight' && !this.milestones.nightSurvived &&
        timeOfDay !== null && timeOfDay >= 7000 && timeOfDay < 9200 &&
        currentExpendable >= 25 &&
        (this._siteRelocateCount || 0) < 2 &&
        (this._siteViabilityCheckedAtTod === null || timeOfDay - this._siteViabilityCheckedAtTod >= 1000)) {
      this._siteViabilityCheckedAtTod = timeOfDay;
      const diagnostics = {};
      const site = findSafeShelterSite(this.bot, this.failureTracker, 8, diagnostics);
      this.telemetry?.emit({
        event: 'controller_shelter_site_viability',
        controllerRunId: runId,
        generation: this.generation,
        viable: Boolean(site),
        center: site?.center || null,
        timeOfDay,
        diagnostics,
      });
      if (!site && this.primitives?.navigator && this.bot?.entity?.position) {
        const headings = [{ x: 1, z: 0 }, { x: 0, z: -1 }, { x: -1, z: 0 }, { x: 0, z: 1 }];
        const pos = this.bot.entity.position;
        for (let i = 0; i < 4; i++) {
          const d = headings[((this._siteRelocateCount || 0) + i) % 4];
          const target = {
            x: Math.floor(pos.x) + d.x * 24 + 0.5,
            y: Math.floor(pos.y),
            z: Math.floor(pos.z) + d.z * 24 + 0.5,
          };
          if (destinationWaterState(this.bot, target.x, target.z, pos.y) === 'water') continue;
          this._siteRelocateCount = (this._siteRelocateCount || 0) + 1;
          this._siteViabilityCheckedAtTod = null; // re-check on arrival
          this.telemetry?.emit({
            event: 'controller_shelter_site_relocate',
            controllerRunId: runId,
            generation: this.generation,
            attempt: this._siteRelocateCount,
            target,
            heading: d,
            timeOfDay,
          });
          let navResult = null;
          try {
            if (this.primitives.navigator.goto) {
              navResult = await this.primitives.navigator.goto(
                { x: target.x, y: target.y, z: target.z, range: 2 }, 30000);
            } else if (this.primitives.navigator.navigate) {
              navResult = await this.primitives.navigator.navigate(target.x, target.y, target.z, 2, 30000);
            }
          } catch (err) {
            this.telemetry?.emit({
              event: 'controller_warning',
              controllerRunId: runId,
              warning: 'shelter_site_relocate_failed',
              error: err.message,
            });
          }
          if (navResult && navResult.outcome !== 'success') {
            this.telemetry?.emit({
              event: 'controller_warning',
              controllerRunId: runId,
              warning: 'shelter_site_relocate_failed',
              reason: navResult.reason || null,
              details: navResult.details || null,
            });
          }
          if (!this.active || this.currentRunId !== runId) return;
          this._scheduleTick(0, runId);
          return;
        }
      }
    }

    // 7. Plan Next Action
    const plan = GoalPlanner.planNextAction({
      bot: this.bot,
      goal: this.currentGoal,
      failureTracker: this.failureTracker,
      targetReserve: this.options.targetReserve || 30,
      targetNutrition,
    });

    // 7A. Terminal: Goal Completed
    if (plan.status === 'completed') {
      if (this.currentGoal === 'wait_for_dawn') {
        // Stage 5 v1.9 — dawn reached on the recovery ladder's last
        // rung: resume daytime progression instead of terminal
        // observing (the H4/H5 v1.8 shape).
        if (timeOfDay !== null && (timeOfDay >= DAWN_TIME || timeOfDay < 1000)) {
          this._recordMilestone('night_survived', runId);
        }
        this.currentGoal = this.primaryGoal || 'stone_pickaxe';
        this.telemetry?.emit({
          event: 'controller_state_transition',
          controllerRunId: runId,
          generation: this.generation,
          from: 'wait_for_dawn',
          to: this.currentGoal,
        });
        this._scheduleTick(0, runId);
        return;
      }

      if (this.currentGoal === 'build_shelter') {
        this.shelterSafetyClaim = true;
        this._recordMilestone('shelter_enclosed', runId);
        this.currentGoal = 'wait_out_night';
        const bp = loadBlueprint();
        if (bp) {
          bp.buildState = 'waiting';
          saveBlueprint(bp);
        }
        this.telemetry?.emit({
          event: 'controller_state_transition',
          controllerRunId: runId,
          generation: this.generation,
          from: 'build_shelter',
          to: 'wait_out_night',
          sheltered: true,
        });
        this._scheduleTick(0, runId);
        return;
      }

      if (this.currentGoal === 'wait_out_night') {
        const timeOfDay = snap.timeOfDay !== null ? snap.timeOfDay : (bot?.time?.timeOfDay ?? 13000);
        this.shelterSafetyClaim = false;
        if (timeOfDay >= DAWN_TIME || timeOfDay < 1000) {
          this._recordMilestone('night_survived', runId);
        }
        this.currentGoal = 'leave_shelter';
        // Stage 5 v1.2 — reset the exit timer for this leave episode.
        // The timer was set once and never reset per episode, so a
        // second shelter's exit inherited an already-expired 60 s
        // budget and went terminal after 2.9 s (v1 S1 root cause).
        this._dawnWaitStartTime = null;
        const bp = loadBlueprint();
        if (bp) {
          bp.buildState = 'exiting';
          saveBlueprint(bp);
        }
        this.telemetry?.emit({
          event: 'controller_state_transition',
          controllerRunId: runId,
          generation: this.generation,
          from: 'wait_out_night',
          to: 'leave_shelter',
        });
        this._scheduleTick(0, runId);
        return;
      }

      if (this.currentGoal === 'leave_shelter') {
        const timeOfDay = snap.timeOfDay !== null ? snap.timeOfDay : (bot?.time?.timeOfDay ?? 13000);
        this.shelterSafetyClaim = false;
        if (timeOfDay >= DAWN_TIME || timeOfDay < 1000) {
          this._recordMilestone('dawn_exit_completed', runId);
        }
        const bp = loadBlueprint();
        if (bp) {
          bp.buildState = 'completed';
          saveBlueprint(bp);
        }
        // Stage 5 v1.2 — the exit succeeded: clear the timer so the
        // next leave episode starts with a full budget.
        this._dawnWaitStartTime = null;

        // Resume daytime progression goal
        let nextGoal = this.primaryGoal || 'stone_pickaxe';
        let predicate = { type: 'daylight' };
        if (this.goalStack.length > 0) {
          const restored = this.goalStack.pop();
          if (restored.goal && restored.goal !== 'observe_daylight') {
            nextGoal = restored.goal;
          }
          if (restored.completionPredicate) {
            predicate = restored.completionPredicate;
          }
        }

        this.telemetry?.emit({
          event: 'controller_goal_resumed',
          controllerRunId: runId,
          generation: this.generation,
          goal: nextGoal,
          predicate,
          stackDepth: this.goalStack.length,
        });
        this.currentGoal = nextGoal;
        this._scheduleTick(0, runId);
        return;
      }

      // Check if suspended goals exist on the stack
      if (this.goalStack.length > 0) {
        const topFrame = this.goalStack[this.goalStack.length - 1];
        const predicateMet = evaluatePredicate(topFrame.completionPredicate, this.bot);
        if (predicateMet || this.currentGoal === 'acquire_food' || this.currentGoal === 'maintain_building_reserve') {
          const restored = this.goalStack.pop();
          this.telemetry?.emit({
            event: 'controller_goal_resumed',
            controllerRunId: runId,
            generation: this.generation,
            goal: restored.goal,
            predicate: restored.completionPredicate,
            stackDepth: this.goalStack.length,
          });
          this.currentGoal = restored.goal;
          this._scheduleTick(0, runId);
          return;
        }
      }

      this.telemetry?.emit({
        event: 'controller_goal_completed',
        controllerRunId: runId,
        generation: this.generation,
        goal: this.currentGoal,
        dispatchedActions: this.failureTracker.getDispatchedActions(),
      });

      // If progression or reserve goals complete during daylight before night is survived,
      // continue autonomous survival preparation rather than terminating:
      if (!this.milestones.nightSurvived) {
        if (currentExpendable < (this.options.targetReserve || 30)) {
          this.currentGoal = 'maintain_building_reserve';
          this._scheduleTick(0, runId);
          return;
        }
        if (currentNutrition < (this.options.foodReserveNutrition || 10) && Date.now() >= (this._foodYieldUntil || 0)) {
          const hasFoodSource =
            findHarvestableCrop(this.bot, this.failureTracker, 24) ||
            findFoodAnimal(this.bot, this.failureTracker, 16);
          if (hasFoodSource) {
            this.currentGoal = 'acquire_food';
            this._scheduleTick(0, runId);
            return;
          }
        }
        if (timeOfDay !== null && timeOfDay < SHELTER_PREP_TIME) {
          this.currentGoal = 'observe_daylight';
          this._scheduleTick(1000, runId);
          return;
        }
      }

      // Stage 5 v1.4 — do NOT stop when the primary goal completes after
      // the night is survived. S1 v1.3: stone_pickaxe completed at
      // 18:10:42.456, the controller stopped reason=completed 1 ms later,
      // and the bot stood idle outside the shelter while a hostile hit it
      // -3 HP/s from 18:11:07 until death at 18:11:14 — no damage telemetry,
      // no preemption, no flee, because no tick loop was running to detect
      // any of it. The harness ends the run itself at 24,000 ticks
      // (stop('verification_completed')), so nothing requires the controller
      // to stop here. Switch to observe_daylight instead: the planner
      // returns 'waiting' for it and section 7B keeps the tick loop alive,
      // so the tick-start damage check and the threat/damage preemption
      // stay live until the run ends. Pre-night completion is untouched:
      // the branch above still routes to reserve/food/observe, and the
      // stop below still applies when the night has not been survived.
      if (this.milestones.nightSurvived) {
        this.currentGoal = 'observe_daylight';
        this.telemetry?.emit({
          event: 'controller_post_completion_watch',
          controllerRunId: runId,
          generation: this.generation,
          goal: this.currentGoal,
          reason: 'goal_completed_after_night_survived',
          message: 'Primary goal complete after night survived; staying alive and watching instead of stopping.',
        });
        this._scheduleTick(1000, runId);
        return;
      }

      await this.stop('completed');
      return;
    }

    // 7B. Waiting State (e.g. inside shelter waiting for dawn)
    if (plan.status === 'waiting') {
      if (this.currentGoal === 'wait_out_night') {
        this._shelteredTickCount = (this._shelteredTickCount || 0) + 1;
        if (this._shelteredTickCount % 10 === 0) {
          const bp = loadBlueprint();
          if (bp) {
            const audit = auditEnclosure(this.bot, bp);
            if (!audit.enclosed) {
              this.telemetry?.emit({
                event: 'shelter_breached',
                controllerRunId: runId,
                generation: this.generation,
                reason: 'periodic_audit_failed',
                audit,
                nearestHostile: this._nearestHostileTelemetry(),
              });
              this._handleShelterBreach(audit.missingCoordinates?.[0], 'periodic_audit_failed', runId);
              return;
            }
          }
        }
        this.telemetry?.emit({
          event: 'controller_sheltered_tick',
          controllerRunId: runId,
          generation: this.generation,
          goal: this.currentGoal,
          timeOfDay,
          health: snap.health,
          food: snap.food,
        });
        this._scheduleTick(500, runId);
        return;
      }

      if (this.currentGoal === 'leave_shelter') {
        const bp = loadBlueprint();
        if (bp) {
          this._dawnWaitStartTime = this._dawnWaitStartTime || Date.now();
          const elapsed = Date.now() - this._dawnWaitStartTime;

          // Attempt alternate exit if primary remains unsafe past dawnWaitTimeoutMs
          if (elapsed >= (this.options.dawnWaitTimeoutMs || 10000)) {
            const alt = findAlternativeSafeExit(this.bot, bp);
            if (alt) {
              bp.exitDirection = alt.direction;
              bp.exitCoordinates = alt.exitCoordinates;
              saveBlueprint(bp);
              this.telemetry?.emit({
                event: 'alternate_exit_selected',
                controllerRunId: runId,
                generation: this.generation,
                direction: alt.name,
                exitCoordinates: alt.exitCoordinates,
              });
              this._dawnWaitStartTime = Date.now();
              this._scheduleTick(0, runId);
              return;
            }
          }

          // If every direction remains unsafe past overall exitTimeoutMs, stay enclosed
          if (elapsed >= (this.options.exitTimeoutMs || 60000)) {
            // Stage 5 v1.1 — bounded recovery first (S1: every exit judged
            // unsafe at TOD ~5859, then the run sat in failed_unsafe for
            // ~13 minutes). Only go terminal when the budget is spent.
            if (this._attemptUnsafeRecovery(runId, 'exit_blocked')) return;
            this.telemetry?.emit({
              event: 'controller_stop',
              controllerRunId: runId,
              generation: this.generation,
              reason: 'exit_blocked',
              // Stage 5 v1.2 — log WHY the exit was unsafe (the leave
              // plan's reason, e.g. entity_obstruction_at_exit or a
              // hostile threat), so the next diagnosis does not have to
              // guess from a bare 'exit_blocked'.
              safetyReason: plan.reason,
              message: `All shelter exits are unsafe (${plan.reason}); staying safely enclosed.`,
            });
            this.status = 'failed_unsafe';
            this.currentGoal = 'failed_unsafe';
            this.shelterSafetyClaim = false;
            this._scheduleTick(1000, runId);
            return;
          }
        }
      }

      this.telemetry?.emit({
        event: 'controller_intent',
        controllerRunId: runId,
        generation: this.generation,
        status: 'waiting',
        reason: plan.reason,
        message: plan.message,
      });
      this._scheduleTick(1000, runId);
      return;
    }


    // 7C. Blocked State
    if (plan.status === 'blocked') {
      // Stage 5 v1.7 — blocked sub-goal yielding, generalised. Only
      // no_food_source_available used to yield; S4 v1.6 blocked on
      // unsafe_food_requires_cooking (only raw chicken nearby) 377
      // times over ~4m20s at ~1 intent/sec, reserve preemption then
      // buried stone_pickaxe under acquire_food, and the chain never
      // even crafted planks. ANY blocked acquire_food now yields to
      // the goal below it, and a 60 s yield window stops arbitration
      // re-pushing it next tick (the loop that would otherwise
      // replace the blocked loop). Same shape for a blocked
      // maintain_building_reserve: yield to the suspended goal
      // (usually stone_pickaxe) instead of ticking blocked forever
      // with progression buried underneath. Shelter timing is not
      // weakened: dusk preemption still fires at SHELTER_PREP_TIME
      // regardless of yield windows.
      // Reserve yielding is gated on time slack: at/after
      // latestSafeStart the reserve IS the shelter-critical path,
      // so a blocked reserve keeps retrying there rather than
      // handing the afternoon back to progression.
      if (this.currentGoal === 'acquire_food' ||
          (this.currentGoal === 'maintain_building_reserve' &&
           (timeOfDay === null || timeOfDay < latestSafeStart))) {
        const yieldingGoal = this.currentGoal;
        if (yieldingGoal === 'acquire_food') this._foodYieldUntil = Date.now() + 60000;
        else this._reserveYieldUntil = Date.now() + 60000;
        if (this.goalStack.length > 0) {
          const restored = this.goalStack.pop();
          this.telemetry?.emit({
            event: 'controller_goal_resumed',
            controllerRunId: runId,
            generation: this.generation,
            goal: restored.goal,
            reason: `${yieldingGoal}_blocked_yielding:${plan.reason}`,
            stackDepth: this.goalStack.length,
          });
          this.currentGoal = restored.goal;
          this._scheduleTick(0, runId);
          return;
        }
        const expendableNow = getExpendableBuildingBlocks(items);
        if (yieldingGoal === 'acquire_food' && expendableNow < (this.options.targetReserve || 30)) {
          this.currentGoal = 'maintain_building_reserve';
        } else if (timeOfDay !== null && timeOfDay >= SHELTER_PREP_TIME && timeOfDay < DAWN_TIME) {
          this.currentGoal = 'build_shelter';
        } else if (yieldingGoal === 'maintain_building_reserve') {
          this.currentGoal = this.primaryGoal || 'stone_pickaxe';
        } else {
          this.currentGoal = 'observe_daylight';
        }
        this.telemetry?.emit({
          event: 'controller_goal_switched',
          controllerRunId: runId,
          generation: this.generation,
          from: yieldingGoal,
          to: this.currentGoal,
          reason: `${yieldingGoal}_blocked_fallback:${plan.reason}`,
        });
        this._scheduleTick(0, runId);
        return;
      }

      if ((this.currentGoal === 'stone_pickaxe' || this.currentGoal === 'wooden_pickaxe') &&
          (plan.reason === 'no_exposed_stone_found' || plan.reason === 'no_accessible_log_found')) {
        const expendable = getExpendableBuildingBlocks(items);
        if (expendable < (this.options.targetReserve || 30)) {
          const fromGoal = this.currentGoal;
          // Stage 5 v1.3 — suspend, don't abandon: the progression goal
          // must resume when the reserve completes. v1.2 S1 switched
          // here and never came back, so 3 cobblestone never became a
          // stone pickaxe. Mirrors the reserve preemption frame above.
          this.goalStack.push({
            goal: fromGoal,
            args: [],
            trigger: 'stone_blocked_gathering_reserve',
            completionPredicate: { type: 'has_expendable_blocks', count: this.options.targetReserve || 30 },
            controllerRunId: runId,
          });
          this.currentGoal = 'maintain_building_reserve';
          this.telemetry?.emit({
            event: 'controller_goal_switched',
            controllerRunId: runId,
            generation: this.generation,
            from: fromGoal,
            to: 'maintain_building_reserve',
            reason: `${plan.reason}_gathering_building_reserve`,
            stackDepth: this.goalStack.length,
          });
          this._scheduleTick(0, runId);
          return;
        } else if (timeOfDay !== null && timeOfDay >= SHELTER_PREP_TIME) {
          // Dusk or later (including the morning after, TOD >= 23000):
          // build the shelter for the coming night.
          this.currentGoal = 'build_shelter';
          this.telemetry?.emit({
            event: 'controller_goal_switched',
            controllerRunId: runId,
            generation: this.generation,
            from: 'stone_pickaxe',
            to: 'build_shelter',
            reason: 'stone_blocked_reserve_met_building_shelter',
          });
          this._scheduleTick(0, runId);
          return;
        } else {
          // Stage 5 v1.2 — daytime, reserve met, stone blocked: do NOT
          // build a shelter in the morning (v1.1 S1 enclosed at TOD
          // 3459 and the day was lost to shelter/wait/leave cycles).
          // Wait for the dusk preemption instead; the stone plan
          // retries with the wider 64-block search in the meantime.
          this.currentGoal = 'observe_daylight';
          this.telemetry?.emit({
            event: 'controller_goal_switched',
            controllerRunId: runId,
            generation: this.generation,
            from: 'stone_pickaxe',
            to: 'observe_daylight',
            reason: 'stone_blocked_reserve_met_wait_for_dusk',
          });
          this._scheduleTick(0, runId);
          return;
        }
      }

      this.telemetry?.emit({
        event: 'controller_intent',
        controllerRunId: runId,
        generation: this.generation,
        status: 'blocked',
        reason: plan.reason,
        message: plan.message,
      });
      this._scheduleTick(1000, runId);
      return;
    }

    // 7D. Deadline Failure / Unsafe State (Clarification 5 & Request 6)
    if (plan.status === 'failed') {
      // Stage 5 v1.1 — bounded recovery first (S3: gather failure +
      // damage during shelter-material gathering went terminal
      // failed_unsafe and the bot stood outdoors all night). Only go
      // terminal when the recovery budget is spent.
      if (this._attemptUnsafeRecovery(runId, plan.reason || 'plan_failed')) return;
      this.status = 'failed_unsafe';
      this.currentGoal = 'failed_unsafe';
      this.shelterSafetyClaim = false;
      const bp = loadBlueprint();
      if (bp && bp.buildState !== 'completed') {
        bp.buildState = 'abandoned';
        saveBlueprint(bp);
      }
      this.telemetry?.emit({
        event: 'controller_failure',
        controllerRunId: runId,
        generation: this.generation,
        status: 'failed_unsafe',
        reason: plan.reason,
        message: plan.message,
        safetyClaim: false,
        sheltered: false,
        details: plan.details,
      });
      // Preserve emergency survival behavior: do not permanently kill the process; keep observation & emergency eating active
      this._scheduleTick(1000, runId);
      return;
    }

    // 7E. Action Required
    if (plan.status === 'action_required') {
      this.telemetry?.emit({
        event: 'controller_intent',
        controllerRunId: runId,
        generation: this.generation,
        action: plan.action,
        args: plan.args,
        reason: plan.reason,
        details: plan.details,
        dispatchedActions: this.failureTracker.getDispatchedActions(),
      });

      // Stage 5 v1.3 — dispatch WITHOUT awaiting: _tick used to await
      // the primitive, so during a long action (e.g. a 48 s gather) no
      // tick ran at all and the damage/threat preemption in section 1
      // could never fire — S2 v1.2 drowned while gathering stone, 12
      // damage ticks, zero preemption events. The action runs in the
      // background; _dispatchAction records the outcome when it settles.
      // The tick loop keeps running at 100 ms while busy, so preemption
      // works live as designed. Single-flight is still enforced by
      // ActionManager.isBusy, and the completion handler runs as a
      // promise microtask — before any timer tick — so results are
      // recorded before the next planning tick.
      // Stage 5 v2.0 (M1) — dispatch is deliberately not awaited
      // (v1.3), but its rejection must not escape: catch, emit
      // controller_error, keep ticking. See _tick containment.
      this._dispatchAction(plan, runId).catch((err) => {
        this.telemetry?.emit({
          event: 'controller_error',
          controllerRunId: runId,
          generation: this.generation,
          source: 'dispatch',
          error: err?.message || String(err),
          stack: err?.stack || null,
        });
        console.error('[SurvivalController] dispatch error contained:', err);
      });
      this._scheduleTick(100, runId);
      return;
    }
  }


  /**
   * Dispatches one planned action in the background and records its
   * outcome when it settles. Deliberately NOT awaited by _tick: awaiting
   * here froze the tick loop for the whole action, which disabled the
   * damage/threat preemption in section 1 (Stage 5 v1.3, S2 daylight
   * death). The body is the old 7E tail, moved verbatim.
   *
   * @param {object} plan - Planner result with action/args/reason/targetKey
   * @param {string} runId
   */
  async _dispatchAction(plan, runId) {
      // Stage 5 v1.7 — remember the in-flight plan so a drowning
      // escape can cool down the exact gather site (see
      // _coolDownDrowningSite).
      this._lastDispatchedPlan = plan;
      let result;
      try {
        switch (plan.action) {
          case 'equip':
            result = await this.primitives.equipper.equip(...plan.args);
            break;
          case 'gather':
            result = await this.primitives.gatherer.gather(...plan.args);
            break;
          // Stage 5 v1.8 — dig_staircase dispatch removed with the
          // dig fallback (never succeeded live; see planner).
          case 'craft':
            result = await this.primitives.crafter.craft(...plan.args);
            break;
          case 'place':
            result = await this.primitives.placer.place(...plan.args);
            break;
          case 'eat':
            result = await this.primitives.eater.eat(...plan.args);
            break;
          case 'attack':
            result = await this.primitives.attacker.attack(...plan.args);
            break;
          case 'navigate':
          case 'goto': {
            let target;
            if (typeof plan.args[0] === 'object' && plan.args[0] !== null) {
              target = plan.args[0];
            } else {
              const [x, y, z, range] = plan.args;
              target = { x, y, z, range: range ?? 1 };
            }
            result = await this.primitives.navigator.goto(target, plan.args[4] || 20000);
            break;
          }
          default:
            result = { outcome: 'failed', reason: 'unknown_action' };
        }
      } catch (err) {
        result = { outcome: 'failed', reason: err.message };
      }

      // Invalidate if controller was stopped or restarted while action was running
      if (!this.active || this.currentRunId !== runId) {
        return;
      }

      // Record result in failure tracker for fine-grained cooldowns
      if (result.outcome === 'success') {
        this.failureTracker.recordSuccess(plan.targetKey);

        if (plan.action === 'place' && plan.args[3] === 'crafting_table') {
          this.failureTracker.recordSuccess(FailureTracker.makeKey('craft', 'wooden_pickaxe'));
          this.failureTracker.recordSuccess(FailureTracker.makeKey('craft', 'stone_pickaxe'));
        }

        // If this was a successful shelter placement, update verified coordinates & materials consumed atomically
        if (plan.action === 'place') {
          const bp = loadBlueprint();
          if (bp && (bp.buildState === 'building' || bp.buildState === 'positioning' || bp.buildState === 'planning')) {
            bp.buildState = 'building';
            const [px, py, pz, pmat] = plan.args;
            const coordKey = `${px},${py},${pz}`;
            if (!bp.verifiedCoordinates.includes(coordKey)) {
              bp.verifiedCoordinates.push(coordKey);
            }
            const matchedCoord = bp.requiredCoordinates.find(c => c.x === px && c.y === py && c.z === pz);
            if (matchedCoord) {
              matchedCoord.verified = true;
            }
            bp.materialsConsumed.push({ x: px, y: py, z: pz, material: pmat, timestamp: Date.now() });
            saveBlueprint(bp);
          }
        }
      } else {
        this.failureTracker.recordFailure(plan.targetKey, result.reason || result.outcome);
        // Stage 5 v2.0 — steep-terrain gathering: column cooldown
        // now also covers cannot_dig_block and drop_not_collected,
        // not just could_not_reach_block. Evidence (S5 v1.9): 46
        // cannot_dig + 30 drop_not_collected failures, each target
        // unique (141 unique of 150), so per-target cooldowns never
        // bit and the planner kept offering the same slope face.
        // Cooling the whole column for 60 s makes findSafeBlock
        // move on to different ground. Trade-off: a column whose
        // drop merely fell awkwardly is skipped for a minute —
        // cheap against burning the goal budget in place.
        if ((result.reason === 'could_not_reach_block' || result.reason === 'cannot_dig_block' ||
             result.reason === 'drop_not_collected' || result.outcome === 'timed_out' ||
             result.reason === 'unreachable') && plan.args?.[0]?.x !== undefined) {
          const { x, z } = plan.args[0];
          const colKey = `gather:col:${Math.floor(x)},${Math.floor(z)}`;
          this.failureTracker.recordFailure(colKey, 'column_unreachable', 60000);
        }
      }

      // Stage 5 v1.1 — count only actions that actually started. Primitives
      // return actionId null when they refuse before ActionManager.run
      // (e.g. gather with no matching block nearby), so a planned dispatch
      // that never starts must not consume budget. In v1 the increment ran
      // before the primitive, so S5 burned all 150 on intents that never
      // became actions.
      const actionStarted = Boolean(result && result.actionId);
      // Stage 5 v1.4 — an instantly-failed navigate is a pathfinding
      // rejection, not an attempted action. S5 v1.3's navigates to the
      // table at (9,66,-116) each failed in ~40 ms without the bot moving,
      // yet every STARTED navigate consumed budget until 331 of them
      // exhausted the 300-action cap in ~60 s. A navigate/goto that fails
      // in under 100 ms never did any work, so it must not consume budget.
      // The failure is still recorded above, so the blacklist (3 strikes)
      // accrues and the planner stops re-issuing the intent — the budget
      // stays a tripwire for real repeated work, not for instant rejections.
      // Scoped to navigate/goto only: other primitives failing fast (e.g. a
      // craft refused at the table) are genuine attempts. The cap itself is
      // NOT raised (v1.4 brief): fix the waste, not the cap.
      const isInstantNavigateFailure =
        (plan.action === 'navigate' || plan.action === 'goto') &&
        result.outcome !== 'success' &&
        typeof result.durationMs === 'number' &&
        result.durationMs < 100;
      // Stage 5 v2.0 — steep-terrain gathering: instant-fail
      // GATHERS get the same budget exemption instant navigates
      // got in v1.4, for the same reason. Evidence (S5 v1.9):
      // gather_dirt_reserve hit the 150 per-goal cap and stopped
      // the controller budget_exceeded, but 120 of the failures
      // were could_not_reach_block (median 9 ms) / cannot_dig_block
      // (median 65 ms) — pathfinding/dig-reach rejections where the
      // bot never moved and no work happened. The budget is a
      // tripwire for real repeated work; loop protection against
      // instant-fail cycling is the tripwire + column cooldowns +
      // relocation below, not the cap. Cap itself NOT raised.
      const isInstantGatherFailure =
        plan.action === 'gather' &&
        result.outcome !== 'success' &&
        typeof result.durationMs === 'number' &&
        result.durationMs < 250;
      if (actionStarted && !isInstantNavigateFailure && !isInstantGatherFailure) {
        this.failureTracker.incrementDispatchedActions(this.currentGoal);
      }

      // Stage 5 v1.7 — generalised instant-fail gather tripwire.
      // The v1.1 no-progress detector only catches the SAME plan
      // signature repeated; H2 held-out forest cycled DIFFERENT
      // targets (could_not_reach_block / cannot_dig_block, ~55 ms
      // each) to 300 gather_logs_for_planks intents without moving,
      // and the v1.6 bare-log blacklist never fired because each
      // target was new. Count consecutive instant-fail gathers
      // ACROSS targets (pre-start refusal, or started and failed in
      // <250 ms — no real work happened either way); at 5, break out
      // to reserve/shelter sequencing instead of burning intents in
      // place. A gather that succeeds or runs longer resets the
      // streak. The action cap is untouched: this stops waste, it
      // does not grant more actions.
      if (plan.action === 'gather') {
        const instantFail = result.outcome !== 'success' &&
          (!actionStarted || (typeof result.durationMs === 'number' && result.durationMs < 250));
        if (instantFail) {
          this._instantGatherFailStreak = (this._instantGatherFailStreak || 0) + 1;
        } else {
          this._instantGatherFailStreak = 0;
        }
        if (this._instantGatherFailStreak >= 5) {
          this._instantGatherFailStreak = 0;
          if (plan.targetKey) {
            this.failureTracker.recordFailure(plan.targetKey, 'instant_gather_tripwire', 60000);
          }
          const itemsNow = this.bot?.inventory?.items?.() || [];
          const expendableNow = getExpendableBuildingBlocks(itemsNow);
          const todNow = this.bot?.time?.timeOfDay ?? null;
          const fromGoal = this.currentGoal;
          let toGoal;
          // Stage 5 v1.8 — breakout must not strand the bot. v1.7
          // breakout from maintain_building_reserve (or with reserve
          // met) went to observe_daylight: H4 savanna stranded on a
          // canopy observed with no reserve until dusk build failed
          // and it died (15/15 -> 6/15); H2 forest same shape from a
          // pit. Instant-fail gathers across targets mean the PLACE
          // is wrong, not the goal — relocate to standable ground
          // first (unstick_relocate), then resume productive work.
          // Observing is only for a bot that genuinely has reserve
          // and shelter timing in hand.
          if (todNow !== null && todNow >= SHELTER_PREP_TIME && todNow < DAWN_TIME &&
              expendableNow >= 25) {
            toGoal = 'build_shelter';
          } else if (expendableNow < (this.options.targetReserve || 30)) {
            if (fromGoal !== 'maintain_building_reserve') {
              this.goalStack.push({
                goal: fromGoal,
                args: [],
                trigger: 'instant_gather_tripwire',
                completionPredicate: { type: 'has_expendable_blocks', count: this.options.targetReserve || 30 },
                controllerRunId: runId,
              });
            }
            this._unstickResumeGoal = 'maintain_building_reserve';
            toGoal = 'unstick_relocate';
          } else if (fromGoal === 'stone_pickaxe' || fromGoal === 'wooden_pickaxe') {
            this._unstickResumeGoal = fromGoal;
            toGoal = 'unstick_relocate';
          } else {
            if (fromGoal === 'maintain_building_reserve') {
              this._reserveYieldUntil = Date.now() + 60000;
            }
            toGoal = 'observe_daylight';
          }
          this.telemetry?.emit({
            event: 'controller_gather_tripwire',
            controllerRunId: runId,
            generation: this.generation,
            from: fromGoal,
            to: toGoal,
            reason: plan.reason || null,
            targetKey: plan.targetKey || null,
          });
          this.currentGoal = toGoal;
        }
      }

      // Stage 5 v1.1 — no-progress detector. The same plan signature
      // dispatched repeatedly without an action ever starting is a tight
      // loop (planner/primitive mismatch), not real work: cool the target
      // down so the next plan picks a different target or returns blocked
      // and the controller can switch goals, instead of re-issuing the
      // same intent once a tick forever.
      const planSignature = `${plan.action}:${plan.targetKey || ''}:${plan.reason || ''}`;
      if (result.outcome === 'success') {
        this._noProgressStreak = 0;
        this._lastDispatchedSignature = planSignature;
      } else if (!actionStarted) {
        this._noProgressStreak = (planSignature === this._lastDispatchedSignature)
          ? this._noProgressStreak + 1
          : 1;
        this._lastDispatchedSignature = planSignature;
        if (this._noProgressStreak >= 10) {
          if (plan.targetKey) {
            this.failureTracker.recordFailure(plan.targetKey, 'no_progress_repeated_intent');
          }
          if (plan.args?.[0]?.x !== undefined) {
            const colKey = `gather:col:${Math.floor(plan.args[0].x)},${Math.floor(plan.args[0].z)}`;
            this.failureTracker.recordFailure(colKey, 'no_progress_column', 30000);
          }
          this.telemetry?.emit({
            event: 'controller_no_progress',
            controllerRunId: runId,
            generation: this.generation,
            signature: planSignature,
            streak: this._noProgressStreak,
            reason: plan.reason,
          });
          this._noProgressStreak = 0;
        }
      } else {
        this._noProgressStreak = 0;
        this._lastDispatchedSignature = planSignature;
      }

      // Schedule next observation and planning tick
      this._scheduleTick(this.options.tickIntervalMs, runId);
  }

  /**
   * Cleans up bot listeners.
   */
  destroy() {
    this.stop('destroyed');
    if (this.bot) {
      this.bot.removeListener('death', this._onDeath);
      this.bot.removeListener('spawn', this._onSpawn);
      this.bot.removeListener('end', this._onEnd);
      this.bot.removeListener('blockUpdate', this._onBlockUpdate);
      this.bot.removeListener('entityHurt', this._onEntityHurt);
    }
  }
}

module.exports = { SurvivalController, findSafeFleeDestination, findDryLandDestination, findUnstickDestination, findShoreDirection, HEALTH_THRESHOLDS };
