'use strict';

const fs = require('fs');
const path = require('path');
const { Vec3 } = require('vec3');
const goals = require('mineflayer-pathfinder').goals;

function getBlueprintFile() {
  return process.env.SHELTER_BLUEPRINT_PATH || path.join(process.cwd(), '.shelter_blueprint.json');
}

// Stage 5 v2.0 (review L3) — BLUEPRINT_FILE used to be a module-load
// constant that ignored SHELTER_BLUEPRINT_PATH, so anything reading the
// export saw a different file from the one load/save actually used.
// It is now resolved dynamically via getBlueprintFile() (see the
// getter on module.exports below); this constant is only the default.
const DEFAULT_BLUEPRINT_FILE = path.join(process.cwd(), '.shelter_blueprint.json');

// Stage 5 v2.0 (review L3) — in-memory blueprint cache. _onBlockUpdate
// in the controller called loadBlueprint() for EVERY block update
// while waiting out the night (existsSync + readFileSync + JSON.parse
// on a hot event path; fluids/crops/leaves/mobs generate frequent
// updates in loaded chunks). The cache is keyed by file path + mtime
// + size: saveBlueprint/clearBlueprint update it write-through, and an
// external write (tests, another tool) is picked up via the stat
// check, so semantics are unchanged — only the repeated read+parse
// is gone. Callers get a deep clone so mutating a loaded blueprint
// before saving cannot silently mutate the cached copy.
let _blueprintCache = { file: null, mtimeMs: null, size: null, value: null };
function _cloneBlueprint(bp) {
  return bp == null ? null : JSON.parse(JSON.stringify(bp));
}

/** Approved solid building materials for shelter construction. */
// Stage 5 v1.2 — 'sand' is a LAST-RESORT material only (Rob's choice):
// a gravity block, so a sand wall collapses if its base is broken and
// it is never chosen while dirt, cobblestone or stone is available
// (see selectShelterMaterial in the planner). It is in this set so the
// shelter builder, site validation and enclosure audits accept a sand
// shelter at all — the "last resort" property is enforced by the
// gather/search order, not by this set.
const APPROVED_SHELTER_MATERIALS = new Set(['dirt', 'cobblestone', 'stone', 'grass_block', 'sand']);

/** Replaceable surface vegetation that can be cleared during site preparation. */
const REPLACEABLE_VEGETATION = new Set([
  'short_grass', 'grass', 'tall_grass', 'dead_bush', 'dandelion',
  'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip',
  'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy',
  'cornflower', 'lily_of_the_valley', 'sunflower', 'lilac',
  'rose_bush', 'peony', 'snow',
]);

/** Hazardous blocks that disqualify a shelter site. */
const HAZARDOUS_BLOCKS = new Set([
  'lava', 'flowing_lava', 'water', 'flowing_water', 'fire', 'soul_fire', 'powder_snow',
  'sweet_berry_bush', 'cactus', 'magma_block', 'wither_rose',
]);

/** Comprehensive hostile taxonomy for shelter safety and exit auditing */
const RANGED_HOSTILES = new Set([
  'skeleton', 'pillager', 'stray', 'bogged', 'witch', 'blaze', 'ghast', 'evoker',
]);

const MELEE_HOSTILES = new Set([
  'zombie', 'creeper', 'spider', 'cave_spider', 'enderman', 'slime', 'phantom',
  'drowned', 'husk', 'vindicator', 'ravager', 'vex', 'magma_cube', 'hoglin',
  'piglin_brute', 'warden', 'wither_skeleton', 'zombified_piglin', 'guardian',
  'elder_guardian', 'shulker', 'breeze',
]);

const ALL_HOSTILES = new Set([...RANGED_HOSTILES, ...MELEE_HOSTILES]);

/**
 * Checks whether a block name is replaceable vegetation.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isReplaceableVegetation(name) {
  return REPLACEABLE_VEGETATION.has(name);
}

/**
 * Checks whether a block name is a hazard.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isHazardousBlock(name) {
  return HAZARDOUS_BLOCKS.has(name);
}

/**
 * Evaluates candidate sites to find a safe, stable natural 3x3 footprint.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {object} [failureTracker]
 * @param {number} [maxRadius=16]
 * @returns {{ site: {x: number, y: number, z: number}, center: {x: number, y: number, z: number}, exitDirection: {x: number, y: number, z: number} } | null}
 */
function findSafeShelterSite(bot, failureTracker = null, maxRadius = 16, diagnostics = null) {
  if (!bot || !bot.entity?.position || !bot.blockAt) return null;
  // Stage 5 v1.9 — rejection-reason histogram (instrumentation gap
  // from the failed_unsafe diagnosis): H5 held-out mountainous had
  // no valid site within ring 12 of its waiting spot, but which
  // criterion rejected everything was not logged, so the next
  // diagnosis would have to guess. Callers may pass a diagnostics
  // object; it is filled with candidatesChecked and a
  // rejectionReasons histogram whether or not a site is found.
  if (diagnostics) {
    diagnostics.candidatesChecked = 0;
    diagnostics.rejectionReasons = {};
    diagnostics.cooldownSkips = 0;
  }

  const origin = bot.entity.position.floored();

  // Candidate offsets ordered by proximity to current bot position
  const candidates = [];
  for (let r = 0; r <= maxRadius; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let dy of [0, -1, 1, -2, 2]) {
          candidates.push(new Vec3(origin.x + dx, origin.y + dy, origin.z + dz));
        }
      }
    }
  }

  for (const center of candidates) {
    if (failureTracker) {
      const siteKey = `shelter_site_${center.x}_${center.y}_${center.z}`;
      if (failureTracker.isOnCooldown(siteKey)) {
        if (diagnostics) diagnostics.cooldownSkips += 1;
        continue;
      }
    }

    const evalResult = evaluateSiteCandidateDetailed(bot, center);
    if (diagnostics) {
      diagnostics.candidatesChecked += 1;
      if (!evalResult || !evalResult.safe) {
        const reason = (evalResult && evalResult.reason) || 'unknown';
        diagnostics.rejectionReasons[reason] = (diagnostics.rejectionReasons[reason] || 0) + 1;
      }
    }
    if (evalResult && evalResult.safe) {
      const result = {
        site: { x: center.x, y: center.y, z: center.z },
        center: { x: center.x, y: center.y, z: center.z },
        exitDirection: evalResult.exitDirection,
      };
      if (diagnostics) result.diagnostics = diagnostics;
      return result;
    }
  }

  return null;
}

/**
 * Evaluates a single 3x3 candidate center position.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {Vec3} center
 * @returns {{ safe: boolean, exitDirection: { x: number, y: number, z: number } } | null}
 */
function evaluateSiteCandidate(bot, center) {
  const detailed = evaluateSiteCandidateDetailed(bot, center);
  return detailed.safe ? detailed : null;
}

/**
 * Stage 5 v1.9 — detailed site evaluation: same criteria as
 * evaluateSiteCandidate, but a rejection names the criterion that
 * failed (see the histogram note in findSafeShelterSite).
 */
function evaluateSiteCandidateDetailed(bot, center) {
  const reject = (reason) => ({ safe: false, reason });
  // 1. Flooring Check: all 9 blocks at y-1 must be solid natural blocks
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const floorPos = center.offset(dx, -1, dz);
      const floorBlock = bot.blockAt(floorPos);
      if (!floorBlock || floorBlock.boundingBox !== 'block') return reject('floor_not_solid');
      if (['sand', 'gravel'].includes(floorBlock.name)) {
        // Unstable ground check: sand/gravel directly over air/fluid
        const underFloor = bot.blockAt(floorPos.offset(0, -1, 0));
        if (!underFloor || underFloor.boundingBox !== 'block') return reject('floor_unstable');
      }
      if (isHazardousBlock(floorBlock.name)) return reject('floor_hazard');
      if (['crafting_table', 'chest', 'furnace', 'trapped_chest', 'barrel'].includes(floorBlock.name)) return reject('floor_foreign');
      if (floorBlock.name.endsWith('_ore') || floorBlock.name.endsWith('_planks')) return reject('floor_foreign');
    }
  }

  // 2. Interior Clearance: center at y=0 and y=1 must be clear air or replaceable vegetation
  for (let dy = 0; dy <= 1; dy++) {
    const intBlock = bot.blockAt(center.offset(0, dy, 0));
    if (!intBlock) return reject('interior_unloaded');
    if (intBlock.boundingBox === 'block') return reject('interior_blocked');
    if (intBlock.name !== 'air' && !isReplaceableVegetation(intBlock.name)) return reject('interior_blocked');
    if (isHazardousBlock(intBlock.name)) return reject('interior_hazard');
  }

  // 3. Wall and Roof Clearance: 16 walls (y=0,1) and 9 roof (y=2)
  for (let dy = 0; dy <= 2; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dy < 2 && dx === 0 && dz === 0) continue; // interior checked above
        const pos = center.offset(dx, dy, dz);
        const block = bot.blockAt(pos);
        if (!block) return reject('wall_roof_unloaded');
        if (isHazardousBlock(block.name)) return reject('wall_roof_hazard');
        // Foreign block check: reject player structures, chests, crafting tables, furnaces, ores
        if (['crafting_table', 'chest', 'furnace', 'trapped_chest', 'barrel'].includes(block.name)) return reject('wall_roof_foreign');
        if (block.name.endsWith('_ore') || block.name.endsWith('_planks')) return reject('wall_roof_foreign');
        if (block.name !== 'air' && !APPROVED_SHELTER_MATERIALS.has(block.name)) return reject('wall_roof_foreign');
      }
    }
  }

  // 4. Entity Collision Check: no players or hostile mobs intersecting footprint
  if (bot.entities) {
    for (const entity of Object.values(bot.entities)) {
      if (!entity || !entity.position) continue;
      if (entity === bot.entity) continue;
      const ex = entity.position.x;
      const ey = entity.position.y;
      const ez = entity.position.z;
      if (
        ex >= center.x - 1.5 && ex <= center.x + 2.5 &&
        ez >= center.z - 1.5 && ez <= center.z + 2.5 &&
        ey >= center.y - 1 && ey <= center.y + 3
      ) {
        return reject('entity_in_footprint');
      }
    }
  }

  // 5. Exit Selection: evaluate 4 cardinal exit directions
  const cardinals = [
    { x: 0, y: 0, z: 1 },  // South (+Z)
    { x: 0, y: 0, z: -1 }, // North (-Z)
    { x: 1, y: 0, z: 0 },  // East (+X)
    { x: -1, y: 0, z: 0 }, // West (-X)
  ];

  for (const exitDir of cardinals) {
    const exitGround = center.offset(exitDir.x * 2, -1, exitDir.z * 2);
    const landingGround = bot.blockAt(exitGround);
    const landingAir1 = bot.blockAt(center.offset(exitDir.x * 2, 0, exitDir.z * 2));
    const landingAir2 = bot.blockAt(center.offset(exitDir.x * 2, 1, exitDir.z * 2));

    // Must have solid footing and clear walkout room (no cliff, no obstruction, no hazard)
    if (
      landingGround && landingGround.boundingBox === 'block' && !isHazardousBlock(landingGround.name) &&
      landingAir1 && landingAir1.boundingBox !== 'block' && !isHazardousBlock(landingAir1.name) &&
      landingAir2 && landingAir2.boundingBox !== 'block' && !isHazardousBlock(landingAir2.name)
    ) {
      return { safe: true, exitDirection: exitDir };
    }
  }

  // Stage 5 v1.9 revision — this final rejection originally stayed
  // `return null` when the detailed evaluator was split out, so a
  // candidate that passed every criterion except exit selection
  // crashed findSafeShelterSite's diagnostics path (S5 mountainous
  // matrix run died at TOD 6979 with TypeError reading 'safe' of
  // null, infra_no_result). Every rejection must name its reason.
  return reject('no_valid_exit');
}

/**
 * Creates the deterministic 25-block shelter blueprint.
 *
 * Sequence:
 * 1. Lower perimeter walls (7 blocks, omitting exit coordinate)
 * 2. Upper perimeter walls (7 blocks, omitting exit coordinate)
 * 3. Roof perimeter (8 blocks)
 * 4. Roof center (1 block overhead)
 * 5. Exit column (2 blocks: lower exit block, upper exit block sealed from inside)
 *
 * @param {{x: number, y: number, z: number}} center
 * @param {{x: number, y: number, z: number}} exitDirection
 * @param {string} [material='dirt']
 * @param {object} [metadata={}]
 * @returns {object} ShelterBlueprint
 */
function createShelterBlueprint(center, exitDirection, material = 'dirt', metadata = {}) {
  const cx = Math.floor(center.x);
  const cy = Math.floor(center.y);
  const cz = Math.floor(center.z);

  const exitX = cx + exitDirection.x;
  const exitZ = cz + exitDirection.z;

  const requiredCoordinates = [];

  // Perimeter (dx, dz) in clockwise order starting North
  const perimeterDeltas = [
    { dx: 0, dz: -1 },
    { dx: 1, dz: -1 },
    { dx: 1, dz: 0 },
    { dx: 1, dz: 1 },
    { dx: 0, dz: 1 },
    { dx: -1, dz: 1 },
    { dx: -1, dz: 0 },
    { dx: -1, dz: -1 },
  ];

  // Phase 1: Lower walls (y = 0, omitting doorway)
  for (const { dx, dz } of perimeterDeltas) {
    const x = cx + dx;
    const z = cz + dz;
    if (x === exitX && z === exitZ) continue; // exit column deferred to end
    requiredCoordinates.push({
      x, y: cy, z,
      phase: 'lower_walls',
      blockIndex: requiredCoordinates.length + 1,
      material,
      expectedMaterial: material,
      verified: false,
    });
  }

  // Phase 2: Upper walls (y = 1, omitting doorway)
  for (const { dx, dz } of perimeterDeltas) {
    const x = cx + dx;
    const z = cz + dz;
    if (x === exitX && z === exitZ) continue; // exit column deferred to end
    requiredCoordinates.push({
      x, y: cy + 1, z,
      phase: 'upper_walls',
      blockIndex: requiredCoordinates.length + 1,
      material,
      expectedMaterial: material,
      verified: false,
    });
  }

  // Phase 3: Roof perimeter (y = 2, all 8 perimeter blocks)
  // Place the 7 blocks with solid supporting walls underneath first,
  // and place the block directly above the doorway exit last so it is supported by its adjacent roof blocks.
  const wallSupportedRoof = [];
  let doorwayRoof = null;

  for (const { dx, dz } of perimeterDeltas) {
    const x = cx + dx;
    const z = cz + dz;
    const coord = {
      x, y: cy + 2, z,
      phase: 'roof_perimeter',
      material,
      expectedMaterial: material,
      verified: false,
    };
    if (x === exitX && z === exitZ) {
      doorwayRoof = coord;
    } else {
      wallSupportedRoof.push(coord);
    }
  }

  for (const c of wallSupportedRoof) {
    c.blockIndex = requiredCoordinates.length + 1;
    requiredCoordinates.push(c);
  }

  // Stage 5 v1.3 — a gravity block (sand/red_sand/gravel) can NEVER be
  // placed above the doorway: place.js refuses any gravity block with
  // air directly below, and below the doorway-roof block is the open
  // doorway. S3 v1.2 spun 838 identical place intents on this one
  // coordinate and stalled the whole shelter build. Omit it for gravity
  // materials — the exit column (phase 5) still seals the doorway at y
  // and y+1 at night, so the only cost is a 1-block gap at y+2 above the
  // doorway, a real (small) opening documented as part of the fragile
  // sand shelter. The enclosure audit only checks requiredCoordinates,
  // so omitting it keeps the audit consistent.
  const isGravityMaterial = ['sand', 'red_sand', 'gravel'].includes(material);
  if (doorwayRoof && !isGravityMaterial) {
    doorwayRoof.blockIndex = requiredCoordinates.length + 1;
    requiredCoordinates.push(doorwayRoof);
  }

  // Phase 4: Roof center (y = 2, directly overhead)
  // Stage 5 v1.3 — same gravity trap as the doorway-roof lintel: a
  // gravity block placed here sits directly above the interior air
  // (the bot's head space), so place.js refuses it and the build
  // stalls. S3 v1.3 validation placed 21/24 sand blocks, then spun on
  // this coordinate, burned both unsafe-recovery attempts gathering
  // sand and rebuilding 1 block south, and went terminal failed_unsafe
  // — the bot died overnight to a husk. Omit it for gravity materials;
  // the only cost is a 1-block hole in the roof center, a real (small)
  // opening documented as part of the fragile sand shelter. The
  // enclosure audit only checks requiredCoordinates, so omitting it
  // keeps the audit consistent.
  if (!isGravityMaterial) {
    requiredCoordinates.push({
      x: cx, y: cy + 2, z: cz,
      phase: 'roof_center',
      blockIndex: requiredCoordinates.length + 1,
      material,
      expectedMaterial: material,
      verified: false,
    });
  }

  // Phase 5: Exit column (sealed last from inside)
  requiredCoordinates.push({
    x: exitX, y: cy, z: exitZ,
    phase: 'exit_column',
    blockIndex: requiredCoordinates.length + 1,
    material,
    expectedMaterial: material,
    verified: false,
  });
  requiredCoordinates.push({
    x: exitX, y: cy + 1, z: exitZ,
    phase: 'exit_column',
    blockIndex: requiredCoordinates.length + 1,
    material,
    expectedMaterial: material,
    verified: false,
  });

  return {
    id: `shelter-${Date.now()}`,
    site: { x: cx, y: cy, z: cz },
    center: { x: cx, y: cy, z: cz },
    exitDirection: { x: exitDirection.x, y: 0, z: exitDirection.z },
    exitCoordinates: [
      { x: exitX, y: cy, z: exitZ, layer: 0, expectedMaterial: material },
      { x: exitX, y: cy + 1, z: exitZ, layer: 1, expectedMaterial: material },
    ],
    material,
    requiredCoordinates,
    verifiedCoordinates: [],
    materialsConsumed: [],
    buildState: 'planning', // planning | positioning | building | enclosed | waiting | exiting | completed | abandoned
    server: metadata.server || 'localhost:25565',
    worldId: metadata.worldId || 'overworld',
    dimension: metadata.dimension || 'overworld',
    mcVersion: metadata.mcVersion || '1.20',
    sessionId: metadata.sessionId || `session-${Date.now()}`,
    controllerRunId: metadata.controllerRunId || 'run-1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/**
 * Stage 5 v1.9 — degraded enclosure blueprint centred where the bot
 * stands. H5 held-out mountainous sat outdoors all night holding a
 * full 30-dirt reserve because every blueprint site was 15+ blocks
 * away through unreachable terrain and the choice was binary:
 * blueprint shelter or nothing. A degraded enclosure relaxes the
 * site criteria (existing solid terrain counts as enclosure, floor
 * coordinates are included so missing perimeter floor can be
 * placed) and builds around the bot's own column. It is a fallback
 * for when the proper shelter path has demonstrably failed, never
 * a replacement for it.
 */
function createDegradedEnclosureBlueprint(bot, material = 'dirt', metadata = {}) {
  const pos = bot?.entity?.position;
  if (!pos) return null;
  const center = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
  // Prefer an exit whose landing is solid and clear; fall back to
  // south — a degraded enclosure with an awkward exit still beats
  // observing outdoors all night.
  let exitDirection = { x: 0, y: 0, z: 1 };
  if (bot.blockAt) {
    for (const dir of [{ x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }, { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }]) {
      const ground = bot.blockAt(new Vec3(center.x + dir.x * 2, center.y - 1, center.z + dir.z * 2));
      const air1 = bot.blockAt(new Vec3(center.x + dir.x * 2, center.y, center.z + dir.z * 2));
      const air2 = bot.blockAt(new Vec3(center.x + dir.x * 2, center.y + 1, center.z + dir.z * 2));
      if (ground && ground.boundingBox === 'block' && !isHazardousBlock(ground.name) &&
          air1 && air1.boundingBox !== 'block' && !isHazardousBlock(air1.name) &&
          air2 && air2.boundingBox !== 'block' && !isHazardousBlock(air2.name)) {
        exitDirection = dir;
        break;
      }
    }
  }
  const bp = createShelterBlueprint(center, exitDirection, material, metadata);
  bp.degraded = true;
  bp.buildState = 'building';
  // Floor first: perimeter floor blocks can be placed from inside;
  // the centre floor is where the bot stands (verified if solid,
  // and if it is missing the bot is falling anyway).
  const floorCoords = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      floorCoords.push({
        x: center.x + dx, y: center.y - 1, z: center.z + dz,
        phase: 'degraded_floor', material, expectedMaterial: material, verified: false,
      });
    }
  }
  bp.requiredCoordinates = [...floorCoords, ...bp.requiredCoordinates];
  bp.requiredCoordinates.forEach((c, i) => { c.blockIndex = i + 1; });
  return bp;
}

/**
 * Saves shelter blueprint atomically to disk with durable sync.
 *
 * @param {object} blueprint
 * @returns {{ ok: boolean, file?: string, error?: string }}
 */
function saveBlueprint(blueprint) {
  try {
    blueprint.updatedAt = Date.now();
    const file = getBlueprintFile();
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, JSON.stringify(blueprint, null, 2), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, file);
    // Stage 5 v2.0 (L3) — write-through cache update (see cache note
    // at DEFAULT_BLUEPRINT_FILE).
    try {
      const st = fs.statSync(file);
      _blueprintCache = { file, mtimeMs: st.mtimeMs, size: st.size, value: _cloneBlueprint(blueprint) };
    } catch { _blueprintCache = { file: null, mtimeMs: null, size: null, value: null }; }
    return { ok: true, file };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Loads shelter blueprint from disk if it exists and is structurally valid.
 * Quarantines corrupt files under a diagnostic name.
 *
 * @returns {object|null}
 */
function loadBlueprint() {
  const file = getBlueprintFile();
  // Stage 5 v2.0 (L3) — serve from cache when the file is unchanged
  // (same path, mtime and size); stat is one syscall vs the previous
  // exists+read+parse on every night-time block update.
  let stat = null;
  try { stat = fs.statSync(file); } catch { stat = null; }
  if (!stat) {
    if (_blueprintCache.file === file) {
      _blueprintCache = { file: null, mtimeMs: null, size: null, value: null };
    }
    return null;
  }
  if (_blueprintCache.file === file &&
      _blueprintCache.mtimeMs === stat.mtimeMs &&
      _blueprintCache.size === stat.size) {
    return _cloneBlueprint(_blueprintCache.value);
  }

  let data;
  try {
    data = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch (err) {
    const corruptFile = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, corruptFile); } catch {}
    _blueprintCache = { file: null, mtimeMs: null, size: null, value: null };
    return null;
  }

  if (!parsed || typeof parsed !== 'object' ||
      !parsed.center || typeof parsed.center.x !== 'number' ||
      typeof parsed.center.y !== 'number' || typeof parsed.center.z !== 'number' ||
      !Array.isArray(parsed.requiredCoordinates) || !Array.isArray(parsed.verifiedCoordinates)) {
    const corruptFile = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, corruptFile); } catch {}
    _blueprintCache = { file: null, mtimeMs: null, size: null, value: null };
    return null;
  }

  _blueprintCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, value: _cloneBlueprint(parsed) };
  return parsed;
}

/**
 * Clears shelter blueprint file from disk.
 */
function clearBlueprint() {
  try {
    const file = getBlueprintFile();
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch {
    // ignore
  }
  // Stage 5 v2.0 (L3) — a cleared blueprint must not be served from cache.
  _blueprintCache = { file: null, mtimeMs: null, size: null, value: null };
}

/**
 * Computes a normalized server fingerprint (host:port) for LAN world separation.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {object} [context={}]
 * @returns {string}
 */
function getServerFingerprint(bot, context = {}) {
  if (context.server) return context.server;
  const socketPort = bot?._client?.socket?.remotePort;
  const socketAddr = bot?._client?.socket?.remoteAddress;
  if (socketAddr && socketPort) return `${socketAddr}:${socketPort}`;
  if (socketAddr) return socketAddr;
  if (bot?._client?.host) return `${bot._client.host}:${bot._client.port || 25565}`;
  return 'localhost:25565';
}

/**
 * Validates blueprint identity against the active session, world, dimension, server, version, and player vitality.
 *
 * @param {object} blueprint
 * @param {import('mineflayer').Bot} bot
 * @param {object} [context={}]
 * @returns {boolean}
 */
function validateBlueprintIdentity(blueprint, bot, context = {}) {
  if (!blueprint || !blueprint.center) return false;
  if (blueprint.buildState === 'abandoned' || blueprint.buildState === 'completed') return false;

  let isValid = true;

  // 1. Check vitality / death: if player died, blueprint must be abandoned
  if (bot?.entity?.health !== undefined && bot.entity.health <= 0) isValid = false;
  if (bot?.isDead) isValid = false;

  // 2. Verify dimension match
  const currentDim = context.dimension || bot?.game?.dimension || 'overworld';
  if (blueprint.dimension && blueprint.dimension !== currentDim) isValid = false;

  // 3. Verify server identity (including port for LAN world separation)
  const currentServer = getServerFingerprint(bot, context);
  if (blueprint.server && currentServer && blueprint.server !== currentServer) isValid = false;

  // 4. Verify world identity
  const currentWorldId = context.worldId || bot?.worldId || bot?.game?.worldId || bot?.game?.levelName;
  if (blueprint.worldId && currentWorldId && blueprint.worldId !== currentWorldId) isValid = false;

  // 5. Verify version
  const currentVersion = context.mcVersion || bot?.version;
  if (blueprint.mcVersion && currentVersion && blueprint.mcVersion !== currentVersion) isValid = false;

  // 6. Verify distance: if bot is > 64m away from shelter center, it respawned or moved away
  if (bot?.entity?.position) {
    const pos = bot.entity.position;
    const dx = pos.x - (blueprint.center.x + 0.5);
    const dy = pos.y - blueprint.center.y;
    const dz = pos.z - (blueprint.center.z + 0.5);
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist > 64) isValid = false;
  }

  if (!isValid) {
    blueprint.buildState = 'abandoned';
    saveBlueprint(blueprint);
    return false;
  }

  return true;
}

/**
 * Performs a comprehensive 34-block enclosure audit and validates full player bounding-box containment.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {object} blueprint
 * @returns {{ enclosed: boolean, missingCoordinates: Array<{x: number, y: number, z: number}>, foreignBlocks: Array<object>, floorIntact: boolean, interiorClear: boolean, playerInside: boolean, details: object }}
 */
function auditEnclosure(bot, blueprint) {
  if (!bot || !blueprint || !blueprint.center) {
    return { enclosed: false, missingCoordinates: [], foreignBlocks: [], floorIntact: false, interiorClear: false, playerInside: false, details: {} };
  }

  const cx = blueprint.center.x;
  const cy = blueprint.center.y;
  const cz = blueprint.center.z;
  const expectedMaterial = blueprint.material || 'dirt';

  const missingCoordinates = [];
  const foreignBlocks = [];

  // 1. Audit all 25 blueprint required coordinates (16 walls + 9 roof)
  for (const coord of blueprint.requiredCoordinates) {
    const block = bot.blockAt(new Vec3(coord.x, coord.y, coord.z));
    if (!block || block.boundingBox !== 'block') {
      missingCoordinates.push({ x: coord.x, y: coord.y, z: coord.z });
      continue;
    }
    // Tightened idempotent check: an occupied coordinate is ONLY complete if it matches recorded approved shelter material
    const expected = coord.expectedMaterial || expectedMaterial;
    // Stage 5 v1.9 — degraded enclosure: existing solid terrain IS
    // enclosure (a stone wall keeps mobs out whatever it is made
    // of). Only hazards disqualify. The proper blueprint audit is
    // unchanged.
    const isApprovedMaterial = blueprint.degraded
      ? !isHazardousBlock(block.name)
      : ((block.name === expected) || (APPROVED_SHELTER_MATERIALS.has(block.name) && APPROVED_SHELTER_MATERIALS.has(expected)));
    if (!isApprovedMaterial) {
      foreignBlocks.push({ x: coord.x, y: coord.y, z: coord.z, block: block.name, expected });
    }
  }

  // 2. Audit 9 Floor blocks at y-1
  let floorIntact = true;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const fBlock = bot.blockAt(new Vec3(cx + dx, cy - 1, cz + dz));
      if (!fBlock || fBlock.boundingBox !== 'block') {
        floorIntact = false;
        missingCoordinates.push({ x: cx + dx, y: cy - 1, z: cz + dz });
      }
    }
  }

  // 3. Audit Interior Clearance: center at y=0 and y=1 must be clear non-solid air
  let interiorClear = true;
  for (let dy = 0; dy <= 1; dy++) {
    const intBlock = bot.blockAt(new Vec3(cx, cy + dy, cz));
    if (intBlock && intBlock.boundingBox === 'block') {
      interiorClear = false;
    }
  }

  // 4. Full Player Bounding Box Containment
  // Integer block coordinate center has bounds: [cx, cx + 1] x [cy, cy + 2] x [cz, cz + 1]
  // In Minecraft, a centered player stands near (cx + 0.5, cy, cz + 0.5).
  // Player AABB has half-width 0.3, height 1.8:
  let playerInside = false;
  if (bot.entity?.position) {
    const pos = bot.entity.position;
    const playerMinX = pos.x - 0.3;
    const playerMaxX = pos.x + 0.3;
    const playerMinY = pos.y;
    const playerMaxY = pos.y + 1.8;
    const playerMinZ = pos.z - 0.3;
    const playerMaxZ = pos.z + 0.3;

    const interiorMinX = cx;
    const interiorMaxX = cx + 1.0;
    const interiorMinY = cy - 0.2; // slight tolerance for standing on floor
    const interiorMaxY = cy + 2.0;
    const interiorMinZ = cz;
    const interiorMaxZ = cz + 1.0;

    const eps = 0.05;
    playerInside = (
      playerMinX >= interiorMinX - eps && playerMaxX <= interiorMaxX + eps &&
      playerMinZ >= interiorMinZ - eps && playerMaxZ <= interiorMaxZ + eps &&
      playerMinY >= interiorMinY - eps && playerMaxY <= interiorMaxY + eps
    );
  }

  const enclosed = missingCoordinates.length === 0 &&
    foreignBlocks.length === 0 &&
    floorIntact &&
    interiorClear &&
    playerInside;

  return {
    enclosed,
    missingCoordinates,
    foreignBlocks,
    floorIntact,
    interiorClear,
    playerInside,
    details: {
      totalRequired: blueprint.requiredCoordinates.length,
      verifiedCount: blueprint.requiredCoordinates.length - missingCoordinates.length,
      missingCount: missingCoordinates.length,
      foreignCount: foreignBlocks.length,
      playerInside,
    },
  };
}

/**
 * Checks safety outside the intended exit doorway before breaking blocks at dawn.
 *
 * @param {import('mineflayer').Bot} bot
 * @param {object} blueprint
 * @param {{x: number, y?: number, z: number}} [exitDirection] - optional candidate exit direction
 * @returns {{ safe: boolean, reason: string }}
 */
function checkExitSafety(bot, blueprint, exitDirection = null) {
  if (!bot || !blueprint || !blueprint.center) {
    return { safe: false, reason: 'missing_blueprint' };
  }

  const exitDir = exitDirection || blueprint.exitDirection;
  if (!exitDir) {
    return { safe: false, reason: 'missing_exit_direction' };
  }

  const cx = blueprint.center.x;
  const cy = blueprint.center.y;
  const cz = blueprint.center.z;
  const edx = exitDir.x;
  const edz = exitDir.z;

  const exteriorGround = new Vec3(cx + edx * 2, cy - 1, cz + edz * 2);
  const landing = bot.blockAt ? bot.blockAt(exteriorGround) : null;
  if (!landing || landing.boundingBox !== 'block') {
    return { safe: false, reason: 'unsafe_outside_footing' };
  }

  const ext1 = bot.blockAt ? bot.blockAt(new Vec3(cx + edx * 2, cy, cz + edz * 2)) : null;
  const ext2 = bot.blockAt ? bot.blockAt(new Vec3(cx + edx * 2, cy + 1, cz + edz * 2)) : null;

  // Solid obstruction check in doorway clearance volume
  if (ext1 && ext1.boundingBox === 'block') {
    return { safe: false, reason: `solid_obstruction_outside_exit_${ext1.name}` };
  }
  if (ext2 && ext2.boundingBox === 'block') {
    return { safe: false, reason: `solid_obstruction_outside_exit_${ext2.name}` };
  }

  for (const b of [landing, ext1, ext2]) {
    if (b && isHazardousBlock(b.name)) {
      if (b.name.includes('water') || b.name.includes('lava')) {
        return { safe: false, reason: `fluid_outside_exit_${b.name}` };
      }
      return { safe: false, reason: 'hazard_outside_exit' };
    }
  }

  // Entity check outside doorway
  if (bot.entities) {
    const extPos = new Vec3(cx + edx * 2, cy, cz + edz * 2);
    for (const entity of Object.values(bot.entities)) {
      if (!entity || !entity.position) continue;
      if (entity === bot.entity) continue;

      const type = entity.name || entity.type;

      // Stage 5 v1.2 — dropped items are not an obstruction: the bot
      // sheds items (e.g. clearing the doorway) and its own drops used
      // to count as a blocked exit.
      if (type === 'item') continue;

      const isRanged = RANGED_HOSTILES.has(type);
      const isMelee = MELEE_HOSTILES.has(type) || ALL_HOSTILES.has(type);
      const dist = entity.position.distanceTo(extPos);

      // Spiders are neutral in daylight (timeOfDay < 12000 || timeOfDay >= 23000)
      const isDaylight = bot.time ? (bot.time.timeOfDay < 12000 || bot.time.timeOfDay >= 23000) : false;
      const isSpider = type === 'spider' || type === 'cave_spider';
      if (isSpider && isDaylight) {
        if (dist <= 2.0) {
          return { safe: false, reason: `hostile_threat_${type}_at_exit` };
        }
        continue;
      }

      // Ranged hostiles threat check within 16m of exit
      if (isRanged && dist <= 16.0) {
        return { safe: false, reason: `hostile_threat_${type}_at_exit` };
      }

      // Melee hostiles threat check within 8m of exit
      if (isMelee && dist <= 8.0) {
        return { safe: false, reason: `hostile_threat_${type}_at_exit` };
      }

      // Entity obstruction directly blocking exit doorway (passive mob, player, etc.)
      if (dist <= 1.3) {
        return { safe: false, reason: 'entity_obstruction_at_exit' };
      }
    }
  }

  return { safe: true, reason: 'exit_safe' };

}

const CARDINAL_EXITS = [
  { x: 0, z: -1, name: 'north' },
  { x: 1, z: 0, name: 'east' },
  { x: 0, z: 1, name: 'south' },
  { x: -1, z: 0, name: 'west' },
];

/**
 * Searches for an alternative structurally sound and safe exit direction if the primary exit is blocked.
 * Requires:
 * 1. Two existing solid shelter blocks (or clear doorway) at layer 0 and layer 1 for that wall.
 * 2. Complete exit safety (solid landing, no fluid/hazard, no obstruction <= 1.3m, no hostile threats <= 8m).
 *
 * @param {import('mineflayer').Bot} bot
 * @param {object} blueprint
 * @returns {{ direction: {x: number, y: number, z: number}, name: string, exitCoordinates: Array<{x: number, y: number, z: number, layer: number}> } | null}
 */
function findAlternativeSafeExit(bot, blueprint) {
  if (!bot || !blueprint || !blueprint.center) return null;
  const cx = blueprint.center.x;
  const cy = blueprint.center.y;
  const cz = blueprint.center.z;
  const currentEdx = blueprint.exitDirection?.x ?? 0;
  const currentEdz = blueprint.exitDirection?.z ?? 1;

  for (const cand of CARDINAL_EXITS) {
    if (cand.x === currentEdx && cand.z === currentEdz) continue;

    const candDir = { x: cand.x, y: 0, z: cand.z };
    const lowerCoord = { x: cx + cand.x, y: cy, z: cz + cand.z, layer: 0 };
    const upperCoord = { x: cx + cand.x, y: cy + 1, z: cz + cand.z, layer: 1 };

    if (bot.blockAt) {
      const b0 = bot.blockAt(new Vec3(lowerCoord.x, lowerCoord.y, lowerCoord.z));
      const b1 = bot.blockAt(new Vec3(upperCoord.x, upperCoord.y, upperCoord.z));
      if (!b0 || !b1) continue;
      const expectedMat = blueprint.material || 'dirt';
      const valid0 = b0.name === 'air' || b0.name === expectedMat || APPROVED_SHELTER_MATERIALS.has(b0.name);
      const valid1 = b1.name === 'air' || b1.name === expectedMat || APPROVED_SHELTER_MATERIALS.has(b1.name);
      if (!valid0 || !valid1) continue;
    }

    const safety = checkExitSafety(bot, blueprint, candDir);
    if (safety.safe) {
      return {
        direction: candDir,
        name: cand.name,
        exitCoordinates: [lowerCoord, upperCoord],
      };
    }
  }

  return null;
}

module.exports = {
  findSafeShelterSite,
  evaluateSiteCandidate,
  evaluateSiteCandidateDetailed,
  createDegradedEnclosureBlueprint,
  createShelterBlueprint,
  saveBlueprint,
  loadBlueprint,
  clearBlueprint,
  validateBlueprintIdentity,
  getServerFingerprint,
  auditEnclosure,
  checkExitSafety,
  findAlternativeSafeExit,
  isReplaceableVegetation,
  isHazardousBlock,
  APPROVED_SHELTER_MATERIALS,
  RANGED_HOSTILES,
  MELEE_HOSTILES,
  ALL_HOSTILES,
  getBlueprintFile,
  // Stage 5 v2.0 (L3) — dynamic getter: the exported path must match
  // the file load/save actually use (SHELTER_BLUEPRINT_PATH aware).
  get BLUEPRINT_FILE() { return getBlueprintFile(); },
};

