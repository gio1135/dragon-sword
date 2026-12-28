import { world, system, ItemStack, BlockVolume } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import { isBot, realPlayers } from '../../core/bot.js';

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn || !player || isBot(player)) return;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.ANTI_DUPE)) return;

  try {
    const cursor = player.getComponent('minecraft:cursor_inventory');
    if (!cursor) return;

    const held = cursor.item;

    if (held) {
      DS.log(
        `Anti-dupe: ${player.name} joined with item on cursor (${held.typeId}). Removing ghost`,
      );

      try {
        const item = new ItemStack(held.typeId, 1);
        item.amount = held.amount;
        player.dimension.spawnItem(item, player.location);
      } catch (e) {}
      cursor.clear();
    }
  } catch (e) {
    DS.log(`Anti-dupe error (ghost): ${e}`);
  }
});

const TWO_HIGH_PLANTS = new Set([
  'minecraft:tall_grass',
  'minecraft:tall_dry_grass',
  'minecraft:large_fern',
  'minecraft:sunflower',
  'minecraft:rose_bush',
  'minecraft:peony',
  'minecraft:lilac',
  'minecraft:cornflower',
  'minecraft:tall_seagrass',
  'minecraft:torchflower_crop',
  'minecraft:torchflower',
]);

const OFFSETS = [
  { x: 1, z: 0 },
  { x: -1, z: 0 },
  { x: 0, z: 1 },
  { x: 0, z: -1 },
  { x: 1, z: 1 },
  { x: -1, z: 1 },
  { x: 1, z: -1 },
  { x: -1, z: -1 },
  { x: 2, z: 0 },
  { x: -2, z: 0 },
  { x: 0, z: 2 },
  { x: 0, z: -2 },
];

world.afterEvents.pistonActivate.subscribe((event) => {
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.ANTI_DUPE)) return;
  const { block } = event;
  const dim = block.dimension;

  for (const off of OFFSETS) {
    try {
      const checkPos = { x: block.x + off.x, y: block.y, z: block.z + off.z };
      const plant = dim.getBlock(checkPos);

      if (plant && TWO_HIGH_PLANTS.has(plant.typeId)) {
        DS.log(
          `Anti-dupe: Piston at ${block.location.x},${block.location.y},${block.location.z} tried to break ${plant.typeId}. Breaking piston`,
        );

        block.dimension.setBlockType(block.location, 'minecraft:air');

        const players = dim.getPlayers({
          location: block.location,
          maxDistance: 10,
          closest: 2,
        }).filter((player) => !isBot(player));
        if (players.length > 0) {
          DS.log(`Anti-dupe: Suspect is ${players[0].name}`);
          world.sendMessage(`§c${players[0].name} tried to dupe`);
        }

        return;
      }
    } catch (e) {}
  }
});

function getFacingDirectionVector(facing) {
  switch (facing) {
    case 0:
      return { x: 0, y: -1, z: 0 };
    case 1:
      return { x: 0, y: 1, z: 0 };
    case 2:
      return { x: 0, y: 0, z: -1 };
    case 3:
      return { x: 0, y: 0, z: 1 };
    case 4:
      return { x: -1, y: 0, z: 0 };
    case 5:
      return { x: 1, y: 0, z: 0 };
    default:
      return null;
  }
}

function isOppositeFacing(facing1, facing2) {
  if (facing1 === 0 && facing2 === 1) return true;
  if (facing1 === 1 && facing2 === 0) return true;
  if (facing1 === 2 && facing2 === 3) return true;
  if (facing1 === 3 && facing2 === 2) return true;
  if (facing1 === 4 && facing2 === 5) return true;
  if (facing1 === 5 && facing2 === 4) return true;
  return false;
}

const HOPPER_RADIUS = 4;
const SCAN_INTERVAL = 60;

system.runInterval(() => {
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.ANTI_DUPE)) return;
  try {
    const containerTypes = ['minecraft:hopper', 'minecraft:dispenser', 'minecraft:dropper'];
    for (const player of realPlayers()) {
      if (!player.isValid) continue;
      const dim = player.dimension;
      try {
        if (!dim.isChunkLoaded(player.location)) continue;
      } catch {
        continue;
      }
      const { min, max } = dim.heightRange;
      const baseX = Math.floor(player.location.x);
      const baseY = Math.floor(player.location.y);
      const baseZ = Math.floor(player.location.z);
      const bottom = Math.max(min, baseY - HOPPER_RADIUS);
      const top = Math.min(max - 1, baseY + HOPPER_RADIUS);
      if (bottom > top) continue;

      const volume = new BlockVolume(
        { x: baseX - HOPPER_RADIUS, y: bottom, z: baseZ - HOPPER_RADIUS },
        { x: baseX + HOPPER_RADIUS, y: top, z: baseZ + HOPPER_RADIUS },
      );
      const list = dim.getBlocks(volume, { includeTypes: containerTypes }, true);

      for (const loc of list.getBlockLocationIterator()) {
        try {
          const block = dim.getBlock(loc);
          if (!block) continue;
          if (block.typeId === 'minecraft:hopper') {
            const inv = block.getComponent('minecraft:inventory');
            if (inv && inv.container) {
              const container = inv.container;
              for (let i = 0; i < container.size; i++) {
                const item = container.getItem(i);
                if (
                  item &&
                  (item.typeId.includes('bundle') ||
                    item.typeId === 'minecraft:bundle')
                ) {
                  DS.log(
                    `Anti-dupe: Removing bundle from hopper at ${block.x},${block.y},${block.z} near ${player.name}`,
                  );
                  container.setItem(i, undefined);
                }
              }
            }
          } else if (
            block.typeId === 'minecraft:dispenser' ||
            block.typeId === 'minecraft:dropper'
          ) {
            const inv = block.getComponent('minecraft:inventory');
            if (inv && inv.container) {
              const container = inv.container;
              const bundleSlots = [];
              for (let i = 0; i < container.size; i++) {
                const item = container.getItem(i);
                if (
                  item &&
                  (item.typeId.includes('bundle') ||
                    item.typeId === 'minecraft:bundle')
                ) {
                  bundleSlots.push(i);
                }
              }
              if (bundleSlots.length > 0) {
                const facing =
                  block.permutation.getState('facing_direction');
                const vec = getFacingDirectionVector(facing);
                if (vec) {
                  const adjBlock = dim.getBlock({
                    x: block.x + vec.x,
                    y: block.y + vec.y,
                    z: block.z + vec.z,
                  });
                  if (
                    adjBlock &&
                    (adjBlock.typeId === 'minecraft:dispenser' ||
                      adjBlock.typeId === 'minecraft:dropper')
                  ) {
                    const adjFacing =
                      adjBlock.permutation.getState('facing_direction');
                    if (isOppositeFacing(facing, adjFacing)) {
                      DS.log(
                        `Anti-dupe: Dispenser/Dropper dupe trap triggered near ${player.name}`,
                      );
                      for (const i of bundleSlots) {
                        container.setItem(i, undefined);
                      }
                      world.sendMessage(`§c${player.name} tried to dupe`);
                      block.setType('minecraft:air');
                      adjBlock.setType('minecraft:air');
                    }
                  }
                }
              }
            }
          }
        } catch {}
      }
    }
  } catch (e) {
    DS.log(`Anti-dupe scan error: ${e}`);
  }
}, SCAN_INTERVAL);