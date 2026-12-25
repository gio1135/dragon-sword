import { world, system, EquipmentSlot, InputPermissionCategory } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import { DimensionLock } from '../dimension_lock/main.js';
import { canStandAt, hasHazardNearCandidate } from '../../core/safe_spot.js';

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
const STEP_TICKS = 2;
const BLACKOUT_TICKS = 90;
const FADE_HOLD_SECONDS = 1.5;
const FADE_REFRESH_TICKS = 15;
const FADE_OUT_SECONDS = 0.5;
const UNLOCK_TICKS = FADE_OUT_SECONDS * 20;
const SETTLE_TICKS = 10;
const SETTLE_LIMIT_TICKS = 60;
const LOAD_LIMIT_TICKS = 300;
const RESEND_TICKS = 100;
const ARRIVE_TICKS = 10;
const STRAY_DISTANCE = 16;
const COOLDOWN_MS = 5000;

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

    if (!canStandAt(dimension, fx, fy, fz)) continue;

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
      startedAt: system.currentTick,
      clicks: 0,
      hold: null,
      back: null,
      landing: null,
    });
    fadeScreen(player, BLACKOUT_TICKS / 20, FADE_HOLD_SECONDS);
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
  player.inputPermissions.setPermissionCategory(InputPermissionCategory.Camera, !frozen);
}

function fadeScreen(player, fadeInTime, holdTime) {
  try {
    player.camera.fade({
      fadeColor: { red: 0, green: 0, blue: 0 },
      fadeTime: { fadeInTime, holdTime, fadeOutTime: FADE_OUT_SECONDS },
    });
  } catch {}
}

function keepBlack(trip) {
  if (system.currentTick - trip.fadedAt < FADE_REFRESH_TICKS) return;
  trip.fadedAt = system.currentTick;
  fadeScreen(trip.player, 0, FADE_HOLD_SECONDS);
}

function endTrip(trip, setCooldown = true) {
  trips.delete(trip.playerId);
  if (setCooldown) recentTeleports.set(trip.playerId, Date.now() + COOLDOWN_MS);
}

function unlockPlayer(player) {
  setFrozen(player, false);
  player.setDynamicProperty(RETURN_PROPERTY, undefined);
}

function settlePlayer(player) {
  unlockPlayer(player);
  fadeScreen(player, 0, 0);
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
  else fadeScreen(player, 0, 0);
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
  const rotation = player.getRotation();
  setReturnPoint(trip, { ...spot, dimension: dimension.id, rx: rotation.x, ry: rotation.y });
  trip.landing = spot;
  trip.landedAt = system.currentTick;
}

function settleTrip(trip) {
  const { player, dimension, landing } = trip;
  const waited = system.currentTick - trip.landedAt;
  if (waited < SETTLE_TICKS) return;
  const at = player.location;
  const arrived =
    player.dimension.id === dimension.id &&
    Math.hypot(at.x - landing.x, at.y - landing.y, at.z - landing.z) <= 1.5;
  if (!arrived && waited < SETTLE_LIMIT_TICKS) return;
  trip.clearedAt = system.currentTick;
  fadeScreen(player, 0, 0);
}

function waitAtLodestone(trip) {
  const { player, dimension, hold } = trip;
  const at = player.location;
  const elsewhere = player.dimension.id !== dimension.id;
  const strayed = elsewhere || Math.hypot(at.x - hold.x, at.z - hold.z) > STRAY_DISTANCE;
  if (!strayed || system.currentTick - trip.sentAt < RESEND_TICKS) return;
  trip.sentAt = system.currentTick;
  player.addEffect('slow_falling', LOAD_LIMIT_TICKS, { showParticles: false });
  player.teleport(hold, { dimension, keepVelocity: false, forceProvidedPositionOnDimensionChange: elsewhere });
}

function setReturnPoint(trip, point) {
  trip.back = point;
  trip.player.setDynamicProperty(RETURN_PROPERTY, JSON.stringify(point));
}

function departToLoad(trip) {
  const { dimension, target } = trip;
  trip.hold = { x: target.x + 0.5, y: target.y + 1, z: target.z + 0.5 };
  trip.sentAt = -RESEND_TICKS;
  waitAtLodestone(trip);
}

function blackOut(trip) {
  const { player } = trip;
  dismountIfRiding(player);
  const rotation = player.getRotation();
  const { x, y, z } = player.location;
  setReturnPoint(trip, { x, y, z, dimension: player.dimension.id, rx: rotation.x, ry: rotation.y });
  setFrozen(player, true);
  trip.blackAt = system.currentTick;
  trip.fadedAt = system.currentTick;
  if (isDestinationLoaded(trip)) land(trip);
  else departToLoad(trip);
}

function countDown(trip) {
  const { player, start } = trip;
  const at = player.location;
  if (Math.hypot(at.x - start.x, at.y - start.y, at.z - start.z) > 0.75) {
    failTrip(trip, '§cTeleport canceled because you moved');
    return;
  }
  const elapsed = system.currentTick - trip.startedAt;
  if (elapsed < BLACKOUT_TICKS) {
    if (elapsed >= trip.clicks * 20) {
      trip.clicks++;
      player.playSound('random.click');
    }
    return;
  }
  if (isDimensionLockedForTeleport(trip.dimension.id)) {
    failTrip(trip, '§cTarget dimension is locked');
    return;
  }
  blackOut(trip);
}

function updateTrip(trip) {
  if (!trip.player?.isValid) {
    endTrip(trip, false);
    return;
  }
  if (!trip.back) {
    countDown(trip);
    return;
  }
  if (trip.clearedAt !== undefined) {
    if (system.currentTick - trip.clearedAt < UNLOCK_TICKS) return;
    unlockPlayer(trip.player);
    endTrip(trip);
    return;
  }
  keepBlack(trip);
  if (trip.landing) settleTrip(trip);
  else if (system.currentTick - trip.sentAt < ARRIVE_TICKS) return;
  else if (isDestinationLoaded(trip)) land(trip);
  else if (system.currentTick - trip.blackAt >= LOAD_LIMIT_TICKS) failTrip(trip, '§cThe destination did not load in time');
  else waitAtLodestone(trip);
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