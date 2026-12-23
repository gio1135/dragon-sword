import { world, system, EquipmentSlot, InputPermissionCategory } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import { DimensionLock } from '../dimension_lock/main.js';

const trips = new Map();
const recentTeleports = new Map();
const noticeCooldowns = new Map();
const pendingUseTick = new Map();

const LODESTONE = 'minecraft:lodestone';
const COMPASS = 'minecraft:lodestone_compass';
const RETURN_PROPERTY = '32k:lodestone_return';
const OLD_AREA_PREFIX = 'lode_';
const COORD_REGEX = /(?:§.)*(-?\d+),\s*(-?\d+),\s*(-?\d+)(?:\s*\[(.*?)\])?/;
const SAFE_SEARCH_RADIUS = 3;
const LOAD_MARGIN = 4;
const STEP_TICKS = 5;
const COUNTDOWN_TICKS = 100;
const LOAD_LIMIT_TICKS = 300;
const RESEND_TICKS = 100;
const HOLD_ABOVE = 8;
const COOLDOWN_MS = 5000;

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
      if (dx === 0 && dz === 0) continue;
      for (const dy of [0, 1, -1, 2, -2, 3, -3]) {
        const vertPenalty = dy === 0 ? 0 : dy === 1 ? 0.5 : Math.abs(dy) * 2;
        list.push({ dx, dy, dz, score: horizSq + vertPenalty });
      }
    }
  }
  list.sort((a, b) => a.score - b.score || Math.abs(a.dy) - Math.abs(b.dy));
  return list;
})();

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
    if (!feet || !head || !isPassable(feet) || !isPassable(head)) continue;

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

function removeOldTickingAreas() {
  try {
    for (const area of world.tickingAreaManager.getAllTickingAreas()) {
      if (area.identifier.startsWith(OLD_AREA_PREFIX)) world.tickingAreaManager.removeTickingArea(area.identifier);
    }
  } catch {}
}

function isDestinationLoaded(trip) {
  const { dimension, target } = trip;
  try {
    for (const dx of [-LOAD_MARGIN, LOAD_MARGIN]) {
      for (const dz of [-LOAD_MARGIN, LOAD_MARGIN]) {
        if (!dimension.isChunkLoaded({ x: target.x + dx, y: target.y, z: target.z + dz })) return false;
      }
    }
    return Boolean(dimension.getBlock(target));
  } catch {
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
      trips.has(playerId)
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

    trips.set(playerId, {
      playerId,
      player,
      dimension: targetDim,
      target: { x: targetX, y: targetY, z: targetZ },
      start: { ...player.location },
      ticks: 0,
      hold: null,
      back: null,
    });
    player.sendMessage('§eTeleporting in 5 seconds');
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

function setFrozen(player, frozen) {
  player.inputPermissions.setPermissionCategory(InputPermissionCategory.Movement, !frozen);
}

function fadeScreen(player, holdTime) {
  try {
    player.camera.fade({ fadeTime: { fadeInTime: holdTime ? 0.25 : 0, holdTime, fadeOutTime: 0.5 } });
  } catch {}
}

function endTrip(trip, setCooldown = true) {
  trips.delete(trip.playerId);
  if (setCooldown) recentTeleports.set(trip.playerId, Date.now() + COOLDOWN_MS);
}

function settlePlayer(player) {
  player.setDynamicProperty(RETURN_PROPERTY, undefined);
  setFrozen(player, false);
  fadeScreen(player, 0);
}

function sendBack(player, back) {
  player.addEffect('slow_falling', 60, { showParticles: false });
  player.teleport(
    { x: back.x, y: back.y, z: back.z },
    {
      dimension: world.getDimension(back.dimension),
      rotation: { x: back.rx, y: back.ry },
      keepVelocity: false,
      forceProvidedPositionOnDimensionChange: true,
    },
  );
  settlePlayer(player);
}

function recoverPlayer(player) {
  if (trips.has(player.id)) return;
  try {
    const back = player.getDynamicProperty(RETURN_PROPERTY);
    if (typeof back === 'string') sendBack(player, JSON.parse(back));
  } catch (err) {
    console.warn('LODESTONE RECOVERY: ' + err);
  }
}

function failTrip(trip, message) {
  const { player } = trip;
  if (trip.back) sendBack(player, trip.back);
  notifyPlayer(player, message, 'note.bass', 0);
  endTrip(trip);
}

function unbindCompasses(player, trip) {
  const { x, y, z } = trip.target;
  const container = player.getComponent('minecraft:inventory')?.container;
  const equippable = player.getComponent('minecraft:equippable');
  const unbind = (item, put) => {
    if (item?.typeId !== COMPASS) return;
    const match = parseCoordMatch(item);
    if (!match || Number(match[1]) !== x || Number(match[2]) !== y || Number(match[3]) !== z) return;
    if (match[4] && match[4] !== trip.dimension.id) return;
    item.setLore(item.getLore().filter((line) => !COORD_REGEX.test(line)));
    put(item);
  };
  for (let slot = 0; slot < (container?.size ?? 0); slot++) {
    unbind(container.getItem(slot), (item) => container.setItem(slot, item));
  }
  unbind(equippable?.getEquipment(EquipmentSlot.Offhand), (item) => equippable.setEquipment(EquipmentSlot.Offhand, item));
}

function land(trip) {
  const { player, dimension, target } = trip;
  if (dimension.getBlock(target).typeId !== LODESTONE) {
    unbindCompasses(player, trip);
    failTrip(trip, '§cThe bound lodestone no longer exists');
    return;
  }
  const spot = findSafeLodestoneSpot(dimension, target.x, target.y, target.z);
  if (!spot) {
    failTrip(trip, '§cNo safe landing spot found near the bound lodestone');
    return;
  }
  player.addEffect('slow_falling', 20, { showParticles: false });
  player.teleport(spot, {
    dimension,
    facingLocation: { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 },
    keepVelocity: false,
    forceProvidedPositionOnDimensionChange: true,
  });
  if (trip.back) settlePlayer(player);
  player.playSound('mob.endermen.portal');
  endTrip(trip);
}

function holdAbove(trip) {
  const { player, dimension, hold } = trip;
  player.addEffect('slow_falling', 60, { showParticles: false });
  const at = player.location;
  const elsewhere = player.dimension.id !== dimension.id;
  const strayed = elsewhere || Math.hypot(at.x - hold.x, at.y - hold.y, at.z - hold.z) > 1;
  if (!strayed || (elsewhere && system.currentTick - trip.sentAt < RESEND_TICKS)) return;
  trip.sentAt = system.currentTick;
  player.teleport(hold, { dimension, keepVelocity: false, forceProvidedPositionOnDimensionChange: true });
}

function departToLoad(trip) {
  const { player, dimension, target } = trip;
  const rotation = player.getRotation();
  const { x, y, z } = player.location;
  trip.back = { x, y, z, dimension: player.dimension.id, rx: rotation.x, ry: rotation.y };
  player.setDynamicProperty(RETURN_PROPERTY, JSON.stringify(trip.back));
  setFrozen(player, true);
  fadeScreen(player, 9);
  trip.hold = { x: target.x + 0.5, y: dimension.heightRange.max + HOLD_ABOVE, z: target.z + 0.5 };
  trip.sentAt = -RESEND_TICKS;
  trip.ticks = 0;
  holdAbove(trip);
}

function countDown(trip) {
  const { player, start } = trip;
  const at = player.location;
  if (Math.hypot(at.x - start.x, at.y - start.y, at.z - start.z) > 0.75) {
    failTrip(trip, '§cTeleport canceled because you moved');
    return;
  }
  if (trip.ticks < COUNTDOWN_TICKS) {
    if (trip.ticks % 20 === 0) player.playSound('random.click');
    if (trip.ticks % 10 === 0) {
      player.dimension.spawnParticle('minecraft:shriek_particle', { x: start.x, y: start.y + 0.1, z: start.z });
    }
    return;
  }
  if (isDimensionLockedForTeleport(trip.dimension.id)) {
    failTrip(trip, '§cTarget dimension is locked');
    return;
  }
  if (dismountIfRiding(player)) {
    trip.start = { ...player.location };
    return;
  }
  if (isDestinationLoaded(trip)) land(trip);
  else departToLoad(trip);
}

function updateTrip(trip) {
  if (!trip.player?.isValid) {
    endTrip(trip, false);
    return;
  }
  trip.ticks += STEP_TICKS;
  if (!trip.hold) {
    countDown(trip);
    return;
  }
  if (isDestinationLoaded(trip)) land(trip);
  else if (trip.ticks >= LOAD_LIMIT_TICKS) failTrip(trip, '§cThe destination did not load in time');
  else holdAbove(trip);
}

system.runInterval(() => {
  for (const trip of [...trips.values()]) {
    try {
      updateTrip(trip);
    } catch (err) {
      console.warn('LODESTONE TELEPORT: ' + err);
      try {
        failTrip(trip, '§cFailed to teleport to lodestone');
      } catch {
        endTrip(trip, false);
      }
    }
  }
}, STEP_TICKS);

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (initialSpawn) recoverPlayer(player);
});

system.runTimeout(() => {
  removeOldTickingAreas();
  for (const player of world.getAllPlayers()) recoverPlayer(player);
}, 10);

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  trips.delete(playerId);
  recentTeleports.delete(playerId);
  noticeCooldowns.delete(playerId);
  pendingUseTick.delete(playerId);
});