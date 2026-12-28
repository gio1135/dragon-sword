import { world, system, EntityInitializationCause } from '@minecraft/server';
import { realPlayers } from '../../core/bot.js';

const SPEED_PROPERTY = '32k:speed';
const PARENT_DISTANCE = 6;
const FED_TICKS = 1200;
const CHECK_TICKS = 10;
const GAIN_MIN = -0.05;
const GAIN_MAX = 0.08;
const BREED_ITEMS = new Set([
  'minecraft:golden_carrot',
  'minecraft:golden_apple',
  'minecraft:enchanted_golden_apple',
]);
const FOALS = {
  'minecraft:horse': { parent: 'minecraft:horse', count: 2, min: 0.15, max: 0.27 },
  'minecraft:donkey': { parent: 'minecraft:donkey', count: 2, min: 0.3, max: 0.45 },
  'minecraft:mule': { parent: 'minecraft:donkey', count: 1, min: 0.3, max: 0.45 },
};

const fedAt = new Map();

function effectFactor(entity) {
  const speed = entity.getEffect('speed');
  const slowness = entity.getEffect('slowness');
  const faster = speed ? 1 + 0.2 * (speed.amplifier + 1) : 1;
  const slower = slowness ? Math.max(0.1, 1 - 0.15 * (slowness.amplifier + 1)) : 1;
  return faster * slower;
}

function speedOf(entity) {
  const saved = entity.getDynamicProperty(SPEED_PROPERTY);
  if (typeof saved === 'number') return saved;
  return entity.getComponent('minecraft:movement').currentValue / effectFactor(entity);
}

function applySpeed(entity) {
  const saved = entity.getDynamicProperty(SPEED_PROPERTY);
  if (typeof saved !== 'number') return;
  const movement = entity.getComponent('minecraft:movement');
  const wanted = saved * effectFactor(entity);
  if (movement && Math.abs(movement.currentValue - wanted) > 0.0005) movement.setCurrentValue(wanted);
}

function wasFed(entity) {
  return system.currentTick - (fedAt.get(entity.id) ?? -FED_TICKS) < FED_TICKS;
}

function findParents(foal, rule) {
  const { x, y, z } = foal.location;
  const distance = ({ location }) => Math.hypot(location.x - x, location.y - y, location.z - z);
  return foal.dimension
    .getEntities({ type: rule.parent, location: foal.location, maxDistance: PARENT_DISTANCE })
    .filter((entity) => entity.id !== foal.id && !entity.hasComponent('minecraft:is_baby') && entity.hasComponent('minecraft:is_tamed'))
    .sort((a, b) => Number(wasFed(b)) - Number(wasFed(a)) || distance(a) - distance(b))
    .slice(0, rule.count);
}

function inheritSpeed(foal) {
  const rule = FOALS[foal.typeId];
  const parents = findParents(foal, rule);
  if (parents.length < rule.count) return;
  const average = parents.reduce((total, parent) => total + speedOf(parent), 0) / parents.length;
  const gain = 1 + GAIN_MIN + Math.random() * (GAIN_MAX - GAIN_MIN);
  foal.setDynamicProperty(SPEED_PROPERTY, Math.min(rule.max, Math.max(rule.min, average * gain)));
  applySpeed(foal);
}

world.afterEvents.playerInteractWithEntity.subscribe(({ target, beforeItemStack, itemStack }) => {
  if (!target?.isValid || !FOALS[target.typeId]) return;
  if (!BREED_ITEMS.has((beforeItemStack ?? itemStack)?.typeId)) return;
  for (const [id, tick] of fedAt) {
    if (system.currentTick - tick >= FED_TICKS) fedAt.delete(id);
  }
  fedAt.set(target.id, system.currentTick);
});

world.afterEvents.entitySpawn.subscribe(({ entity, cause }) => {
  if (cause !== EntityInitializationCause.Born || !entity?.isValid || !FOALS[entity.typeId]) return;
  system.run(() => {
    if (!entity.isValid) return;
    try {
      inheritSpeed(entity);
    } catch (err) {
      console.warn('MOUNT BREEDING: ' + err);
    }
  });
});

system.runInterval(() => {
  for (const player of realPlayers()) {
    try {
      const mount = player.getComponent('minecraft:riding')?.entityRidingOn;
      if (mount?.isValid && FOALS[mount.typeId]) applySpeed(mount);
    } catch (err) {
      console.warn('MOUNT SPEED: ' + err);
    }
  }
}, CHECK_TICKS);