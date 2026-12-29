import { world, system, BlockVolume } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { Utils } from '../../core/utils.js';
import { Lang } from '../../lang/Lang.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import { isBot, realPlayers } from '../../core/bot.js';
import { netherEvent, nearEventPortal, setNetherEvent } from '../../core/gauntlet.js';

const SETTINGS = {
  LOCK_NETHER: '32k:lock_nether',
  LOCK_END: '32k:lock_end',
};

const DIMENSIONS = {
  NETHER: 'minecraft:nether',
  THE_END: 'minecraft:the_end',
  OVERWORLD: 'minecraft:overworld',
};

function isLocked(propertyId) {
  const val = world.getDynamicProperty(propertyId);
  return val === undefined ? true : val;
}

world.afterEvents.playerDimensionChange.subscribe((event) => {
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.DIMENSION_LOCK)) return;
  const { player, toDimension, fromDimension, fromLocation } = event;
  if (isBot(player)) return;

  if (toDimension.id === DIMENSIONS.NETHER && netherEvent()) {
    system.runTimeout(() => {
      if (player.isValid && player.dimension.id === DIMENSIONS.NETHER && isLocked(SETTINGS.LOCK_NETHER)) kickPlayer(player);
    }, 40);
    return;
  }

  let locked = false;
  let msgKey = '';

  if (toDimension.id === DIMENSIONS.NETHER && isLocked(SETTINGS.LOCK_NETHER)) {
    locked = true;
    msgKey = 'chat.locked:nether';
  } else if (
    toDimension.id === DIMENSIONS.THE_END &&
    isLocked(SETTINGS.LOCK_END)
  ) {
    locked = true;
    msgKey = 'chat.locked:the_end';
  }

  if (locked) {
    system.run(() => {
      try {
        cleanupPortal(resultLoc(player.location), toDimension);

        const safeLoc = Utils.findSafeLocation(fromDimension, fromLocation);
        player.teleport(safeLoc, { dimension: fromDimension });

        if (msgKey) player.sendMessage(Lang.translate(msgKey));
      } catch (e) {
        DS.log(`Dimension lock error: ${e}`);
      }
    });
  }
});

function resultLoc(loc) {
  return { x: Math.floor(loc.x), y: Math.floor(loc.y), z: Math.floor(loc.z) };
}

function cleanupPortal(center, dim) {
  const below = dim.getBlock({ x: center.x, y: center.y - 2, z: center.z });
  const isMidAir = below && below.isAir;

  const fillBlock = isMidAir ? 'minecraft:air' : 'minecraft:netherrack';

  for (let x = -4; x <= 4; x++) {
    for (let y = -1; y <= 5; y++) {
      for (let z = -4; z <= 4; z++) {
        const pos = { x: center.x + x, y: center.y + y, z: center.z + z };
        try {
          const b = dim.getBlock(pos);
          if (!b) continue;

          if (b.typeId === 'minecraft:portal') {
            b.setType('minecraft:air');
            continue;
          }

          if (
            b.typeId === 'minecraft:obsidian' ||
            (b.typeId === 'minecraft:netherrack' && y <= 0)
          ) {
            if (isPartofPortal(dim, pos, center)) {
              b.setType(fillBlock);
            }
          }
        } catch (e) {}
      }
    }
  }
}

function isPartofPortal(dim, pos, center) {
  const dx = Math.abs(pos.x - center.x);
  const dy = pos.y - center.y;
  const dz = Math.abs(pos.z - center.z);

  if (dx <= 2 && dz <= 2 && dy <= 5 && dy >= -1) return true;

  if (dy === -1 && (dx <= 5 || dz <= 5)) return true;

  return false;
}

system.runInterval(() => {
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.DIMENSION_LOCK)) return;
  const netherLocked = isLocked(SETTINGS.LOCK_NETHER);
  const endLocked = isLocked(SETTINGS.LOCK_END);

  if (!netherLocked && !endLocked) return;

  const includeTypes = [];
  if (netherLocked) includeTypes.push('minecraft:portal');
  if (endLocked) includeTypes.push('minecraft:end_portal');

  for (const player of realPlayers()) {
    const dim = player.dimension;
    const { min, max } = dim.heightRange;
    const px = Math.floor(player.location.x);
    const py = Math.floor(player.location.y);
    const pz = Math.floor(player.location.z);
    const bottom = Math.max(min, py - 2);
    const top = Math.min(max - 1, py + 4);
    if (bottom > top) continue;

    try {
      const volume = new BlockVolume({ x: px - 4, y: bottom, z: pz - 4 }, { x: px + 4, y: top, z: pz + 4 });
      const blocks = dim.getBlocks(volume, { includeTypes }, true);
      for (const loc of blocks.getBlockLocationIterator()) {
        const block = dim.getBlock(loc);
        if (block?.typeId === 'minecraft:portal' && nearEventPortal(dim.id, loc)) continue;
        if (block) {
          block.setType('minecraft:air');
        }
      }
    } catch (e) {}
  }
}, 30);

world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.DIMENSION_LOCK)) return;
  const { player, itemStack, block } = event;
  if (!itemStack) return;

  if (block.typeId === 'minecraft:obsidian') {
    if (
      itemStack.typeId === 'minecraft:flint_and_steel' ||
      itemStack.typeId === 'minecraft:fire_charge'
    ) {
      const opensEvent = player.commandPermissionLevel >= 1 && nearEventPortal(block.dimension.id, block.location);
      if (isLocked(SETTINGS.LOCK_NETHER) && !opensEvent) {
        event.cancel = true;
        system.run(() =>
          player.sendMessage(Lang.translate('chat.locked:nether')),
        );
      }
    }
  }

  if (block.typeId === 'minecraft:end_portal_frame') {
    if (itemStack.typeId === 'minecraft:ender_eye') {
      if (isLocked(SETTINGS.LOCK_END)) {
        event.cancel = true;
        system.run(() =>
          player.sendMessage(Lang.translate('chat.locked:the_end')),
        );
      }
    }
  }
});

export const DimensionLock = {
  toggleNether() {
    const oldVal = isLocked(SETTINGS.LOCK_NETHER);
    const newVal = !oldVal;
    world.setDynamicProperty(SETTINGS.LOCK_NETHER, newVal);
    setNetherEvent(undefined);

    if (newVal) kickPlayers(DIMENSIONS.NETHER);
    return newVal;
  },
  toggleEnd() {
    const oldVal = isLocked(SETTINGS.LOCK_END);
    const newVal = !oldVal;
    world.setDynamicProperty(SETTINGS.LOCK_END, newVal);

    if (newVal) kickPlayers(DIMENSIONS.THE_END);
    return newVal;
  },
  isNetherLocked: () => isLocked(SETTINGS.LOCK_NETHER),
  isEndLocked: () => isLocked(SETTINGS.LOCK_END),
};

system.afterEvents.scriptEventReceive.subscribe(
  ({ id, message }) => {
    if (id !== '32k:nether_mode') return;
    try {
      const { mode, ...portal } = JSON.parse(message);
      setNetherEvent(mode === 'event' ? portal : undefined);
      world.setDynamicProperty(SETTINGS.LOCK_NETHER, mode !== 'open');
    } catch (e) {
      DS.log(`Nether mode error: ${e}`);
    }
  },
  { namespaces: ['32k'] },
);

function kickPlayer(player) {
  const overworld = world.getDimension(DIMENSIONS.OVERWORLD);
  const dimId = player.dimension.id;

  let msgKey = '';
  if (dimId === DIMENSIONS.NETHER) msgKey = 'chat.locked:nether';
  else if (dimId === DIMENSIONS.THE_END) msgKey = 'chat.locked:the_end';

  if (msgKey) player.sendMessage(Lang.translate(msgKey));

  const spawnPoint = player.getSpawnPoint();
  if (spawnPoint && spawnPoint.dimension.id === DIMENSIONS.OVERWORLD) {
    player.teleport(spawnPoint, { dimension: overworld });
    return;
  }

  const worldSpawn = world.getDefaultSpawnLocation();
  const safe = Utils.findSafeLocation(overworld, worldSpawn);
  player.teleport(safe, { dimension: overworld });
}

function kickPlayers(dimId) {
  for (const p of realPlayers()) {
    if (p.dimension.id === dimId) {
      kickPlayer(p);
    }
  }
}

world.afterEvents.playerSpawn.subscribe((ev) => {
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.DIMENSION_LOCK)) return;
  const { player } = ev;
  if (isBot(player)) return;
  const dimId = player.dimension.id;

  if (dimId === DIMENSIONS.NETHER && isLocked(SETTINGS.LOCK_NETHER)) {
    kickPlayer(player);
  } else if (dimId === DIMENSIONS.THE_END && isLocked(SETTINGS.LOCK_END)) {
    kickPlayer(player);
  }
});