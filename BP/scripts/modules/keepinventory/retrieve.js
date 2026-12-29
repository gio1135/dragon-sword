import { world, system, EquipmentSlot } from '@minecraft/server';
import {
  SOUL_ALLAY_IDENTIFIERS,
  OWNER_LOCK_MS,
  OFFHAND_SLOT,
  ARMOR_SLOTS_CONFIG,
  getSetting,
  formatRemainingTime,
} from './config.js';

const JADE_MARKER_NAME = '§r§0§w§r';
const NOTIFY_COOLDOWNS = new Map();
const COLLECTING_ALLAYS = new Set();

function isJadeMarker(item) {
  try {
    return item?.nameTag === JADE_MARKER_NAME;
  } catch {
    return false;
  }
}

function getAccessStatus(player, allay) {
  const ownerId = allay.getDynamicProperty('32k:owner_id');
  if (!ownerId || ownerId === player.id) {
    return { allowed: true };
  }
  const ownerName = allay.getDynamicProperty('32k:owner_name') ?? 'Someone else';
  if (getSetting('ownerOnly')) {
    return { allowed: false, ownerName, permanent: true };
  }
  const deathTime = allay.getDynamicProperty('32k:death_time');
  if (typeof deathTime !== 'number') {
    return { allowed: false, ownerName, remainingMs: OWNER_LOCK_MS, needsTimestamp: true };
  }
  const elapsed = Math.max(0, Date.now() - deathTime);
  if (elapsed >= OWNER_LOCK_MS) {
    return { allowed: true };
  }
  return {
    allowed: false,
    ownerName,
    remainingMs: OWNER_LOCK_MS - elapsed,
  };
}

function notifyLocked(player, allay, status) {
  const now = system.currentTick;
  const last = NOTIFY_COOLDOWNS.get(player.id) ?? -100;
  if (now - last < 20) return;
  NOTIFY_COOLDOWNS.set(player.id, now);
  if (status.needsTimestamp && allay?.isValid) {
    try {
      allay.setDynamicProperty('32k:death_time', Date.now());
    } catch {}
  }
  if (status.permanent) {
    player.sendMessage(`§cThis soul allay belongs to ${status.ownerName}`);
    return;
  }
  player.sendMessage(
    `§cThis soul allay belongs to ${status.ownerName} and unlocks in ${formatRemainingTime(status.remainingMs)}`,
  );
}

world.beforeEvents.playerInteractWithEntity.subscribe((ev) => {
  if (!SOUL_ALLAY_IDENTIFIERS.includes(ev.target.typeId)) return;
  const status = getAccessStatus(ev.player, ev.target);
  if (!status.allowed) {
    ev.cancel = true;
    system.run(() => {
      if (ev.player?.isValid) notifyLocked(ev.player, ev.target, status);
    });
  }
});

world.beforeEvents.entityHurt.subscribe((ev) => {
  if (!SOUL_ALLAY_IDENTIFIERS.includes(ev.hurtEntity.typeId)) return;
  ev.cancel = true;
  const damager = ev.damageSource?.damagingEntity;
  if (damager?.typeId === 'minecraft:player') {
    const status = getAccessStatus(damager, ev.hurtEntity);
    if (!status.allowed) {
      system.run(() => {
        if (damager?.isValid) notifyLocked(damager, ev.hurtEntity, status);
      });
    }
  }
});

world.afterEvents.playerInteractWithEntity.subscribe(({ player, target }) => {
  if (SOUL_ALLAY_IDENTIFIERS.includes(target.typeId)) collect(player, target);
});

world.afterEvents.entityHitEntity.subscribe(({ damagingEntity, hitEntity }) => {
  if (
    SOUL_ALLAY_IDENTIFIERS.includes(hitEntity.typeId) &&
    damagingEntity.typeId === 'minecraft:player'
  ) {
    collect(damagingEntity, hitEntity);
  }
});

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  NOTIFY_COOLDOWNS.delete(playerId);
});

function tryEquip(equippable, slot, item) {
  try {
    equippable.setEquipment(slot, item);
  } catch {}
  return equippable.getEquipment(slot)?.typeId === item.typeId;
}

function collect(player, allay) {
  if (!allay?.isValid) return;
  if (COLLECTING_ALLAYS.has(allay.id)) return;

  const status = getAccessStatus(player, allay);
  if (!status.allowed) {
    notifyLocked(player, allay, status);
    return;
  }

  const storage = allay.getComponent('minecraft:inventory')?.container;
  const inventory = player.getComponent('minecraft:inventory')?.container;
  const equippable = player.getComponent('minecraft:equippable');

  if (!storage || !inventory) return;
  COLLECTING_ALLAYS.add(allay.id);

  try {
    for (let slot = 0; slot < storage.size; slot++) {
      const item = storage.getItem(slot);
      if (item && isJadeMarker(item)) {
        storage.setItem(slot, undefined);
      }
    }

    for (let slot = 0; slot < inventory.size; slot++) {
      if (storage.getItem(slot) && !inventory.getItem(slot)) {
        storage.moveItem(slot, slot, inventory);
      }
    }

    if (equippable) {
      const offhand = storage.getItem(OFFHAND_SLOT);
      if (offhand && !equippable.getEquipment(EquipmentSlot.Offhand)) {
        if (tryEquip(equippable, EquipmentSlot.Offhand, offhand)) {
          storage.setItem(OFFHAND_SLOT, undefined);
        }
      }

      for (const entry of ARMOR_SLOTS_CONFIG) {
        const armor = storage.getItem(entry.containerSlot);
        if (armor && !equippable.getEquipment(entry.slot)) {
          if (tryEquip(equippable, entry.slot, armor)) {
            storage.setItem(entry.containerSlot, undefined);
          }
        }
      }
    }

    let undelivered = 0;
    for (let slot = 0; slot < storage.size; slot++) {
      const item = storage.getItem(slot);
      if (!item) continue;
      try {
        const leftover = inventory.addItem(item);
        storage.setItem(slot, leftover);
        if (leftover) {
          player.dimension.spawnItem(leftover, player.location);
          storage.setItem(slot, undefined);
        }
      } catch (e) {
        undelivered++;
        console.warn(`[DS] Could not return ${item.typeId} to ${player.name}: ${e}`);
      }
    }

    if (undelivered > 0) {
      player.sendMessage('§cSome items could not be returned. Interact with the soul allay to try again');
      return;
    }

    releaseAllay(allay);
  } finally {
    COLLECTING_ALLAYS.delete(allay.id);
  }
}

export function releaseAllay(allay) {
  const { dimension, location } = allay;
  const storage = allay.getComponent('minecraft:inventory')?.container;
  if (storage) {
    for (let slot = 0; slot < storage.size; slot++) {
      const item = storage.getItem(slot);
      if (!item) continue;
      if (!isJadeMarker(item)) dimension.spawnItem(item, location);
      storage.setItem(slot, undefined);
    }
  }

  dimension.playSound('mob.allay.item_given', location);
  for (let i = 0; i < 25; i++) {
    dimension.spawnParticle('minecraft:endrod', {
      x: location.x + (Math.random() - 0.5) * 0.8,
      y: location.y + 0.3 + (Math.random() - 0.5) * 0.8,
      z: location.z + (Math.random() - 0.5) * 0.8,
    });
  }
  allay.remove();
}