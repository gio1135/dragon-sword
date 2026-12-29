const HAZARD_BLOCKS = new Set([
  'minecraft:lava',
  'minecraft:flowing_lava',
  'minecraft:campfire',
  'minecraft:soul_campfire',
  'minecraft:magma',
  'minecraft:cactus',
  'minecraft:fire',
  'minecraft:soul_fire',
  'minecraft:sweet_berry_bush',
  'minecraft:wither_rose',
  'minecraft:powder_snow',
]);

const NON_SUPPORTIVE_BLOCKS = new Set([
  'minecraft:short_grass',
  'minecraft:tall_grass',
  'minecraft:fern',
  'minecraft:large_fern',
  'minecraft:deadbush',
  'minecraft:seagrass',
  'minecraft:kelp',
  'minecraft:vine',
  'minecraft:glow_lichen',
  'minecraft:sculk_vein',
  'minecraft:web',
  'minecraft:rail',
  'minecraft:golden_rail',
  'minecraft:detector_rail',
  'minecraft:activator_rail',
  'minecraft:torch',
  'minecraft:soul_torch',
  'minecraft:redstone_torch',
  'minecraft:lever',
  'minecraft:tripwire',
  'minecraft:trip_wire',
  'minecraft:reeds',
  'minecraft:brown_mushroom',
  'minecraft:red_mushroom',
  'minecraft:dandelion',
  'minecraft:poppy',
  'minecraft:blue_orchid',
  'minecraft:allium',
  'minecraft:azure_bluet',
  'minecraft:red_tulip',
  'minecraft:orange_tulip',
  'minecraft:white_tulip',
  'minecraft:pink_tulip',
  'minecraft:oxeye_daisy',
  'minecraft:cornflower',
  'minecraft:lily_of_the_valley',
  'minecraft:sunflower',
  'minecraft:lilac',
  'minecraft:rose_bush',
  'minecraft:peony',
  'minecraft:pink_petals',
  'minecraft:waterlily',
  'minecraft:bamboo_sapling',
  'minecraft:scaffolding',
]);

const BLOCKING_NON_SUPPORTIVE = new Set([
  'minecraft:web',
  'minecraft:scaffolding',
  'minecraft:seagrass',
  'minecraft:kelp',
  'minecraft:waterlily',
  'minecraft:tripwire',
  'minecraft:trip_wire',
]);

function isPassable(block) {
  if (block.isAir) return true;
  if (block.isLiquid || block.isWaterlogged || BLOCKING_NON_SUPPORTIVE.has(block.typeId)) return false;
  return NON_SUPPORTIVE_BLOCKS.has(block.typeId);
}

function isWater(block) {
  return (block.isLiquid && block.typeId.endsWith('water')) || block.typeId === 'minecraft:seagrass' || block.typeId === 'minecraft:kelp';
}

export function isClear(block) {
  return isPassable(block) || isWater(block);
}

function isNonSupportiveType(typeId) {
  if (NON_SUPPORTIVE_BLOCKS.has(typeId)) return true;
  return (
    typeId.endsWith('_sapling') ||
    typeId.endsWith('_button') ||
    typeId.endsWith('_banner') ||
    typeId.endsWith('_sign') ||
    typeId.endsWith('_pressure_plate') ||
    typeId.endsWith('_coral') ||
    typeId.endsWith('_coral_fan')
  );
}

export function getSafeBlock(dimension, x, y, z) {
  try {
    return dimension.getBlock({ x, y, z });
  } catch {
    return undefined;
  }
}

export function hasHazardNearCandidate(dimension, fx, fy, fz, minY, maxY, checkDiagonals) {
  const aboveHead = fy + 2 <= maxY ? getSafeBlock(dimension, fx, fy + 2, fz) : undefined;
  if (aboveHead && HAZARD_BLOCKS.has(aboveHead.typeId)) return true;

  const yLevels = [fy - 1, fy, fy + 1];
  for (let ox = -1; ox <= 1; ox++) {
    for (let oz = -1; oz <= 1; oz++) {
      if (ox === 0 && oz === 0) continue;
      if (!checkDiagonals && ox !== 0 && oz !== 0) continue;
      for (const ny of yLevels) {
        if (ny < minY || ny > maxY) continue;
        const nb = getSafeBlock(dimension, fx + ox, ny, fz + oz);
        if (nb && HAZARD_BLOCKS.has(nb.typeId)) return true;
      }
    }
  }
  return false;
}

export function canSwimAt(dimension, x, y, z, height) {
  const body = getSafeBlock(dimension, x, y, z);
  if (!body || !isWater(body)) return false;
  for (let up = 1; up < height; up++) {
    const block = getSafeBlock(dimension, x, y + up, z);
    if (!block || !isClear(block)) return false;
  }
  return true;
}

export function canStandAt(dimension, x, y, z, height = 2) {
  const ground = getSafeBlock(dimension, x, y - 1, z);
  if (!ground || ground.isAir || ground.isLiquid) return false;
  if (HAZARD_BLOCKS.has(ground.typeId) || isNonSupportiveType(ground.typeId)) return false;
  for (let up = 0; up < height; up++) {
    const block = getSafeBlock(dimension, x, y + up, z);
    if (!block || !isPassable(block)) return false;
  }
  return true;
}

export function findNearestStandingY(dimension, x, y, z, maxSteps = Infinity) {
  const minY = dimension.heightRange.min;
  const maxY = dimension.heightRange.max - 1;
  const from = Math.max(minY + 1, Math.min(maxY - 1, y));
  for (let step = 0; step <= Math.min(maxY - minY, maxSteps); step++) {
    for (const at of step === 0 ? [from] : [from + step, from - step]) {
      if (at - 1 < minY || at + 1 > maxY) continue;
      if (canStandAt(dimension, x, at, z) && !hasHazardNearCandidate(dimension, x, at, z, minY, maxY, true)) return at;
    }
  }
  return undefined;
}