import {
  world,
  system,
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
const KEEP_TA_PREFIX = 'keepinv_';
const PENDING_CAPTURE_PLAYERS = new Set();
let areaSeq = 0;

function isJadeMarker(item) {
  try {
    return item?.nameTag === JADE_MARKER_NAME;
  } catch {
    return false;
  }
}

function hasActiveJadeMirror(player, inventory) {
  try {
    if (player.getDynamicProperty(JADE_BACKUP_PROPERTY) !== undefined) {
      return true;
    }
  } catch {}
  if (!inventory) return false;
  for (let slot = 0; slot < inventory.size; slot++) {
    if (isJadeMarker(inventory.getItem(slot))) return true;
  }
  return false;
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

function nextTick() {
  return new Promise((resolve) => system.run(resolve));
}

async function ensureAllaySpawned(dimension, rawLocation) {
  const base = clampLocation(dimension, rawLocation);
  const direct = trySpawnCandidate(dimension, base);
  if (direct) return direct;

  let areaId = null;
  try {
    const cx = Math.floor(base.x / 16) * 16;
    const cz = Math.floor(base.z / 16) * 16;
    const opts = {
      dimension,
      from: { x: cx, y: Math.floor(base.y), z: cz },
      to: { x: cx + 15, y: Math.floor(base.y), z: cz + 15 },
    };
    if (world.tickingAreaManager.hasCapacity(opts)) {
      areaSeq = (areaSeq + 1) % 1000000;
      areaId = `${KEEP_TA_PREFIX}${areaSeq}`;
      await world.tickingAreaManager.createTickingArea(areaId, opts);
      for (let i = 0; i < 60; i++) {
        let loaded = false;
        try {
          loaded = dimension.isChunkLoaded(base);
        } catch {}
        if (loaded) break;
        await nextTick();
      }
      const spawned = trySpawnCandidate(dimension, base);
      if (spawned) return spawned;
    }
  } catch (e) {
    console.warn(`[DS] Ticking area spawn fallback failed: ${e}`);
  } finally {
    if (areaId) {
      try {
        world.tickingAreaManager.removeTickingArea(areaId);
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

function formatDimensionName(dimId) {
  if (dimId === 'minecraft:nether') return 'the nether';
  if (dimId === 'minecraft:the_end') return 'the end';
  return 'the overworld';
}

function notifyPlayerSpawnLocation(player, dimensionId, spawnLoc, keptXp) {
  const x = Math.floor(spawnLoc.x);
  const y = Math.floor(spawnLoc.y);
  const z = Math.floor(spawnLoc.z);
  const msg = `§eYour items are guarded by your soul allay at §f${x}, ${y}, ${z} §ein ${formatDimensionName(dimensionId)}`;
  if (player?.isValid) {
    try {
      player.setDynamicProperty('32k:pending_xp', keptXp);
      player.sendMessage(msg);
      return;
    } catch {}
  }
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

async function captureDeathInventory(player, dimension, location, fallbackSnapshot) {
  const isLivePlayer = Boolean(player?.isValid);
  const snap = isLivePlayer ? takeLiveSnapshot(player) : fallbackSnapshot;
  if (!snap) return;

  const hasLiveItems =
    snap.invItems.some(([, it]) => Boolean(it)) ||
    Boolean(snap.offhand) ||
    snap.armor.some(([, it]) => Boolean(it)) ||
    hasAnyDropsNear(dimension, location);

  if (!hasLiveItems) {
    if (isLivePlayer) {
      try {
        player.setDynamicProperty('32k:pending_xp', snap.keptXp);
      } catch {}
    } else {
      try {
        world.setDynamicProperty(
          `32k:pending_death_${snap.playerId}`,
          JSON.stringify({ xp: snap.keptXp, clearInv: true }),
        );
      } catch {}
    }
    return;
  }

  const spawned = await ensureAllaySpawned(dimension, location);
  if (!spawned) {
    console.warn(`[DS] Could not spawn soul allay for ${snap.playerName}`);
    return;
  }

  const { entity: allay, location: spawnLoc } = spawned;
  const storage = allay.getComponent('minecraft:inventory')?.container;
  if (!storage) {
    allay.remove();
    return;
  }

  let stored = 0;

  if (player?.isValid) {
    const live = takeLiveSnapshot(player);
    for (const [slot, item] of live.invItems) {
      if (!item) continue;
      storage.setItem(slot, item);
      stored++;
    }
    if (live.offhand) {
      storage.setItem(OFFHAND_SLOT, live.offhand);
      stored++;
    }
    for (const [containerSlot, armorItem] of live.armor) {
      if (!armorItem) continue;
      storage.setItem(containerSlot, armorItem);
      stored++;
    }
    clearLivePlayerGear(player);
  } else {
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
    try {
      world.setDynamicProperty(
        `32k:pending_death_${snap.playerId}`,
        JSON.stringify({
          xp: snap.keptXp,
          clearInv: true,
          x: Math.floor(spawnLoc.x),
          y: Math.floor(spawnLoc.y),
          z: Math.floor(spawnLoc.z),
          dim: dimension.id,
        }),
      );
    } catch {}
  }

  stored += collectNearbyDrops(dimension, spawnLoc, storage);

  if (stored === 0) {
    allay.remove();
    return;
  }

  configureAllayMetadata(allay, snap.playerId, snap.playerName, player);
  notifyPlayerSpawnLocation(player, dimension.id, spawnLoc, snap.keptXp);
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
  if (PENDING_CAPTURE_PLAYERS.has(player.id)) return;

  const dimension = player.dimension;
  const inventory = player.getComponent('minecraft:inventory')?.container;
  const location = clampLocation(dimension, player.location);
  const fallback = takeLiveSnapshot(player);

  if (hasActiveJadeMirror(player, inventory)) {
    PENDING_CAPTURE_PLAYERS.add(player.id);
    system.run(() => {
      PENDING_CAPTURE_PLAYERS.delete(player.id);
      captureDeathInventory(player, dimension, location, fallback).catch((e) => {
        console.warn(`[DS] Failed deferred death capture for ${fallback.playerName}: ${e}`);
      });
    });
    return;
  }

  captureDeathInventory(player, dimension, location, fallback).catch((e) => {
    console.warn(`[DS] Failed death capture for ${fallback.playerName}: ${e}`);
  });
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
      if (info.clearInv) clearLivePlayerGear(player);
      if (info.xp !== undefined) {
        player.resetLevel();
        if (info.xp > 0) player.addExperience(info.xp);
      }
      if (info.x !== undefined && info.y !== undefined && info.z !== undefined) {
        player.sendMessage(
          `§eYour items are guarded by your soul allay at §f${info.x}, ${info.y}, ${info.z} §ein ${formatDimensionName(info.dim)}`,
        );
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