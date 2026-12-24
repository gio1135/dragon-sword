import { world, system } from '@minecraft/server';
import { DS } from '../../core/ds.js';

const PEARL = 'minecraft:ender_pearl';
const MOUNTS = new Set(['minecraft:horse', 'minecraft:donkey', 'minecraft:mule']);
const RIDE_GRACE_TICKS = 3;
const ARRIVE_LIMIT_TICKS = 10;
const ARRIVE_DISTANCE = 4;
const REMOUNT_TRIES = 5;
const OFFSETS = [
  [0, 0, 0],
  [0.5, 0, 0],
  [-0.5, 0, 0],
  [0, 0, 0.5],
  [0, 0, -0.5],
  [0.5, 0, 0.5],
  [-0.5, 0, 0.5],
  [0.5, 0, -0.5],
  [-0.5, 0, -0.5],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
];

const flights = new Map();

function mountOf(player) {
  const mount = player.getComponent('minecraft:riding')?.entityRidingOn;
  return mount?.isValid && MOUNTS.has(mount.typeId) ? mount : undefined;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function canBringMount(player) {
  if (player.dimension.id !== 'minecraft:overworld') return true;
  return DS.claims.hasPermission(player.location, player, 'enterClaim');
}

function placeMount(mount, player) {
  const { x, y, z } = player.location;
  for (const [dx, dy, dz] of OFFSETS) {
    const moved = mount.tryTeleport(
      { x: x + dx, y: y + dy, z: z + dz },
      { dimension: player.dimension, rotation: mount.getRotation(), checkForBlocks: true, keepVelocity: false },
    );
    if (moved) return true;
  }
  return false;
}

function remount(player, mount, tries) {
  system.runTimeout(() => {
    try {
      if (!player.isValid || !mount.isValid || mountOf(player)?.id === mount.id) return;
      if (mount.getComponent('minecraft:rideable')?.addRider(player)) return;
    } catch {}
    if (tries > 1) remount(player, mount, tries - 1);
  }, 1);
}

function bringMount(player, mount, target, waited = 0) {
  system.runTimeout(() => {
    try {
      if (!player.isValid || !mount.isValid || player.dimension.id !== mount.dimension.id) return;
      if (player.getComponent('minecraft:health')?.currentValue <= 0) return;
      if (distance(player.location, target) > ARRIVE_DISTANCE) {
        if (waited < ARRIVE_LIMIT_TICKS) bringMount(player, mount, target, waited + 1);
        return;
      }
      if (distance(mount.location, target) <= ARRIVE_DISTANCE && mountOf(player)) return;
      if (!canBringMount(player)) return;
      if (placeMount(mount, player)) remount(player, mount, REMOUNT_TRIES);
      else player.sendMessage('§eThere is not enough room for your mount here');
    } catch (err) {
      console.warn('MOUNT PEARL: ' + err);
    }
  }, 1);
}

function onPearlHit({ projectile, location }) {
  let id;
  try {
    id = projectile.id;
  } catch {
    return;
  }
  const flight = flights.get(id);
  if (!flight) return;
  flights.delete(id);
  if (system.currentTick - flight.riddenAt > RIDE_GRACE_TICKS) return;
  bringMount(flight.player, flight.mount, { ...location });
}

world.afterEvents.entitySpawn.subscribe(({ entity }) => {
  try {
    if (!entity?.isValid || entity.typeId !== PEARL) return;
    const player = entity.getComponent('minecraft:projectile')?.owner;
    if (player?.typeId !== 'minecraft:player') return;
    const mount = mountOf(player);
    if (mount) flights.set(entity.id, { pearl: entity, player, mount, riddenAt: system.currentTick });
  } catch {}
});

world.afterEvents.projectileHitBlock.subscribe(onPearlHit);
world.afterEvents.projectileHitEntity.subscribe(onPearlHit);

system.runInterval(() => {
  for (const [id, flight] of flights) {
    try {
      if (mountOf(flight.player)?.id === flight.mount.id) flight.riddenAt = system.currentTick;
    } catch {}
    if (system.currentTick - flight.riddenAt > RIDE_GRACE_TICKS) flights.delete(id);
    else if (!flight.pearl.isValid) {
      flight.goneAt ??= system.currentTick;
      if (system.currentTick - flight.goneAt > RIDE_GRACE_TICKS) flights.delete(id);
    }
  }
}, 1);