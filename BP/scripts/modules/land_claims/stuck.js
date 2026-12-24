import { world, system } from '@minecraft/server';
import { ClaimManager } from './manager.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import { findNearestStandingY } from '../../core/safe_spot.js';

const AREA_PREFIX = '32k_stuck_';
const OUTWARD_STEPS = [2, 6, 12, 20, 32, 48];
const SIDE_STEPS = [0, 1, -1, 2, -2, 3, -3];
const HEIGHT_WEIGHT = 4;
const LOAD_LIMIT_TICKS = 200;

const searching = new Set();

function isClaimed(x, z) {
  return ClaimManager.getClaimsAt({ x, y: 0, z }).length > 0;
}

function columnsBeyond(edge, x, z) {
  for (const out of OUTWARD_STEPS) {
    const columns = [];
    for (const side of SIDE_STEPS) {
      const at = edge.axis === 'x'
        ? { x: edge.from + edge.sign * out, z: z + side }
        : { x: x + side, z: edge.from + edge.sign * out };
      if (!isClaimed(at.x, at.z)) columns.push(at);
    }
    if (columns.length > 0) return columns;
  }
  return [];
}

function findExits(claims, x, z) {
  const exits = [];
  for (const claim of claims) {
    const minX = Math.min(claim.start.x, claim.end.x);
    const maxX = Math.max(claim.start.x, claim.end.x);
    const minZ = Math.min(claim.start.z, claim.end.z);
    const maxZ = Math.max(claim.start.z, claim.end.z);
    for (const edge of [
      { axis: 'x', from: minX, sign: -1 },
      { axis: 'x', from: maxX, sign: 1 },
      { axis: 'z', from: minZ, sign: -1 },
      { axis: 'z', from: maxZ, sign: 1 },
    ]) {
      const columns = columnsBeyond(edge, x, z);
      if (columns.length === 0) continue;
      exits.push({ columns, distance: Math.hypot(columns[0].x - x, columns[0].z - z) });
    }
  }
  return exits.sort((a, b) => a.distance - b.distance);
}

function bestSpot(dimension, columns, x, y, z) {
  let best;
  for (const column of columns) {
    if (!dimension.isChunkLoaded({ x: column.x, y, z: column.z })) continue;
    const at = findNearestStandingY(dimension, column.x, y, column.z, best ? best.score / HEIGHT_WEIGHT : Infinity);
    if (at === undefined) continue;
    const score = Math.hypot(column.x - x, column.z - z) + Math.abs(at - y) * HEIGHT_WEIGHT;
    if (!best || score < best.score) best = { x: column.x, y: at, z: column.z, score };
  }
  return best;
}

async function bestUnloadedSpot(player, dimension, exits, x, y, z) {
  const areas = world.tickingAreaManager;
  const id = AREA_PREFIX + player.id;
  for (const { columns } of exits) {
    const xs = columns.map((column) => column.x);
    const zs = columns.map((column) => column.z);
    try {
      await Promise.race([
        areas.createTickingArea(id, {
          dimension,
          from: { x: Math.min(...xs) - 1, y, z: Math.min(...zs) - 1 },
          to: { x: Math.max(...xs) + 1, y, z: Math.max(...zs) + 1 },
        }),
        system.waitTicks(LOAD_LIMIT_TICKS),
      ]);
      const spot = bestSpot(dimension, columns, x, y, z);
      if (spot) return spot;
    } catch (err) {
      console.warn('STUCK: ' + err);
    } finally {
      try {
        areas.removeTickingArea(id);
      } catch {}
    }
  }
  return undefined;
}

export async function handleStuck(player) {
  const refuse = (message) => {
    player.sendMessage(message);
    player.playSound('note.bass');
  };
  if (searching.has(player.id)) return;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.LAND_CLAIMS)) {
    refuse('§cLand claims are disabled');
    return;
  }
  const dimension = player.dimension;
  const claims = dimension.id === 'minecraft:overworld' ? ClaimManager.getClaimsAt(player.location) : [];
  if (claims.length === 0) {
    refuse('§cYou are not inside a claim');
    return;
  }
  const playerId = player.id;
  const x = Math.floor(player.location.x);
  const y = Math.floor(player.location.y);
  const z = Math.floor(player.location.z);
  searching.add(playerId);
  try {
    const exits = findExits(claims, x, z);
    const spot =
      bestSpot(dimension, exits.flatMap((exit) => exit.columns), x, y, z) ??
      (await bestUnloadedSpot(player, dimension, exits, x, y, z));
    if (!player.isValid || player.dimension.id !== dimension.id) return;
    if (!spot) {
      refuse('§cNo safe spot found outside this claim');
      return;
    }
    player.teleport({ x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 }, { dimension, keepVelocity: false });
  } catch (err) {
    console.warn('STUCK: ' + err);
  } finally {
    searching.delete(playerId);
  }
}

system.runTimeout(() => {
  try {
    for (const area of world.tickingAreaManager.getAllTickingAreas()) {
      if (area.identifier.startsWith(AREA_PREFIX)) world.tickingAreaManager.removeTickingArea(area.identifier);
    }
  } catch {}
}, 10);