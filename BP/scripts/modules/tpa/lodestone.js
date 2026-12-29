import { world, system, EquipmentSlot, InputPermissionCategory } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import { DimensionLock } from '../dimension_lock/main.js';
import { inGauntlet, isGauntlet } from '../../core/gauntlet.js';
import { canStandAt, canSwimAt, hasHazardNearCandidate } from '../../core/safe_spot.js';
import { ejectOthers, markMoving, mountOf, MOUNT_SIZES, remount, setParked, tryRemount } from '../../core/mounts.js';
import { isBot, realPlayers } from '../../core/bot.js';

const trips = new Map();
const recentTeleports = new Map();
const noticeCooldowns = new Map();
const pendingUseTick = new Map();

const LODESTONE = 'minecraft:lodestone';
const COMPASS = 'minecraft:lodestone_compass';
const RETURN_PROPERTY = '32k:lodestone_return';
const AREA_PREFIX = 'lode_';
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
const SLOW_FALL_TICKS = 20;
const SLOW_FALL_REFRESH_TICKS = 10;
const MOUNT_HOLD_RADIUS = 8;
const MOUNT_HOLD_LIMIT_TICKS = 100;
const RETURN_REMOUNT_TRIES = 100;
const PLAYER_SIZE = { columns: 1, tall: 2 };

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

function findSpot(dimension, { x: targetX, y: targetY, z: targetZ }, { columns, tall }, fits) {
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
    if (fy - 1 < minY || fy + tall - 1 > maxY) continue;

    const footprint = [];
    for (let ox = 0; ox < columns; ox++) {
      for (let oz = 0; oz < columns; oz++) footprint.push({ x: fx + ox, z: fz + oz });
    }
    if (footprint.some(({ x, z }) => x === targetX && z === targetZ)) continue;
    if (!footprint.every(({ x, z }) => fits(dimension, x, fy, z, tall))) continue;

    const hazardous = (diagonals) => footprint.some(({ x, z }) => hasHazardNearCandidate(dimension, x, fy, z, minY, maxY, diagonals));
    if (hazardous(false)) continue;
    const spot = { x: fx + columns / 2, y: fy, z: fz + columns / 2 };
    if (!hazardous(true)) return spot;
    cardinalFallback ??= spot;
  }

  return cardinalFallback;
}

function findSafeLodestoneSpot(dimension, target, mount) {
  const size = mount ? MOUNT_SIZES[mount.typeId] : PLAYER_SIZE;
  const wet = size.water ? findSpot(dimension, target, size, canSwimAt) : null;
  if (wet || size.water === 'only') return wet;
  return findSpot(dimension, target, size, canStandAt);
}

function noSpotMessage(mount) {
  if (!mount) return '§cTeleport canceled because there is no safe spot beside the lodestone';
  if (MOUNT_SIZES[mount.typeId].water === 'only') return '§cTeleport canceled because there is no safe water beside the lodestone for your mount';
  return '§cTeleport canceled because there is no safe spot beside the lodestone big enough for your mount';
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
      if (area.identifier.startsWith(AREA_PREFIX)) world.tickingAreaManager.removeTickingArea(area.identifier);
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
  const name = itemStack.nameTag;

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

    if (inGauntlet(player) || isGauntlet(targetDimId)) {
      notifyPlayer(player, '§cLodestones do not work here');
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
    const mount = mountOf(player);
    if (mount) setParked(mount, true);
    fadeScreen(player, BLACKOUT_TICKS / 20, FADE_HOLD_SECONDS);
    player.sendMessage(name ? `§eTeleporting to §r§f${name}§r§e in 5 seconds` : '§eTeleporting in 5 seconds');
  });

  return true;
}

function updateBoundCompassLore(player, loc, dimId) {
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
        if (!updateBoundCompassLore(player, loc, dimId)) {
          system.runTimeout(() => {
            updateBoundCompassLore(player, loc, dimId);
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

function releaseMount(trip) {
  if (!trip.areaId) return;
  try {
    world.tickingAreaManager.removeTickingArea(trip.areaId);
  } catch {}
}

function endTrip(trip, setCooldown = true) {
  trips.delete(trip.playerId);
  releaseMount(trip);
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
  player.addEffect('slow_falling', SLOW_FALL_TICKS, { showParticles: false });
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
  notifyPlayer(player, message, 'note.bass', 0);
  const mount = mountOf(player);
  if (mount) {
    setParked(mount, false);
    if (trip.back) settlePlayer(player);
    else fadeScreen(player, 0, 0);
  } else if (trip.back) {
    sendBack(player, trip.back);
    if (trip.mountId) remount(player, trip.mountId, RETURN_REMOUNT_TRIES);
  } else fadeScreen(player, 0, 0);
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
  const mount = trip.mountId ? world.getEntity(trip.mountId) : undefined;
  if (trip.mountId && !mount?.isValid) {
    failTrip(trip, '§cTeleport canceled because your mount could not come with you');
    return;
  }
  const spot = findSafeLodestoneSpot(dimension, target, mount);
  if (!spot) {
    failTrip(trip, noSpotMessage(mount));
    return;
  }
  const options = {
    dimension,
    facingLocation: { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 },
    keepVelocity: false,
    forceProvidedPositionOnDimensionChange: true,
  };
  dismountIfRiding(player);
  if (mount) {
    ejectOthers(mount, player);
    if (!mount.tryTeleport(spot, { ...options, checkForBlocks: true })) {
      failTrip(trip, noSpotMessage(mount));
      return;
    }
  }
  player.addEffect('slow_falling', SLOW_FALL_TICKS, { showParticles: false });
  player.teleport(spot, options);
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
  trip.arrived ||=
    player.dimension.id === dimension.id &&
    Math.hypot(at.x - landing.x, at.y - landing.y, at.z - landing.z) <= 1.5;
  const settled = trip.arrived && (!trip.mountId || tryRemount(player, trip.mountId));
  if (!settled && waited < SETTLE_LIMIT_TICKS) return;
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
  player.teleport(hold, { dimension, keepVelocity: false, forceProvidedPositionOnDimensionChange: elsewhere });
}

function softenFall(trip) {
  if (system.currentTick - (trip.softenedAt ?? -SLOW_FALL_REFRESH_TICKS) < SLOW_FALL_REFRESH_TICKS) return;
  trip.softenedAt = system.currentTick;
  trip.player.addEffect('slow_falling', SLOW_FALL_TICKS, { showParticles: false });
}

function setReturnPoint(trip, point) {
  trip.back = point;
  trip.player.setDynamicProperty(RETURN_PROPERTY, JSON.stringify(point));
}

function departToLoad(trip) {
  const { dimension, target } = trip;
  dismountIfRiding(trip.player);
  softenFall(trip);
  trip.hold = { x: target.x + 0.5, y: target.y + 1, z: target.z + 0.5 };
  trip.sentAt = -RESEND_TICKS;
  waitAtLodestone(trip);
}

function holdMount(trip, mount) {
  const { x, y, z } = mount.location;
  trip.areaId = AREA_PREFIX + trip.playerId + '_' + system.currentTick;
  world.tickingAreaManager.createTickingArea(trip.areaId, {
    dimension: mount.dimension,
    from: { x: x - MOUNT_HOLD_RADIUS, y, z: z - MOUNT_HOLD_RADIUS },
    to: { x: x + MOUNT_HOLD_RADIUS, y, z: z + MOUNT_HOLD_RADIUS },
  }).then(() => {
    if (trips.get(trip.playerId) === trip) trip.mountHeld = true;
    else releaseMount(trip);
  }, () => {
    trip.mountLost = true;
  });
}

function waitForMount(trip) {
  if (trip.mountHeld) departToLoad(trip);
  else if (trip.mountLost || system.currentTick - trip.blackAt >= MOUNT_HOLD_LIMIT_TICKS) {
    failTrip(trip, '§cTeleport canceled because your mount could not come with you');
  }
}

function blackOut(trip) {
  const { player } = trip;
  const mount = mountOf(player);
  trip.mountId = mount?.id;
  if (!mount) dismountIfRiding(player);
  const rotation = player.getRotation();
  const { x, y, z } = (mount ?? player).location;
  setReturnPoint(trip, { x, y, z, dimension: player.dimension.id, rx: rotation.x, ry: rotation.y });
  setFrozen(player, true);
  trip.blackAt = system.currentTick;
  trip.fadedAt = system.currentTick;
  if (isDestinationLoaded(trip)) land(trip);
  else if (mount) holdMount(trip, mount);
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
  if (trip.mountId) markMoving(trip.mountId);
  if (trip.landing) {
    settleTrip(trip);
    return;
  }
  if (!trip.hold) {
    waitForMount(trip);
    return;
  }
  softenFall(trip);
  if (system.currentTick - trip.sentAt < ARRIVE_TICKS) return;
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
  if (initialSpawn && !isBot(player)) recoverPlayer(player);
});

system.runTimeout(() => {
  removeOldTickingAreas();
  for (const player of realPlayers()) recoverPlayer(player);
}, 10);

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  const trip = trips.get(playerId);
  if (trip) endTrip(trip, false);
  recentTeleports.delete(playerId);
  noticeCooldowns.delete(playerId);
  pendingUseTick.delete(playerId);
});