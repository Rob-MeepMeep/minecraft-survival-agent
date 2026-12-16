'use strict';

const { Vec3 } = require('vec3');
const { FailureTracker } = require('./failure_tracker');

const LOG_TYPES = [
  'oak_log',
  'birch_log',
  'spruce_log',
  'jungle_log',
  'acacia_log',
  'dark_oak_log',
  'mangrove_log',
  'cherry_log',
];

/**
 * Harvestable crop block types with their maturity age thresholds.
 * @type {Record<string, number>} blockName → minimum age property value for harvest-readiness
 */
const CROP_MATURITY = {
  wheat:            7,  // age 7
  carrots:          7,  // age 7
  potatoes:         7,  // age 7
  beetroots:        3,  // age 3
  melon:            0,  // melon fruit block (always ready, preserves stem)
  melon_block:      0,  // legacy compatibility
  sweet_berry_bush: 2,  // age 2+
};

/** Passive food animal entity types that may be hunted for food. */
const FOOD_ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'rabbit'];

/** Safe foods that may be eaten without cooking or food poisoning risk. */
const SAFE_FOODS = new Set([
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken',
  'cooked_salmon', 'cooked_cod', 'cooked_rabbit',
  'bread', 'baked_potato', 'apple', 'carrot', 'melon_slice',
  'sweet_berries', 'glow_berries', 'golden_carrot', 'pumpkin_pie',
  'mushroom_stew', 'beetroot_soup', 'rabbit_stew',
  'raw_beef', 'beef', 'raw_porkchop', 'porkchop', 'raw_mutton', 'mutton', 'raw_salmon', 'salmon', 'raw_cod', 'cod',
  'potato', 'beetroot',
]);

/** Cooked meat item names considered high-nutrition acquired food. */
const COOKED_FOOD_ITEMS = new Set([
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken',
  'cooked_salmon', 'cooked_cod', 'cooked_rabbit',
  'bread', 'baked_potato', 'apple', 'carrot', 'melon_slice',
  'sweet_berries', 'glow_berries',
]);

const PLANK_TYPES = [
  'oak_planks',
  'birch_planks',
  'spruce_planks',
  'jungle_planks',
  'acacia_planks',
  'dark_oak_planks',
  'mangrove_planks',
  'cherry_planks',
];

/**
 * Maps any log name to its corresponding plank name.
 *
 * @param {string} logName
 * @returns {string}
 */
function getPlankForLog(logName) {
  if (logName.endsWith('_log')) {
    return logName.replace(/_log$/, '_planks');
  }
  return 'oak_planks';
}

/**
 * Checks whether an item name is any valid log type.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isLog(name) {
  return LOG_TYPES.includes(name) || name.endsWith('_log');
}

/**
 * Checks whether an item name is any valid plank type.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isPlank(name) {
  return PLANK_TYPES.includes(name) || name.endsWith('_planks');
}

/**
 * Stage 5 v1.8 — is a long-leg destination column water, dry, or
 * unknown? S3 v1.7: both stone-relocation legs targeted points in a
 * desert lake/river (leg 1 ended at y=61.4 in the water, leg 2
 * "arrived" at y=61.9 still swimming); the stone search then found
 * nothing, the goal switched to observe_daylight, and the bot spent
 * the afternoon treading water through 61 drowning escapes before
 * dying unsheltered (7/15, down from 12/15). Explore legs have the
 * same shape (S3 v1.7 explore also triggered a drowning escape).
 * A destination is only a search vantage if the bot can stand
 * there. Scan the destination column around the bot's own height:
 * the first non-air block from above is the surface — water there
 * (or water directly over the surface block) means the leg ends
 * swimming. Unloaded chunks return null from blockAt; that is
 * 'unknown', not 'dry', and the leg is still allowed (48-128 block
 * legs routinely leave loaded range) — the controller's dry-land
 * recovery is the backstop for those. Only a positively-wet
 * destination is rejected, in favour of the next heading.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {number} x destination x (block coordinate)
 * @param {number} z destination z (block coordinate)
 * @param {number} refY bot's current y, centre of the scan window
 * @returns {'water'|'dry'|'unknown'}
 */
function destinationWaterState(bot, x, z, refY) {
  if (!bot || typeof bot.blockAt !== 'function') return 'unknown';
  const bx = Math.floor(x);
  const bz = Math.floor(z);
  const top = Math.floor(refY) + 8;
  const bottom = Math.floor(refY) - 12;
  let sawAnyBlock = false;
  for (let y = top; y >= bottom; y--) {
    const block = bot.blockAt(new Vec3(bx, y, bz));
    if (!block) continue; // unloaded chunk column segment
    sawAnyBlock = true;
    if (block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') continue;
    if (block.name === 'water' || block.name === 'flowing_water') return 'water';
    // Solid (or vegetation) surface: wet only if water sits on it.
    const above = bot.blockAt(new Vec3(bx, y + 1, bz));
    if (above && (above.name === 'water' || above.name === 'flowing_water')) return 'water';
    return 'dry';
  }
  return sawAnyBlock ? 'dry' : 'unknown';
}

/**
 * Counts total items matching a predicate or list in the inventory.
 *
 * @param {Array<{name: string, count: number}>} items
 * @param {function(string): boolean} predicate
 * @returns {number}
 */
function countMatching(items, predicate) {
  if (!items || !Array.isArray(items)) return 0;
  return items.reduce((sum, item) => (predicate(item.name) ? sum + item.count : sum), 0);
}

/**
 * Finds the first item in inventory matching a predicate.
 *
 * @param {Array<{name: string, count: number}>} items
 * @param {function(string): boolean} predicate
 * @returns {{name: string, count: number}|null}
 */
function findFirstMatching(items, predicate) {
  if (!items || !Array.isArray(items)) return null;
  return items.find(item => predicate(item.name)) || null;
}

/**
 * Searches for a nearby crafting table block within range.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {number} [maxDistance=24]
 * @param {import('./failure_tracker').FailureTracker|null} [failureTracker=null]
 * @returns {import('prismarine-block').Block|null}
 */
function findNearbyCraftingTable(bot, maxDistance = 24, failureTracker = null) {
  if (!bot || !bot.findBlock) return null;
  const tableId = bot.registry?.blocksByName?.crafting_table?.id;
  if (!tableId) return null;

  return bot.findBlock({
    matching: tableId,
    maxDistance,
    useExtraInfo: b => {
      if (!failureTracker) return true;
      const key = FailureTracker.makeKey('crafting_table', { x: b.position.x, y: b.position.y, z: b.position.z });
      return !failureTracker.isOnCooldown(key);
    },
  });
}

/**
 * Finds a suitable adjacent placement location for a crafting table.
 *
 * @param {import('mineflayer').Bot} bot
 * @returns {Vec3|null}
 */
function findTablePlacementSite(bot) {
  if (!bot || !bot.entity?.position || !bot.blockAt) return null;
  const pos = bot.entity.position.floored();

  // Try 4 cardinal directions at player feet level
  const offsets = [
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
  ];

  for (const offset of offsets) {
    const target = pos.plus(offset);
    const below = target.offset(0, -1, 0);

    const targetBlock = bot.blockAt(target);
    const belowBlock = bot.blockAt(below);

    if (
      targetBlock &&
      (targetBlock.name === 'air' || targetBlock.boundingBox === 'empty') &&
      belowBlock &&
      belowBlock.boundingBox === 'block'
    ) {
      return target;
    }
  }

  return null;
}

const { isDirectlyUnderFeet, hasGravityBlocksAbove, canDigUnderGravityOverhead, findSafeBlock, willExposeFluid, isNearFluid, hasHostileThreatNearby } = require('../actions/gather');
const { isEligibleAdultAnimal, countEligibleAdults } = require('../actions/attack');
const {
  findSafeShelterSite,
  createShelterBlueprint,
  saveBlueprint,
  loadBlueprint,
  validateBlueprintIdentity,
  getServerFingerprint,
  auditEnclosure,
  checkExitSafety,
  isReplaceableVegetation,
  APPROVED_SHELTER_MATERIALS,
} = require('../actions/shelter');

const SHELTER_PREP_TIME = 10000;
const SHELTER_DEADLINE = 12000;
const DAWN_TIME = 23000;

/** Static fallback food points for safe foods when bot registry is unavailable. */
const STATIC_SAFE_FOOD_NUTRITION = {
  cooked_beef: 8,
  cooked_porkchop: 8,
  cooked_mutton: 6,
  cooked_chicken: 6,
  cooked_salmon: 6,
  cooked_cod: 5,
  cooked_rabbit: 5,
  bread: 5,
  baked_potato: 5,
  apple: 4,
  carrot: 3,
  melon_slice: 2,
  sweet_berries: 2,
  glow_berries: 2,
  golden_carrot: 6,
  pumpkin_pie: 8,
  mushroom_stew: 6,
  beetroot_soup: 6,
  rabbit_stew: 10,
  raw_beef: 3,
  beef: 3,
  raw_porkchop: 3,
  porkchop: 3,
  raw_mutton: 2,
  mutton: 2,
  raw_salmon: 2,
  salmon: 2,
  raw_cod: 2,
  cod: 2,
  potato: 1,
  beetroot: 1,
};

/**
 * Returns the nutritional value (food points) for a given safe food item.
 * Prioritizes version-specific bot registry data, falling back to static map.
 *
 * @param {string} itemName
 * @param {import('mineflayer').Bot} [bot]
 * @returns {number}
 */
function getFoodNutrition(itemName, bot = null) {
  if (!SAFE_FOODS.has(itemName)) return 0;
  if (bot?.registry?.foodsByName?.[itemName]?.foodPoints !== undefined) {
    return bot.registry.foodsByName[itemName].foodPoints;
  }
  return STATIC_SAFE_FOOD_NUTRITION[itemName] ?? 0;
}

/**
 * Calculates the total nutritional value of all safe foods in inventory.
 *
 * @param {Array<{name: string, count: number}>} items
 * @param {import('mineflayer').Bot} [bot]
 * @returns {number}
 */
function calculateHeldNutrition(items, bot = null) {
  if (!items || !Array.isArray(items)) return 0;
  let total = 0;
  for (const item of items) {
    if (SAFE_FOODS.has(item.name)) {
      const nutrition = getFoodNutrition(item.name, bot);
      total += nutrition * (item.count || 1);
    }
  }
  return total;
}

/**
 * Counts expendable solid building blocks in inventory (dirt + cobblestone minus 3 reserved for stone pickaxe).
 * Stage 5 v1.2 — sand counts too, as a last-resort fallback only: sand
 * only ever enters the inventory through the fallback gather path (the
 * reserve and shelter gatherers search dirt first and try sand only
 * when no primary material is reachable), so counting it here is honest
 * bookkeeping, not a preference. Sand is a gravity block — a sand wall
 * collapses if its base is broken — so it is never chosen while dirt or
 * cobblestone is available (see selectShelterMaterial).
 * Rejects leaves, logs, planks, ores.
 *
 * @param {Array<{name: string, count: number}>} items
 * @returns {number}
 */
function getExpendableBuildingBlocks(items) {
  if (!items || !Array.isArray(items)) return 0;
  const dirtCount = countMatching(items, name => name === 'dirt' || name === 'grass_block');
  const stoneCount = countMatching(items, name => name === 'cobblestone' || name === 'stone');
  const expendableStone = Math.max(0, stoneCount - 3);
  const sandCount = countMatching(items, name => name === 'sand');
  return dirtCount + expendableStone + sandCount;
}

/**
 * Stage 5 v1.2 — pick the shelter's single material from what the bot
 * actually holds: dirt first, then cobblestone (keeping 3 aside for the
 * stone pickaxe), sand only as a last resort (gravity block, fragile —
 * a sand wall collapses if its base is broken). The blueprint is
 * single-material, so this picks one, never a mix. Defaults to 'dirt'
 * when the bot holds nothing yet — the gather step fetches dirt.
 *
 * Stage 5 v1.3 — pick a material the bot holds ENOUGH of to build the
 * shelter, not just any of it. S3 v1.3 validation: the bot held dirt:3
 * + sand:27, this picked dirt (any dirt > 0), the bot placed its 3 dirt
 * and stalled on the 4th block with item_not_in_inventory although 27
 * sand sat in its inventory — the reserve counts sand as expendable,
 * so the planner thought 30 blocks were available while the blueprint
 * demanded a material the bot had almost none of. Dirt first only when
 * it can cover the whole shelter (25 blocks); same for cobblestone
 * (minus the 3 kept for the pickaxe); sand when it can cover it. When
 * nothing covers the shelter alone, use the largest holding, so the
 * build gets as far as possible and the material-gather step tops it
 * up in the same material.
 *
 * @param {Array<{name: string, count: number}>} items
 * @param {number} [needed=25] - blocks the shelter needs (25 for a
 *   dirt blueprint, 23 for a gravity-material one; 25 covers both)
 * @returns {string}
 */
function selectShelterMaterial(items, needed = 25) {
  if (!items || !Array.isArray(items)) return 'dirt';
  const dirtCount = countMatching(items, name => name === 'dirt' || name === 'grass_block');
  const stoneCount = countMatching(items, name => name === 'cobblestone' || name === 'stone');
  const usableStone = Math.max(0, stoneCount - 3);
  const sandCount = countMatching(items, name => name === 'sand');
  if (dirtCount >= needed) return 'dirt';
  if (usableStone >= needed) return 'cobblestone';
  if (sandCount >= needed) return 'sand';
  const best = [
    { name: 'dirt', count: dirtCount },
    { name: 'cobblestone', count: usableStone },
    { name: 'sand', count: sandCount },
  ].sort((a, b) => b.count - a.count)[0];
  return best.count > 0 ? best.name : 'dirt';
}

/**
 * Calculates the latest safe timeOfDay to begin gathering materials before dusk.
 *
 * @param {Array<{name: string, count: number}>} items
 * @param {number} [targetReserve=25] - building reserve margin (default 25, configurable up to 28-32)
 * @returns {number}
 */
function getLatestSafeGatherStart(items, targetReserve = 25) {
  const current = getExpendableBuildingBlocks(items);
  const needed = Math.max(0, targetReserve - current);
  const estimatedTicks = needed * 120;
  return Math.max(0, SHELTER_PREP_TIME - estimatedTicks);
}


/**
 * Finds the nearest mature, harvestable crop block within range.
 * Only returns blocks that have reached harvest maturity (age threshold).
 *
 * @param {import('mineflayer').Bot} bot
 * @param {FailureTracker} [failureTracker]
 * @param {number} [maxDistance=24]
 * @returns {import('prismarine-block').Block|null}
 */
function findHarvestableCrop(bot, failureTracker, maxDistance = 24) {
  if (!bot || !bot.findBlock) return null;

  let matching;
  if (bot.registry?.blocksByName) {
    matching = Object.keys(CROP_MATURITY)
      .map(name => bot.registry.blocksByName?.[name]?.id)
      .filter(id => id !== undefined);
    if (matching.length === 0) return null;
  } else {
    matching = (b) => b && Object.prototype.hasOwnProperty.call(CROP_MATURITY, b.name);
  }

  return bot.findBlock({
    matching,
    maxDistance,
    useExtraInfo: (b) => {
      // Cooldown check
      const key = FailureTracker.makeKey('gather', { x: b.position.x, y: b.position.y, z: b.position.z, block: b.name });
      if (failureTracker && failureTracker.isOnCooldown(key)) return false;

      // Not under feet
      if (isDirectlyUnderFeet(bot, b.position)) return false;

      // Maturity check
      const minAge = CROP_MATURITY[b.name];
      if (minAge === undefined) return false;
      if (minAge === 0) return true; // melon fruit always harvestable

      const props = b.getProperties ? b.getProperties() : (b._properties || {});
      const ageVal = props.age !== undefined ? props.age : b.metadata;
      if (ageVal === undefined || ageVal === null) return false;
      return Number(ageVal) >= minAge;
    },
  });
}

/**
 * Finds the nearest passive food animal entity within range,
 * enforcing population preservation (requires >= 3 adults of species).
 *
 * @param {import('mineflayer').Bot} bot
 * @param {FailureTracker} [failureTracker]
 * @param {number} [maxDistance=16]
 * @returns {{ entity: object, type: string, distance: number }|null}
 */
function findFoodAnimal(bot, failureTracker, maxDistance = 16) {
  if (!bot || !bot.entities || !bot.entity?.position) return null;

  let best = null;
  let bestDist = Infinity;

  for (const entity of Object.values(bot.entities)) {
    const type = entity.name || entity.type;
    if (!FOOD_ANIMALS.includes(type)) continue;
    if (!isEligibleAdultAnimal(entity)) continue;

    const pos = entity.position;
    if (!pos) continue;

    // Cooldown check
    if (failureTracker) {
      const key = FailureTracker.makeKey('attack', { entityId: entity.id, type });
      if (failureTracker.isOnCooldown(key)) continue;
    }

    const dist = bot.entity.position.distanceTo(pos);
    if (dist <= maxDistance && dist < bestDist) {
      // Check population preservation: need >= 3 adults so at least 2 remain
      const count = countEligibleAdults(bot, type, maxDistance);
      if (count >= 3) {
        best = { entity, type, distance: dist };
        bestDist = dist;
      }
    }
  }

  return best;
}


/**
 * Stage 5 v1.7 — does this stone block have a DRY place to stand while
 * mining it? The pre-v1.7 filter checked the stone block itself
 * (fluid within 2, exposed face) but never the approach/standing
 * cells, so S2 v1.6's chosen stone site repeatedly put the bot in
 * deep water: three drowning escapes at the same site, two deaths,
 * inventory lost twice. A stone is only a work site if some adjacent
 * column offers solid dry footing with dry body/head space at a
 * reachable feet level (one below, level with, or one above the
 * stone). General rule — any shoreline/pond stone on any seed.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {{x:number,y:number,z:number}} pos - stone block position
 * @returns {boolean}
 */
function hasDryStandingCell(bot, pos) {
  if (!bot?.blockAt || !pos) return false;
  const isFluid = (b) => b && ['water', 'flowing_water', 'lava', 'flowing_lava'].includes(b.name);
  const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [ox, oz] of offsets) {
    for (const feetY of [pos.y - 1, pos.y, pos.y + 1]) {
      const floor = bot.blockAt(new Vec3(pos.x + ox, feetY - 1, pos.z + oz));
      const body = bot.blockAt(new Vec3(pos.x + ox, feetY, pos.z + oz));
      const head = bot.blockAt(new Vec3(pos.x + ox, feetY + 1, pos.z + oz));
      if (!floor || floor.boundingBox !== 'block' || isFluid(floor)) continue;
      if (!body || body.boundingBox === 'block' || isFluid(body)) continue;
      if (!head || head.boundingBox === 'block' || isFluid(head)) continue;
      return true;
    }
  }
  return false;
}

/**
 * Searches for safe, exposed stone blocks (adjacent to air, not under feet, no gravity hazards overhead).
 *
 * @param {import('mineflayer').Bot} bot
 * @param {FailureTracker} [failureTracker]
 * @param {number} [maxDistance=32]
 * @returns {import('prismarine-block').Block|null}
 */
function findExposedStone(bot, failureTracker, maxDistance = 32) {
  if (!bot || !bot.findBlock) return null;
  const stoneId = bot.registry?.blocksByName?.stone?.id;
  if (!stoneId) return null;

  const checkStone = (maxDy) => bot.findBlock({
    matching: stoneId,
    maxDistance,
    useExtraInfo: (b) => {
      // Must not be on cooldown
      const colKey = `gather:col:${Math.floor(b.position.x)},${Math.floor(b.position.z)}`;
      if (failureTracker && failureTracker.isOnCooldown(colKey)) return false;
      const key = FailureTracker.makeKey('gather', { x: b.position.x, y: b.position.y, z: b.position.z, block: b.name });
      if (failureTracker && failureTracker.isOnCooldown(key)) return false;

      // Must be near bot walking elevation
      if (bot.entity?.position && Math.abs(b.position.y - bot.entity.position.y) > maxDy) return false;

      // Must not be under feet
      if (isDirectlyUnderFeet(bot, b.position)) return false;

      // Must not have gravity blocks overhead
      if (hasGravityBlocksAbove(bot, b.position)) return false;

      // Must not expose fluid or be near water/lava
      if (willExposeFluid(bot, b.position) || isNearFluid(bot, b.position, 2)) return false;

      // Stage 5 v1.7 — must have a dry standing/approach cell (see
      // hasDryStandingCell; S2 v1.6 drowned twice at a water stone
      // site the block-only filter had passed).
      if (!hasDryStandingCell(bot, b.position)) return false;

      // Must not have hostile mobs near the stone target
      if (hasHostileThreatNearby(bot, 8.0, b.position)) return false;

      // Must be exposed: at least one adjacent face is air
      const offsets = [
        new Vec3(1, 0, 0),
        new Vec3(-1, 0, 0),
        new Vec3(0, 1, 0),
        new Vec3(0, -1, 0),
        new Vec3(0, 0, 1),
        new Vec3(0, 0, -1),
      ];
      for (const off of offsets) {
        const neighbor = bot.blockAt(b.position.plus(off));
        if (neighbor && (neighbor.name === 'air' || neighbor.boundingBox === 'empty')) {
          return true;
        }
      }
      return false;
    },
  });

  return checkStone(2.5) || checkStone(3.5);
}


/**
 * Goal Planner and Prerequisite Solver for Wooden Pickaxe Progression.
 */
class GoalPlanner {
  /**
   * Evaluates current state and resolves the next prerequisite action for the target progression goal.
   * Supports 'wooden_pickaxe' (Tier 1) and 'stone_pickaxe' (Tier 2).
   *
   * @param {object} params
   * @param {import('mineflayer').Bot} params.bot
   * @param {string} [params.goal='wooden_pickaxe']
   * @param {FailureTracker} [params.failureTracker]
   * @param {object} [params.simulatedState] - Optional state override for projected simulations
   * @returns {object} Action proposal or status result
   */
  static planNextAction({ bot, goal = 'wooden_pickaxe', failureTracker = new FailureTracker(), simulatedState = null, targetReserve = 30, targetNutrition = null, dryRun = false }) {
    // Stage 5 v2.0 (review L4) — dry-run planning must not consume
    // real exploration/relocation budget. The planner mutates
    // bot._exploreForWoodAttempts / _stoneRelocateAttempts when it
    // issues a leg; a one-step dry run (controller dryRun:'step')
    // plans against the real bot, so without this flag merely
    // ASKING what the bot would do spent its search budget.
    const items = simulatedState ? simulatedState.inventory : (bot.inventory?.items() || []);

    if (goal === 'observe_daylight') {
      return {
        status: 'waiting',
        reason: 'awaiting_dusk_shelter_prep',
        message: 'Progression and reserves complete; observing daylight until dusk shelter preparation.',
      };
    }

    // Stage 5 v1.9 — wait_for_dawn: the last rung of the recovery
    // ladder. H4/H5 v1.8 held-out: healthy, well-supplied bots went
    // terminal failed_unsafe at night because recovery re-planned
    // build_shelter inside the deadline window where the planner is
    // guaranteed to refuse it. Waiting for dawn in place (flee and
    // emergency eating still preempt in the controller) is a
    // survival behaviour; terminal observing is not.
    if (goal === 'wait_for_dawn') {
      const tod = simulatedState?.timeOfDay ?? (bot?.time?.timeOfDay !== undefined ? bot.time.timeOfDay : 13000);
      if (tod >= DAWN_TIME || tod < 1000) {
        return { status: 'completed', goal: 'wait_for_dawn', message: `Dawn reached (timeOfDay: ${tod}).` };
      }
      return {
        status: 'waiting',
        reason: 'waiting_for_dawn_in_place',
        message: `Waiting for dawn in place (timeOfDay: ${tod}).`,
        details: { timeOfDay: tod },
      };
    }

    // =========================================================================
    // Stage 3C & Stage 4: Acquire Food Goal
    // =========================================================================
    if (goal === 'acquire_food') {
      const currentFood = simulatedState
        ? (simulatedState.food ?? 20)
        : (bot.food ?? 20);
      const isNight = simulatedState
        ? Boolean(simulatedState.isNight)
        : (bot.time?.timeOfDay !== undefined ? (bot.time.timeOfDay >= 12500 && bot.time.timeOfDay < 23500) : false);

      // --- Emergency Gate: food critically low + have safe food → eat immediately ---
      if (currentFood <= 6) {
        const safeFood = items.find(i => SAFE_FOODS.has(i.name) && i.count > 0);
        if (safeFood) {
          return {
            status: 'action_required',
            action: 'eat',
            args: [safeFood.name],
            reason: 'emergency_eat',
            details: { food: currentFood, item: safeFood.name },
            targetKey: FailureTracker.makeKey('eat', safeFood.name),
          };
        }
      }

      // Check held nutrition in inventory
      const heldNutrition = calculateHeldNutrition(items, bot);

      // --- Terminal: Nutrition Reserve Target (Stage 4) ---
      if (targetNutrition !== null && targetNutrition !== undefined) {
        if (heldNutrition >= targetNutrition) {
          return { status: 'completed', goal: 'acquire_food', message: `Held food nutrition reserve sufficient (>= ${targetNutrition}).` };
        }
      } else {
        // --- Terminal: food >= 18 (well-fed) ---
        if (currentFood >= 18) {
          return { status: 'completed', goal: 'acquire_food', message: 'Food level sufficient.' };
        }

        // --- Terminal: food >= 14 and inventory already has adequate high-nutrition food reserve (>= 2 items) ---
        const cookedCount = countMatching(items, name => COOKED_FOOD_ITEMS.has(name));
        if (currentFood >= 14 && cookedCount >= 2) {
          return { status: 'completed', goal: 'acquire_food', message: 'Sufficient cooked/safe food in inventory.' };
        }
      }

      // --- Eat available safe food if hungry ---
      const availableSafeFood = items.find(i => SAFE_FOODS.has(i.name) && i.count > 0);
      if (availableSafeFood && currentFood <= 14) {
        return {
          status: 'action_required',
          action: 'eat',
          args: [availableSafeFood.name],
          reason: 'eat_acquired_food',
          details: { food: currentFood, item: availableSafeFood.name },
          targetKey: FailureTracker.makeKey('eat', availableSafeFood.name),
        };
      }

      // --- Dynamic Nutrition Calculation ---
      const neededFood = (targetNutrition !== null && targetNutrition !== undefined)
        ? Math.max(18 - currentFood, targetNutrition - heldNutrition)
        : Math.max(0, 18 - currentFood);
      // 1 bread = 5 food points
      const neededBread = Math.ceil(neededFood / 5);
      const neededWheat = neededBread * 3;
      const currentWheat = countMatching(items, name => name === 'wheat');

      // --- Phase 1: Bread Crafting (3 wheat per bread, requires crafting table) ---
      if (currentWheat >= 3) {
        const breadToCraft = Math.min(Math.floor(currentWheat / 3), neededBread);

        // Check if crafting table is nearby
        const table = simulatedState
          ? (simulatedState.hasCraftingTable ? { position: { x: 0, y: 64, z: 0 } } : null)
          : findNearbyCraftingTable(bot, 24);

        if (table) {
          return {
            status: 'action_required',
            action: 'craft',
            args: ['bread', breadToCraft],
            reason: 'craft_bread_for_food',
            details: { wheatUsed: breadToCraft * 3, breadProduced: breadToCraft, requiresTable: true },
            targetKey: FailureTracker.makeKey('craft', 'bread'),
          };
        }

        // Table not nearby: check if table can be placed from inventory
        const hasTableInInv = countMatching(items, name => name === 'crafting_table') > 0;
        if (hasTableInInv) {
          const site = simulatedState ? { x: 0, y: 64, z: 1 } : findTablePlacementSite(bot);
          if (site) {
            return {
              status: 'action_required',
              action: 'place',
              args: [site.x, site.y, site.z, 'crafting_table'],
              reason: 'place_crafting_table_for_bread',
              details: { position: site },
              targetKey: FailureTracker.makeKey('place', site),
            };
          }
        }

        // Check if table can be crafted from planks
        const totalPlanks = countMatching(items, name => PLANK_TYPES.includes(name));
        if (totalPlanks >= 4) {
          return {
            status: 'action_required',
            action: 'craft',
            args: ['crafting_table', 1],
            reason: 'craft_crafting_table_for_bread',
            targetKey: FailureTracker.makeKey('craft', 'crafting_table'),
          };
        }

        // Cannot place or craft table: block with no_crafting_table_nearby
        return {
          status: 'blocked',
          reason: 'no_crafting_table_nearby',
          message: 'Bread requires a crafting table, but none was found nearby.',
        };
      }

      // --- Phase 2: Crop Harvest (preferred, replanting enabled) ---
      if (!simulatedState) {
        const cropBlock = findHarvestableCrop(bot, failureTracker, 24);
        if (cropBlock) {
          const targetKey = FailureTracker.makeKey('gather', {
            x: cropBlock.position.x, y: cropBlock.position.y, z: cropBlock.position.z, block: cropBlock.name,
          });
          return {
            status: 'action_required',
            action: 'gather',
            args: [cropBlock.position, { maxDistance: 24, timeoutMs: 20000, replant: true }],
            reason: 'harvest_crop_for_food',
            details: { crop: cropBlock.name, position: cropBlock.position },
            targetKey,
          };
        }
      } else if (simulatedState.hasCrop) {
        return {
          status: 'action_required',
          action: 'gather',
          args: ['wheat', { maxDistance: 24, timeoutMs: 20000, replant: true }],
          reason: 'harvest_crop_for_food',
          details: { crop: 'wheat', simulated: true },
          targetKey: FailureTracker.makeKey('gather', 'wheat'),
        };
      }

      // --- Phase 3: Animal Attack (last resort, daylight only) ---
      if (!isNight) {
        let animalTarget = null;
        if (!simulatedState) {
          // Check if only chickens exist nearby (raw chicken requires cooking before attack)
          const nearbyChickens = Object.values(bot.entities || {}).filter(e =>
            (e.name === 'chicken' || e.type === 'chicken') && isEligibleAdultAnimal(e)
          );
          const hasSafeAnimal = ['cow', 'pig', 'sheep'].some(t => {
            for (const e of Object.values(bot.entities || {})) {
              if ((e.name || e.type) === t && isEligibleAdultAnimal(e)) return true;
            }
            return false;
          });

          if (nearbyChickens.length > 0 && !hasSafeAnimal) {
            return {
              status: 'blocked',
              reason: 'unsafe_food_requires_cooking',
              message: 'Raw chicken requires cooking to prevent food poisoning.',
            };
          }

          animalTarget = findFoodAnimal(bot, failureTracker, 16);
        } else if (simulatedState.hasAnimal) {
          const aType = simulatedState.animalType || 'cow';
          if (aType === 'chicken') {
            return {
              status: 'blocked',
              reason: 'unsafe_food_requires_cooking',
              message: 'Raw chicken requires cooking to prevent food poisoning.',
            };
          }
          animalTarget = { entity: { id: 999 }, type: aType, distance: 8 };
        }

        if (animalTarget) {
          const adults = !simulatedState
            ? countEligibleAdults(bot, animalTarget.type, 16)
            : (simulatedState.adultCount !== undefined ? simulatedState.adultCount : 3);

          if (adults < 3) {
            return {
              status: 'blocked',
              reason: 'insufficient_food_acquired',
              message: `Fewer than 3 adult ${animalTarget.type} nearby; population must be preserved.`,
            };
          }

          const entityId = animalTarget.entity?.id ?? animalTarget.entityId;
          const targetKey = FailureTracker.makeKey('attack', { entityId, type: animalTarget.type });
          return {
            status: 'action_required',
            action: 'attack',
            args: [animalTarget.type],
            reason: 'kill_animal_for_food',
            details: { animalType: animalTarget.type, entityId, distance: animalTarget.distance },
            targetKey,
          };
        }
      }

      return {
        status: 'blocked',
        reason: 'no_food_source_available',
        message: 'No harvestable crops or safe food animals found within range.',
      };
    }

    // =========================================================================
    // Stage 3D: Maintain Building Reserve Goal
    // =========================================================================
    if (goal === 'maintain_building_reserve') {
      const expendable = getExpendableBuildingBlocks(items);
      const req = targetReserve || 30;
      if (expendable >= req) {
        return { status: 'completed', goal: 'maintain_building_reserve', message: `Material reserve maintained (>= ${req} expendable blocks).` };
      }

      // Find safe dirt/grass_block to gather without trenching or creating pits
      let dirtPos = null;
      if (!simulatedState && bot) {
        const dirtBlock = findSafeBlock(bot, 'dirt', 24, failureTracker);
        if (dirtBlock) dirtPos = dirtBlock.position;
      } else {
        dirtPos = { x: 0, y: 64, z: 1 };
      }

      if (!dirtPos) {
        // Stage 5 v1.2 — sand as a last resort (Rob's choice): no
        // reachable dirt (the desert case — dirt sits under sand and, even
        // with the v1.2 reachability fix, may not be findable). Gather
        // sand instead of failing; it counts as expendable (see
        // getExpendableBuildingBlocks) and the shelter blueprint picks
        // it as its material. Fragile (gravity block) but a sand shelter
        // beats standing in the open all night.
        if (!simulatedState && bot) {
          const sandBlock = findSafeBlock(bot, 'sand', 24, failureTracker);
          if (sandBlock) {
            const targetKey = FailureTracker.makeKey('gather', sandBlock.position);
            return {
              status: 'action_required',
              action: 'gather',
              args: [sandBlock.position, { maxDistance: 24, timeoutMs: 20000 }],
              reason: 'gather_sand_reserve',
              details: { currentExpendable: expendable, target: sandBlock.position },
              targetKey,
            };
          }
        }
        return {
          status: 'blocked',
          reason: 'no_building_materials_nearby',
          message: 'Could not find reachable dirt blocks to maintain building reserve.',
        };
      }

      const targetKey = FailureTracker.makeKey('gather', dirtPos);
      return {
        status: 'action_required',
        action: 'gather',
        args: [dirtPos, { maxDistance: 24, timeoutMs: 20000 }],
        reason: 'gather_dirt_reserve',
        details: { currentExpendable: expendable, target: dirtPos },
        targetKey,
      };
    }

    // =========================================================================
    // Stage 3D: Build Shelter Goal
    // =========================================================================
    if (goal === 'build_shelter') {
      const timeOfDay = simulatedState?.timeOfDay ?? (bot?.time?.timeOfDay !== undefined ? bot.time.timeOfDay : 10500);

      // Stage 5 v1.9 — repair and degraded modes are exempt from the
      // deadline. H4 v1.8 held-out savanna: a roof block was removed
      // at TOD 22699 from a 24/25-intact shelter with the bot inside
      // holding materials; recovery re-planned build_shelter, this
      // deadline check refused it instantly, twice, and the bot went
      // terminal 64 ms after the breach. Replacing a few missing
      // blocks in an existing enclosed shelter is not "building a
      // shelter after the deadline" — it is the night-time recovery
      // behaviour that did not exist. Same for a degraded enclosure
      // (fallback built where the bot stands after the proper path
      // failed): refusing it at night recreates the H5 terminal.
      const existingBp = simulatedState?.blueprint || (bot ? loadBlueprint() : null);
      let repairMode = false;
      if (existingBp && !simulatedState && bot &&
          (existingBp.buildState === 'enclosed' || existingBp.buildState === 'waiting')) {
        const audit = auditEnclosure(bot, existingBp);
        repairMode = audit.playerInside && audit.interiorClear &&
          audit.missingCoordinates.length > 0 && audit.missingCoordinates.length <= 6 &&
          audit.foreignBlocks.length === 0;
      }
      const degradedMode = Boolean(existingBp?.degraded);

      // Deadline Failure Check: if timeOfDay is inside the night window
      // (SHELTER_DEADLINE..DAWN_TIME) and not enclosed.
      // Stage 5 v1.2 — the deadline only bites during the first night.
      // After dawn (timeOfDay >= DAWN_TIME) the bot has a full day to
      // build for the coming night; failing then made the post-dawn
      // build_shelter fallback (S2 v1.1, TOD ~23700) fail instantly and
      // burn both unsafe-recovery attempts in 4 seconds.
      if (timeOfDay >= SHELTER_DEADLINE && timeOfDay < DAWN_TIME && !simulatedState?.enclosed &&
          !repairMode && !degradedMode) {
        const bp = existingBp;
        // Stage 5 v1.9 — never abandon an enclosed/waiting shelter
        // here: it is the bot's night cover even if this plan failed.
        if (bp && !['completed', 'enclosed', 'waiting', 'exiting'].includes(bp.buildState)) {
          bp.buildState = 'abandoned';
          if (bot) saveBlueprint(bp);
        }
        return {
          status: 'failed',
          reason: 'shelter_deadline_missed',
          message: `Shelter could not be completed before nightfall (timeOfDay: ${timeOfDay} >= ${SHELTER_DEADLINE}).`,
        };
      }

      // Blueprint resolution
      let blueprint = simulatedState?.blueprint || (bot ? loadBlueprint() : null);
      if (!blueprint || (bot && !validateBlueprintIdentity(blueprint, bot))) {
        let siteResult = null;
        const siteDiagnostics = {};
        if (!simulatedState && bot) {
          siteResult = findSafeShelterSite(bot, failureTracker, 16, siteDiagnostics);
        } else {
          siteResult = {
            site: { x: 20, y: 86, z: 5 },
            center: { x: 20, y: 86, z: 5 },
            exitDirection: { x: 0, y: 0, z: 1 },
          };
        }

        if (!siteResult) {
          return {
            status: 'failed',
            reason: 'no_safe_site',
            message: 'No safe, flat 3x3 natural shelter site found within range.',
            details: { siteDiagnostics },
          };
        }

        // Stage 5 v1.9 — a site 16+ blocks away chosen at/after
        // shelter prep is not plausibly reachable in time and, in
        // steep terrain, may not be reachable at all (H5 v1.8:
        // centre 17.8 blocks away, 12 navigate attempts, bot never
        // moved, ~85 s burned, then terminal). Refuse it here so
        // the recovery ladder builds a degraded enclosure where the
        // bot stands instead of burning dusk on unreachable sites.
        // Before prep time a far site is still attempted normally.
        if (!simulatedState && bot?.entity?.position && timeOfDay >= SHELTER_PREP_TIME) {
          const siteDist = Math.hypot(
            bot.entity.position.x - (siteResult.center.x + 0.5),
            bot.entity.position.z - (siteResult.center.z + 0.5));
          if (siteDist > 16) {
            return {
              status: 'failed',
              reason: 'no_reachable_site',
              message: `Nearest safe shelter site is ${siteDist.toFixed(1)} blocks away at shelter prep; not plausibly reachable.`,
              details: { siteDistance: Math.round(siteDist * 10) / 10, center: siteResult.center, siteDiagnostics },
            };
          }
        }

        // Stage 5 v1.2 — the blueprint is single-material: pick the best
        // the bot actually holds (dirt, then cobblestone, sand only as a
        // last resort). In the desert the bot arrives holding sand, so
        // the shelter is built from sand rather than from dirt it
        // does not have.
        blueprint = createShelterBlueprint(siteResult.center, siteResult.exitDirection, selectShelterMaterial(items), {
          server: getServerFingerprint(bot),
          dimension: bot?.game?.dimension || 'overworld',
          mcVersion: bot?.version || '1.20',
        });
        if (bot) saveBlueprint(blueprint);
      }

      // Stage 5 v1.9 — scan what already stands before demanding
      // materials. A degraded enclosure is mostly existing terrain,
      // and a repair is mostly the intact shelter; counting only
      // verifiedCoordinates made the material gate demand a full
      // reserve for blocks that were already there. Existing solid
      // approved material (or, degraded, any solid non-hazard)
      // counts as verified.
      if (!simulatedState && bot) {
        let scanned = false;
        for (const coord of blueprint.requiredCoordinates) {
          const key = `${coord.x},${coord.y},${coord.z}`;
          if (blueprint.verifiedCoordinates.includes(key)) continue;
          const block = bot.blockAt(new Vec3(coord.x, coord.y, coord.z));
          if (!block || block.boundingBox !== 'block') continue;
          const expected = coord.expectedMaterial || blueprint.material;
          const counts = blueprint.degraded
            ? !['lava', 'flowing_lava', 'water', 'flowing_water', 'fire', 'soul_fire', 'cactus', 'magma_block'].includes(block.name)
            : (block.name === expected ||
               (APPROVED_SHELTER_MATERIALS.has(block.name) && APPROVED_SHELTER_MATERIALS.has(expected)));
          if (counts) {
            coord.expectedMaterial = block.name;
            coord.material = block.name;
            coord.verified = true;
            blueprint.verifiedCoordinates.push(key);
            scanned = true;
          }
        }
        if (scanned) saveBlueprint(blueprint);
      }

      // Check remaining materials needed for this blueprint
      const remainingNeeded = blueprint.requiredCoordinates.filter(
        c => !blueprint.verifiedCoordinates.includes(`${c.x},${c.y},${c.z}`)
      ).length;

      // Stage 5 v1.9 — repair/degraded placement uses whatever
      // expendable material is actually held. The blueprint's
      // original material may be gone (placed in the shelter);
      // insisting on it while dirt sits in inventory would fail a
      // one-block repair for bookkeeping reasons.
      if ((repairMode || degradedMode) && remainingNeeded > 0) {
        const heldOf = (name) => countMatching(items, n =>
          name === 'dirt' ? (n === 'dirt' || n === 'grass_block') :
          name === 'cobblestone' ? (n === 'cobblestone' || n === 'stone') : n === name);
        if (heldOf(blueprint.material) < remainingNeeded) {
          const alternative = selectShelterMaterial(items, remainingNeeded);
          if (heldOf(alternative) > heldOf(blueprint.material)) {
            blueprint.material = alternative;
            if (bot) saveBlueprint(blueprint);
          }
        }
      }

      const expendable = getExpendableBuildingBlocks(items);
      const isInitialGather = (blueprint.verifiedCoordinates || []).length === 0 && !degradedMode;
      const targetMaterials = isInitialGather ? Math.max(remainingNeeded, targetReserve || 30) : remainingNeeded;

      // Stage 5 v1.9 — at night, repair/degraded placement does not
      // go gathering: leaving a breached shelter (or an unenclosed
      // degraded build) to hunt dirt in the dark is how a one-block
      // problem becomes a death. If held material cannot cover the
      // remaining blocks, fail honestly and let the recovery ladder
      // move to wait-for-dawn in place.
      if ((repairMode || degradedMode) && expendable < remainingNeeded &&
          timeOfDay >= SHELTER_DEADLINE && timeOfDay < DAWN_TIME) {
        return {
          status: 'failed',
          reason: repairMode ? 'repair_materials_missing' : 'degraded_materials_exhausted',
          message: `Held expendable blocks (${expendable}) cannot cover ${remainingNeeded} remaining shelter blocks at night.`,
          details: { expendable, remainingNeeded },
        };
      }
      if (expendable < targetMaterials && !simulatedState?.hasBlueprint) {
        let gatherPos = null;
        // Stage 5 v1.2 — gather the blueprint's material: sand when the
        // shelter is a sand fallback, dirt otherwise.
        let gatherMaterial = blueprint.material === 'sand' ? 'sand' : 'dirt';
        if (!simulatedState && bot?.findBlock) {
          const cx = blueprint.center.x;
          const cy = blueprint.center.y;
          const cz = blueprint.center.z;
          const findMaterialBlock = (materialName) => {
            const materialIds = materialName === 'sand'
              ? [bot.registry?.blocksByName?.sand?.id].filter(Boolean)
              : [
                bot.registry?.blocksByName?.dirt?.id,
                bot.registry?.blocksByName?.grass_block?.id,
              ].filter(Boolean);
            return bot.findBlock({
              matching: materialIds.length > 0 ? materialIds : materialName,
              maxDistance: 24,
              useExtraInfo: (b) => {
                if (!b || !b.position) return false;
                // Strictly exclude shelter 3x3 footprint and perimeter to prevent gathering own shelter blocks or digging holes around entrance
                if (Math.abs(b.position.x - cx) <= 3 && Math.abs(b.position.z - cz) <= 3) {
                  return false;
                }
                if (isDirectlyUnderFeet(bot, b.position)) return false;
                // Stage 5 v1.2 — dirt/grass/sand under a sand/gravel
                // layer is gatherable (see canDigUnderGravityOverhead).
                if (hasGravityBlocksAbove(bot, b.position) && !canDigUnderGravityOverhead(b.name)) return false;
                if (bot.entity?.position) {
                  const dy = b.position.y - Math.floor(bot.entity.position.y);
                  // Prefer surface dirt at foot level (dy = -1) or waist level (dy = 0)
                  // Never dig trenches (dy < -1) or elevated ledge blocks (dy > 1)
                  if (dy > 1 || dy < -1) return false;
                }
                // Prevent trenching: block must be on surface (air, foliage,
                // or a sand layer above it — dirt under sand is surface
                // material in deserts, see canDigUnderGravityOverhead)
                const above = bot.blockAt ? bot.blockAt(b.position.offset(0, 1, 0)) : null;
                if (above && !['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'dandelion', 'poppy', 'sand'].includes(above.name)) {
                  return false;
                }
                // Prevent creating pits: block directly below must be solid supporting ground
                const below = bot.blockAt ? bot.blockAt(b.position.offset(0, -1, 0)) : null;
                if (!below || ['air', 'cave_air', 'water', 'lava'].includes(below.name)) {
                  return false;
                }
                const colKey = `gather:col:${Math.floor(b.position.x)},${Math.floor(b.position.z)}`;
                if (failureTracker && failureTracker.isOnCooldown(colKey)) return false;
                const key = FailureTracker.makeKey('gather', b.position);
                return !failureTracker || !failureTracker.isOnCooldown(key);
              },
            });
          };
          const targetBlock = findMaterialBlock(gatherMaterial);
          if (targetBlock) gatherPos = targetBlock.position;
          // Stage 5 v1.2 — sand fallback: no dirt reachable (desert),
          // gather sand and switch the (not-yet-started) blueprint to it.
          if (!gatherPos && gatherMaterial === 'dirt') {
            const sandBlock = findMaterialBlock('sand');
            if (sandBlock) {
              gatherPos = sandBlock.position;
              gatherMaterial = 'sand';
              if (isInitialGather) {
                blueprint.material = 'sand';
                if (bot) saveBlueprint(blueprint);
              }
            }
          }
        }

        if (!simulatedState && !gatherPos) {
          return {
            status: 'failed',
            reason: 'no_safe_material_source',
            details: { currentExpendable: expendable, needed: targetMaterials - expendable },
          };
        }

        return {
          status: 'action_required',
          action: 'gather',
          args: [gatherPos || gatherMaterial, { maxDistance: 24, timeoutMs: 20000 }],
          reason: 'gather_materials_for_shelter',
          details: { currentExpendable: expendable, needed: targetMaterials - expendable, material: gatherMaterial },
          targetKey: FailureTracker.makeKey('gather', gatherPos || gatherMaterial),
        };
      }

      // Immediate Navigation to Center: bot must stand at center before placing blocks
      const centerTarget = {
        x: blueprint.center.x + 0.5,
        y: blueprint.center.y,
        z: blueprint.center.z + 0.5,
      };

      if (!simulatedState && bot) {
        const bpos = bot.entity?.position;
        const distToCenter = bpos ? Math.hypot(bpos.x - centerTarget.x, bpos.z - centerTarget.z) : 0;
        // Stage 5 v1.9 — repair/degraded builds start with the bot
        // already inside the footprint, rarely exactly centred.
        // Navigating to the exact centre of a 1x1 interior is a
        // pathfinder trap (H4 bot stood 0.86 blocks off-centre);
        // placement reach covers the perimeter from anywhere inside.
        if (distToCenter > 0.4 && !((repairMode || degradedMode) && distToCenter <= 1.5)) {
          const targetKey = FailureTracker.makeKey('navigate', blueprint.center);
          // Stage 5 v1.5 — generalise the v1.4 crafting-table fallback
          // to the shelter return. S5 v1.4: the table loop was gone,
          // but navigate_to_shelter_center failed instantly ~7x/sec
          // (12.9 blocks through mountain terrain), tripped unsafe
          // recovery twice, then failed_unsafe at dusk — no shelter,
          // night spent fleeing. An unreachable shelter is useless
          // however well sited: after 3 failed navigates (blacklist),
          // abandon it and re-site where the bot stands (nearest safe
          // site to the bot, old centre cooled down so it is not
          // re-picked), capped at 3 re-sites per run so a bot in truly
          // impassable terrain fails honestly instead of re-siting
          // forever. Same shape audited elsewhere: reserve/stone
          // gathers already cool their target column down on failure
          // and pick a new target; the exit landing tries alternatives
          // below; the crafting table got this treatment in v1.4.
          if (failureTracker && failureTracker.isBlacklisted(targetKey)) {
            const resiteKey = 'shelter_resite';
            if (!failureTracker.isBlacklisted(resiteKey)) {
              failureTracker.recordFailure(resiteKey, 'shelter_center_unreachable', 60000);
              failureTracker.recordFailure(
                `shelter_site_${blueprint.center.x}_${blueprint.center.y}_${blueprint.center.z}`,
                'shelter_center_unreachable', 300000);
              const resiteDiagnostics = {};
              const siteResult = findSafeShelterSite(bot, failureTracker, 16, resiteDiagnostics);
              // Stage 5 v1.9 — a re-site still 12+ blocks away after
              // the centre already proved unreachable is the H5 v1.8
              // shape (three re-sites at 15-18.5 blocks, bot never
              // moved). Fail here so recovery builds degraded where
              // the bot stands instead of repeating unreachable
              // navigates until the terminal.
              if (siteResult && bpos) {
                const resiteDist = Math.hypot(bpos.x - (siteResult.center.x + 0.5), bpos.z - (siteResult.center.z + 0.5));
                if (resiteDist > 12) {
                  return {
                    status: 'failed',
                    reason: 'shelter_center_unreachable_no_resite',
                    message: `Nearest re-site is ${resiteDist.toFixed(1)} blocks away after the centre proved unreachable.`,
                    details: { resiteDistance: Math.round(resiteDist * 10) / 10, center: siteResult.center, siteDiagnostics: resiteDiagnostics },
                  };
                }
              }
              if (siteResult) {
                blueprint = createShelterBlueprint(siteResult.center, siteResult.exitDirection, blueprint.material, {
                  server: getServerFingerprint(bot),
                  dimension: bot?.game?.dimension || 'overworld',
                  mcVersion: bot?.version || '1.20',
                });
                saveBlueprint(blueprint);
                const newCenter = {
                  x: blueprint.center.x + 0.5,
                  y: blueprint.center.y,
                  z: blueprint.center.z + 0.5,
                };
                const newDist = bpos ? Math.hypot(bpos.x - newCenter.x, bpos.z - newCenter.z) : 0;
                if (newDist > 0.4) {
                  return {
                    status: 'action_required',
                    action: 'navigate',
                    args: [newCenter.x, newCenter.y, newCenter.z, 0.2],
                    reason: 'navigate_to_resited_shelter_center',
                    details: { center: blueprint.center, target: newCenter, resited: true },
                    targetKey: FailureTracker.makeKey('navigate', blueprint.center),
                  };
                }
                // Bot already stands at the new centre: fall through to
                // the coordinate loop and start placing.
              } else {
                return {
                  status: 'failed',
                  reason: 'shelter_center_unreachable_no_resite',
                  message: 'Shelter centre unreachable and no safe re-site near the bot.',
                  details: { siteDiagnostics: resiteDiagnostics },
                };
              }
            } else {
              return {
                status: 'failed',
                reason: 'shelter_center_unreachable',
                message: 'Shelter centre unreachable after repeated re-sites.',
              };
            }
          } else {
            return {
              status: 'action_required',
              action: 'navigate',
              args: [centerTarget.x, centerTarget.y, centerTarget.z, 0.2],
              reason: 'navigate_to_shelter_center',
              details: { center: blueprint.center, target: centerTarget },
              targetKey,
            };
          }
        }
      }

      // Check coordinates sequentially
      for (const coord of blueprint.requiredCoordinates) {
        const coordKey = `${coord.x},${coord.y},${coord.z}`;
        if (blueprint.verifiedCoordinates.includes(coordKey)) continue;

        // Stage 5 v1.3 — bail out fast instead of re-issuing the same
        // place intent forever: if this coordinate's place action is
        // blacklisted (≥3 consecutive failures, e.g. a gravity block
        // over the open doorway), the build cannot proceed here. S3
        // v1.2 spun 838 identical place intents on one coordinate until
        // the dusk deadline spent both unsafe-recovery attempts. A
        // failed plan hands control to the controller's bounded
        // recovery instead of spinning.
        if (!simulatedState && failureTracker) {
          const placeKey = FailureTracker.makeKey('place', coord);
          if (failureTracker.isBlacklisted(placeKey)) {
            return {
              status: 'failed',
              reason: 'shelter_block_unplaceable',
              message: `Shelter block at (${coord.x}, ${coord.y}, ${coord.z}) cannot be placed (place action blacklisted after repeated failures).`,
              details: { coordinate: coord, material: blueprint.material },
            };
          }
        }

        if (!simulatedState && bot) {
          const block = bot.blockAt(new Vec3(coord.x, coord.y, coord.z));
          const expectedMat = coord.expectedMaterial || blueprint.material;
          const isApproved = block && (
            block.name === expectedMat ||
            (APPROVED_SHELTER_MATERIALS.has(block.name) && APPROVED_SHELTER_MATERIALS.has(expectedMat))
          );

          if (block && isApproved) {
            if (block.name !== expectedMat) {
              coord.expectedMaterial = block.name;
              coord.material = block.name;
              coord.substitutionReason = 'pre_existing_approved_material';
            }
            blueprint.verifiedCoordinates.push(coordKey);
            saveBlueprint(blueprint);
            continue;
          }

          // Stage 5 v1.9 — degraded enclosure: existing solid terrain
          // counts as enclosure (see auditEnclosure); a hazard in the
          // footprint is the one thing that still fails the build.
          if (blueprint.degraded && block && block.boundingBox === 'block' && !isApproved) {
            if (['lava', 'flowing_lava', 'water', 'flowing_water', 'fire', 'soul_fire', 'cactus', 'magma_block'].includes(block.name)) {
              return {
                status: 'failed',
                reason: 'degraded_hazard_in_footprint',
                message: `Hazardous block "${block.name}" occupies degraded enclosure coordinate (${coord.x}, ${coord.y}, ${coord.z}).`,
                details: { foreignBlock: block.name, coordinate: coord },
              };
            }
            coord.expectedMaterial = block.name;
            coord.material = block.name;
            coord.substitutionReason = 'degraded_existing_terrain';
            blueprint.verifiedCoordinates.push(coordKey);
            saveBlueprint(blueprint);
            continue;
          }

          if (block && (isReplaceableVegetation(block.name) ||
              (blueprint.degraded && block.name.endsWith('_leaves')))) {
            const targetKey = FailureTracker.makeKey('gather', coord);
            return {
              status: 'action_required',
              action: 'gather',
              args: [coord, { timeoutMs: 10000, collectionOptional: true }],
              reason: 'clear_vegetation_for_shelter',
              details: { block: block.name, coordinate: coord },
              targetKey,
            };
          }

          if (block && block.boundingBox === 'block' && !isApproved) {
            blueprint.buildState = 'abandoned';
            saveBlueprint(blueprint);
            return {
              status: 'failed',
              reason: 'foreign_block_in_shelter_footprint',
              message: `Foreign block "${block.name}" occupies blueprint coordinate (${coord.x}, ${coord.y}, ${coord.z}).`,
              details: { foreignBlock: block.name, coordinate: coord },
            };
          }

          // Block is empty air -> dispatch place
          const targetKey = FailureTracker.makeKey('place', coord);
          return {
            status: 'action_required',
            action: 'place',
            args: [coord.x, coord.y, coord.z, blueprint.material],
            reason: 'place_shelter_block',
            details: {
              phase: coord.phase,
              blockIndex: coord.blockIndex,
              coordinate: coord,
              material: blueprint.material,
            },
            targetKey,
          };
        } else {
          // Simulation path
          blueprint.verifiedCoordinates.push(coordKey);
          return {
            status: 'action_required',
            action: 'place',
            args: [coord.x, coord.y, coord.z, blueprint.material],
            reason: 'place_shelter_block',
            details: {
              phase: coord.phase,
              blockIndex: coord.blockIndex,
              coordinate: coord,
              material: blueprint.material,
            },
            targetKey: FailureTracker.makeKey('place', coord),
          };
        }
      }

      // All 25 blocks placed -> run comprehensive enclosure audit!
      const audit = (simulatedState || !bot)
        ? { enclosed: true, missingCoordinates: [], playerInside: true }
        : auditEnclosure(bot, blueprint);

      if (audit.enclosed) {
        blueprint.buildState = 'enclosed';
        if (bot) saveBlueprint(blueprint);
        return {
          status: 'completed',
          goal: 'build_shelter',
          message: 'Shelter construction complete and fully enclosed.',
          details: { center: blueprint.center, material: blueprint.material },
        };
      }

      return {
        status: 'failed',
        reason: 'enclosure_audit_failed',
        message: 'Shelter coordinates placed but full enclosure audit failed.',
        details: audit,
      };
    }

    // =========================================================================
    // Stage 3D: Wait Out Night Goal
    // =========================================================================
    if (goal === 'wait_out_night') {
      const timeOfDay = simulatedState?.timeOfDay ?? (bot?.time?.timeOfDay !== undefined ? bot.time.timeOfDay : 13000);
      const currentFood = simulatedState ? (simulatedState.food ?? 20) : (bot.food ?? 20);
      const currentHealth = simulatedState ? (simulatedState.health ?? 20) : (bot?.health ?? 20);

      // Safe Exit Window: actual dawn has arrived after nightfall (timeOfDay >= 23000 or early morning window < 1000)
      const isDawn = timeOfDay >= DAWN_TIME || timeOfDay < 1000;
      // If entered due to daytime emergency health, exit only once health has recovered to safe levels
      const isDaytime = timeOfDay >= 1000 && timeOfDay < SHELTER_PREP_TIME;
      const isHealthRecovered = currentHealth > 14;

      if (isDawn || (isDaytime && isHealthRecovered)) {
        return {
          status: 'completed',
          goal: 'wait_out_night',
          message: `Safe exit window reached (timeOfDay: ${timeOfDay}, health: ${currentHealth}).`,
        };
      }

      // Check hunger while sheltered: eat when hunger is low (<= 14) or to reach regeneration threshold (food >= 18) when health < 20
      const needsRegenFood = currentHealth < 20 && currentFood < 18;
      if (currentFood <= 14 || needsRegenFood) {
        const safeFood = items.find(i => SAFE_FOODS.has(i.name) && i.count > 0);
        if (safeFood) {
          return {
            status: 'action_required',
            action: 'eat',
            args: [safeFood.name],
            reason: needsRegenFood ? 'eat_for_natural_regeneration' : 'eat_while_sheltered',
            details: { food: currentFood, health: currentHealth, item: safeFood.name },
            targetKey: FailureTracker.makeKey('eat', safeFood.name),
          };
        }
      }

      return {
        status: 'waiting',
        reason: 'waiting_for_daylight',
        message: `Waiting safely inside shelter (timeOfDay: ${timeOfDay}).`,
        details: { timeOfDay },
      };
    }

    // =========================================================================
    // Stage 3D: Leave Shelter Goal
    // =========================================================================
    if (goal === 'leave_shelter') {
      const blueprint = simulatedState?.blueprint || (bot ? loadBlueprint() : null);
      if (!blueprint) {
        return { status: 'completed', goal: 'leave_shelter', message: 'No active blueprint; already outside.' };
      }

      // 1. Pre-exit safety recheck
      const safety = simulatedState || !bot ? { safe: true, reason: 'exit_safe' } : checkExitSafety(bot, blueprint);
      if (!safety.safe) {
        return {
          status: 'waiting',
          reason: safety.reason,
          message: `Exit outside is currently unsafe (${safety.reason}); delaying doorway opening.`,
        };
      }

      // 2. Doorway clearance: upper exit block (y=1) then lower exit block (y=0)
      const upperExit = blueprint.exitCoordinates.find(c => c.layer === 1) || blueprint.exitCoordinates[1];
      const lowerExit = blueprint.exitCoordinates.find(c => c.layer === 0) || blueprint.exitCoordinates[0];

      if (!simulatedState && bot) {
        const upperBlock = bot.blockAt(new Vec3(upperExit.x, upperExit.y, upperExit.z));
        if (upperBlock && upperBlock.name !== 'air') {
          const targetKey = FailureTracker.makeKey('gather', upperExit);
          return {
            status: 'action_required',
            action: 'gather',
            args: [upperExit, { timeoutMs: 15000, collectionOptional: true }],
            reason: 'clear_upper_exit_doorway',
            details: { target: upperExit },
            targetKey,
          };
        }

        const lowerBlock = bot.blockAt(new Vec3(lowerExit.x, lowerExit.y, lowerExit.z));
        if (lowerBlock && lowerBlock.name !== 'air') {
          // Stage 5 v1.3 — the bot must not be standing on the block it
          // is about to dig: gather.js refuses any target directly
          // underfoot (target_under_feet) and the planner re-issues the
          // same clear intent once a tick forever. S3 v1.3 validation:
          // after clearing the upper exit block the bot ended up standing
          // on the lower one — 778 identical clear_lower_exit_doorway
          // intents, dawn exit never verified, the run expired inside
          // its own shelter. Step aside to the shelter center first;
          // the next tick the gather can proceed.
          if (isDirectlyUnderFeet(bot, lowerExit)) {
            const stepAside = {
              x: blueprint.center.x + 0.5,
              y: blueprint.center.y,
              z: blueprint.center.z + 0.5,
            };
            const stepAsideKey = FailureTracker.makeKey('navigate', stepAside);
            return {
              status: 'action_required',
              action: 'navigate',
              args: [stepAside.x, stepAside.y, stepAside.z, 0.4],
              reason: 'step_off_exit_block',
              details: { target: lowerExit, stepAside },
              targetKey: stepAsideKey,
            };
          }
          const targetKey = FailureTracker.makeKey('gather', lowerExit);
          return {
            status: 'action_required',
            action: 'gather',
            args: [lowerExit, { timeoutMs: 15000, collectionOptional: true }],
            reason: 'clear_lower_exit_doorway',
            details: { target: lowerExit },
            targetKey,
          };
        }

        // 3. Step outside doorway
        const landing = {
          x: blueprint.center.x + blueprint.exitDirection.x * 2 + 0.5,
          y: blueprint.center.y,
          z: blueprint.center.z + blueprint.exitDirection.z * 2 + 0.5,
        };
        const bpos = bot.entity?.position;
        const distToLanding = bpos ? Math.hypot(bpos.x - landing.x, bpos.z - landing.z) : 0;

        if (distToLanding > 0.6) {
          // Stage 5 v1.5 — same unreachable-target audit as the shelter
          // return: if the landing navigate is blacklisted, try the
          // other doorway landings instead of re-issuing it until the
          // run expires inside the shelter (the S3 v1.3 dawn-exit
          // stall shape). Doorway is already cleared at this point, so
          // if every landing is unreachable the bot is not trapped —
          // complete and let the next goal walk it out.
          const landings = [landing,
            { x: blueprint.center.x + blueprint.exitDirection.x * 3 + 0.5, y: blueprint.center.y, z: blueprint.center.z + blueprint.exitDirection.z * 3 + 0.5 },
            { x: blueprint.center.x + blueprint.exitDirection.z * 2 + 0.5, y: blueprint.center.y, z: blueprint.center.z + blueprint.exitDirection.x * 2 + 0.5 },
            { x: blueprint.center.x - blueprint.exitDirection.z * 2 + 0.5, y: blueprint.center.y, z: blueprint.center.z - blueprint.exitDirection.x * 2 + 0.5 },
          ];
          for (const candidate of landings) {
            const targetKey = FailureTracker.makeKey('navigate', candidate);
            if (failureTracker && failureTracker.isBlacklisted(targetKey)) continue;
            return {
              status: 'action_required',
              action: 'navigate',
              args: [candidate.x, candidate.y, candidate.z, 0.4],
              reason: 'step_outside_shelter',
              details: { landing: candidate },
              targetKey,
            };
          }
          // All landings blacklisted: fall through to completion.
        }
      }

      // Mark completed & clean up
      blueprint.buildState = 'completed';
      if (bot) saveBlueprint(blueprint);
      return {
        status: 'completed',
        goal: 'leave_shelter',
        message: 'Successfully exited shelter at dawn.',
      };
    }

    // =========================================================================
    // Tier 2: Stone Pickaxe Progression
    // =========================================================================
    if (goal === 'stone_pickaxe') {
      const hasStonePickaxe = countMatching(items, name => name === 'stone_pickaxe') > 0;
      if (hasStonePickaxe) {
        return { status: 'completed', goal: 'stone_pickaxe', message: 'Stone pickaxe acquired.' };
      }

      // 1. Check if agent has a pickaxe (wooden_pickaxe or better) to harvest stone
      const hasPickaxe = countMatching(items, name => name.endsWith('_pickaxe')) > 0;
      if (!hasPickaxe) {
        // Delegate to Tier 1 planner to produce wooden_pickaxe first!
        const subPlan = GoalPlanner.planNextAction({ bot, goal: 'wooden_pickaxe', failureTracker, simulatedState });
        return subPlan;
      }

      // 2. Check cobblestone: need 3 cobblestone
      const totalCobble = countMatching(items, name => name === 'cobblestone');
      if (totalCobble < 3) {
        // Check if pickaxe is currently equipped in hand
        const heldItem = simulatedState ? simulatedState.heldItem : bot?.heldItem?.name;
        if (heldItem !== 'wooden_pickaxe' && !heldItem?.endsWith('_pickaxe')) {
          const pickaxeItem = findFirstMatching(items, name => name.endsWith('_pickaxe'));
          const toolName = pickaxeItem ? pickaxeItem.name : 'wooden_pickaxe';
          const targetKey = FailureTracker.makeKey('equip', toolName);
          return {
            status: 'action_required',
            action: 'equip',
            args: [toolName, 'hand'],
            reason: 'equip_pickaxe_for_mining',
            details: { tool: toolName },
            targetKey,
          };
        }


        // Find safe exposed stone.
        // Stage 5 v1.2 — widen the search to 64 blocks before giving
        // up. In v1.1 S1/S2 no stone was ever attempted: nothing exposed
        // within 32 blocks, so the reserve detour below fired immediately
        // and the bot never mined stone.
        let stonePos = null;
        let stoneDistance = 32;
        if (!simulatedState) {
          let block = findExposedStone(bot, failureTracker, 32);
          if (!block) {
            block = findExposedStone(bot, failureTracker, 64);
            stoneDistance = 64;
          }
          if (!block) {
            const expendable = getExpendableBuildingBlocks(items);
            if (expendable < (targetReserve || 30)) {
              const dirtBlock = findSafeBlock(bot, 'dirt', 24, failureTracker);
              if (dirtBlock) {
                const targetKey = FailureTracker.makeKey('gather', dirtBlock.position);
                return {
                  status: 'action_required',
                  action: 'gather',
                  args: [dirtBlock.position, { maxDistance: 24, timeoutMs: 30000 }],
                  reason: 'gather_building_reserve_early',
                  details: { currentExpendable: expendable, targetReserve: targetReserve || 30 },
                  targetKey,
                };
              }
            }
            // Stage 5 v1.5 — desert stone (Rob approved the scope).
            // S3 has failed only Tool Progression at 14/15 in v1.3 and
            // v1.4: no exposed stone within 64 blocks of the desert
            // spawn, so the stone pickaxe can never be crafted and the
            // seed is capped below a pass however well the bot plays.
            // (v1.5 answered this with a staircase dig; v1.8 removed
            // it — see the removal note below.)
            const tod = bot?.time?.timeOfDay ?? 0;
            const reserveMet = getExpendableBuildingBlocks(items) >= (targetReserve || 30);
            // Stage 5 v1.7 — retry stone later the SAME day by
            // relocating and re-searching, instead of the controller
            // switching to observe_daylight until dusk. Diagnosis of
            // v1.6: passing runs finish the chain by ~TOD 3100; any
            // slip past ~TOD 6000 was terminal because a blocked
            // stone goal waited for dusk (S1 switched at TOD 6819
            // with ~145 awaiting_dusk intents after it; S3 at 8979).
            // "No exposed stone within 64 blocks of HERE" is a
            // statement about this spot, not the world — attempt-1
            // S1 passed on the same seed from a luckier standing
            // spot. So when the reserve is already met (shelter not
            // at risk) and it is still morning/midday, walk a leg in
            // a fresh heading and search again. Budget is explicit:
            // at most 3 legs of 48 blocks, each leg spends budget
            // even if it fails to path, and no leg starts at/after
            // TOD 9000 so the shelter-prep deadline (10000) stays
            // hard — a 45 s leg is ~900 ticks of daylight. Headings
            // rotate through all four; no heading is seed geography.
            if (reserveMet && bot?.entity?.position && (tod < 9000 || tod >= DAWN_TIME)) {
              if (tod >= DAWN_TIME && !bot._stoneRelocateDawnReset && !dryRun) {
                bot._stoneRelocateAttempts = 0;
                bot._stoneRelocateWaterSkips = 0;
                bot._stoneRelocateDawnReset = true;
              }
              const headings = [{ x: 1, z: 0 }, { x: 0, z: -1 }, { x: -1, z: 0 }, { x: 0, z: 1 }];
              // Stage 5 v1.8 — water-safe destinations (see
              // destinationWaterState): a heading whose destination
              // column is positively water is skipped for the next
              // heading. Skipping does not spend a leg (no walking
              // happened), but headings examined are bounded so an
              // all-water surround returns blocked instead of
              // spinning the planner.
              let headingsExamined = 0;
              while ((bot._stoneRelocateAttempts || 0) < 3 && headingsExamined < 4) {
                const attempt = bot._stoneRelocateAttempts || 0;
                const skip = bot._stoneRelocateWaterSkips || 0;
                const d = headings[(attempt + skip) % 4];
                headingsExamined += 1;
                const pos = bot.entity.position;
                const target = {
                  x: Math.floor(pos.x) + d.x * 48 + 0.5,
                  y: Math.floor(pos.y),
                  z: Math.floor(pos.z) + d.z * 48 + 0.5,
                };
                if (destinationWaterState(bot, target.x, target.z, pos.y) === 'water') {
                  if (!dryRun) bot._stoneRelocateWaterSkips = skip + 1;
                  continue;
                }
                if (!dryRun) bot._stoneRelocateAttempts = attempt + 1;
                const targetKey = FailureTracker.makeKey('navigate', target);
                if (failureTracker && failureTracker.isBlacklisted(targetKey)) continue;
                return {
                  status: 'action_required',
                  action: 'navigate',
                  args: [target.x, target.y, target.z, 2, 45000],
                  reason: 'relocate_for_stone',
                  details: { attempt: attempt + 1, heading: d, target, timeOfDay: tod },
                  targetKey,
                };
              }
            }
            // Stage 5 v1.8 — dig fallback REMOVED (Rob approved the
            // decision point). Evidence across three versions: the
            // staircase dig never once succeeded live — S1 v1.6 dug
            // to depth 18 and gained 0 cobblestone; H3 v1.7 fired
            // once and was damage-preempted after 28 s with 0
            // gained; every other run it was either not reached or
            // blacklisted. Unit tests proved the shell-mining logic
            // in a mock world, but live it only ever consumed the
            // morning it was meant to save. Relocation (v1.7) is
            // the mechanism that demonstrably works — H3 sheltered
            // and survived at 14/15 on relocation legs alone — so
            // when relocation is exhausted the honest answer is
            // blocked, and the controller waits for dusk with the
            // reserve intact instead of digging a hole. The
            // primitive is removed with it; no dead code by default.
            return {
              status: 'blocked',
              reason: 'no_exposed_stone_found',
              message: 'No safe exposed stone blocks found within reach.',
            };
          }
          stonePos = block.position;
          // Stone found: the relocation budget is for THIS search
          // episode, not the whole run (v1.7 fix 1).
          if (bot && !dryRun) { bot._stoneRelocateAttempts = 0; bot._stoneRelocateWaterSkips = 0; }
        }

        const targetKey = FailureTracker.makeKey('gather', stonePos || 'stone');
        return {
          status: 'action_required',
          action: 'gather',
          // Far stone (found on the 64-block pass) needs a longer walk:
          // scale the gather distance and timeout with it, as the v1.1
          // wood fix does for far trees.
          args: [stonePos || 'stone', { maxDistance: stoneDistance, timeoutMs: stoneDistance > 32 ? 60000 : 30000 }],
          reason: 'gather_stone_for_cobblestone',
          details: { currentCobblestone: totalCobble, neededCobblestone: 3 },
          targetKey,
        };
      }

      // 3. Cobblestone >= 3! Check sticks: need 2 sticks
      const totalSticks = countMatching(items, name => name === 'stick');
      if (totalSticks < 2) {
        const totalPlanks = countMatching(items, isPlank);
        if (totalPlanks >= 2) {
          const targetKey = FailureTracker.makeKey('craft', 'stick');
          return {
            status: 'action_required',
            action: 'craft',
            args: ['stick', 1],
            reason: 'craft_sticks_for_stone_pickaxe',
            details: { currentSticks: totalSticks, neededSticks: 2 },
            targetKey,
          };
        }

        // Need planks: craft from log if available
        const firstLog = findFirstMatching(items, isLog);
        if (firstLog) {
          const plankType = getPlankForLog(firstLog.name);
          return {
            status: 'action_required',
            action: 'craft',
            args: [plankType, 1],
            reason: 'craft_planks_for_sticks',
            details: { logUsed: firstLog.name },
            targetKey: FailureTracker.makeKey('craft', plankType),
          };
        }

        // Stage 5 v1.1 — same never-start trap as gather_logs_for_planks:
        // a bare log name with no tree nearby fails instantly before any
        // action starts. In live mode, only dispatch when a log block is
        // actually in range; otherwise return blocked so the controller
        // falls back to the building reserve / shelter.
        if (!simulatedState && bot?.findBlock) {
          const stickLogIds = LOG_TYPES.map(name => bot.registry?.blocksByName?.[name]?.id).filter(Boolean);
          // Stage 5 v1.6 — bare-log loop tripwire (see gather_wood_for_table
          // below): a blacklisted bare-log gather must not be re-issued.
          if (failureTracker && failureTracker.isBlacklisted(FailureTracker.makeKey('gather', 'oak_log'))) {
            return {
              status: 'blocked',
              reason: 'no_accessible_log_found',
              message: 'Bare-log gather repeatedly failed to start; treating wood as inaccessible from here.',
            };
          }
          if (!bot.findBlock({ matching: stickLogIds, maxDistance: 32 })) {
            return {
              status: 'blocked',
              reason: 'no_accessible_log_found',
              message: 'No reachable log blocks found within 32 blocks.',
            };
          }
        }
        return {
          status: 'action_required',
          action: 'gather',
          args: ['oak_log', { maxDistance: 32, timeoutMs: 30000 }],
          reason: 'gather_wood_for_sticks',
          details: {},
          targetKey: FailureTracker.makeKey('gather', 'oak_log'),
        };
      }

      // 4. Cobblestone >= 3, sticks >= 2! Check Crafting Table (scanning up to 24m to reuse)
      const craftStonePickKey = FailureTracker.makeKey('craft', 'stone_pickaxe');
      const isStoneCraftOnCooldown = failureTracker ? failureTracker.isOnCooldown(craftStonePickKey) : false;
      const nearbyStoneTable = (!isStoneCraftOnCooldown && bot)
        ? findNearbyCraftingTable(bot, 24, failureTracker)
        : null;

      const hasWorldTable = simulatedState
        ? Boolean(simulatedState.hasCraftingTable)
        : Boolean(nearbyStoneTable);

      if (!hasWorldTable) {
        const hasTableItem = countMatching(items, name => name === 'crafting_table') > 0;
        if (hasTableItem) {
          let placePos = null;
          if (!simulatedState) {
            placePos = findTablePlacementSite(bot);
          } else {
            placePos = new Vec3(0, 64, 1);
          }

          if (!placePos) {
            return {
              status: 'blocked',
              reason: 'no_suitable_placement_site',
              message: 'Could not find a valid adjacent block to place crafting table.',
            };
          }

          const targetKey = FailureTracker.makeKey('place', { x: placePos.x, y: placePos.y, z: placePos.z, block: 'crafting_table' });
          return {
            status: 'action_required',
            action: 'place',
            args: [placePos.x, placePos.y, placePos.z, 'crafting_table'],
            reason: 'place_crafting_table',
            details: { position: placePos },
            targetKey,
          };
        } else {
          // Need to craft crafting_table
          const totalPlanks = countMatching(items, isPlank);
          if (totalPlanks >= 4) {
            return {
              status: 'action_required',
              action: 'craft',
              args: ['crafting_table', 1],
              reason: 'craft_crafting_table',
              details: { planksRemaining: totalPlanks },
              targetKey: FailureTracker.makeKey('craft', 'crafting_table'),
            };
          } else {
            const firstLog = findFirstMatching(items, isLog);
            if (firstLog) {
              const plankType = getPlankForLog(firstLog.name);
              return {
                status: 'action_required',
                action: 'craft',
                args: [plankType, 1],
                reason: 'craft_planks_for_table',
                details: { logUsed: firstLog.name },
                targetKey: FailureTracker.makeKey('craft', plankType),
              };
            }
            // Stage 5 v1.3 — the bot's own table may be far away (placed
            // at spawn, stone mined 60 blocks off): walk back to it
            // instead of declaring the craft blocked. S1 v1.2 held
            // 3 cobblestone + 2 sticks + 3 planks and no table within
            // 24m, so the stone goal went blocked and was abandoned.
            // The craft primitive navigates to a table within 32 blocks,
            // so arriving within 2 blocks lets the next tick craft.
            if (!simulatedState && bot?.findBlock) {
              const farTable = findNearbyCraftingTable(bot, 128, failureTracker);
              if (farTable) {
                const targetKey = FailureTracker.makeKey('navigate', farTable.position);
                // Stage 5 v1.4 — do NOT navigate to a table the bot has
                // already failed to reach 3+ times. S5 v1.3 dispatched 280
                // navigates to the same table at (9,66,-116) in ~59 s
                // (19:03:55–19:04:54Z), each failing in ~40 ms through
                // impassable mountain terrain; every one STARTED, so all
                // 331 navigates consumed the 300-action budget in ~60 s and
                // the controller stopped with the bot idle. The failure is
                // recorded under this navigate targetKey by _dispatchAction,
                // so isBlacklisted() is the guard the v1.3 branch never
                // consulted (findNearbyCraftingTable only checks a different
                // 'crafting_table:' cooldown key). Blacklisted here, the
                // planner falls through to gathering logs within 32 blocks
                // or blocked, and the next ticks craft a fresh table where
                // the bot stands instead of walking back to the old one.
                if (!failureTracker || !failureTracker.isBlacklisted(targetKey)) {
                  return {
                    status: 'action_required',
                    action: 'navigate',
                    args: [farTable.position.x, farTable.position.y, farTable.position.z, 2],
                    reason: 'navigate_to_crafting_table',
                    details: { table: farTable.position },
                    targetKey,
                  };
                }
              }
            }
            // Stage 5 v1.1 — same never-start trap as gather_logs_for_planks
            // (see gather_wood_for_sticks above): only dispatch a bare log
            // gather when a log block is actually in range.
            if (!simulatedState && bot?.findBlock) {
              const tableLogIds = LOG_TYPES.map(name => bot.registry?.blocksByName?.[name]?.id).filter(Boolean);
              // Stage 5 v1.6 — bare-log loop tripwire. S5 v1.5 issued 285
              // identical gather_wood_for_table intents that never started:
              // a log EXISTED within 32 blocks (so the existence check below
              // passed) but the gather primitive refused it pre-start every
              // time. The controller's no-progress detector recorded the
              // failures, but this branch never consulted the blacklist, so
              // the loop spun until dusk with no reserve and no shelter.
              // General rule, same as the v1.4 table fallback: a target
              // failed 3+ times is not re-issued; return blocked so the
              // controller falls back to reserve/shelter instead.
              if (failureTracker && failureTracker.isBlacklisted(FailureTracker.makeKey('gather', 'oak_log'))) {
                return {
                  status: 'blocked',
                  reason: 'no_accessible_log_found',
                  message: 'Bare-log gather repeatedly failed to start; treating wood as inaccessible from here.',
                };
              }
              if (!bot.findBlock({ matching: tableLogIds, maxDistance: 32 })) {
                return {
                  status: 'blocked',
                  reason: 'no_accessible_log_found',
                  message: 'No reachable log blocks found within 32 blocks.',
                };
              }
            }
            return {
              status: 'action_required',
              action: 'gather',
              args: ['oak_log', { maxDistance: 32, timeoutMs: 30000 }],
              reason: 'gather_wood_for_table',
              details: {},
              targetKey: FailureTracker.makeKey('gather', 'oak_log'),
            };
          }
        }
      }

      // 5. Everything ready! Table nearby, cobblestone >= 3, sticks >= 2:
      const targetKey = craftStonePickKey;
      return {
        status: 'action_required',
        action: 'craft',
        args: ['stone_pickaxe', 1],
        reason: 'craft_stone_pickaxe',
        details: { cobblestone: totalCobble, sticks: totalSticks },
        targetKey,
      };
    }

    // =========================================================================
    // Tier 1: Wooden Pickaxe Progression (default)
    // =========================================================================
    const hasPickaxe = countMatching(items, name => name === 'wooden_pickaxe') > 0;
    if (hasPickaxe) {
      return { status: 'completed', goal: 'wooden_pickaxe', message: 'Wooden pickaxe acquired.' };
    }

    // 1. Inventory counts
    const totalLogs = countMatching(items, isLog);
    const totalPlanks = countMatching(items, isPlank);
    const totalSticks = countMatching(items, name => name === 'stick');
    const hasTableItem = countMatching(items, name => name === 'crafting_table') > 0;

    const craftPickaxeKey = FailureTracker.makeKey('craft', 'wooden_pickaxe');
    const isPickaxeCraftOnCooldown = failureTracker ? failureTracker.isOnCooldown(craftPickaxeKey) : false;

    // 2. Check for crafting table in world or simulated world
    const nearbyWoodTable = (!isPickaxeCraftOnCooldown && bot)
      ? findNearbyCraftingTable(bot, 24, failureTracker)
      : null;

    const hasWorldTable = simulatedState
      ? Boolean(simulatedState.hasCraftingTable)
      : Boolean(nearbyWoodTable);

    // 3. Exact material requirements:
    // - Wooden Pickaxe: 3 planks + 2 sticks
    // - Sticks: 2 planks (yields 4 sticks) -> needed if sticks < 2
    // - Table: 4 planks -> needed if no world table and no table item
    const planksForTable = (hasWorldTable || hasTableItem) ? 0 : 4;
    const planksForSticks = (totalSticks >= 2) ? 0 : 2;
    const planksForPickaxe = 3;
    const totalPlanksNeeded = planksForTable + planksForSticks + planksForPickaxe;

    // Total wood power = current planks + (logs * 4)
    const totalPotentialPlanks = totalPlanks + (totalLogs * 4);

    // 4. Resolve Wood / Logs Prerequisite
    if (totalPotentialPlanks < totalPlanksNeeded) {
      const logsNeeded = Math.ceil((totalPlanksNeeded - totalPotentialPlanks) / 4);

      let targetLog = 'oak_log';
      let targetPos = null;

      if (!simulatedState && bot.findBlock) {
        const logIds = LOG_TYPES.map(name => bot.registry?.blocksByName?.[name]?.id).filter(Boolean);
        const botY = bot.entity?.position?.y;

        const isLogReachable = (b) => {
          if (!b || !b.position) return false;
          // Stage 5 v1.6 — underground logs are not trees. S3 matrix
          // attempt 1: the 128-block search found oak_log at y=-15
          // (mineshaft timbers ~78 blocks below the desert surface);
          // the stand check passed underground, so the bot travelled
          // ~140 blocks to stand on the surface above a mineshaft,
          // gather failed repeatedly, and it ended up drowning in a
          // water hole there. A log far below the bot is not
          // reachable wood for a bot with no pickaxe — reject logs
          // more than 12 below (or 24 above) the bot in every pass.
          if (botY !== undefined && (b.position.y < botY - 12 || b.position.y > botY + 24)) return false;
          const colKey = `gather:col:${Math.floor(b.position.x)},${Math.floor(b.position.z)}`;
          if (failureTracker && failureTracker.isOnCooldown(colKey)) return false;
          const key = FailureTracker.makeKey('gather', { x: b.position.x, y: b.position.y, z: b.position.z, block: b.name });
          if (failureTracker && failureTracker.isOnCooldown(key)) return false;

          // Reject unreachable logs: must have a walkable block with 2 empty spaces above it within mining reach
          if (typeof bot.blockAt === 'function') {
            const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
            let hasStand = false;
            for (const [ox, oz] of offsets) {
              for (let dy = -1; dy <= 3; dy++) {
                const wy = b.position.y - dy;
                const stand = bot.blockAt(new Vec3(b.position.x + ox, wy, b.position.z + oz));
                if (stand && stand.boundingBox === 'block') {
                  const body = bot.blockAt(new Vec3(b.position.x + ox, wy + 1, b.position.z + oz));
                  const head = bot.blockAt(new Vec3(b.position.x + ox, wy + 2, b.position.z + oz));
                  if (body && body.boundingBox === 'empty' && head && head.boundingBox === 'empty') {
                    hasStand = true;
                    break;
                  }
                }
              }
              if (hasStand) break;
            }
            if (!hasStand) return false;
          }
          return true;
        };

        // Pass 1: Prioritize logs near player elevation (within +/- 4 blocks in Y) within 32 blocks
        let block = bot.findBlock({
          matching: logIds,
          maxDistance: 32,
          useExtraInfo: b => {
            if (botY !== undefined && Math.abs(b.position.y - botY) > 4) return false;
            return isLogReachable(b);
          },
        });

        // Pass 2: Search within 48 blocks for reachable logs (e.g. trees on hills or mounds)
        if (!block) {
          block = bot.findBlock({
            matching: logIds,
            maxDistance: 48,
            useExtraInfo: b => isLogReachable(b),
          });
        }

        // Pass 3: Search within 64 blocks for any grounded tree trunk
        if (!block) {
          block = bot.findBlock({
            matching: logIds,
            maxDistance: 64,
            useExtraInfo: b => isLogReachable(b),
          });
        }

        // Pass 4 (Stage 5 v1.1): no wood near spawn — look further out
        // (up to 128 blocks) and navigate to the nearest trees once and
        // settle there, instead of failing from the spawn point. The
        // gather action itself walks to the target.
        if (!block) {
          block = bot.findBlock({
            matching: logIds,
            maxDistance: 128,
            useExtraInfo: b => isLogReachable(b),
          });
        }

        if (block) {
          targetLog = block.name;
          targetPos = block.position;
        }
      }

      // Stage 5 v1.1 — no wood in range (live mode only; the simulator
      // pretends a gather succeeds). Do NOT return an action_required
      // gather for a bare log name: the gatherer fails it instantly
      // before any action starts, and the controller would re-issue the
      // same intent once a tick until the budget burned (S5: 150 intents,
      // 0 actions, bot never moved). Return blocked so the controller
      // switches to maintain_building_reserve and a dirt shelter.
      if (!simulatedState && !targetPos) {
        // Stage 5 v1.5 — desert wood (found by S3 validation): the
        // desert seed has no logs within 128 blocks of spawn either,
        // so the bot never made a wooden pickaxe and the staircase
        // dig (which needs a pickaxe to drop cobblestone) could never
        // start. Digging alone does not fix desert tool progression;
        // the bot must travel further for wood. (v1.5 explored east
        // in 5 legs; v1.6 replaced that with the budgeted spiral
        // below.) The building reserve is sand/
        // dirt available almost anywhere, and the shelter re-sites
        // where the bot stands, so exploring before the reserve is
        // gathered does not strand the night plan. After the cap (or
        // late morning) it returns blocked as before and the reserve/
        // shelter sequence proceeds.
        const tod = bot?.time?.timeOfDay ?? 0;
        const attempts = bot._exploreForWoodAttempts || 0;
        // Stage 5 v1.6 — budgeted GENERAL search, replacing v1.5's
        // one-direction east legs. Rob's direction (14 Dec): fix
        // generally, do not tailor to a seed. "Walk east" was tuned to
        // one desert's geography (and still found no wood in ~320
        // blocks, S3 v1.5); a search that only works if trees happen to
        // lie east is not a survival mechanism. This is an expanding
        // square spiral: legs rotate through all four headings (start
        // heading arbitrary) and lengthen every two legs, re-searching
        // 128 blocks for logs after each leg, so coverage grows in
        // every direction from wherever the bot spawned. Budget is
        // explicit and finite: morning only (TOD < 6000, so the
        // reserve/shelter sequence still owns the afternoon) and at
        // most 8 legs; a leg that fails to path still spends budget,
        // and the next leg tries a different heading rather than
        // re-issuing the same target. When the budget runs out the
        // plan returns blocked below and the bot shelters with what it
        // has — if a biome truly has no reachable wood, that failure
        // is honest data about the bot, not something to engineer
        // around per-seed.
        // Stage 5 v2.0 — desert tool progression, two general
        // changes. Evidence v1.9: H3 held-out desert spent all 8
        // explore legs by ~TOD 6200, gathered its reserve by TOD
        // 7699, then sat in observe_daylight until dusk with the
        // primary goal incomplete — idle daylight is wasted search
        // time when the shelter sequence is already secured. And
        // legs lengthening to 192–256 blocks walk far past the
        // 128-block log search radius with no re-search in between,
        // so coverage has holes exactly where trees could be.
        // Fix: (1) legs lengthen 64,64,128,128 then cap at 128 —
        // the search radius, so consecutive search discs overlap
        // and coverage is dense while the spiral still expands.
        // (Attempt 1 used a constant 64: rotating headings then
        // form a CLOSED square and S3 re-searched the same ground
        // near spawn — targets repeated verbatim in the log.
        // Archived runs/v2.0-attempt1, not counted.)
        // (2) A second search phase: once the building reserve is
        // met (shelter not at risk), exploration may continue past
        // the morning cap until TOD 9000 (shelter prep at 10000
        // stays hard), at most 16 legs total. If a biome truly has
        // no reachable wood the bot still shelters honestly — it
        // just does not idle while daylight remains.
        const reserveMetForExplore =
          getExpendableBuildingBlocks(items) >= (targetReserve || 30);
        const explorePhase = (tod < 6000 && attempts < 8) ||
          (reserveMetForExplore && tod < 9000 && attempts < 16);
        if (bot?.entity?.position && explorePhase) {
          const headings = [{ x: 1, z: 0 }, { x: 0, z: -1 }, { x: -1, z: 0 }, { x: 0, z: 1 }];
          const legLength = Math.min(128, 64 * (Math.floor(attempts / 2) + 1));
          const pos = bot.entity.position;
          // Stage 5 v1.8 — water-safe destinations, same rule as
          // stone relocation: S3 v1.7's explore spiral also walked
          // the bot into water (drowning escape mid-leg). A heading
          // whose destination column is positively water is skipped
          // for the next heading without spending a leg; headings
          // examined are bounded so an all-water surround falls
          // through to blocked and the reserve/shelter sequence.
          let headingsExamined = 0;
          let localWaterSkips = bot._exploreWaterSkips || 0;
          while (headingsExamined < 4) {
            const skip = localWaterSkips;
            const d = headings[(attempts + skip) % 4];
            headingsExamined += 1;
            const target = {
              x: Math.floor(pos.x) + d.x * legLength + 0.5,
              y: Math.floor(pos.y),
              z: Math.floor(pos.z) + d.z * legLength + 0.5,
            };
            if (destinationWaterState(bot, target.x, target.z, pos.y) === 'water') {
              localWaterSkips = skip + 1;
              if (!dryRun) bot._exploreWaterSkips = localWaterSkips;
              continue;
            }
            if (!dryRun) bot._exploreForWoodAttempts = attempts + 1;
            return {
              status: 'action_required',
              action: 'navigate',
              args: [target.x, target.y, target.z, 2, Math.min(120000, legLength * 1000)],
              reason: 'explore_for_wood',
              details: { attempt: attempts + 1, legLength, heading: d, target },
              targetKey: FailureTracker.makeKey('navigate', target),
            };
          }
        }
        return {
          status: 'blocked',
          reason: 'no_accessible_log_found',
          message: 'No reachable log blocks found within 128 blocks.',
        };
      }

      const targetKey = FailureTracker.makeKey('gather', targetPos || targetLog);
      // Stage 5 v1.7 — wood found beyond gather range: navigate to it
      // FIRST, then gather on a later tick. S3 v1.6: the spiral found
      // one log ~68 blocks away, the gather was dispatched with
      // maxDistance 48 (hardcoded below, while the search passes look
      // to 128), it failed could_not_reach_block, the explore budget
      // expired and the day was written off — the log was never
      // actually gathered. Search range and gather range must agree:
      // a found log is a destination, not an instant gather. A
      // blacklisted navigate target returns blocked instead of
      // re-issuing (same rule as the v1.4 table fallback).
      if (!simulatedState && targetPos && bot?.entity?.position) {
        const distToLog = Math.hypot(
          targetPos.x - bot.entity.position.x,
          targetPos.z - bot.entity.position.z,
        );
        if (distToLog > 48) {
          const navKey = FailureTracker.makeKey('navigate', targetPos);
          if (failureTracker && failureTracker.isBlacklisted(navKey)) {
            return {
              status: 'blocked',
              reason: 'no_accessible_log_found',
              message: 'Found log is beyond gather range and the navigate to it is blacklisted.',
            };
          }
          return {
            status: 'action_required',
            action: 'navigate',
            args: [targetPos.x + 0.5, targetPos.y, targetPos.z + 0.5, 2,
              Math.min(120000, Math.ceil(distToLog / 4 * 1500) + 15000)],
            reason: 'navigate_to_found_wood',
            details: { target: targetPos, distance: Math.round(distToLog) },
            targetKey: navKey,
          };
        }
      }
      // Far trees (Pass 4, up to 128 blocks) need a longer walk: scale the
      // gather timeout with distance so the approach itself does not time
      // out — a 30 s cap on a 100-block walk would fail every time and the
      // controller would re-issue the same intent forever.
      let gatherTimeoutMs = 30000;
      if (targetPos && bot?.entity?.position) {
        const dist = Math.hypot(
          targetPos.x - bot.entity.position.x,
          targetPos.z - bot.entity.position.z,
        );
        if (dist > 48) gatherTimeoutMs = Math.min(90000, Math.ceil(dist / 4 * 1500) + 10000);
      }
      return {
        status: 'action_required',
        action: 'gather',
        args: [targetPos || targetLog, { maxDistance: 48, timeoutMs: gatherTimeoutMs }],
        reason: 'gather_logs_for_planks',
        details: {
          neededPlanks: totalPlanksNeeded,
          currentPlanks: totalPlanks,
          currentLogs: totalLogs,
          logsNeeded,
        },
        targetKey,
      };
    }

    // 5. Convert Logs to Planks if needed
    if (totalPlanks < totalPlanksNeeded) {
      const firstLog = findFirstMatching(items, isLog);
      if (firstLog) {
        const plankType = getPlankForLog(firstLog.name);
        const targetKey = FailureTracker.makeKey('craft', plankType);
        return {
          status: 'action_required',
          action: 'craft',
          args: [plankType, 1],
          reason: 'craft_planks',
          details: { logUsed: firstLog.name, plankProduced: plankType },
          targetKey,
        };
      }
    }

    // 6. Craft Sticks if needed
    if (totalSticks < 2) {
      const targetKey = FailureTracker.makeKey('craft', 'stick');
      return {
        status: 'action_required',
        action: 'craft',
        args: ['stick', 1],
        reason: 'craft_sticks',
        details: { currentSticks: totalSticks, neededSticks: 2 },
        targetKey,
      };
    }

    // 7. Craft Table if needed and not in inventory
    if (!hasWorldTable && !hasTableItem) {
      const targetKey = FailureTracker.makeKey('craft', 'crafting_table');
      return {
        status: 'action_required',
        action: 'craft',
        args: ['crafting_table', 1],
        reason: 'craft_crafting_table',
        details: { planksRemaining: totalPlanks },
        targetKey,
      };
    }

    // 8. Place Crafting Table if in inventory and none nearby
    if (!hasWorldTable && hasTableItem) {
      let placePos = null;
      if (!simulatedState) {
        placePos = findTablePlacementSite(bot);
      } else {
        placePos = new Vec3(0, 64, 1);
      }

      if (!placePos) {
        return {
          status: 'blocked',
          reason: 'no_suitable_placement_site',
          message: 'Could not find a valid adjacent block to place crafting table.',
        };
      }

      const targetKey = FailureTracker.makeKey('place', { x: placePos.x, y: placePos.y, z: placePos.z, block: 'crafting_table' });
      return {
        status: 'action_required',
        action: 'place',
        args: [placePos.x, placePos.y, placePos.z, 'crafting_table'],
        reason: 'place_crafting_table',
        details: { position: placePos },
        targetKey,
      };
    }

    // 9. Craft Wooden Pickaxe (3 planks, 2 sticks, at crafting table)
    if (hasWorldTable && totalPlanks >= 3 && totalSticks >= 2 && !isPickaxeCraftOnCooldown) {
      const targetKey = craftPickaxeKey;
      return {
        status: 'action_required',
        action: 'craft',
        args: ['wooden_pickaxe', 1],
        reason: 'craft_wooden_pickaxe',
        details: { totalPlanks, totalSticks },
        targetKey,
      };
    }

    return {
      status: 'blocked',
      reason: 'unresolved_dependencies',
      message: 'Controller could not resolve next action for wooden pickaxe.',
    };
  }

  /**
   * Runs a projected-state simulation from the given starting inventory and world state,
   * labeling every state transition explicitly with simulated: true.
   *
   * @param {object} params
   * @param {Array<{name: string, count: number}>} params.initialInventory
   * @param {boolean} [params.hasCraftingTable=false]
   * @param {string} [params.goal='wooden_pickaxe']
   * @param {number} [params.maxSteps=30]
   * @returns {Array<object>} Simulated action trace
   */
  static simulatePlan({ initialInventory = [], hasCraftingTable = false, goal = 'wooden_pickaxe', maxSteps = 30,
    initialFood = 10, hasCrop = false, hasAnimal = false } = {}) {
    const simInventory = initialInventory.map(item => ({ name: item.name, count: item.count }));
    const simState = {
      inventory: simInventory,
      hasCraftingTable,
      food: initialFood,
      hasCrop,
      hasAnimal,
      isNight: false,
    };

    const trace = [];

    function addItem(name, count) {
      const existing = simState.inventory.find(i => i.name === name);
      if (existing) {
        existing.count += count;
      } else {
        simState.inventory.push({ name, count });
      }
    }

    function removeItem(name, count) {
      const existing = simState.inventory.find(i => i.name === name);
      if (existing) {
        existing.count -= count;
        if (existing.count <= 0) {
          simState.inventory = simState.inventory.filter(i => i !== existing);
        }
      }
    }

    function removeMatching(predicate, count) {
      let remaining = count;
      for (const item of [...simState.inventory]) {
        if (predicate(item.name)) {
          const deduct = Math.min(item.count, remaining);
          item.count -= deduct;
          remaining -= deduct;
          if (item.count <= 0) {
            simState.inventory = simState.inventory.filter(i => i !== item);
          }
          if (remaining <= 0) break;
        }
      }
    }

    for (let step = 1; step <= maxSteps; step++) {
      const plan = GoalPlanner.planNextAction({
        bot: null,
        goal,
        simulatedState: simState,
      });

      if (plan.status === 'completed') {
        trace.push({
          step,
          simulated: true,
          status: 'completed',
          goal: plan.goal,
          message: plan.message,
          resultingInventory: simState.inventory.map(i => ({ ...i })),
        });
        break;
      }

      if (plan.status !== 'action_required') {
        trace.push({
          step,
          simulated: true,
          status: plan.status,
          reason: plan.reason,
          message: plan.message,
          resultingInventory: simState.inventory.map(i => ({ ...i })),
        });
        break;
      }

      // Apply expected simulated effects
      const entry = {
        step,
        simulated: true,
        action: plan.action,
        args: plan.args,
        reason: plan.reason,
        details: plan.details,
      };

      if (plan.action === 'equip') {
        simState.heldItem = plan.args[0];
        entry.details = { ...entry.details, simulated_equip: true };
      } else if (plan.action === 'eat') {
        // Simulate eating: remove 1 food item, restore some food points
        const foodName = plan.args[0];
        removeItem(foodName, 1);
        simState.food = Math.min(20, simState.food + 6); // approximate restoration
        entry.details = { ...entry.details, foodAfter: simState.food };
      } else if (plan.action === 'attack') {
        // Simulate animal kill: add raw loot, mark animal gone
        const animalType = plan.args[0];
        const loot = {
          chicken: 'raw_chicken', cow: 'raw_beef', pig: 'raw_porkchop',
          sheep: 'raw_mutton', rabbit: 'raw_rabbit',
        };
        const drop = loot[animalType] || 'raw_beef';
        addItem(drop, 1);
        simState.hasAnimal = false; // consumed animal
        entry.details = { ...entry.details, loot: drop };
      } else if (plan.action === 'navigate') {
        entry.details = { ...entry.details, simulated_navigation: true };
      } else if (plan.action === 'gather') {
        if (plan.reason === 'gather_stone_for_cobblestone') {
          addItem('cobblestone', 1);
        } else if (plan.reason === 'harvest_crop_for_food') {
          addItem('wheat', 3); // simulate wheat harvest yield
          simState.hasCrop = false; // crop harvested
          entry.details = { ...entry.details, simulated_crop_yield: 3 };
        } else if (plan.reason === 'gather_dirt_reserve' || plan.reason === 'gather_materials_for_shelter') {
          addItem('dirt', 1);
        } else {
          addItem('oak_log', 1);
        }
      } else if (plan.action === 'craft') {
        const itemCrafted = plan.args[0];
        if (isPlank(itemCrafted)) {
          removeMatching(isLog, 1);
          addItem(itemCrafted, 4);
        } else if (itemCrafted === 'stick') {
          removeMatching(isPlank, 2);
          addItem('stick', 4);
        } else if (itemCrafted === 'crafting_table') {
          removeMatching(isPlank, 4);
          addItem('crafting_table', 1);
        } else if (itemCrafted === 'wooden_pickaxe') {
          removeMatching(isPlank, 3);
          removeItem('stick', 2);
          addItem('wooden_pickaxe', 1);
        } else if (itemCrafted === 'stone_pickaxe') {
          removeItem('cobblestone', 3);
          removeItem('stick', 2);
          addItem('stone_pickaxe', 1);
        } else if (itemCrafted === 'bread') {
          const count = plan.args[1] || 1;
          removeItem('wheat', count * 3);
          addItem('bread', count);
        }
      } else if (plan.action === 'place') {
        const blockPlaced = plan.args[3];
        entry.simulated_placeholder = true;
        if (blockPlaced === 'crafting_table') {
          removeItem('crafting_table', 1);
          simState.hasCraftingTable = true;
        } else if (blockPlaced === 'dirt' || blockPlaced === 'cobblestone') {
          removeItem(blockPlaced, 1);
        }
      }

      entry.resultingInventory = simState.inventory.map(i => ({ ...i }));
      trace.push(entry);
    }

    return trace;
  }
}

module.exports = {
  GoalPlanner,
  LOG_TYPES,
  PLANK_TYPES,
  CROP_MATURITY,
  FOOD_ANIMALS,
  COOKED_FOOD_ITEMS,
  getPlankForLog,
  isLog,
  isPlank,
  findNearbyCraftingTable,
  findTablePlacementSite,
  findExposedStone,
  hasDryStandingCell,
  destinationWaterState,
  findHarvestableCrop,
  findFoodAnimal,
  SAFE_FOODS,
  SHELTER_PREP_TIME,
  SHELTER_DEADLINE,
  DAWN_TIME,
  getExpendableBuildingBlocks,
  selectShelterMaterial,
  getLatestSafeGatherStart,
  getFoodNutrition,
  calculateHeldNutrition,
  STATIC_SAFE_FOOD_NUTRITION,
};

