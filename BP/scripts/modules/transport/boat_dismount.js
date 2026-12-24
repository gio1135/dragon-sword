import { world, system } from '@minecraft/server';
import { DS } from '../../core/ds.js';

const BOATS = new Set(['minecraft:boat', 'minecraft:chest_boat']);

function isInBoat(entity) {
  const vehicle = entity.getComponent('minecraft:riding')?.entityRidingOn;
  return Boolean(vehicle?.isValid && BOATS.has(vehicle.typeId));
}

function isAllowed(player, target) {
  if (target.dimension.id !== 'minecraft:overworld') return true;
  return DS.claims.hasPermission(target.location, player, 'allowAttackingUtilityEntities');
}

function takeOut(player, target) {
  try {
    if (!player.isValid || !target.isValid || !isInBoat(target)) return;
    target.runCommand('ride @s stop_riding');
    system.run(() => {
      if (!player.isValid || !target.isValid) return;
      target.tryTeleport(player.location, { dimension: player.dimension, checkForBlocks: true, keepVelocity: false });
    });
  } catch (err) {
    console.warn('BOAT DISMOUNT: ' + err);
  }
}

world.beforeEvents.playerInteractWithEntity.subscribe((ev) => {
  const { player, target, itemStack } = ev;
  if (ev.cancel || itemStack || !player.isSneaking) return;
  if (target.typeId === 'minecraft:player' || !isInBoat(target)) return;
  ev.cancel = true;
  if (!isAllowed(player, target)) {
    system.run(() => {
      if (player.isValid) player.sendMessage('§cEntities are protected in this claim');
    });
    return;
  }
  system.run(() => takeOut(player, target));
});