import { world, system } from '@minecraft/server';
import { ClaimManager } from './manager.js';
import { ClaimUI } from './ui.js';
import { FeatureFlags } from '../../core/feature_flags.js';

export const SHOVEL_ID = 'minecraft:golden_shovel';
const OVERWORLD = 'minecraft:overworld';
const CORNER_REACH = 8;
const CORNER_WIDTH = 0.6;
const CHECK_TICKS = 10;

const sessions = new Map();

export function areaOf(start, end) {
  return (Math.abs(start.x - end.x) + 1) * (Math.abs(start.z - end.z) + 1);
}

function blockUnder(player) {
  const { x, y, z } = player.location;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function budgetOf(player, claim) {
  const { amount } = ClaimManager.getOrCreatePlayer(player).claimBlocks;
  return claim ? amount + areaOf(claim.start, claim.end) : amount;
}

function findOverlap(start, end, ignored) {
  return ClaimManager.database.flatMap(({ claims }) => claims ?? [])
    .find((claim) => claim && claim !== ignored && claim.isOverlap(start, end));
}

export function fitCorner(anchor, location, minSize, maxArea) {
  const signX = location.x < anchor.x + 0.5 ? -1 : 1;
  const signZ = location.z < anchor.z + 0.5 ? -1 : 1;
  let width = Math.max(minSize, Math.abs(Math.floor(location.x) - anchor.x) + 1);
  let length = Math.max(minSize, Math.abs(Math.floor(location.z) - anchor.z) + 1);
  if (width * length > maxArea) {
    const scale = Math.sqrt(maxArea / (width * length));
    width = Math.max(minSize, Math.floor(width * scale));
    length = Math.min(length, Math.floor(maxArea / width));
    if (length < minSize) {
      length = minSize;
      width = Math.max(minSize, Math.floor(maxArea / minSize));
    }
  }
  return { x: anchor.x + signX * (width - 1), y: anchor.y, z: anchor.z + signZ * (length - 1) };
}

export function getSession(player) {
  return sessions.get(player.id);
}

export function getPreview(player) {
  const session = sessions.get(player.id);
  if (!session) return undefined;
  const start = session.anchor ?? blockUnder(player);
  const end = session.anchor
    ? fitCorner(start, player.location, ClaimManager.settings.claimMinimumWidth, budgetOf(player, session.claim))
    : start;
  return { start, end, claim: session.claim, blocked: findOverlap(start, end, session.claim) !== undefined };
}

export function cancelClaiming(player) {
  const session = sessions.get(player.id);
  if (!session) return;
  sessions.delete(player.id);
  player.sendMessage(session.claim ? '§7Resize canceled' : '§7Claim creation canceled');
  player.playSound('note.bass');
}

function holdsShovel(player) {
  const container = player.getComponent('minecraft:inventory')?.container;
  return container?.getItem(player.selectedSlotIndex)?.typeId === SHOVEL_ID;
}

export function startClaim(player) {
  const { settings } = ClaimManager;
  const pd = ClaimManager.getOrCreatePlayer(player);
  if (player.dimension.id !== OVERWORLD) {
    player.sendMessage('§cClaims can only be made in the overworld');
    return false;
  }
  if (!holdsShovel(player)) {
    player.sendMessage('§cHold a golden shovel to make a claim');
    return false;
  }
  if (pd.claims.length >= settings.maxClaimAmount) {
    ClaimUI.openReplaceClaimMenu(player);
    return false;
  }
  const smallest = settings.claimMinimumWidth ** 2;
  if (pd.claimBlocks.amount < smallest) {
    player.sendMessage(`§cNot enough claim blocks. The smallest claim costs §6${smallest}§c. You have §6${pd.claimBlocks.amount}`);
    return false;
  }
  sessions.set(player.id, {});
  player.sendMessage('§aStand where you want the first corner and use the golden shovel');
  player.playSound('random.orb');
  return true;
}

function startResize(player, claim, corner) {
  const anchor = {
    x: corner.x === claim.start.x ? claim.end.x : claim.start.x,
    y: Math.floor(player.location.y),
    z: corner.z === claim.start.z ? claim.end.z : claim.start.z,
  };
  sessions.set(player.id, { anchor, claim });
  player.sendMessage(`§aResizing §f${claim.name}§a. Stand where you want the new corner and use the golden shovel`);
  player.playSound('random.orb');
}

function lookedAtCorner(player) {
  if (player.dimension.id !== OVERWORLD) return undefined;
  const head = player.getHeadLocation();
  const view = player.getViewDirection();
  let hit;
  try {
    hit = player.getBlockFromViewDirection({ maxDistance: CORNER_REACH })?.block.location;
  } catch {}
  const reach = hit ? Math.hypot(hit.x + 0.5 - head.x, hit.y + 0.5 - head.y, hit.z + 0.5 - head.z) + 0.5 : CORNER_REACH;
  const flat = view.x ** 2 + view.z ** 2;
  let best;
  for (const claim of ClaimManager.getOrCreatePlayer(player).claims) {
    if (!claim?.start || !claim.end) continue;
    for (const x of new Set([claim.start.x, claim.end.x])) {
      for (const z of new Set([claim.start.z, claim.end.z])) {
        if (hit?.x === x && hit.z === z) return { claim, corner: { x, z } };
        if (flat < 0.0001) continue;
        const edgeX = x === Math.max(claim.start.x, claim.end.x) ? x + 1 : x;
        const edgeZ = z === Math.max(claim.start.z, claim.end.z) ? z + 1 : z;
        const distance = ((edgeX - head.x) * view.x + (edgeZ - head.z) * view.z) / flat;
        if (distance < 0 || distance > reach) continue;
        const miss = Math.hypot(head.x + view.x * distance - edgeX, head.z + view.z * distance - edgeZ);
        if (miss > CORNER_WIDTH || (best && miss >= best.miss)) continue;
        best = { claim, corner: { x, z }, miss };
      }
    }
  }
  return best;
}

export function markCorner(player) {
  const session = sessions.get(player.id);
  if (!session) return;

  if (!session.anchor) {
    const anchor = blockUnder(player);
    const overlap = findOverlap(anchor, anchor);
    if (overlap) {
      player.sendMessage(`§cThis spot is already claimed by §f${overlap.name}`);
      return;
    }
    session.anchor = anchor;
    player.sendMessage('§aFirst corner set. Walk to the opposite corner and use the golden shovel again');
    player.playSound('random.orb');
    return;
  }

  const { start, end } = getPreview(player);
  const problem = findProblem(player, start, end, session.claim);
  if (problem) {
    player.sendMessage(problem);
    return;
  }
  sessions.delete(player.id);
  const area = areaOf(start, end);
  if (session.claim) {
    ClaimUI.openResizeConfirmMenu(player, session.claim, start, end, area);
  } else {
    ClaimUI.openNewClaimMenu(player, start, end, area);
  }
}

export function findProblem(player, start, end, claim) {
  const pd = ClaimManager.getOrCreatePlayer(player);
  const { claimMinimumWidth: minSize, maxClaimAmount } = ClaimManager.settings;
  if (claim && !pd.claims.includes(claim)) return '§cClaim not found';
  if (!claim && pd.claims.length >= maxClaimAmount) return `§cYou reached the claim limit of §6${maxClaimAmount}`;
  if (Math.abs(start.x - end.x) + 1 < minSize || Math.abs(start.z - end.z) + 1 < minSize) {
    return `§cClaim too small. Minimum size is §6${minSize} by ${minSize}`;
  }
  const cost = areaOf(start, end) - (claim ? areaOf(claim.start, claim.end) : 0);
  if (cost > 0 && cost > pd.claimBlocks.amount) {
    return `§cNot enough claim blocks. Cost §6${cost}§c. You have §6${pd.claimBlocks.amount}`;
  }
  const overlap = findOverlap(start, end, claim);
  if (overlap) return `§cClaim overlaps with existing claim §f${overlap.name}`;
  return undefined;
}

export function useShovel(player, sneaking) {
  if (!sneaking) {
    if (sessions.has(player.id)) markCorner(player);
    else player.onScreenDisplay.setActionBar('Crouch and interact to open the claim menu');
    return;
  }
  const found = sessions.has(player.id) ? undefined : lookedAtCorner(player);
  if (found) startResize(player, found.claim, found.corner);
  else ClaimUI.openMainMenu(player);
}

system.runInterval(() => {
  if (sessions.size === 0) return;
  const enabled = FeatureFlags.isEnabled(FeatureFlags.FEATURES.LAND_CLAIMS);
  for (const player of world.getAllPlayers()) {
    const session = player && sessions.get(player.id);
    if (!session) continue;
    const removed = session.claim && !ClaimManager.getOrCreatePlayer(player).claims.includes(session.claim);
    if (!enabled || removed || player.dimension.id !== OVERWORLD || !holdsShovel(player)) cancelClaiming(player);
  }
}, CHECK_TICKS);

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  sessions.delete(playerId);
});