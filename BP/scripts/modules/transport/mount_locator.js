import { world, system, LocationWaypoint } from '@minecraft/server';
import { realPlayers } from '../../core/bot.js';
import { isMoving, isTame, MOUNTS } from '../../core/mounts.js';

const ICON_TICKS = 12000;
const CHECK_TICKS = 5;
const ICON = {
  textureBoundsList: [{ lowerBound: 0, texture: { path: 'textures/items/saddle', iconWidth: 1, iconHeight: 1 } }],
};

const rides = new Map();
const icons = new Map();

function placeOf(entity) {
  const { x, y, z } = entity.location;
  return { x, y, z, dimension: entity.dimension };
}

function currentRide(player) {
  const mount = player.getComponent('minecraft:riding')?.entityRidingOn;
  if (!mount?.isValid || !MOUNTS.includes(mount.typeId) || !isTame(mount)) return undefined;
  return { mountId: mount.id, place: placeOf(mount) };
}

function removeIcon(key) {
  const icon = icons.get(key);
  if (!icon) return;
  icons.delete(key);
  try {
    icon.waypoint.remove();
  } catch {}
}

function removeIcons(test) {
  for (const [key, icon] of icons) {
    if (test(icon)) removeIcon(key);
  }
}

function addIcon(player, ride) {
  removeIcon(player.id);
  const mount = world.getEntity(ride.mountId);
  if (mount?.isValid && mount.getComponent('minecraft:health')?.currentValue <= 0) return;
  const place = mount?.isValid ? placeOf(mount) : ride.place;
  const waypoint = new LocationWaypoint(place, ICON);
  player.locatorBar.addWaypoint(waypoint);
  icons.set(player.id, { waypoint, place, mountId: ride.mountId, endsAt: system.currentTick + ICON_TICKS });
}

function followMount(icon) {
  const mount = world.getEntity(icon.mountId);
  if (!mount?.isValid) return;
  const place = placeOf(mount);
  const old = icon.place;
  if (place.dimension.id === old.dimension.id && Math.hypot(place.x - old.x, place.y - old.y, place.z - old.z) < 0.5) return;
  icon.place = place;
  icon.waypoint.setDimensionLocation(place);
}

system.runInterval(() => {
  for (const player of realPlayers()) {
    try {
      const ride = currentRide(player);
      const last = rides.get(player.id);
      if (last && !ride && isMoving(last.mountId)) continue;
      if (ride) {
        rides.set(player.id, ride);
        if (last?.mountId !== ride.mountId) removeIcons((icon) => icon.mountId === ride.mountId);
      } else rides.delete(player.id);
      if (last && last.mountId !== ride?.mountId) addIcon(player, last);
    } catch (err) {
      console.warn('MOUNT LOCATOR: ' + err);
    }
  }
  for (const [key, icon] of icons) {
    try {
      if (system.currentTick >= icon.endsAt || !icon.waypoint.isValid) removeIcon(key);
      else followMount(icon);
    } catch {
      removeIcon(key);
    }
  }
}, CHECK_TICKS);

world.afterEvents.entityDie.subscribe(({ deadEntity }) => {
  let id;
  try {
    id = deadEntity.id;
  } catch {
    return;
  }
  removeIcons((icon) => icon.mountId === id);
  for (const [playerId, ride] of rides) {
    if (ride.mountId === id) rides.delete(playerId);
  }
}, { entityTypes: MOUNTS });

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  rides.delete(playerId);
  removeIcon(playerId);
});