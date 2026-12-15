'use strict';

const { goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const { round1 } = require('../observer');
const { createSafeMovements, distance3D } = require('./navigate');
const { FailureTracker } = require('../controller/failure_tracker');

/** Gravity-affected blocks that fall if supporting blocks are removed. */
const GRAVITY_BLOCK_NAMES = new Set([
  'sand',
  'red_sand',
  'gravel',
  'suspicious_sand',
  'suspicious_gravel',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
]);

/**
 * Checks if the block is directly under the agent's feet (supporting floor).
 * Never dig beneath yourself.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {{ x: number, y: number, z: number }} blockPos
 * @returns {boolean}
 */
function isDirectlyUnderFeet(bot, blockPos) {
  if (!bot.entity?.position || !blockPos) return false;
  const botX = Math.floor(bot.entity.position.x);
  const botY = Math.floor(bot.entity.position.y);
  const botZ = Math.floor(bot.entity.position.z);
  return blockPos.x === botX && blockPos.y === botY - 1 && blockPos.z === botZ;
}

/**
 * Checks if unsupported gravity blocks (sand, gravel) exist directly above the target block.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {{ x: number, y: number, z: number }} blockPos
 * @param {number} [maxHeight=4]
 * @returns {boolean}
 */
function hasGravityBlocksAbove(bot, blockPos, maxHeight = 4) {
  if (!bot.blockAt || !blockPos) return false;
  const x = Math.floor(blockPos.x);
  const y = Math.floor(blockPos.y);
  const z = Math.floor(blockPos.z);
  for (let dy = 1; dy <= maxHeight; dy++) {
    const above = bot.blockAt(new Vec3(x, y + dy, z));
    if (!above) break;
    if (GRAVITY_BLOCK_NAMES.has(above.name)) {
      return true;
    }
    // A solid non-gravity block supports anything above it
    if (above.boundingBox === 'block' && !GRAVITY_BLOCK_NAMES.has(above.name)) {
      break;
    }
  }
  return false;
}

/**
 * Stage 5 v1.2 — whether a block may be dug despite gravity blocks
 * overhead. Digging dirt/grass/sand/gravel out from under a sand or
 * gravel layer (the desert case: dirt sits under sand) is safe: the bot
 * mines from an adjacent column, never from under the falling column
 * (isDirectlyUnderFeet is still enforced at every checkpoint), and the
 * sand/gravel falls straight down into the vacated hole, filling it —
 * no pit is created and nothing can bury the adjacent bot. Any other
 * block type (stone, logs, …) keeps the old blanket rejection.
 *
 * @param {string} blockName
 * @returns {boolean}
 */
function canDigUnderGravityOverhead(blockName) {
  return blockName === 'dirt' ||
    blockName === 'grass_block' ||
    blockName === 'sand' ||
    blockName === 'red_sand' ||
    blockName === 'gravel';
}

const FLUID_BLOCK_NAMES = new Set(['water', 'flowing_water', 'lava', 'flowing_lava']);

/**
 * Checks if breaking this block would cause adjacent, overhead, or diagonal fluid to flow into the player/site.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {{ x: number, y: number, z: number }} blockPos
 * @returns {boolean}
 */
function willExposeFluid(bot, blockPos) {
  if (!bot.blockAt || !blockPos) return false;
  const offsets = [
    [0, 1, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [1, 1, 0],
    [-1, 1, 0],
    [0, 1, 1],
    [0, 1, -1],
    [1, 0, 1],
    [1, 0, -1],
    [-1, 0, 1],
    [-1, 0, -1],
  ];
  for (const [dx, dy, dz] of offsets) {
    const b = bot.blockAt(new Vec3(blockPos.x + dx, blockPos.y + dy, blockPos.z + dz));
    if (b && FLUID_BLOCK_NAMES.has(b.name)) return true;
  }
  return false;
}

/**
 * Checks if fluid is within safety buffer distance of the target block.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {{ x: number, y: number, z: number }} blockPos
 * @param {number} [radius=2]
 * @returns {boolean}
 */
function isNearFluid(bot, blockPos, radius = 2) {
  if (!bot.blockAt || !blockPos) return false;
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -1; dy <= 2; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const b = bot.blockAt(new Vec3(blockPos.x + dx, blockPos.y + dy, blockPos.z + dz));
        if (b && FLUID_BLOCK_NAMES.has(b.name)) return true;
      }
    }
  }
  return false;
}

/**
 * Checks if breaking this block would create an unsafe pit (>2-block fall or exposing void/lava).
 *
 * @param {import('mineflayer').Bot} bot
 * @param {{ x: number, y: number, z: number }} blockPos
 * @returns {boolean}
 */
function willCreateUnsafePit(bot, blockPos) {
  if (!bot.blockAt || !blockPos) return false;
  // If target is above player feet level (e.g. eye level, tree log, wall), digging does not create a pit underfoot
  const botY = bot.entity?.position ? Math.floor(bot.entity.position.y) : null;
  if (botY !== null && blockPos.y > botY) {
    return false;
  }
  const below1 = bot.blockAt(new Vec3(blockPos.x, blockPos.y - 1, blockPos.z));
  if (!below1) return false;
  if (['lava', 'flowing_lava', 'void_air'].includes(below1.name) || below1.unsafePit) {
    return true;
  }
  // Deep drop hazard (>2 blocks fall): checked in full world environments
  if (bot.registry || bot.version || bot.isRealWorld) {
    if (['air', 'cave_air'].includes(below1.name)) {
      const below2 = bot.blockAt(new Vec3(blockPos.x, blockPos.y - 2, blockPos.z));
      if (below2 && ['air', 'cave_air', 'lava', 'flowing_lava'].includes(below2.name)) {
        return true;
      }
    }
  }
  return false;
}

const RANGED_HOSTILES = new Set(['pillager', 'skeleton', 'stray', 'bogged']);
const MELEE_HOSTILES = new Set(['creeper', 'zombie', 'spider', 'witch', 'enderman', 'drowned', 'husk']);

/**
 * Checks if any hostile mob is within proximity distance of the given position (or bot position),
 * using differentiated detection ranges for ranged mobs vs melee mobs.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {number} [minDistance=8.0] - melee threat radius
 * @param {{ x: number, y: number, z: number }} [pos] - evaluation position
 * @param {number} [rangedDistance=16.0] - ranged threat radius
 * @returns {boolean}
 */
function hasHostileThreatNearby(bot, minDistance = 8.0, pos = null, rangedDistance = 16.0) {
  if (!bot || !bot.entities) return false;
  const refPos = pos || bot.entity?.position;
  if (!refPos) return false;
  const meleeDist = minDistance !== null ? minDistance : 8.0;
  const rangedDist = rangedDistance !== null ? rangedDistance : 16.0;

  const isDaylight = bot.time ? (bot.time.timeOfDay < 12000 || bot.time.timeOfDay >= 23000) : false;

  for (const ent of Object.values(bot.entities)) {
    if (!ent || !ent.position || ent === bot.entity) continue;
    const type = ent.name || ent.type;
    const isRanged = RANGED_HOSTILES.has(type);
    const isMelee = MELEE_HOSTILES.has(type);
    if (!isRanged && !isMelee) continue;

    const d = Math.hypot(ent.position.x - refPos.x, ent.position.y - refPos.y, ent.position.z - refPos.z);

    if (isMelee && Math.abs(ent.position.y - refPos.y) > 4.5) {
      continue;
    }

    const isAggressive = Boolean(
      bot._activeAggressors && (bot._activeAggressors.has(ent.id) || bot._activeAggressors.has(type))
    );

    // Spiders are neutral in daylight unless within immediate self-defense range (< 3m) or actively aggressive
    if ((type === 'spider' || type === 'cave_spider') && isDaylight && !isAggressive) {
      if (d <= 3.0) return true;
      continue;
    }

    const threshold = isRanged ? rangedDist : meleeDist;
    if (d <= threshold) return true;
  }
  return false;
}

/**
 * Extracts item type name from dropped item entity metadata or prismarine helper.
 *
 * @param {object} entity
 * @returns {string | null}
 */
function getItemEntityTypeName(entity) {
  if (!entity) return null;
  if (typeof entity.getDroppedItem === 'function') {
    try {
      const item = entity.getDroppedItem();
      if (item && item.name) return item.name;
    } catch { /* ok */ }
  }
  if (entity.item && entity.item.name) return entity.item.name;
  if (entity.metadata) {
    for (const val of Object.values(entity.metadata)) {
      if (val && typeof val === 'object') {
        if (val.name) return val.name;
        if (val.itemId && entity.bot?.registry?.items?.[val.itemId]) {
          return entity.bot.registry.items[val.itemId].name;
        }
      }
    }
  }
  return null;
}

/**
 * Returns a map of item name -> total count in inventory.
 *
 * @param {import('mineflayer').Bot} bot
 * @returns {Record<string, number>}
 */
function getInventoryCounts(bot) {
  if (!bot.inventory) return {};
  const counts = {};
  for (const item of bot.inventory.items()) {
    counts[item.name] = (counts[item.name] || 0) + item.count;
  }
  return counts;
}

/**
 * Computes difference between two inventory snapshots.
 *
 * @param {Record<string, number>} before
 * @param {Record<string, number>} after
 * @returns {Array<{ name: string, delta: number }>}
 */
function computeInventoryDelta(before, after) {
  const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const deltas = [];
  for (const name of allKeys) {
    const b = before[name] || 0;
    const a = after[name] || 0;
    if (a !== b) {
      deltas.push({ name, delta: a - b });
    }
  }
  return deltas;
}

/**
 * Finds a safe, harvestable block matching the given name or predicate.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {string | ((block: import('prismarine-block').Block) => boolean)} matcher
 * @param {number} [maxDistance=16]
 * @param {object} [failureTracker=null]
 * @returns {import('prismarine-block').Block | null}
 */
function findSafeBlock(bot, matcher, maxDistance = 16, failureTracker = null, options = {}) {
  // Stage 5 v1.1: a bot without findBlock (mock bots, or a bot whose world
  // is not loaded yet) must get null, not a thrown TypeError — the planner
  // calls this during blocked-goal fallback planning, and a throw there
  // escapes the controller tick.
  if (!bot || typeof bot.findBlock !== 'function') return null;

  // If gathering dirt or grass_block without an explicit elevationRange, do a two-pass search:
  // Pass 1: immediate walkable ground elevation [-2, 2]
  // Pass 2: safe traversable elevation [-6, 4] (allows stepping down off trees/ledges to ground)
  if ((matcher === 'dirt' || matcher === 'grass_block') && !options.elevationRange && bot?.entity?.position) {
    const immediate = findSafeBlock(bot, matcher, maxDistance, failureTracker, {
      ...options,
      elevationRange: [-2, 2],
    });
    if (immediate) return immediate;

    return findSafeBlock(bot, matcher, maxDistance, failureTracker, {
      ...options,
      elevationRange: [-6, 4],
    });
  }

  // If gathering dirt, prefer virgin grass_block on the surface first to avoid trenching
  if (matcher === 'dirt' && options.noGrassFallback !== true) {
    const grassBlock = findSafeBlock(bot, 'grass_block', maxDistance, failureTracker, { ...options, noGrassFallback: true });
    if (grassBlock) return grassBlock;
  }

  let predicate;
  if (typeof matcher === 'string') {
    if (matcher === 'dirt') {
      predicate = (b) => Boolean(b && (b.name === 'dirt' || b.name === 'grass_block'));
    } else {
      predicate = (b) => Boolean(b && (b.name === matcher || b.name.includes(matcher)));
    }
  } else {
    predicate = matcher;
  }

  const checkBlockSafe = (b) => {
    if (!b || !b.position) return false;
    if (isDirectlyUnderFeet(bot, b.position)) return false;
    // Stage 5 v1.2 — dirt/grass/sand/gravel under a sand/gravel layer
    // is gatherable (see canDigUnderGravityOverhead); anything else
    // under gravity blocks is still rejected.
    if (hasGravityBlocksAbove(bot, b.position) && !canDigUnderGravityOverhead(b.name)) return false;
    if (willExposeFluid(bot, b.position)) return false;
    if ((bot.registry || bot.version || bot.isRealWorld) && isNearFluid(bot, b.position, 2)) return false;
    if (willCreateUnsafePit(bot, b.position)) return false;

    // Elevation & Anti-trenching constraints:
    if (bot.entity?.position) {
      const botGroundY = Math.floor(bot.entity.position.y);
      const dy = b.position.y - botGroundY;
      if (b.name === 'dirt' || b.name === 'grass_block') {
        const [minDy, maxDy] = options.elevationRange || [-6, 4];
        if (dy < minDy || dy > maxDy) return false;
      }
      const horizDist = Math.hypot(b.position.x - bot.entity.position.x, b.position.z - bot.entity.position.z);
      // For adjacent blocks (within 2m of player), don't dig trenches below foot level (dy < -1)
      if (horizDist <= 2.0) {
        if (dy < -1) return false;
      }
    }

    // Anti-trenching column tracking: prevent repeated mining at the same (x, z) column
    const minedCols = options.minedColumns || bot._minedColumns;
    if (minedCols && minedCols.has(`${b.position.x},${b.position.z}`)) {
      return false;
    }

    // For dirt/grass_block: ensure it is exposed surface dirt (air or foliage above it)
    if (b.name === 'dirt' || b.name === 'grass_block') {
      if (typeof bot.blockAt === 'function') {
        const above = bot.blockAt(new Vec3(b.position.x, b.position.y + 1, b.position.z));
        if (above) {
          // Stage 5 v1.2 — sand/gravel directly above is NOT "buried":
          // it falls into the hole when the dirt is mined (see
          // canDigUnderGravityOverhead). Any other solid block above
          // still means the dirt is buried underground.
          const gravityAbove = GRAVITY_BLOCK_NAMES.has(above.name);
          // If above block is solid, target is buried underground
          if (above.boundingBox === 'block' && !gravityAbove) return false;
          // Fluid above dirt is unsafe
          if (['water', 'flowing_water', 'lava', 'flowing_lava'].includes(above.name)) return false;
          // Non-foliage solid blocks
          if (!gravityAbove && !['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'dead_bush', 'wildflowers', 'pink_petals'].includes(above.name) && above.boundingBox !== 'empty') {
            return false;
          }
        }
        if (bot.registry || bot.version || bot.isRealWorld) {
          const below = bot.blockAt(new Vec3(b.position.x, b.position.y - 1, b.position.z));
          if (!below || ['air', 'cave_air', 'water', 'lava', 'flowing_water', 'flowing_lava'].includes(below.name)) {
            return false;
          }
        }
      }
    }

    // For logs: reject unreachable logs lacking a walkable standing surface within reach
    if (b.name?.endsWith('_log')) {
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
    }

    if (failureTracker) {
      const key = FailureTracker.makeKey('gather', b.position);
      if (failureTracker.isOnCooldown(key)) return false;
      const colKey = `gather:col:${Math.floor(b.position.x)},${Math.floor(b.position.z)}`;
      if (failureTracker.isOnCooldown(colKey)) return false;
    }

    return true;
  };

  // Optimize with registry block IDs when available to use Mineflayer's fast palette chunk scan
  let matchingIds = null;
  if (typeof matcher === 'string' && bot.registry?.blocksByName) {
    if (matcher === 'dirt') {
      matchingIds = [
        bot.registry.blocksByName.dirt?.id,
        bot.registry.blocksByName.grass_block?.id,
      ].filter((id) => id !== undefined);
    } else if (bot.registry.blocksByName[matcher]?.id !== undefined) {
      matchingIds = [bot.registry.blocksByName[matcher].id];
    }
  }

  return bot.findBlock({
    matching: matchingIds && matchingIds.length > 0
      ? matchingIds
      : (b) => Boolean(b && predicate(b) && (b.position ? checkBlockSafe(b) : true)),
    useExtraInfo: (b) => {
      if (!checkBlockSafe(b)) return false;
      return true;
    },
    maxDistance,
  });
}

/**
 * Determines expected item drops for the given block and held tool.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {import('prismarine-block').Block} block
 * @param {import('prismarine-item').Item} [heldItem]
 * @returns {string[]} List of expected item drop names
 */
function getExpectedDrops(bot, block, heldItem = undefined) {
  if (!block) return [];

  const tool = heldItem !== undefined ? heldItem : bot?.heldItem;

  // Check harvestability
  let canHarvest = true;
  if (typeof block.canHarvest === 'function') {
    const res = block.canHarvest(tool?.type || null);
    canHarvest = res !== false && res !== null;
  } else if (typeof bot?.canHarvest === 'function') {
    canHarvest = Boolean(bot.canHarvest(block));
  }

  // If a block requires a tool and current tool cannot harvest it, drops are empty
  if (!canHarvest) {
    return [];
  }

  // Standard survival / mock test fallbacks (take precedence for crops to guarantee full drop sets)
  const KNOWN_DROPS = {
    grass_block: ['dirt'],
    dirt: ['dirt'],
    stone: ['cobblestone'],
    cobblestone: ['cobblestone'],
    sand: ['sand'],
    gravel: ['gravel', 'flint'],
    bamboo: ['bamboo'],
    coal_ore: ['coal'],
    deepslate_coal_ore: ['coal'],
    iron_ore: ['raw_iron'],
    deepslate_iron_ore: ['raw_iron'],
    short_grass: ['wheat_seeds'],
    wheat: ['wheat', 'wheat_seeds'],
    carrots: ['carrot'],
    potatoes: ['potato', 'poisonous_potato'],
    beetroots: ['beetroot', 'beetroot_seeds'],
    sweet_berry_bush: ['sweet_berries'],
    melon: ['melon_slice'],
    melon_block: ['melon_slice'],
  };

  if (KNOWN_DROPS[block.name]) {
    return KNOWN_DROPS[block.name];
  }

  // Registry drops if available
  if (bot?.registry?.blocksByName?.[block.name]?.drops) {
    const rawDrops = bot.registry.blocksByName[block.name].drops;
    const dropNames = rawDrops
      .map((id) => bot.registry.items[id]?.name)
      .filter(Boolean);
    if (dropNames.length > 0) {
      return dropNames;
    }
  }

  if (block.name.endsWith('_log') || block.name.endsWith('_planks')) {
    return [block.name];
  }

  return [block.name];
}

/** Mapping of crop block names to their planting seed items. */
const CROP_SEEDS = {
  wheat: 'wheat_seeds',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot_seeds',
};

/**
 * Separates inventory deltas into matched target drops vs unrelated acquisitions.
 *
 * @param {Array<{ name: string, delta: number }>} deltas
 * @param {string[]} expectedDrops
 * @returns {{ matchedAcquisitions: Array<{ name: string, delta: number }>, unrelatedAcquisitions: Array<{ name: string, delta: number }> }}
 */
function computeAttribution(deltas, expectedDrops) {
  const expectedSet = new Set(expectedDrops || []);
  const matchedAcquisitions = [];
  const unrelatedAcquisitions = [];

  for (const item of (deltas || [])) {
    if (item.delta > 0) {
      if (expectedSet.has(item.name)) {
        matchedAcquisitions.push(item);
      } else {
        unrelatedAcquisitions.push(item);
      }
    }
  }

  return { matchedAcquisitions, unrelatedAcquisitions };
}

/**
 * Checks whether the inventory has capacity for an expected drop.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {string} [expectedDropName]
 * @returns {boolean}
 */
function isInventoryFull(bot, expectedDropName = null) {
  if (!bot?.inventory) return false;
  if (typeof bot.inventory.emptySlotCount === 'function') {
    if (bot.inventory.emptySlotCount() > 0) return false;
  } else if (Array.isArray(bot.inventory.slots)) {
    const hasEmpty = bot.inventory.slots.slice(9, 45).some((s) => s === null);
    if (hasEmpty) return false;
  }
  if (expectedDropName && typeof bot.inventory.items === 'function') {
    const matching = bot.inventory.items().filter((i) => i.name === expectedDropName);
    for (const item of matching) {
      if (item.count < (item.stackSize || 64)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Sets up gathering action primitive on top of ActionManager.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {import('./manager').ActionManager} actionManager
 */
function createGatherer(bot, actionManager) {
  let movements = null;

  function getMovements() {
    if (!movements) {
      movements = createSafeMovements(bot);
    }
    return movements;
  }

  /**
   * Equips best available harvest tool for the block if available.
   */
  async function equipTool(block) {
    try {
      if (bot.pathfinder?.bestHarvestTool) {
        const tool = bot.pathfinder.bestHarvestTool(block);
        if (tool) {
          await bot.equip(tool, 'hand');
        }
      }
    } catch {
      // Ignore tool equip failures
    }
  }

  /**
   * Gathers a block by name or position, handles approach, digging, drop pickup,
   * verifies block state change, and strictly validates matched inventory drops.
   *
   * @param {string | { x: number, y: number, z: number }} targetSpec
   * @param {object} [options]
   * @param {number} [options.maxDistance=16]
   * @param {number} [options.timeoutMs=30000]
   * @returns {Promise<object>} Settled action result
   */
  async function gather(targetSpec, options = {}) {
    const maxDistance = options.maxDistance || 16;
    const timeoutMs = options.timeoutMs || 30_000;

    let targetBlock = null;

    if (typeof targetSpec === 'string') {
      targetBlock = findSafeBlock(bot, targetSpec, maxDistance);
      if (!targetBlock) {
        return {
          actionId: null,
          sessionId: actionManager.getState().sessionId,
          action: 'gather',
          outcome: 'failed',
          reason: 'no_matching_block_nearby',
          message: `No safe, reachable "${targetSpec}" found within ${maxDistance} blocks`,
        };
      }
    } else if (targetSpec && typeof targetSpec.x === 'number') {
      const pos = {
        x: Math.floor(targetSpec.x),
        y: Math.floor(targetSpec.y),
        z: Math.floor(targetSpec.z),
      };
      if (isDirectlyUnderFeet(bot, pos)) {
        return {
          actionId: null,
          sessionId: actionManager.getState().sessionId,
          action: 'gather',
          outcome: 'failed',
          reason: 'unsafe_target_under_feet',
          message: 'Refusing to dig supporting block directly under feet',
        };
      }
      targetBlock = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
      if (!targetBlock || targetBlock.name === 'air') {
        return {
          actionId: null,
          sessionId: actionManager.getState().sessionId,
          action: 'gather',
          outcome: 'failed',
          reason: 'block_not_found',
          message: `No block at (${pos.x}, ${pos.y}, ${pos.z})`,
        };
      }
      // Stage 5 v1.2 — dirt/grass/sand/gravel under a sand/gravel layer
      // may be dug (see canDigUnderGravityOverhead); anything else
      // under gravity blocks is still refused.
      if (hasGravityBlocksAbove(bot, targetBlock.position) && !canDigUnderGravityOverhead(targetBlock.name)) {
        return {
          actionId: null,
          sessionId: actionManager.getState().sessionId,
          action: 'gather',
          outcome: 'failed',
          reason: 'unsafe_gravity_blocks_overhead',
          message: 'Refusing to dig block beneath falling gravity blocks',
        };
      }
    } else {
      return {
        actionId: null,
        sessionId: actionManager.getState().sessionId,
        action: 'gather',
        outcome: 'failed',
        reason: 'invalid_target',
        message: 'Must specify a block name or coordinate',
      };
    }

    const blockPos = targetBlock.position;
    const blockName = targetBlock.name;
    const invBaseline = getInventoryCounts(bot);

    // Initial expected drops evaluation
    const initialExpectedDrops = getExpectedDrops(bot, targetBlock);

    const targetMeta = {
      block: blockName,
      x: blockPos.x,
      y: blockPos.y,
      z: blockPos.z,
      expectedDrops: initialExpectedDrops,
      baselineInventory: invBaseline,
    };

    return actionManager.run('gather', targetMeta, timeoutMs, async (signal) => {
      // 1. Approach block to safe reach distance (~2.5 blocks)
      bot.pathfinder.setMovements(getMovements());
      const reachGoal = new goals.GoalNear(blockPos.x, blockPos.y, blockPos.z, 2.5);

      let approachThreatAborted = false;
      let approachInterval = null;
      const clonePos = (p) => p ? (typeof p.clone === 'function' ? p.clone() : { x: p.x, y: p.y, z: p.z }) : null;
      let lastApproachPos = clonePos(bot.entity?.position);
      let lastApproachMoveTime = Date.now();
      const stuckCheck = setInterval(() => {
        if (signal.aborted) {
          clearInterval(stuckCheck);
          return;
        }
        const curr = bot.entity?.position;
        if (curr && lastApproachPos) {
          const moved = distance3D(curr, lastApproachPos);
          if (moved > 0.5) {
            lastApproachMoveTime = Date.now();
            lastApproachPos = clonePos(curr);
          } else if (Date.now() - lastApproachMoveTime > 4000) {
            clearInterval(stuckCheck);
            try { bot.pathfinder?.stop?.(); } catch {}
          }
        }
      }, 500);

      if (options.safeOnly !== false) {
        approachInterval = setInterval(() => {
          if (hasHostileThreatNearby(bot, 7.0)) {
            approachThreatAborted = true;
            try { bot.pathfinder.stop(); } catch {}
          }
        }, 100);
      }

      try {
        await bot.pathfinder.goto(reachGoal);
      } catch (err) {
        if (approachInterval) clearInterval(approachInterval);
        clearInterval(stuckCheck);
        if (approachThreatAborted) {
          return {
            outcome: 'failed',
            reason: 'hostile_threat_nearby',
            details: { block: blockName, pos: blockPos },
          };
        }
        if (signal.aborted) throw err;
        return {
          outcome: 'failed',
          reason: 'could_not_reach_block',
          details: { error: err.message },
        };
      } finally {
        if (approachInterval) clearInterval(approachInterval);
        clearInterval(stuckCheck);
      }

      if (approachThreatAborted) {
        return {
          outcome: 'failed',
          reason: 'hostile_threat_nearby',
          details: { block: blockName, pos: blockPos },
        };
      }

      if (signal.aborted) throw new Error('aborted');

      // Re-fetch block to verify it wasn't broken while traveling
      const currentBlock = bot.blockAt(new Vec3(blockPos.x, blockPos.y, blockPos.z));
      if (!currentBlock || currentBlock.name === 'air') {
        return {
          outcome: 'failed',
          reason: 'block_no_longer_present',
          details: { block: blockName },
        };
      }

      if (!bot.canDigBlock(currentBlock)) {
        try {
          await bot.pathfinder.goto(new goals.GoalNear(blockPos.x, blockPos.y, blockPos.z, 1.8));
        } catch { /* ok */ }
      }

      // Revalidate immediately before digging: the bot may have moved during pathfinding
      if (isDirectlyUnderFeet(bot, blockPos)) {
        return {
          outcome: 'failed',
          reason: 'target_under_feet',
          details: { block: blockName, pos: blockPos },
        };
      }

      if (!bot.canDigBlock(currentBlock)) {
        return {
          outcome: 'failed',
          reason: 'cannot_dig_block',
          details: { block: blockName },
        };
      }

      if (hasGravityBlocksAbove(bot, blockPos) && !canDigUnderGravityOverhead(blockName)) {
        return {
          outcome: 'failed',
          reason: 'gravity_hazard_above',
          details: { block: blockName, pos: blockPos },
        };
      }

      if (options.safeOnly !== false && willExposeFluid(bot, blockPos)) {
        return {
          outcome: 'failed',
          reason: 'fluid_exposure_hazard',
          details: { block: blockName, pos: blockPos },
        };
      }

      if (options.safeOnly !== false && willCreateUnsafePit(bot, blockPos)) {
        return {
          outcome: 'failed',
          reason: 'unsafe_pit_hazard',
          details: { block: blockName, pos: blockPos },
        };
      }

      if (options.safeOnly !== false && hasHostileThreatNearby(bot, 7.0, blockPos)) {
        return {
          outcome: 'failed',
          reason: 'hostile_threat_nearby',
          details: { block: blockName, pos: blockPos },
        };
      }

      // 2. Equip best harvest tool
      await equipTool(currentBlock);
      if (signal.aborted) throw new Error('aborted');

      // Re-evaluate expected drops with tool equipped
      const expectedDrops = getExpectedDrops(bot, currentBlock);

      // Snapshot inventory immediately prior to digging to prevent attributing approach pickups
      const invBeforeDig = getInventoryCounts(bot);

      // Snapshot existing item-entity IDs before digging to attribute drops to current action
      const preDigEntityIds = new Set(
        bot.entities ? Object.keys(bot.entities).map(Number) : []
      );

      // 3. Track dropped item entity spawned during digging
      const spawnedItemEntities = [];
      const onEntitySpawn = (entity) => {
        if (entity && entity.name === 'item' && entity.position) {
          const blockCenter = new Vec3(blockPos.x + 0.5, blockPos.y + 0.5, blockPos.z + 0.5);
          const dist = typeof entity.position.distanceTo === 'function'
            ? entity.position.distanceTo(blockCenter)
            : Math.hypot(entity.position.x - blockCenter.x, entity.position.y - blockCenter.y, entity.position.z - blockCenter.z);
          if (dist <= 3.5) {
            spawnedItemEntities.push(entity);
          }
        }
      };

      if (typeof bot.on === 'function') {
        bot.on('entitySpawn', onEntitySpawn);
      }

      // 4. Dig or harvest the block
      const isSweetBerryBush = currentBlock.name === 'sweet_berry_bush';
      try {
        if (isSweetBerryBush) {
          if (typeof bot.activateBlock === 'function') {
            await bot.activateBlock(currentBlock);
          }
        } else {
          let threatAborted = false;
          let threatInterval = null;
          if (options.safeOnly !== false) {
            threatInterval = setInterval(() => {
              if (hasHostileThreatNearby(bot)) {
                threatAborted = true;
                try { bot.stopDigging(); } catch { /* ok */ }
              }
            }, 100);
          }

          const digPromise = bot.dig(currentBlock);
          const abortHandler = () => {
            try { bot.stopDigging(); } catch { /* ok */ }
          };
          signal.addEventListener('abort', abortHandler, { once: true });
          try {
            await digPromise;
          } finally {
            if (threatInterval) clearInterval(threatInterval);
            signal.removeEventListener('abort', abortHandler);
          }

          if (threatAborted) {
            return {
              outcome: 'failed',
              reason: 'hostile_threat_nearby',
              details: { block: blockName, pos: blockPos },
            };
          }
        }
      } catch (err) {
        if (!isSweetBerryBush) {
          try { bot.stopDigging(); } catch { /* ok */ }
        }
        if (typeof bot.removeListener === 'function') {
          bot.removeListener('entitySpawn', onEntitySpawn);
        }
        if (options.safeOnly !== false && hasHostileThreatNearby(bot)) {
          return {
            outcome: 'failed',
            reason: 'hostile_threat_nearby',
            details: { block: blockName, pos: blockPos },
          };
        }
        if (signal.aborted) throw err;
        return {
          outcome: 'failed',
          reason: isSweetBerryBush ? 'activation_failed' : 'digging_interrupted',
          details: { error: err.message },
        };
      } finally {
        if (typeof bot.removeListener === 'function') {
          bot.removeListener('entitySpawn', onEntitySpawn);
        }
      }

      if (signal.aborted) throw new Error('aborted');

      // Record mined column to prevent repeated mining in the same column (anti-trenching)
      if (!bot._minedColumns) bot._minedColumns = new Set();
      bot._minedColumns.add(`${blockPos.x},${blockPos.z}`);

      // 5. Attribute and rank candidate dropped item entities
      const blockCenter = new Vec3(blockPos.x + 0.5, blockPos.y + 0.5, blockPos.z + 0.5);
      const allItemCandidates = [
        ...spawnedItemEntities,
        ...(bot.entities ? Object.values(bot.entities) : [])
      ];

      const rankedCandidates = [];
      const seenIds = new Set();

      for (const ent of allItemCandidates) {
        if (!ent || ent.name !== 'item' || !ent.position || seenIds.has(ent.id)) continue;
        seenIds.add(ent.id);

        // Discard invalid / dead entities or entities removed from bot.entities
        if (ent.isValid === false) continue;
        if (bot.entities && !bot.entities[ent.id]) continue;

        // Attribute drops to current dig action: accept ONLY newly observed entities associated with this action
        if (preDigEntityIds.has(Number(ent.id))) continue;

        const dist = typeof ent.position.distanceTo === 'function'
          ? ent.position.distanceTo(blockCenter)
          : Math.hypot(ent.position.x - blockCenter.x, ent.position.y - blockCenter.y, ent.position.z - blockCenter.z);
        if (dist > 3.5) continue;

        const typeName = getItemEntityTypeName(ent);
        // Check if item type matches an expected drop (if typeName is known)
        const matchesExpected = typeName ? expectedDrops.includes(typeName) : true;
        // If an unrelated item type is present, ignore it!
        if (typeName && !matchesExpected) continue;

        // Creation after action start: e.g. from spawn listener during digging vs detected in bot.entities post-dig
        const isFromSpawnListener = spawnedItemEntities.some(s => s && s.id === ent.id);

        rankedCandidates.push({
          entity: ent,
          matchesExpected,
          isFromSpawnListener,
          dist,
          inEntities: Boolean(bot.entities && bot.entities[ent.id]),
        });
      }

      // Rank candidates:
      // 1. Expected item type (matchesExpected: true > false)
      // 2. Creation after action start (isFromSpawnListener: true > false)
      // 3. Distance from broken block (dist: closer > farther)
      // 4. Current validity and presence in bot.entities
      rankedCandidates.sort((a, b) => {
        if (a.matchesExpected !== b.matchesExpected) return a.matchesExpected ? -1 : 1;
        if (a.isFromSpawnListener !== b.isFromSpawnListener) return a.isFromSpawnListener ? -1 : 1;
        if (a.dist !== b.dist) return a.dist - b.dist;
        if (a.inEntities !== b.inEntities) return a.inEntities ? -1 : 1;
        return 0;
      });

      // Select top valid candidate
      let trackedEntity = rankedCandidates.length > 0 ? rankedCandidates[0].entity : null;

      // Handle case: new entity disappears before navigation (e.g. collected or despawned)
      if (trackedEntity && (trackedEntity.isValid === false || (bot.entities && !bot.entities[trackedEntity.id]))) {
        trackedEntity = null;
      }

      const trackedEntityId = trackedEntity ? trackedEntity.id : null;
      const targetDropCoord = trackedEntity && trackedEntity.isValid !== false
        ? trackedEntity.position
        : blockCenter;

      // Check if drop was already vacuumed into inventory immediately post-dig
      const earlyInv = getInventoryCounts(bot);
      const earlyDeltas = computeInventoryDelta(invBeforeDig, earlyInv);
      const { matchedAcquisitions: earlyMatched } = computeAttribution(earlyDeltas, expectedDrops);
      const alreadyCollected = earlyMatched.length > 0;

      // 6. Navigate to dropped item entity (only if not already collected and safe)
      if (!alreadyCollected) {
        const playerY = bot.entity?.position?.y;
        const verticalDelta = playerY != null ? Math.abs(targetDropCoord.y - playerY) : 0;
        // Never jump down cliffs/ledges or pathfind to drops far vertically
        const isHazardousDrop = playerY != null && (targetDropCoord.y < playerY - 2.0 || verticalDelta > 3.0);

        if (!isHazardousDrop) {
          try {
            const pickupGoal = new goals.GoalNear(targetDropCoord.x, targetDropCoord.y, targetDropCoord.z, 0.8);
            await bot.pathfinder.goto(pickupGoal);
          } catch {
            // Drop might already be vacuumed or out of reach - never fallback to GoalNearXZ
          }
        }
      }

      // Wait for pickup animation & inventory packet to settle (poll up to 2000ms)
      // Inventory updates before entity tracking completes -> immediately detected!
      const settleStart = Date.now();
      while (Date.now() - settleStart < 2000) {
        const currentInv = getInventoryCounts(bot);
        const curDeltas = computeInventoryDelta(invBeforeDig, currentInv);
        const { matchedAcquisitions } = computeAttribution(curDeltas, expectedDrops);
        if (matchedAcquisitions.length > 0) break;
        await new Promise(r => setTimeout(r, 100));
      }

      // Stage 5 v1.7 — second pickup attempt before declaring
      // drop_not_collected. H2 held-out forest broke trunk logs
      // (finalBlock=air) but collected nothing five times standing
      // at the trunk column: the drop can land at the bot's feet /
      // inside the column it is standing in, where the first
      // GoalNear(0.8) is already satisfied without the item ever
      // entering pickup range, or the tracked entity was filtered
      // out by attribution. Step to an adjacent cell and back to
      // the drop centre, then poll again. Bounded (two short
      // gotos, each raced against 3 s) and only when the first
      // attempt collected nothing. Whether H2 was positioning or
      // collection radius is unproven — the drop telemetry in
      // baseDetails below exists so the next occurrence is
      // diagnosable either way.
      {
        const invNow = getInventoryCounts(bot);
        const { matchedAcquisitions: matchedNow } = computeAttribution(
          computeInventoryDelta(invBeforeDig, invNow), expectedDrops);
        const finalNow = bot.blockAt ? bot.blockAt(new Vec3(blockPos.x, blockPos.y, blockPos.z)) : null;
        if (matchedNow.length === 0 && expectedDrops.length > 0 &&
            (!finalNow || finalNow.name === 'air') && !signal.aborted) {
          const botPosNow = bot.entity?.position;
          const stepAside = botPosNow
            ? new Vec3(Math.floor(botPosNow.x) + 1.5, botPosNow.y, Math.floor(botPosNow.z) + 0.5)
            : null;
          for (const dest of [stepAside, blockCenter]) {
            if (!dest || signal.aborted) continue;
            try {
              await Promise.race([
                bot.pathfinder.goto(new goals.GoalNear(dest.x, dest.y, dest.z, 0.5)),
                new Promise(r => setTimeout(r, 3000)),
              ]);
            } catch { /* pickup attempt is best-effort */ }
          }
          const retryStart = Date.now();
          while (Date.now() - retryStart < 1500) {
            const curInv = getInventoryCounts(bot);
            const { matchedAcquisitions } = computeAttribution(
              computeInventoryDelta(invBeforeDig, curInv), expectedDrops);
            if (matchedAcquisitions.length > 0) break;
            await new Promise(r => setTimeout(r, 100));
          }
        }
      }

      // 7. Verify post-dig block state
      const finalBlock = bot.blockAt ? bot.blockAt(new Vec3(blockPos.x, blockPos.y, blockPos.z)) : null;
      const finalBlockState = finalBlock ? finalBlock.name : 'air';

      // 8. Replanting policy for standard crops
      let seedConsumed = false;
      let replanted = false;
      let finalCropState = finalBlockState;

      const seedName = CROP_SEEDS[blockName];
      if (seedName && options.replant !== false) {
        try {
          const belowPos = new Vec3(blockPos.x, blockPos.y - 1, blockPos.z);
          const belowBlock = bot.blockAt ? bot.blockAt(belowPos) : null;
          const isFarmland = belowBlock && (belowBlock.name === 'farmland' || belowBlock.name === 'dirt');
          const seedItem = bot.inventory?.items?.().find(i => i.name === seedName);
          if (isFarmland && seedItem) {
            if (typeof bot.equip === 'function') {
              await bot.equip(seedItem, 'hand');
            }
            if (typeof bot.activateBlock === 'function') {
              await bot.activateBlock(belowBlock, new Vec3(0, 1, 0));
            }
            seedConsumed = true;
            replanted = true;

            // Wait for server block update to settle and confirm replanted crop state
            const targetVec = new Vec3(blockPos.x, blockPos.y, blockPos.z);
            let repBlock = bot.blockAt ? bot.blockAt(targetVec) : null;
            const repStart = Date.now();
            while ((!repBlock || repBlock.name === 'air') && Date.now() - repStart < 1500) {
              await new Promise(r => setTimeout(r, 100));
              repBlock = bot.blockAt ? bot.blockAt(targetVec) : null;
            }

            if (repBlock && repBlock.name !== 'air') {
              const props = typeof repBlock.getProperties === 'function' ? repBlock.getProperties() : (repBlock._properties || {});
              const ageVal = props?.age !== undefined ? props.age : repBlock.metadata;
              finalCropState = {
                name: repBlock.name,
                age: ageVal !== undefined && ageVal !== null ? Number(ageVal) : 0,
              };
            } else {
              finalCropState = { name: blockName, age: 0 };
            }
          }
        } catch {
          // Replant attempted; continue reporting
        }
      }

      // 9. Compute inventory deltas and separate matched vs unrelated acquisitions
      const invAfter = getInventoryCounts(bot);
      const deltas = computeInventoryDelta(invBeforeDig, invAfter);
      const { matchedAcquisitions, unrelatedAcquisitions } = computeAttribution(deltas, expectedDrops);
      const inventoryIsFull = isInventoryFull(bot, expectedDrops[0]);

      const baseDetails = {
        block: blockName,
        finalBlockState,
        expectedDrops,
        // Stage 5 v1.7 — drop telemetry (H2: five drop_not_collected
        // with no record of where the drop entity was, so positioning
        // vs collection-radius could not be settled from evidence).
        dropCandidateCount: rankedCandidates.length,
        nearestDropDistance: rankedCandidates.length > 0
          ? Math.round(rankedCandidates[0].dist * 100) / 100 : null,
        botPositionAtCollect: bot.entity?.position ? {
          x: Math.round(bot.entity.position.x * 100) / 100,
          y: Math.round(bot.entity.position.y * 100) / 100,
          z: Math.round(bot.entity.position.z * 100) / 100,
        } : null,
        baselineInventory: invBaseline,
        matchedAcquisitions,
        unrelatedAcquisitions,
        trackedEntityId,
        harvested: true,
        dropsCollected: matchedAcquisitions,
        seedConsumed,
        replanted,
        finalCropState,
      };

      // Target block did not change state -> block was not broken (except sweet berry bush)!
      if (!isSweetBerryBush && finalBlockState === blockName && !replanted) {
        return {
          outcome: 'failed',
          reason: 'block_not_broken',
          details: {
            ...baseDetails,
            note: `Target block "${blockName}" remained unchanged after dig.`,
          },
        };
      }

      // Food acquisition check: gathering crop for food cannot be satisfied by seed collection alone
      const isCropWithSeed = ['wheat', 'beetroots'].includes(blockName);
      const onlySeedsCollected = matchedAcquisitions.length > 0 &&
        matchedAcquisitions.every(i => i.name.endsWith('_seeds'));
      if (isCropWithSeed && onlySeedsCollected && (options.replant !== false || options.foodAcquisition)) {
        return {
          outcome: 'failed',
          reason: 'seed_only_no_food_acquired',
          details: {
            ...baseDetails,
            note: `Only seeds [${matchedAcquisitions.map(i => i.name).join(', ')}] were collected; crop food item was not acquired.`,
          },
        };
      }

      // Matched acquisitions collected -> SUCCESS
      if (matchedAcquisitions.length > 0) {
        return {
          outcome: 'success',
          reason: 'gathered_item',
          details: {
            ...baseDetails,
            acquiredItems: matchedAcquisitions,
          },
        };
      }

      // If no drops were expected (e.g. stone with bare hands, leaves without shears)
      if (expectedDrops.length === 0) {
        return {
          outcome: 'success',
          reason: 'block_broken_no_drop_expected',
          details: {
            ...baseDetails,
            note: 'Block was successfully broken; no drops were expected with current tool.',
          },
        };
      }

      // If collection is optional (e.g. doorway clearing for shelter exit), block becoming air is sufficient
      if (options.collectionOptional && finalBlockState === 'air') {
        return {
          outcome: 'success',
          reason: 'block_cleared',
          details: {
            ...baseDetails,
            note: 'Block was successfully cleared to air (collection optional).',
            acquiredItems: matchedAcquisitions,
          },
        };
      }

      // Expected drop was not collected:
      // Case A: Full inventory
      if (inventoryIsFull) {
        return {
          outcome: 'failed',
          reason: 'inventory_full',
          details: {
            ...baseDetails,
            note: 'Block broken, but inventory was full so drop could not be collected.',
          },
        };
      }

      // Case B: Unrelated pickup occurred (e.g. bamboo collected while mining grass)
      if (unrelatedAcquisitions.length > 0) {
        return {
          outcome: 'failed',
          reason: 'unmatched_inventory_gain',
          details: {
            ...baseDetails,
            note: `Block "${blockName}" broke, but acquired items did not match expected drops [${expectedDrops.join(', ')}].`,
          },
        };
      }

      // Case C: Drop lost, fallen into void, or not reachable
      return {
        outcome: 'failed',
        reason: 'drop_not_collected',
        details: {
          ...baseDetails,
          note: `Block "${blockName}" broke, but expected drops [${expectedDrops.join(', ')}] were not collected into inventory.`,
        },
      };
    });
  }

  function boundFindSafeBlock(first, second, third) {
    if (first && first.entity) {
      return findSafeBlock(first, second, third);
    }
    return findSafeBlock(bot, first, second);
  }

  /**
   * Stage 5 v1.5 — dig a staircase down to buried stone and climb back.
   *
   * Why: S3 desert has no exposed stone within 64 blocks of spawn and
   * failed only Tool Progression at 14/15 in v1.3 and v1.4 — the seed
   * is capped below a pass however well the bot plays. Rob approved
   * digging down for stone in v1.5.
   *
   * Shape: a 1-wide staircase, one block forward and one down per
   * step. The staircase is its own way back up (walkable steps), so
   * there is no vertical shaft to get trapped in and no pillaring.
   * Each step digs the front column at feet and head-of-lower-step
   * level; falling sand/gravel refills the cell and is dug again
   * (bounded) until it clears — digging sand from the side is the
   * v1.2 canDigUnderGravityOverhead case, the bot never stands under
   * the falling column. Stone exposed in the stair walls/floor is
   * mined with the pickaxe until enough cobblestone is held.
   *
   * Safety bounds: max depth, abort on fluid/void ahead, abort signal
   * honoured between digs, and every exit path (success, failure,
   * abort) attempts the climb back to the start column first. The
   * trade-off: this is slower and more exposed than mining exposed
   * stone, so the planner only chooses it when no exposed stone
   * exists, the building reserve is already met, and it is morning.
   */
  async function digStaircaseForStone(options = {}) {
    const needed = options.neededCobblestone ?? 3;
    const maxDepth = options.maxDepth ?? 18;
    const timeoutMs = options.timeoutMs ?? 180000;
    return actionManager.run('dig_staircase', { neededCobblestone: needed }, timeoutMs, async (signal) => {
      const startPos = bot.entity.position.floored();
      const cobbleCount = () => (bot.inventory?.items() || [])
        .filter(i => i.name === 'cobblestone').reduce((sum, i) => sum + i.count, 0);
      const startCobble = cobbleCount();
      const stairColumns = [{ x: startPos.x, y: startPos.y, z: startPos.z }];
      let failureReason = null;
      // Stage 5 v1.7 — dig telemetry. S1 v1.6's dig reached depth 18
      // with 0 cobblestone in 7.8 s and the record could not say
      // why: no per-block dig record existed, so "dug through
      // dirt/non-stone" vs "never actually descended" was inference.
      // Every cell dug, every stone candidate seen/mined, and the
      // actual start/end Y are now returned in details, success or
      // failure, so the next dig failure is diagnosable from the
      // result alone.
      const dugBlockTypes = {};
      let stoneCandidatesSeen = 0;
      let stoneBlocksMined = 0;
      const digDetails = () => ({
        gained: cobbleCount() - startCobble,
        depth: stairColumns.length - 1,
        startY: startPos.y,
        endY: bot.entity?.position ? Math.floor(bot.entity.position.y) : null,
        dugBlockTypes,
        stoneCandidatesSeen,
        stoneBlocksMined,
      });

      const isFluid = (b) => b && FLUID_BLOCK_NAMES.has(b.name);
      const isSolid = (b) => b && b.boundingBox === 'block';
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));

      async function digCell(pos) {
        // Dig one cell, re-digging gravity refills (sand falling in)
        // a bounded number of times until the cell is air.
        for (let attempt = 0; attempt < 8; attempt++) {
          const block = bot.blockAt(pos);
          if (!isSolid(block)) return true;
          if (isFluid(block)) return false;
          if (isDirectlyUnderFeet(bot, pos)) return false;
          await equipTool(block);
          try {
            if (bot.canDigBlock && !bot.canDigBlock(block)) return false;
            const dugName = block.name;
            await bot.dig(block);
            dugBlockTypes[dugName] = (dugBlockTypes[dugName] || 0) + 1;
          } catch {
            return false;
          }
          await sleep(120); // let gravity blocks fall / drops settle
        }
        return !isSolid(bot.blockAt(pos));
      }

      async function mineStoneNearby() {
        // Mine stone exposed around the current stair column until
        // enough cobblestone is held. Never dig the floor underfoot
        // or the step the bot needs to climb back on.
        // Stage 5 v1.7 — wider shell, cobble-yielding variants. The
        // old candidate set was 12 cells (cardinal neighbours at
        // dy -1..1) matching only 'stone': a stair descending
        // through dirt beside a stone layer could pass within a
        // block of cobble-yielding rock and never see it (S1 v1.6:
        // depth 18, gained 0). Scan the full dx/dz -2..2 shell at
        // dy -1..1 (excluding the bot's own column and the adjacent
        // floor cells the stair stands on), accept 'stone' and
        // 'cobblestone' (both yield cobblestone with a pickaxe;
        // granite/diorite/andesite yield themselves and are useless
        // for the pickaxe recipe, so they stay excluded), nearest
        // first. canDigBlock in digCell still gates actual reach.
        const pos = bot.entity.position.floored();
        const candidates = [];
        for (let dx = -2; dx <= 2; dx++) {
          for (let dz = -2; dz <= 2; dz++) {
            if (dx === 0 && dz === 0) continue;
            for (const dy of [-1, 0, 1]) {
              if (dy === -1 && Math.max(Math.abs(dx), Math.abs(dz)) <= 1) continue;
              const p = new Vec3(pos.x + dx, pos.y + dy, pos.z + dz);
              const b = bot.blockAt(p);
              if (b && (b.name === 'stone' || b.name === 'cobblestone')) {
                candidates.push({ p, dist: Math.hypot(dx, dy, dz) });
              }
            }
          }
        }
        candidates.sort((a, b) => a.dist - b.dist);
        stoneCandidatesSeen += candidates.length;
        const candidatePositions = candidates.map(c => c.p);
        for (const p of candidatePositions) {
          if (cobbleCount() - startCobble >= needed) return true;
          if (signal.aborted) return false;
          const pick = (bot.inventory?.items() || []).find(i => i.name.endsWith('_pickaxe'));
          if (pick && bot.heldItem?.name !== pick.name) {
            try { await bot.equip(pick, 'hand'); } catch {}
          }
          if (await digCell(p)) {
            stoneBlocksMined += 1;
            await sleep(300);
            // Walk onto the drop if it fell beside the stair.
            try {
              bot.pathfinder.setMovements(getMovements());
              await bot.pathfinder.goto(new goals.GoalNear(p.x + 0.5, pos.y, p.z + 0.5, 0.5));
            } catch {}
            await sleep(200);
          }
        }
        return cobbleCount() - startCobble >= needed;
      }

      async function climbBack() {
        // Walk the staircase back up, column by column (reverse), so a
        // single pathfinder failure does not strand the bot below.
        try { bot.pathfinder.setMovements(getMovements()); } catch {}
        for (let i = stairColumns.length - 1; i >= 0; i--) {
          const c = stairColumns[i];
          const cur = bot.entity.position;
          if (Math.abs(cur.y - c.y) < 0.6 && Math.hypot(cur.x - (c.x + 0.5), cur.z - (c.z + 0.5)) < 1.2) continue;
          try {
            await bot.pathfinder.goto(new goals.GoalNear(c.x + 0.5, c.y, c.z + 0.5, 0.5));
          } catch { /* keep trying the next column up */ }
        }
      }

      // Choose a dig direction: solid floor ahead, no fluid in the
      // first columns, headroom to start the stair.
      const dirs = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }];
      let dir = null;
      for (const d of dirs) {
        const aheadFloor = bot.blockAt(new Vec3(startPos.x + d.x, startPos.y - 1, startPos.z + d.z));
        const aheadFeet = bot.blockAt(new Vec3(startPos.x + d.x, startPos.y, startPos.z + d.z));
        const aheadHead = bot.blockAt(new Vec3(startPos.x + d.x, startPos.y + 1, startPos.z + d.z));
        if (isSolid(aheadFloor) && !isFluid(aheadFeet) && !isFluid(aheadHead)) { dir = d; break; }
      }
      if (!dir) {
        return { outcome: 'failed', reason: 'no_safe_dig_direction', details: digDetails() };
      }

      try {
        for (let depth = 0; depth < maxDepth; depth++) {
          if (signal.aborted) { failureReason = 'aborted'; break; }
          if (await mineStoneNearby()) break;
          const cur = bot.entity.position.floored();
          const front = { x: cur.x + dir.x, z: cur.z + dir.z };
          // Void/fluid check: the new step's floor must be solid, or
          // the stair would open into a cave/drop with no way back.
          const newFloor = bot.blockAt(new Vec3(front.x, cur.y - 2, front.z));
          if (!isSolid(newFloor) || isFluid(newFloor)) { failureReason = 'unsafe_void_ahead'; break; }
          let fluidNear = false;
          for (const dy of [0, -1, -2]) {
            for (const [ox, oz] of [[0,0],[1,0],[-1,0],[0,1],[0,-1]]) {
              if (isFluid(bot.blockAt(new Vec3(front.x + ox, cur.y + dy, front.z + oz)))) fluidNear = true;
            }
          }
          if (fluidNear) { failureReason = 'fluid_near_dig_site'; break; }
          // Dig the front column: head-of-lower-step (cur.y) then
          // feet-of-lower-step (cur.y - 1).
          if (!await digCell(new Vec3(front.x, cur.y, front.z))) { failureReason = 'dig_blocked_head'; break; }
          if (!await digCell(new Vec3(front.x, cur.y - 1, front.z))) { failureReason = 'dig_blocked_feet'; break; }
          // Step down into the new column.
          stairColumns.push({ x: front.x, y: cur.y - 1, z: front.z });
          try {
            bot.pathfinder.setMovements(getMovements());
            await bot.pathfinder.goto(new goals.GoalNear(front.x + 0.5, cur.y - 1, front.z + 0.5, 0.3));
          } catch {
            failureReason = 'stair_step_unreachable';
            break;
          }
          await sleep(150);
        }
        if (!failureReason && cobbleCount() - startCobble < needed) {
          await mineStoneNearby();
        }
      } catch (err) {
        failureReason = failureReason || (err.message || 'dig_staircase_error');
      }

      const gained = cobbleCount() - startCobble;
      await climbBack();
      if (gained >= needed) {
        return { outcome: 'success', reason: 'cobblestone_dug', details: digDetails() };
      }
      return {
        outcome: 'failed',
        reason: failureReason || 'stone_not_reached',
        details: digDetails(),
      };
    });
  }

  return {
    gather,
    digStaircaseForStone,
    findSafeBlock: boundFindSafeBlock,
  };
}

module.exports = {
  createGatherer,
  findSafeBlock,
  isDirectlyUnderFeet,
  hasGravityBlocksAbove,
  canDigUnderGravityOverhead,
  willExposeFluid,
  isNearFluid,
  hasHostileThreatNearby,
  RANGED_HOSTILES,
  MELEE_HOSTILES,
  willCreateUnsafePit,
  getItemEntityTypeName,
  getInventoryCounts,
  computeInventoryDelta,
  getExpectedDrops,
  computeAttribution,
  isInventoryFull,
  GRAVITY_BLOCK_NAMES,
};
