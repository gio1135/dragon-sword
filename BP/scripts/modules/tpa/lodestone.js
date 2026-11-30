import { world, system, EquipmentSlot } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import { DimensionLock } from '../dimension_lock/main.js';

const activeTeleports = new Map();
const tpQueue = [];
const recentTeleports = new Map();
const noticeCooldowns = new Map();
const pendingUseTick = new Map();

const LODE_TA_PREFIX = 'lode_';
const COORD_REGEX = /(?:§.)*(-?\d+),\s*(-?\d+),\s*(-?\d+)(?:\s*\[(.*?)\])?/;
const SAFE_SEARCH_RADIUS = 3;
const PRELOAD_MARGIN = 4;
let areaSeq = 0;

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

const CANDIDATE_OFFSETS = (() => {
  const list = [];
  for (let dx = -SAFE_SEARCH_RADIUS; dx <= SAFE_SEARCH_RADIUS; dx++) {
    for (let dz = -SAFE_SEARCH_RADIUS; dz <= SAFE_SEARCH_RADIUS; dz++) {
      const horizSq = dx * dx + dz * dz;
      if (horizSq > SAFE_SEARCH_RADIUS * SAFE_SEARCH_RADIUS) continue;
      if (dx === 0 && dz === 0) {
        list.push({ dx: 0, dy: 1, dz: 0, score: 0.5 });
        continue;
      }
      for (const dy of [0, 1, -1, 2, -2, 3, -3]) {
        const vertPenalty = dy === 0 ? 0 : dy === 1 ? 0.5 : Math.abs(dy) * 2;
        list.push({ dx, dy, dz, score: horizSq + vertPenalty });
      }
    }
  }
  list.sort((a, b) => a.score - b.score || Math.abs(a.dy) - Math.abs(b.dy));
  return list;
})();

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

function getSafeBlock(dimension, x, y, z) {
  try {
    return dimension.getBlock({ x, y, z });
  } catch {
    return undefined;
  }
}

function hasHazardNearCandidate(dimension, fx, fy, fz, minY, maxY, checkDiagonals) {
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

function findSafeLodestoneSpot(dimension, targetX, targetY, targetZ) {
  let minY = -64;
  let maxY = 319;
  try {
    const range = dimension.heightRange;
    minY = range.min;
    maxY = range.max - 1;
  } catch {}

  let cardinalFallback = null;
  for (const offset of CANDIDATE_OFFSETS) {
    const fx = targetX + offset.dx;
    const fy = targetY + offset.dy;
    const fz = targetZ + offset.dz;
    if (fy - 1 < minY || fy + 1 > maxY) continue;

    const ground = getSafeBlock(dimension, fx, fy - 1, fz);
    if (!ground || ground.isAir || ground.isLiquid) continue;
    if (HAZARD_BLOCKS.has(ground.typeId) || isNonSupportiveType(ground.typeId)) continue;

    const feet = getSafeBlock(dimension, fx, fy, fz);
    const head = getSafeBlock(dimension, fx, fy + 1, fz);
    if (!feet || !head || !feet.isAir || !head.isAir) continue;

    if (!hasHazardNearCandidate(dimension, fx, fy, fz, minY, maxY, false)) {
      if (!hasHazardNearCandidate(dimension, fx, fy, fz, minY, maxY, true)) {
        return { x: fx + 0.5, y: fy, z: fz + 0.5 };
      }
      if (!cardinalFallback) {
        cardinalFallback = { x: fx + 0.5, y: fy, z: fz + 0.5 };
      }
    }
  }

  return cardinalFallback;
}

function notifyPlayer(player, message, sound = 'note.bass', cooldownMs = 1500) {
  const now = Date.now();
  const last = noticeCooldowns.get(player.id) ?? 0;
  if (now - last < cooldownMs) return;
  noticeCooldowns.set(player.id, now);
  try {
    if (message) player.sendMessage(message);
    if (sound) player.playSound(sound);
  } catch {}
}

function getPlayerAreaPrefix(playerId) {
  return `${LODE_TA_PREFIX}${playerId.replace(/[^a-zA-Z0-9]/g, '')}_`;
}

function removeAreaById(id) {
  try {
    if (world.tickingAreaManager.hasTickingArea(id)) {
      world.tickingAreaManager.removeTickingArea(id);
    }
  } catch {}
}

function pruneOrphanTickingAreas() {
  const activeAreaNames = new Set();
  for (const req of activeTeleports.values()) {
    if (req.tickingAreaName) activeAreaNames.add(req.tickingAreaName);
  }
  try {
    for (const ta of world.tickingAreaManager.getAllTickingAreas()) {
      if (ta.identifier.startsWith(LODE_TA_PREFIX) && !activeAreaNames.has(ta.identifier)) {
        removeAreaById(ta.identifier);
      }
    }
  } catch {}
}

function clampY(dimension, y) {
  try {
    const range = dimension.heightRange;
    return Math.min(Math.max(Math.floor(y), range.min + 2), range.max - 2);
  } catch {
    return Math.min(Math.max(Math.floor(y), -60), 316);
  }
}

function isTargetChunkLoaded(dimension, x, y, z) {
  try {
    return dimension.isChunkLoaded({ x, y, z });
  } catch {
    return false;
  }
}

function areSearchChunksLoaded(req) {
  const y = req.targetY;
  if (!isTargetChunkLoaded(req.dimension, req.targetX, y, req.targetZ)) {
    return false;
  }
  if (req.singleChunkOnly) return true;
  const x0 = req.targetX - PRELOAD_MARGIN;
  const x1 = req.targetX + PRELOAD_MARGIN;
  const z0 = req.targetZ - PRELOAD_MARGIN;
  const z1 = req.targetZ + PRELOAD_MARGIN;
  return (
    isTargetChunkLoaded(req.dimension, x0, y, z0) &&
    isTargetChunkLoaded(req.dimension, x1, y, z0) &&
    isTargetChunkLoaded(req.dimension, x0, y, z1) &&
    isTargetChunkLoaded(req.dimension, x1, y, z1)
  );
}

function isAreaLoaded(req) {
  if (areSearchChunksLoaded(req)) {
    return true;
  }
  if (req.tickingAreaName) {
    try {
      const ta = world.tickingAreaManager.getTickingArea(req.tickingAreaName);
      if (ta?.isFullyLoaded && areSearchChunksLoaded(req)) {
        return true;
      }
    } catch {}
  }
  return false;
}

function ensureTargetTickingArea(req) {
  if (areSearchChunksLoaded(req)) {
    return true;
  }

  pruneOrphanTickingAreas();
  const y = clampY(req.dimension, req.targetY);
  const fullOpts = {
    dimension: req.dimension,
    from: {
      x: Math.floor((req.targetX - PRELOAD_MARGIN) / 16) * 16,
      y,
      z: Math.floor((req.targetZ - PRELOAD_MARGIN) / 16) * 16,
    },
    to: {
      x: Math.floor((req.targetX + PRELOAD_MARGIN) / 16) * 16 + 15,
      y,
      z: Math.floor((req.targetZ + PRELOAD_MARGIN) / 16) * 16 + 15,
    },
  };
  const cx = Math.floor(req.targetX / 16) * 16;
  const cz = Math.floor(req.targetZ / 16) * 16;
  const singleOpts = {
    dimension: req.dimension,
    from: { x: cx, y, z: cz },
    to: { x: cx + 15, y, z: cz + 15 },
  };

  try {
    let opts = fullOpts;
    if (!world.tickingAreaManager.hasCapacity(fullOpts)) {
      if (!world.tickingAreaManager.hasCapacity(singleOpts)) {
        req.tickingAreaFailed = true;
        return false;
      }
      opts = singleOpts;
      req.singleChunkOnly = true;
    }
    areaSeq = (areaSeq + 1) % 1000000;
    const areaId = `${getPlayerAreaPrefix(req.playerId)}${areaSeq}`;
    req.hasTickingArea = true;
    req.tickingAreaName = areaId;
    req.tickingAreaLoading = true;
    Promise.resolve(world.tickingAreaManager.createTickingArea(areaId, opts)).then(
      () => {
        req.tickingAreaLoading = false;
      },
      () => {
        req.tickingAreaLoading = false;
        req.tickingAreaFailed = true;
      },
    );
    return true;
  } catch {
    req.tickingAreaFailed = true;
    return false;
  }
}

function parseCoordMatch(itemStack) {
  const lore = itemStack.getLore();
  if (!lore || lore.length === 0) return null;
  for (let i = 0; i < lore.length; i++) {
    const match = lore[i].match(COORD_REGEX);
    if (match) return match;
  }
  return null;
}

function isDimensionLockedForTeleport(dimensionId) {
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.DIMENSION_LOCK)) return false;
  if (dimensionId === 'minecraft:nether' && DimensionLock.isNetherLocked()) return true;
  if (dimensionId === 'minecraft:the_end' && DimensionLock.isEndLocked()) return true;
  return false;
}

function tryTeleport(player, itemStack) {
  if (!itemStack || itemStack.typeId !== 'minecraft:lodestone_compass') return false;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.TPA)) return false;

  const currentTick = system.currentTick;
  if (pendingUseTick.get(player.id) === currentTick) {
    return true;
  }
  pendingUseTick.set(player.id, currentTick);

  const match = parseCoordMatch(itemStack);
  if (!match) {
    system.run(() => {
      if (player.isValid) {
        notifyPlayer(player, '§eRebind this compass to a lodestone to enable teleportation');
      }
    });
    return true;
  }

  const targetX = parseInt(match[1], 10);
  const targetY = parseInt(match[2], 10);
  const targetZ = parseInt(match[3], 10);
  const targetDimId = match[4] || player.dimension.id;

  system.run(() => {
    if (!player.isValid) return;
    const playerId = player.id;
    const now = Date.now();

    for (const [id, expireTime] of recentTeleports.entries()) {
      if (now > expireTime) {
        recentTeleports.delete(id);
      }
    }

    if (
      activeTeleports.has(playerId) ||
      tpQueue.find((q) => q.playerId === playerId)
    ) {
      notifyPlayer(player, '§eTeleport already in progress', null, 1500);
      return;
    }

    if (recentTeleports.has(playerId)) {
      const waitSec = Math.max(1, Math.ceil((recentTeleports.get(playerId) - now) / 1000));
      notifyPlayer(player, `§eWait ${waitSec}s before teleporting again`, 'note.bass', 1000);
      return;
    }

    if (isDimensionLockedForTeleport(targetDimId)) {
      notifyPlayer(player, '§cTarget dimension is locked');
      return;
    }

    let targetDim;
    try {
      targetDim = world.getDimension(targetDimId);
    } catch {
      notifyPlayer(player, '§cInvalid destination dimension on compass');
      return;
    }

    const req = {
      playerId,
      player,
      targetX,
      targetY,
      targetZ,
      dimension: targetDim,
      startLoc: { x: player.location.x, y: player.location.y, z: player.location.z },
      ticks: 0,
      canceled: false,
      hasTickingArea: false,
      tickingAreaName: '',
      tickingAreaLoading: false,
      tickingAreaFailed: false,
      notifiedWaitingChunk: false,
      singleChunkOnly: false,
    };

    tpQueue.push(req);

    const position = tpQueue.length;
    if (activeTeleports.size === 10) {
      const waitTime = getEstimatedWaitTime(position);
      player.sendMessage(`§eTeleporting in ${waitTime + 5}s (position in queue: ${position})`);
    } else {
      player.sendMessage('§eTeleporting in 5 seconds');
    }
  });

  return true;
}

function updateBoundCompassLore(player, loc, dimId, notifyBind) {
  if (!player?.isValid) return false;
  const inv = player.getComponent('minecraft:inventory')?.container;
  const eq = player.getComponent('minecraft:equippable');
  if (!inv || !eq) return false;

  const coordLine = `§7${loc.x}, ${loc.y}, ${loc.z} [${dimId}]`;
  let updated = false;

  const applyCoordLore = (item) => {
    const existing = item.getLore() || [];
    const filtered = existing.filter((line) => !COORD_REGEX.test(line));
    item.setLore([coordLine, ...filtered]);
  };

  const mainItem = eq.getEquipment(EquipmentSlot.Mainhand);
  if (mainItem && mainItem.typeId === 'minecraft:lodestone_compass') {
    applyCoordLore(mainItem);
    eq.setEquipment(EquipmentSlot.Mainhand, mainItem);
    updated = true;
  }

  const offItem = eq.getEquipment(EquipmentSlot.Offhand);
  if (offItem && offItem.typeId === 'minecraft:lodestone_compass') {
    const hasCoords = parseCoordMatch(offItem) !== null;
    if (!updated || !hasCoords) {
      applyCoordLore(offItem);
      eq.setEquipment(EquipmentSlot.Offhand, offItem);
      updated = true;
    }
  }

  for (let i = 0; i < inv.size; i++) {
    const item = inv.getItem(i);
    if (item && item.typeId === 'minecraft:lodestone_compass' && !parseCoordMatch(item)) {
      applyCoordLore(item);
      inv.setItem(i, item);
      updated = true;
    }
  }

  if (updated && notifyBind) {
    player.sendMessage(`§aCompass bound to lodestone at ${loc.x}, ${loc.y}, ${loc.z}`);
  }
  return updated;
}

world.beforeEvents.playerInteractWithBlock.subscribe((ev) => {
  const { player, block, itemStack } = ev;
  if (!itemStack) return;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.TPA)) return;

  if (block.typeId === 'minecraft:lodestone') {
    if (
      itemStack.typeId === 'minecraft:compass' ||
      itemStack.typeId === 'minecraft:lodestone_compass'
    ) {
      const hasPermission = DS.claims.hasPermission(block.location, player, 'useItemsOnBlocks');
      if (!hasPermission) {
        ev.cancel = true;
        system.run(() => {
          if (player.isValid) {
            notifyPlayer(player, "§cYou don't have permission to bind compasses here");
          }
        });
        return;
      }

      const loc = { x: block.location.x, y: block.location.y, z: block.location.z };
      const dimId = player.dimension.id;

      system.run(() => {
        if (!updateBoundCompassLore(player, loc, dimId, true)) {
          system.runTimeout(() => {
            updateBoundCompassLore(player, loc, dimId, true);
          }, 2);
        }
      });
    }
  } else {
    if (tryTeleport(player, itemStack)) {
      ev.cancel = true;
    }
  }
});

function getEstimatedWaitTime(position) {
  if (activeTeleports.size < 10) return 0;

  const remainingTicksList = [];
  for (const req of activeTeleports.values()) {
    remainingTicksList.push(Math.max(10, 100 - req.ticks));
  }
  remainingTicksList.sort((a, b) => a - b);

  const batchIndex = Math.floor((position - 1) / 10);
  const slotIndex = (position - 1) % 10;

  const waitTicks = remainingTicksList[slotIndex] + batchIndex * 100;
  return Math.ceil(waitTicks / 20);
}

world.beforeEvents.itemUse.subscribe((ev) => {
  const { source: player, itemStack } = ev;
  if (tryTeleport(player, itemStack)) {
    ev.cancel = true;
  }
});

function dismountIfRiding(player) {
  try {
    const riding = player.getComponent('minecraft:riding');
    if (riding?.entityRidingOn) {
      player.runCommand('ride @s stop_riding');
      return true;
    }
  } catch {}
  return false;
}

system.runInterval(() => {
  try {
    while (activeTeleports.size < 10 && tpQueue.length > 0) {
      const req = tpQueue.shift();
      if (!req.player?.isValid) continue;
      ensureTargetTickingArea(req);
      activeTeleports.set(req.playerId, req);
    }

    for (const [playerId, req] of activeTeleports.entries()) {
      if (!req.player?.isValid) {
        cleanUpReq(req, false);
        continue;
      }

      let currentLoc;
      try {
        currentLoc = req.player.location;
      } catch {
        cleanUpReq(req, false);
        continue;
      }

      const dist = Math.sqrt(
        Math.pow(currentLoc.x - req.startLoc.x, 2) +
        Math.pow(currentLoc.y - req.startLoc.y, 2) +
        Math.pow(currentLoc.z - req.startLoc.z, 2)
      );

      if (dist > 0.75 && !req.canceled) {
        req.canceled = true;
        try {
          req.player.sendMessage('§cTeleport canceled because you moved');
          req.player.playSound('note.bass');
        } catch {}
        cleanUpReq(req, true);
        continue;
      }

      if (req.ticks >= 100) {
        const chunkReady = isAreaLoaded(req);
        if (!chunkReady && !req.tickingAreaFailed && req.ticks < 200) {
          if (!req.notifiedWaitingChunk) {
            req.notifiedWaitingChunk = true;
            try {
              req.player.sendMessage('§eWaiting for destination chunk to load');
            } catch {}
          }
          req.ticks += 10;
          continue;
        }

        if (!req.canceled) {
          let finalBlock;
          try {
            finalBlock = req.dimension.getBlock({ x: req.targetX, y: req.targetY, z: req.targetZ });
          } catch {}

          if (!finalBlock) {
            try {
              req.player.sendMessage(
                req.tickingAreaFailed
                  ? '§cCould not load destination chunk (ticking area limit reached)'
                  : '§cDestination chunk failed to load in time',
              );
              req.player.playSound('note.bass');
            } catch {}
          } else if (finalBlock.typeId !== 'minecraft:lodestone') {
            try {
              req.player.sendMessage('§cThe bound lodestone no longer exists');
              req.player.playSound('note.bass');
            } catch {}
          } else {
            const targetLoc = findSafeLodestoneSpot(
              req.dimension,
              req.targetX,
              req.targetY,
              req.targetZ,
            );
            if (!targetLoc) {
              try {
                req.player.sendMessage('§cNo safe landing spot found near the bound lodestone');
                req.player.playSound('note.bass');
              } catch {}
            } else {
              const targetDim = req.dimension;
              const player = req.player;
              const wasRiding = dismountIfRiding(player);
              const execTeleport = () => {
                try {
                  player.teleport(targetLoc, { dimension: targetDim, keepVelocity: false });
                  player.playSound('mob.endermen.portal');
                } catch (err) {
                  try {
                    player.sendMessage('§cFailed to teleport to lodestone');
                    player.playSound('note.bass');
                  } catch {}
                }
              };
              if (wasRiding) {
                system.run(execTeleport);
              } else {
                execTeleport();
              }
            }
          }
        }
        cleanUpReq(req, true);
        continue;
      }

      if (!req.canceled) {
        if (req.ticks % 20 === 0) {
          try {
            req.player.playSound('random.click');
          } catch {}
        }
        try {
          req.player.dimension.spawnParticle('minecraft:shriek_particle', {
            x: req.startLoc.x,
            y: req.startLoc.y + 0.1,
            z: req.startLoc.z,
          });
        } catch {}
      }

      req.ticks += 10;
    }
  } catch (err) {
    console.warn('LODESTONE INTERVAL CRASH: ' + err);
  }
}, 10);

function cleanUpReq(req, setCooldown = true) {
  if (req.hasTickingArea && req.tickingAreaName) {
    removeAreaById(req.tickingAreaName);
  }
  activeTeleports.delete(req.playerId);
  if (setCooldown) {
    recentTeleports.set(req.playerId, Date.now() + 5000);
  }
}

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  const idx = tpQueue.findIndex((q) => q.playerId === playerId);
  if (idx !== -1) tpQueue.splice(idx, 1);

  const req = activeTeleports.get(playerId);
  if (req) cleanUpReq(req, false);

  recentTeleports.delete(playerId);
  noticeCooldowns.delete(playerId);
  pendingUseTick.delete(playerId);
  pruneOrphanTickingAreas();
});