import {
  world,
  EquipmentSlot,
  ItemStack,
  EnchantmentTypes,
} from '@minecraft/server';
import { FeatureFlags } from '../../core/feature_flags.js';
import {
  SOUL_ALLAY_IDENTIFIERS,
  OFFHAND_SLOT,
  ARMOR_SLOTS_CONFIG,
  GEAR_DAMAGE,
  getSetting,
} from './config.js';

const JADE_MARKER_NAME = '§r§0§w§r';
const JADE_BACKUP_PROPERTY = 'jawa:mirrorBackup';

function isJadeMarker(item) {
  try {
    return item?.nameTag === JADE_MARKER_NAME;
  } catch {
    return false;
  }
}

function clampLocation(dimension, rawLocation) {
  let minY = -64;
  let maxY = 320;
  try {
    const range = dimension.heightRange;
    minY = range.min;
    maxY = range.max;
  } catch {}
  return {
    x: rawLocation.x,
    y: Math.min(Math.max(rawLocation.y, minY + 2), maxY - 2),
    z: rawLocation.z,
  };
}

function reconstructJadeSummary(player) {
  const restored = new Map();
  let raw;
  try {
    raw = player.getDynamicProperty(JADE_BACKUP_PROPERTY);
  } catch {
    return restored;
  }
  if (typeof raw !== 'string') return restored;
  try {
    for (const entry of JSON.parse(raw)) {
      if (!entry?.id || entry.slot === undefined) continue;
      try {
        const item = new ItemStack(entry.id, Math.max(1, Number(entry.n) || 1));
        if (entry.name) item.nameTag = entry.name;
        if (entry.lore) item.setLore(entry.lore);
        if (entry.ench) {
          const enc = item.getComponent('minecraft:enchantable');
          for (const [id, level] of entry.ench) {
            const type = EnchantmentTypes.get(id);
            if (type) {
              try {
                enc?.addEnchantment({ type, level });
              } catch {}
            }
          }
        }
        if (entry.dmg) {
          const dur = item.getComponent('minecraft:durability');
          if (dur && entry.dmg < dur.maxDurability) dur.damage = entry.dmg;
        }
        restored.set(entry.slot, item);
      } catch {}
    }
  } catch {}
  return restored;
}

function takeLiveSnapshot(player) {
  const invItems = [];
  const inv = player.getComponent('minecraft:inventory')?.container;
  const jadeRestored = reconstructJadeSummary(player);
  if (inv) {
    for (let slot = 0; slot < inv.size; slot++) {
      const item = inv.getItem(slot);
      if (item && !isJadeMarker(item)) {
        invItems.push([slot, penalizeItem(item.clone())]);
      } else if (jadeRestored.has(slot)) {
        invItems.push([slot, penalizeItem(jadeRestored.get(slot))]);
      }
    }
  }

  let offhand = null;
  const armor = [];
  const equippable = player.getComponent('minecraft:equippable');
  if (equippable) {
    const offItem = equippable.getEquipment(EquipmentSlot.Offhand);
    if (offItem) offhand = penalizeItem(offItem.clone());
    for (const entry of ARMOR_SLOTS_CONFIG) {
      const aItem = equippable.getEquipment(entry.slot);
      if (aItem) armor.push([entry.containerSlot, penalizeItem(aItem.clone())]);
    }
  }

  let totalXp = 0;
  try {
    totalXp = player.getTotalXp();
  } catch {}
  const keptXp = Math.floor(
    totalXp / Math.max(1, getSetting('xpPenaltyFactor')),
  );

  return {
    playerId: player.id,
    playerName: player.name,
    invItems,
    offhand,
    armor,
    keptXp,
  };
}

function trySpawnCandidate(dimension, baseLocation) {
  const { min, max } = (() => {
    try {
      return dimension.heightRange;
    } catch {
      return { min: -64, max: 320 };
    }
  })();
  const offsets = [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 1, z: 0 },
    { x: 0, y: 2, z: 0 },
    { x: 1, y: 0, z: 0 },
    { x: -1, y: 0, z: 0 },
    { x: 0, y: 0, z: 1 },
    { x: 0, y: 0, z: -1 },
  ];
  for (const off of offsets) {
    const candidate = {
      x: baseLocation.x + off.x,
      y: Math.min(Math.max(baseLocation.y + off.y, min + 2), max - 2),
      z: baseLocation.z + off.z,
    };
    for (const id of SOUL_ALLAY_IDENTIFIERS) {
      try {
        const entity = dimension.spawnEntity(id, candidate);
        if (entity) return { entity, location: candidate };
      } catch {}
    }
  }
  return null;
}

function collectNearbyDrops(dimension, location, storage) {
  let picked = 0;
  try {
    const nearbyDrops = dimension.getEntities({
      location,
      maxDistance: 8,
      type: 'minecraft:item',
    });
    for (const drop of nearbyDrops) {
      const itemStack = drop.getComponent('minecraft:item')?.itemStack;
      if (!itemStack) continue;
      if (isJadeMarker(itemStack)) {
        drop.remove();
        continue;
      }
      const penalized = penalizeItem(itemStack);
      if (!penalized) {
        drop.remove();
        continue;
      }
      const leftover = storage.addItem(penalized);
      if (!leftover) {
        drop.remove();
        picked++;
      } else {
        picked++;
      }
    }
  } catch {}
  return picked;
}

function hasAnyDropsNear(dimension, location) {
  try {
    const drops = dimension.getEntities({
      location,
      maxDistance: 8,
      type: 'minecraft:item',
    });
    for (const drop of drops) {
      const stack = drop.getComponent('minecraft:item')?.itemStack;
      if (stack && !isJadeMarker(stack)) return true;
    }
  } catch {}
  return false;
}

function queueRespawnState(player, snap, clearInventory) {
  if (player?.isValid) {
    try {
      player.setDynamicProperty('32k:pending_xp', snap.keptXp);
      if (clearInventory) clearLivePlayerGear(player);
      return;
    } catch {}
  }

  try {
    world.setDynamicProperty(
      `32k:pending_death_${snap.playerId}`,
      JSON.stringify({ version: 2, xp: snap.keptXp, clearInv: clearInventory }),
    );
  } catch {}
}

function configureAllayMetadata(allay, ownerId, ownerName, playerIfValid) {
  try {
    allay.setDynamicProperty('32k:owner_id', ownerId);
    allay.setDynamicProperty('32k:owner_name', ownerName);
    allay.setDynamicProperty('32k:death_time', Date.now());
  } catch {}
  allay.nameTag = `§e${ownerName}'s items`;
  if (playerIfValid?.isValid) {
    try {
      allay.getComponent('minecraft:tameable')?.tame(playerIfValid);
    } catch {}
  }
  try {
    allay.runCommand('replaceitem entity @s slot.weapon.mainhand 0 chest');
  } catch {}
}

function clearLivePlayerGear(player) {
  if (!player?.isValid) return;
  const inventory = player.getComponent('minecraft:inventory')?.container;
  if (inventory) {
    for (let slot = 0; slot < inventory.size; slot++) {
      if (inventory.getItem(slot)) inventory.setItem(slot, undefined);
    }
  }
  const equippable = player.getComponent('minecraft:equippable');
  if (equippable) {
    try {
      equippable.setEquipment(EquipmentSlot.Offhand, undefined);
    } catch {}
    for (const entry of ARMOR_SLOTS_CONFIG) {
      try {
        equippable.setEquipment(entry.slot, undefined);
      } catch {}
    }
  }
}

function captureDeathInventory(player, dimension, location, snap) {
  if (!snap) return;

  const hasLiveItems =
    snap.invItems.some(([, it]) => Boolean(it)) ||
    Boolean(snap.offhand) ||
    snap.armor.some(([, it]) => Boolean(it)) ||
    hasAnyDropsNear(dimension, location);

  let stored = 0;
  let snapshotGearStored = false;
  const hasSnapshotGear =
    snap.invItems.some(([, item]) => Boolean(item)) ||
    Boolean(snap.offhand) ||
    snap.armor.some(([, item]) => Boolean(item));

  try {
    if (hasLiveItems) {
      const spawned = trySpawnCandidate(dimension, clampLocation(dimension, location));
      if (spawned) {
        const { entity: allay, location: spawnLoc } = spawned;
        const storage = allay.getComponent('minecraft:inventory')?.container;
        if (storage) {
          const gearCount =
            snap.invItems.filter(([, item]) => Boolean(item)).length +
            Number(Boolean(snap.offhand)) +
            snap.armor.filter(([, item]) => Boolean(item)).length;
          let gearCopySucceeded = true;

          try {
            for (const [slot, item] of snap.invItems) {
              if (!item) continue;
              storage.setItem(slot, item);
              stored++;
            }
            if (snap.offhand) {
              storage.setItem(OFFHAND_SLOT, snap.offhand);
              stored++;
            }
            for (const [containerSlot, armorItem] of snap.armor) {
              if (!armorItem) continue;
              storage.setItem(containerSlot, armorItem);
              stored++;
            }
          } catch (e) {
            gearCopySucceeded = false;
            console.warn(`[DS] Could not store all items for ${snap.playerName}: ${e}`);
          }
          snapshotGearStored = gearCopySucceeded && stored === gearCount;

          if (snapshotGearStored) {
            stored += collectNearbyDrops(dimension, spawnLoc, storage);
          }

          if (gearCopySucceeded && stored > 0) {
            configureAllayMetadata(allay, snap.playerId, snap.playerName, player);
          } else {
            allay.remove();
          }
        } else {
          allay.remove();
        }
      }
    }
  } catch (e) {
    console.warn(`[DS] Failed to capture death inventory for ${snap.playerName}: ${e}`);
  }

  // Commit the XP penalty and inventory transfer before the player can respawn.
  // Never re-read or clear inventory after yielding to chunk loading: that can
  // accidentally erase the inventory they just received at spawn.
  queueRespawnState(player, snap, stored > 0 && snapshotGearStored && hasSnapshotGear);
}

world.afterEvents.entityDie.subscribe(
  ({ deadEntity }) => {
    if (!FeatureFlags.isEnabled('keepinventory')) return;
    try {
      onPlayerDeath(deadEntity);
    } catch (e) {
      console.warn(`[DS] Failed to handle death of ${deadEntity.name}: ${e}`);
    }
  },
  { entityTypes: ['minecraft:player'] },
);

function onPlayerDeath(player) {
  let mode;
  try {
    mode = String(player.getGameMode()).toLowerCase();
  } catch {
    mode = 'survival';
  }
  if (mode !== 'survival' && mode !== 'adventure') return;

  const dimension = player.dimension;
  const location = clampLocation(dimension, player.location);
  const snapshot = takeLiveSnapshot(player);
  captureDeathInventory(player, dimension, location, snapshot);
}

function penalizeItem(item) {
  const enchantable = item.getComponent('minecraft:enchantable');
  if (enchantable && hasEnchantment(enchantable, 'vanishing')) return undefined;

  const durability = item.getComponent('minecraft:durability');
  if (durability && getSetting('damageGear')) {
    const unbreaking = enchantable
      ? getEnchantmentLevel(enchantable, 'unbreaking')
      : 0;
    const fraction = GEAR_DAMAGE[Math.min(unbreaking, GEAR_DAMAGE.length - 1)];
    const extra = Math.max(1, Math.floor(durability.maxDurability * fraction));
    if (durability.damage + extra < durability.maxDurability) {
      durability.damage += extra;
    }
  }
  return item;
}

function hasEnchantment(enchantable, id) {
  return getEnchantmentLevel(enchantable, id) > 0;
}

function getEnchantmentLevel(enchantable, id) {
  try {
    return enchantable.getEnchantment(id)?.level ?? 0;
  } catch {
    return 0;
  }
}

world.afterEvents.playerSpawn.subscribe(({ player }) => {
  const offlineKey = `32k:pending_death_${player.id}`;
  const offlineRaw = world.getDynamicProperty(offlineKey);
  if (typeof offlineRaw === 'string') {
    world.setDynamicProperty(offlineKey, undefined);
    try {
      const info = JSON.parse(offlineRaw);
      // Older builds could leave a stale clear request after the player had
      // already respawned. Ignore those legacy requests so a later login
      // cannot erase inventory acquired since then.
      if (info.clearInv && info.version === 2) clearLivePlayerGear(player);
      if (info.xp !== undefined) {
        player.resetLevel();
        if (info.xp > 0) player.addExperience(info.xp);
      }
    } catch {}
  }

  const pendingXp = player.getDynamicProperty('32k:pending_xp');
  if (pendingXp !== undefined) {
    player.resetLevel();
    if (pendingXp > 0) player.addExperience(pendingXp);
    player.setDynamicProperty('32k:pending_xp', undefined);
  }
});
