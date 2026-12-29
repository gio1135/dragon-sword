import { system, EntityComponentTypes, MolangVariableMap } from '@minecraft/server';
import { ClaimManager } from './manager.js';
import { PermissionTypes } from './classes/data_model.js';
import { SHOVEL_ID, getPreview, getSession } from './claiming.js';
import { realPlayers } from '../../core/bot.js';

const LINE_PARTICLE = '32k:claim_line';
const OUTLINE_RANGE = 48;
const SUBCHUNK = 16;
const OUTLINE_TICKS = 10;
const PREVIEW_TICKS = 4;
const FADE_SHARE = 0.5;
const OPACITY = 0.7;
const LINE_WIDTH = 0.04;
const CHUNK_LINE_WIDTH = 0.015;
const YELLOW = { red: 1, green: 0.9, blue: 0.2 };
const WHITE = { red: 1, green: 1, blue: 1 };
const GREEN = { red: 0.33, green: 1, blue: 0.33 };
const RED = { red: 1, green: 0.33, blue: 0.33 };

function drawLine(player, from, to, color, ticks, width = LINE_WIDTH) {
  const length = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
  if (length <= 0) return;
  const variables = new MolangVariableMap();
  variables.setFloat('half_length', length / 2);
  variables.setFloat('half_width', width);
  variables.setFloat('along_x', (to.x - from.x) / length);
  variables.setFloat('along_y', (to.y - from.y) / length);
  variables.setFloat('along_z', (to.z - from.z) / length);
  variables.setFloat('seconds', (ticks / 20) * (1 + FADE_SHARE));
  variables.setFloat('fade', (ticks / 20) * FADE_SHARE);
  variables.setFloat('opacity', OPACITY);
  variables.setFloat('line_r', color.red);
  variables.setFloat('line_g', color.green);
  variables.setFloat('line_b', color.blue);
  try {
    player.spawnParticle(
      LINE_PARTICLE,
      { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2, z: (from.z + to.z) / 2 },
      variables,
    );
  } catch (e) {}
}

system.runInterval(() => {
  for (const player of realPlayers()) {
    const preview = player.dimension.id === 'minecraft:overworld' && getPreview(player);
    if (preview) drawBox(player, preview, preview.blocked ? RED : GREEN, PREVIEW_TICKS);
  }
}, PREVIEW_TICKS);

system.runInterval(() => {
  const players = realPlayers()
    .filter((p) => p.dimension.id === 'minecraft:overworld');

  for (const player of players) {
    const playerData = ClaimManager.getOrCreatePlayer(player);
    if (!playerData) continue;
    const pLoc = player.location;

    let claimShovelOut = false;
    const inventory = player.getComponent(
      EntityComponentTypes.Inventory,
    )?.container;
    if (inventory) {
      const item = inventory.getItem(player.selectedSlotIndex);
      if (item?.typeId === SHOVEL_ID) {
        claimShovelOut = true;
      }
    }

    if (player.hasTag('debug_claims')) claimShovelOut = true;

    if (!claimShovelOut && !playerData.showClaimParticles) continue;

    const resizing = getSession(player)?.claim;
    ClaimManager.runInAllClaims((claim) => {
      if (!claim || !claim.start || !claim.end || claim === resizing) return;
      if (!isClaimNear(claim, pLoc)) return;

      showClaimParticles(player, claim, claimShovelOut);
    });
  }
}, OUTLINE_TICKS);

function isClaimNear(claim, pLoc) {
  const dx = Math.max(Math.min(claim.start.x, claim.end.x) - pLoc.x, 0, pLoc.x - Math.max(claim.start.x, claim.end.x));
  const dz = Math.max(Math.min(claim.start.z, claim.end.z) - pLoc.z, 0, pLoc.z - Math.max(claim.start.z, claim.end.z));
  return Math.hypot(dx, dz) <= OUTLINE_RANGE;
}

function showClaimParticles(player, claim, claimShovelOut) {
  const isOwner = claim.getOwnerData(ClaimManager.database)?.id === player.id;
  const canEnter = claim.hasPermission(
    PermissionTypes.ENTER_CLAIM,
    player,
    ClaimManager.database,
  );

  const playerData = ClaimManager.getOrCreatePlayer(player);
  let shouldRender = false;
  const debug = player.hasTag('debug_claims');
  const prefersOn = playerData && playerData.showClaimParticles;

  if (debug) {
    shouldRender = true;
  } else if (claimShovelOut && isOwner) {
    shouldRender = true;
  } else if ((claimShovelOut || prefersOn) && claim.particlesEnabled) {
    shouldRender = true;
  }

  if (shouldRender) {
    const color = isOwner ? GREEN : canEnter ? WHITE : RED;
    drawBox(player, claim, color, OUTLINE_TICKS);
  }
}

function chunkBordersBetween(min, max) {
  const borders = [];
  for (let border = (Math.floor(min / SUBCHUNK) + 1) * SUBCHUNK; border < max; border += SUBCHUNK) borders.push(border);
  return borders;
}

function drawBox(player, { start, end }, color, ticks) {
  const pLoc = player.location;
  const minX = Math.min(start.x, end.x);
  const maxX = Math.max(start.x, end.x) + 1;
  const minZ = Math.min(start.z, end.z);
  const maxZ = Math.max(start.z, end.z) + 1;
  const bottom = Math.floor(pLoc.y / SUBCHUNK) * SUBCHUNK;
  const top = (Math.floor((pLoc.y + 1.62) / SUBCHUNK) + 1) * SUBCHUNK;

  const drawWall = (min, max, center, wallDistance, at) => {
    if (wallDistance > OUTLINE_RANGE) return;
    const reach = Math.sqrt(OUTLINE_RANGE ** 2 - wallDistance ** 2);
    const from = Math.max(min, center - reach);
    const to = Math.min(max, center + reach);
    if (from >= to) return;
    for (let y = bottom; y <= top; y += SUBCHUNK) {
      drawLine(player, at(from, y), at(to, y), color, ticks);
    }
  };

  const drawPost = (x, z, postColor, width) => {
    if (Math.hypot(x - pLoc.x, z - pLoc.z) > OUTLINE_RANGE) return;
    drawLine(player, { x, y: bottom, z }, { x, y: top, z }, postColor, ticks, width);
  };

  for (const z of [minZ, maxZ]) {
    drawWall(minX, maxX, pLoc.x, Math.abs(z - pLoc.z), (x, y) => ({ x, y, z }));
    for (const x of [minX, maxX]) drawPost(x, z, color, LINE_WIDTH);
    for (const x of chunkBordersBetween(minX, maxX)) drawPost(x, z, YELLOW, CHUNK_LINE_WIDTH);
  }
  for (const x of [minX, maxX]) {
    drawWall(minZ, maxZ, pLoc.z, Math.abs(x - pLoc.x), (z, y) => ({ x, y, z }));
    for (const z of chunkBordersBetween(minZ, maxZ)) drawPost(x, z, YELLOW, CHUNK_LINE_WIDTH);
  }
}