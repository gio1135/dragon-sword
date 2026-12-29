import { world, system } from '@minecraft/server';
import { getSafeBlock, isClear } from './safe_spot.js';

const HORSE = { columns: 2, tall: 3 };
const CAMEL = { columns: 2, tall: 4 };

export const MOUNT_SIZES = {
  'minecraft:horse': HORSE,
  'minecraft:zombie_horse': HORSE,
  'minecraft:skeleton_horse': HORSE,
  'minecraft:donkey': HORSE,
  'minecraft:mule': HORSE,
  'minecraft:camel': CAMEL,
  'minecraft:camel_husk': CAMEL,
  'minecraft:nautilus': { columns: 1, tall: 3, water: 'only' },
  'minecraft:zombie_nautilus': { columns: 1, tall: 3, water: 'first' },
  'minecraft:pig': { columns: 1, tall: 3 },
  'minecraft:strider': { columns: 1, tall: 4 },
};
export const MOUNTS = Object.keys(MOUNT_SIZES);

const NEVER_TAMED = new Set(['minecraft:pig', 'minecraft:strider']);
const MOVING_TICKS = 10;
const REMOUNT_DISTANCE = 8;
const NUDGE_STEP = 0.25;

const movingUntil = new Map();

function nudges(reach) {
  const list = [];
  for (let x = -reach; x <= reach; x += NUDGE_STEP) {
    for (let z = -reach; z <= reach; z += NUDGE_STEP) {
      for (const y of [0, 1]) list.push({ x, y, z, score: Math.hypot(x, z) + y * 2 });
    }
  }
  return list.sort((a, b) => a.score - b.score);
}

const NUDGES = { 1: nudges(0.5), 2: nudges(1) };

export function mountOf(player) {
  const mount = player.getComponent('minecraft:riding')?.entityRidingOn;
  if (!mount?.isValid || !(mount.typeId in MOUNT_SIZES)) return undefined;
  const riders = mount.getComponent('minecraft:rideable')?.getRiders() ?? [];
  return riders.length > 1 && riders[0].id !== player.id ? undefined : mount;
}

export function isTame(mount) {
  return NEVER_TAMED.has(mount.typeId) || mount.hasComponent('minecraft:is_tamed');
}

export function setParked(mount, parked) {
  try {
    mount.triggerEvent(parked ? '32k:park' : '32k:unpark');
  } catch {}
}

export function markMoving(mountId) {
  movingUntil.set(mountId, system.currentTick + MOVING_TICKS);
}

export function isMoving(mountId) {
  if (system.currentTick < (movingUntil.get(mountId) ?? 0)) return true;
  movingUntil.delete(mountId);
  return false;
}

export function ejectOthers(mount, player) {
  const rideable = mount.getComponent('minecraft:rideable');
  for (const rider of rideable?.getRiders() ?? []) {
    if (rider.id !== player.id) rideable.ejectRider(rider);
  }
}

function hasHeadroom(dimension, { x, y, z }, tall) {
  for (let up = 1; up < tall; up++) {
    const block = getSafeBlock(dimension, Math.floor(x), Math.floor(y) + up, Math.floor(z));
    if (!block || !isClear(block)) return false;
  }
  return true;
}

export function placeMountNear(mount, player) {
  const { columns, tall } = MOUNT_SIZES[mount.typeId];
  const { dimension, location } = player;
  const spots = NUDGES[columns].map(({ x, y, z }) => ({ x: location.x + x, y: location.y + y, z: location.z + z }));
  const roomy = spots.filter((spot) => hasHeadroom(dimension, spot, tall));
  const tight = spots.filter((spot) => !roomy.includes(spot));
  const options = { dimension, rotation: mount.getRotation(), checkForBlocks: true, keepVelocity: false };
  return [...roomy, ...tight].some((spot) => mount.tryTeleport(spot, options));
}

export function tryRemount(player, mountId) {
  const mount = world.getEntity(mountId);
  if (!mount?.isValid || mount.dimension.id !== player.dimension.id) return false;
  if (player.getComponent('minecraft:riding')?.entityRidingOn?.id === mountId) return true;
  const from = mount.location;
  const to = player.location;
  if (Math.hypot(from.x - to.x, from.y - to.y, from.z - to.z) > REMOUNT_DISTANCE) return false;
  return Boolean(mount.getComponent('minecraft:rideable')?.addRider(player));
}

export function remount(player, mountId, tries) {
  markMoving(mountId);
  system.runTimeout(() => {
    try {
      if (!player.isValid || tryRemount(player, mountId)) return;
    } catch {}
    if (tries > 1) remount(player, mountId, tries - 1);
  }, 1);
}