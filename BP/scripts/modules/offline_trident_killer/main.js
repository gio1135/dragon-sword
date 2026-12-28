import {
  world,
  system,
  ItemStack,
  EquipmentSlot,
  GameMode
} from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { mobXpTable, DEFAULT_XP, EQUIPMENT_BONUS, BABY_ZOMBIE_XP, XP_PER_ORB, rollXp } from './xpTable.js';
import { rollMissingLoot } from './lootSimulator.js';
import { isBot } from '../../core/bot.js';

const PREFIX = '§7[§6Trident killer§7]';

const THROWER_ID_PROPERTY = '32k:otk:thrower_id';
const LEGACY_THROWER_ID_PROPERTY = 'offlineTridentKiller:throwerId';
const LEGACY_THROWER_NAME_PROPERTY = 'offlineTridentKiller:thrower';
const ENABLED_PROPERTY = '32k:otk:enabled';
const DEBUG_PROPERTY = '32k:otk:debug';
const RANGE_PROPERTY = '32k:otk:looter_range';

const DEFAULT_LOOTER_RANGE = 32;
const MIN_LOOTER_RANGE = 1;
const MAX_LOOTER_RANGE = 256;

const BABY_ZOMBIE_TYPES = new Set([
  'minecraft:zombie',
  'minecraft:zombie_villager',
  'minecraft:zombie_villager_v2',
  'minecraft:husk',
  'minecraft:drowned',
  'minecraft:zombified_piglin'
]);

const EQUIPMENT_SLOTS = [
  EquipmentSlot.Head,
  EquipmentSlot.Chest,
  EquipmentSlot.Legs,
  EquipmentSlot.Feet,
  EquipmentSlot.Mainhand,
  EquipmentSlot.Offhand
];
const trackedThrowers = new Map();
let initialized = false;

export function initTridentTracker() {
  if (initialized) return;
  initialized = true;
  world.afterEvents.entitySpawn.subscribe(onTridentSpawn);
  world.afterEvents.entityDie.subscribe(onEntityDie);
}

export async function openOfflineTridentKillerMenu(player) {
  if (!player?.isValid || player.commandPermissionLevel < 1) return;

  const res = await DS.ui
    .modal('Offline trident killer')
    .toggle('Enable offline trident killer', isEnabled())
    .toggle('Show extra drops in chat', isDebug())
    .slider('Looting range (blocks)', MIN_LOOTER_RANGE, MAX_LOOTER_RANGE, 1, getLooterRange())
    .submit()
    .show(player);

  if (res.canceled) {
    DS.events.emit('32k:admin_open', { player });
    return;
  }

  const [enabled, debug, range] = res.formValues;
  world.setDynamicProperty(ENABLED_PROPERTY, Boolean(enabled));
  world.setDynamicProperty(DEBUG_PROPERTY, Boolean(debug));
  world.setDynamicProperty(RANGE_PROPERTY, Math.max(MIN_LOOTER_RANGE, Math.min(MAX_LOOTER_RANGE, Math.round(range))));
  player.sendMessage(`${PREFIX} §aSettings updated`);
  DS.events.emit('32k:admin_open', { player });
}

function isEnabled() {
  try {
    return world.getDynamicProperty(ENABLED_PROPERTY) ?? true;
  } catch (e) {
    return true;
  }
}

function isDebug() {
  try {
    return world.getDynamicProperty(DEBUG_PROPERTY) ?? false;
  } catch (e) {
    return false;
  }
}

function getLooterRange() {
  return world.getDynamicProperty(RANGE_PROPERTY) ?? DEFAULT_LOOTER_RANGE;
}

function onTridentSpawn(event) {
  const entity = event.entity;
  try {
    if (entity.typeId !== 'minecraft:thrown_trident') return;
  } catch (e) {
    return;
  }
  let attempts = 0;
  const tagThrower = () => {
    try {
      if (!entity.isValid) return;
      const owner = entity.getComponent('minecraft:projectile')?.owner;
      if (owner?.typeId === 'minecraft:player') {
        const record = { id: owner.id, name: owner.name };
        trackedThrowers.set(entity.id, record);
        while (trackedThrowers.size > 2048) trackedThrowers.delete(trackedThrowers.keys().next().value);
        for (const [key, value] of [[THROWER_ID_PROPERTY, record.id], [LEGACY_THROWER_ID_PROPERTY, record.id], [LEGACY_THROWER_NAME_PROPERTY, record.name]]) {
          try {
            entity.setDynamicProperty(key, value);
          } catch (e) {
            if (isDebug()) console.warn(`${PREFIX} Could not save ${key} on a thrown trident: ${e}`);
          }
        }
        return;
      }
    } catch (e) {
      if (isDebug()) console.warn(`${PREFIX} Could not tag a thrown trident: ${e}`);
    }
    if (attempts++ < 8) system.runTimeout(tagThrower, 1);
  };
  system.runTimeout(tagThrower, 1);
}

function onEntityDie(event) {
  if (!isEnabled()) return;

  const { deadEntity, damageSource } = event;
  let trident;
  try {
    trident = damageSource?.damagingProjectile;
  } catch (e) {
    return;
  }
  const tridentId = entityId(trident);
  const cached = tridentId && trackedThrowers.get(tridentId);
  try {
    if (trident?.typeId !== 'minecraft:thrown_trident' && !cached) return;
  } catch (e) {
    if (!cached) return;
  }

  const isThrowerOnline = checkThrowerOnline(trident, cached);

  if (isThrowerOnline !== false) return;
  if (tridentId) trackedThrowers.delete(tridentId);
  if (!world.gameRules.doMobLoot) return;

  const dimension = deadEntity.dimension;
  const location = deadEntity.location;
  let tridentLocation = location;
  try {
    if (trident?.isValid) tridentLocation = trident.location;
  } catch (e) {}
  const mob = snapshotMob(deadEntity);

  const xpAmount = calculateXp(deadEntity, mob);
  if (xpAmount > 0) {
    spawnXpOrbs(dimension, location, Math.max(1, Math.round(xpAmount / XP_PER_ORB)));
  }

  const looter = findNearestPlayer(dimension, tridentLocation);
  const lootingLevel = looter ? getLootingLevel(looter) : 0;

  const drops = rollMissingLoot(mob, lootingLevel);
  spawnDrops(dimension, location, drops);

  if (isDebug()) {
    const lootedBy = looter ? `${looter.name} (Looting ${lootingLevel})` : 'no one nearby';
    const items = [...drops].map(([itemId, count]) => `${count}x ${itemId.replace('minecraft:', '')}`);
    world.sendMessage(
      `${PREFIX} §f${mob.typeId.replace('minecraft:', '')}§7: ${xpAmount} XP, looting from ${lootedBy}, extra drops: ${items.length ? `§f${items.join(', ')}` : 'none'}`
    );
  }
}

function entityId(entity) {
  try {
    return entity?.id;
  } catch (e) {
    return undefined;
  }
}

function propertyOf(entity, name) {
  try {
    return entity?.getDynamicProperty(name);
  } catch (e) {
    return undefined;
  }
}

function checkThrowerOnline(trident, cached) {
  const throwerId = propertyOf(trident, THROWER_ID_PROPERTY) ?? propertyOf(trident, LEGACY_THROWER_ID_PROPERTY) ?? cached?.id;
  if (throwerId) {
    try {
      return world.getAllPlayers().some((p) => p.id === throwerId);
    } catch (e) {
      return undefined;
    }
  }

  const throwerName = propertyOf(trident, LEGACY_THROWER_NAME_PROPERTY) ?? cached?.name;
  if (throwerName) {
    try {
      return world.getAllPlayers().some((p) => p.name === throwerName);
    } catch (e) {
      return undefined;
    }
  }

  return undefined;
}

function snapshotMob(entity) {
  return {
    typeId: entity.typeId,
    isBaby: !!entity.getComponent('minecraft:is_baby'),
    variant: entity.getComponent('minecraft:variant')?.value,
    markVariant: entity.getComponent('minecraft:mark_variant')?.value,
    onFire: !!entity.getComponent('minecraft:onfire')
  };
}

function findNearestPlayer(dimension, location) {
  const [player] = dimension.getPlayers({
    location,
    maxDistance: getLooterRange(),
    closest: 2,
    excludeGameModes: [GameMode.Spectator]
  }).filter((candidate) => !isBot(candidate));
  return player;
}

function getLootingLevel(player) {
  try {
    const item = player.getComponent('minecraft:equippable')?.getEquipment(EquipmentSlot.Mainhand);
    return item?.getComponent('minecraft:enchantable')?.getEnchantment('looting')?.level ?? 0;
  } catch (e) {
    return 0;
  }
}

function calculateXp(entity, mob) {
  let baseXp;

  if (mob.isBaby && BABY_ZOMBIE_TYPES.has(mob.typeId)) {
    baseXp = BABY_ZOMBIE_XP;
  } else if (mob.isBaby) {
    return 0;
  } else {
    baseXp = rollXp(mobXpTable[mob.typeId] ?? DEFAULT_XP);
  }

  let equipmentXp = 0;
  try {
    const equippable = entity.getComponent('minecraft:equippable');
    if (equippable) {
      for (const slot of EQUIPMENT_SLOTS) {
        if (equippable.getEquipment(slot)) {
          equipmentXp += rollXp(EQUIPMENT_BONUS);
        }
      }
    }
  } catch (e) {}

  return baseXp + equipmentXp;
}

function spawnXpOrbs(dimension, location, amount) {
  for (let i = 0; i < amount; i++) {
    try {
      dimension.spawnEntity('minecraft:xp_orb', location);
    } catch (e) {
      break;
    }
  }
}

function spawnDrops(dimension, location, drops) {
  for (const [itemId, total] of drops) {
    try {
      let remaining = total;
      while (remaining > 0) {
        const stack = new ItemStack(itemId, 1);
        stack.amount = Math.min(remaining, stack.maxAmount);
        remaining -= stack.amount;
        dimension.spawnItem(stack, location);
      }
    } catch (e) {}
  }
}

initTridentTracker();
