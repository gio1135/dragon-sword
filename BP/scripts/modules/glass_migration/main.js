import { world, system, BlockPermutation, BlockTypes, BlockVolume } from '@minecraft/server';
import { realPlayers } from '../../core/bot.js';

const MAX_SCANNED_CHUNKS = 1000;
const scannedChunks = new Set();
const lastPlayerChunk = new Map();
let filter;

function getMigrationIncludeTypes() {
  const types = ['minecraft:unknown', 'minecraft:info_update', 'minecraft:info_update2'];
  for (const type of BlockTypes.getAll()) {
    const id = type.id;
    if (id.includes('connected_glass') || id.includes('32k:connected_') || id.includes('kwz:')) {
      types.push(id);
    }
  }
  return types;
}

function migrationFilter() {
  filter ??= { includeTypes: getMigrationIncludeTypes() };
  return filter;
}

function isOrphan(typeId) {
  return !BlockTypes.get(typeId);
}

const COLORS = [
  'white',
  'orange',
  'magenta',
  'light_blue',
  'yellow',
  'lime',
  'pink',
  'gray',
  'light_gray',
  'cyan',
  'purple',
  'blue',
  'brown',
  'green',
  'red',
  'black'
];

function getVanillaEquivalent(id) {
  if (id.includes('tinted_glass')) return 'minecraft:tinted_glass';

  const isPane = id.includes('pane');
  const type = isPane ? 'glass_pane' : 'glass';

  for (const color of COLORS) {
    if (id.includes(color)) {
      return `minecraft:${color}_stained_${type}`;
    }
  }

  return `minecraft:${type}`;
}

function shouldMigrate(id) {
  return (
    id === 'minecraft:info_update' ||
    id === 'minecraft:info_update2' ||
    id === 'minecraft:unknown' ||
    id.includes('connected_glass') ||
    id.includes('32k:connected_') ||
    id.includes('kwz:') ||
    isOrphan(id)
  );
}

function boxAround(dimension, center, radius) {
  const { min, max } = dimension.heightRange;
  const x = Math.floor(center.x);
  const y = Math.floor(center.y);
  const z = Math.floor(center.z);
  const bottom = Math.max(min, y - radius);
  const top = Math.min(max - 1, y + radius);
  if (bottom > top) return undefined;
  return new BlockVolume(
    { x: x - radius, y: bottom, z: z - radius },
    { x: x + radius, y: top, z: z + radius }
  );
}

function scanAndMigrate(dimension, center, radius = 8) {
  try {
    if (!dimension.isChunkLoaded(center)) return 0;
  } catch {
    return 0;
  }

  const volume = boxAround(dimension, center, radius);
  if (!volume) return 0;

  let converted = 0;
  try {
    const list = dimension.getBlocks(volume, migrationFilter(), true);
    for (const loc of list.getBlockLocationIterator()) {
      try {
        const block = dimension.getBlock(loc);
        if (!block) continue;
        const id = block.typeId;
        if (shouldMigrate(id)) {
          const targetId = getVanillaEquivalent(id);
          block.setPermutation(BlockPermutation.resolve(targetId));
          converted++;
        }
      } catch {}
    }
  } catch {}
  return converted;
}

system.runInterval(() => {
  for (const player of realPlayers()) {
    if (!player.isValid) continue;

    const cx = Math.floor(player.location.x / 16);
    const cz = Math.floor(player.location.z / 16);
    const key = `${player.dimension.id}:${cx},${cz}`;

    if (lastPlayerChunk.get(player.id) === key) continue;
    lastPlayerChunk.set(player.id, key);

    if (scannedChunks.has(key)) continue;
    if (scannedChunks.size >= MAX_SCANNED_CHUNKS) scannedChunks.clear();
    scannedChunks.add(key);

    scanAndMigrate(player.dimension, player.location, 8);
  }
}, 100);

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  lastPlayerChunk.delete(playerId);
});

world.beforeEvents.playerBreakBlock.subscribe((ev) => {
  const { block, player, dimension } = ev;
  const id = block.typeId;

  if (shouldMigrate(id)) {
    ev.cancel = true;

    const targetId = getVanillaEquivalent(id);
    const centerLoc = { x: block.location.x, y: block.location.y, z: block.location.z };

    system.run(() => {
      try {
        const currentBlock = dimension.getBlock(centerLoc);
        if (currentBlock) {
          currentBlock.setPermutation(BlockPermutation.resolve(targetId));
        }

        const count = scanAndMigrate(dimension, centerLoc, 16);
        if (player.isValid) {
          const total = count + 1;
          player.onScreenDisplay.setActionBar(`Converted ${total} glass block${total === 1 ? '' : 's'}`);
          player.playSound('random.orb');
        }
      } catch {}
    });
  }
});