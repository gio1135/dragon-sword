import { system, EquipmentSlot, GameMode } from '@minecraft/server';
import { BreakBlockLogic } from './../mining_logic.js';
import { CheckCanHarvest, GetBlockCategory } from './../requirements.js';
import { IdToPos, DisplayActionBar, GetPlayerFeetPos } from './../utils.js';
import { highlightManager } from './../highlight.js';
import { CheckModeActive, ValidateMining } from './validation_handler.js';
import { HandleDurability } from './tool_handler.js';
import { DS } from '../../../core/ds.js';

const PENDING_STAT_BREAKS = new Map();
let statFlushScheduled = false;

function oreFamily(typeId) {
  if (!typeId?.includes("_ore")) return typeId;
  const base = typeId
    .replace("minecraft:", "")
    .replace(/^lit_/, "")
    .replace(/^deepslate_/, "")
    .replace(/^lit_deepslate_/, "");
  return `ore:${base}`;
}

function oreTypesMatch(a, b) {
  return oreFamily(a) === oreFamily(b);
}

function recordVeinMined(playerId, typeId) {
  if (!playerId || !typeId) return;
  let counts = PENDING_STAT_BREAKS.get(playerId);
  if (!counts) {
    counts = {};
    PENDING_STAT_BREAKS.set(playerId, counts);
  }
  counts[typeId] = (counts[typeId] ?? 0) + 1;
  if (!statFlushScheduled) {
    statFlushScheduled = true;
    system.run(flushVeinMinedStats);
  }
}

function flushVeinMinedStats() {
  statFlushScheduled = false;
  if (PENDING_STAT_BREAKS.size === 0) return;
  for (const [playerId, counts] of PENDING_STAT_BREAKS.entries()) {
    try {
      system.sendScriptEvent(
        '32k:stats_block_break',
        JSON.stringify({ playerId, counts }),
      );
    } catch {}
  }
  PENDING_STAT_BREAKS.clear();
}

export function RunChainBreak2(
  player,
  blockList,
  targetTypeId,
  magnetPos,
  initialCount = null,
) {
  const gravityBlocks = [
    'minecraft:gravel',
    'minecraft:sand',
    'minecraft:red_sand',
    'minecraft:suspicious_sand',
    'minecraft:suspicious_gravel',
  ];
  const isGravity = gravityBlocks.includes(targetTypeId) || targetTypeId.includes('concrete_powder');

  const topDownBlocks = [
    'minecraft:clay',
    'minecraft:snow_layer',
    'minecraft:twisting_vines',
    'minecraft:vine',
    'minecraft:soul_sand',
  ];
  const isTopDown = topDownBlocks.includes(targetTypeId);
  const isDownUp = targetTypeId === 'minecraft:weeping_vines';

  if (isTopDown || isDownUp) {
    blockList.sort((a, b) => {
      const yA = parseInt(a.split(',')[1], 10);
      const yB = parseInt(b.split(',')[1], 10);
      return isTopDown ? yB - yA : yA - yB;
    });
  }

  let session = highlightManager.sessions.get(player.id);
  if (session) {
    session.isGravity = isGravity;
  }

  if (!session || session.isStopped) return;

  if (initialCount === null) initialCount = blockList.length;
  session.isMining = true;

  if (!CheckModeActive(player)) {
    return StopMining(player, session);
  }

  if (!ValidateMining(player, targetTypeId)) {
    return StopMining(player, session);
  }

  if (blockList.length === 0) {
    return FinishMining(player, session, initialCount);
  }

  ProcessMiningStep(player, blockList, targetTypeId, magnetPos, initialCount);
}

export function ProcessMiningStep(
  player,
  blockList,
  targetTypeId,
  magnetPos,
  initialCount,
) {
  const session = highlightManager.sessions.get(player.id);
  if (!session || session.isStopped) return;

  const remainingInList = blockList.length - session.currentIndex;
  const blocksToBreak = session.isGravity ? remainingInList : Math.min(remainingInList, 12);

  system.run(() => {
    if (!player.isValid) return;

    if (player.selectedSlotIndex !== session.startSlot) {
      return StopMining(player, session);
    }

    DisplayActionBar(player, {
      type: 'mining',
      current: session.currentIndex,
      max: initialCount,
    });

    for (let i = 0; i < blocksToBreak; i++) {
      if (!session || session.isStopped) break;
      if (session.currentIndex >= blockList.length) break;

      const equipment = player.getComponent('minecraft:equippable');
      const tool = equipment?.getEquipment(EquipmentSlot.Mainhand);

      if (session.isStandard !== true) {
        const req = CheckCanHarvest(targetTypeId, tool);
        if (
          req.requiredTier > 0 &&
          (!tool || !tool.hasComponent('minecraft:durability'))
        ) {
          return StopMining(player, session);
        }
      }

      ExecuteSingleBreak(player, blockList, targetTypeId, magnetPos);

      if (session.isStopped) break;
    }

    if (session.currentIndex < blockList.length) {
      system.runTimeout(() => {
        RunChainBreak2(
          player,
          blockList,
          targetTypeId,
          magnetPos,
          initialCount,
        );
      }, 1);
    } else {
      FinishMining(player, session, initialCount);
    }
  });
}

export function ExecuteSingleBreak(player, blockList, targetTypeId, magnetPos) {
  const session = highlightManager.sessions.get(player.id);
  const locId = blockList[session.currentIndex++];
  if (!locId) return;

  highlightManager.removeBlockHighlight(player.id, locId);

  const currentBlockPos = IdToPos(locId);
  const block = player.dimension.getBlock(currentBlockPos);
  if (!block) return;

  if (GetBlockCategory(block.typeId) === "ores"
    ? !oreTypesMatch(block.typeId, targetTypeId)
    : block.typeId !== targetTypeId) return;

  if (!DS.claims.hasPermission(currentBlockPos, player, 'breakBlocks')) {
    return StopMining(player, session);
  }

  const lightEnt = session.lightsMap?.get(locId);
  if (lightEnt?.isValid)
    try {
      lightEnt.remove();
    } catch (e) {}

  const minedTypeId = block.typeId;
  if (player.getGameMode() === GameMode.creative) {
    player.dimension.setBlockType(currentBlockPos, 'minecraft:air');
    recordVeinMined(player.id, minedTypeId);
  } else {
    const equipment = player.getComponent('minecraft:equippable');
    let currentTool = equipment?.getEquipment(EquipmentSlot.Mainhand);

    const check = CheckCanHarvest(block.typeId, currentTool);

    if (!check.allowed) {
      return StopMining(player, session);
    }

    if (currentTool && currentTool.hasComponent('minecraft:durability')) {
      const dur = currentTool.getComponent('minecraft:durability');
      const remainingDur = dur.maxDurability - dur.damage;

      if (remainingDur <= 1) {
        player.playSound('note.bass');
        return StopMining(player, session);
      }

      const dropPos = GetPlayerFeetPos(player, magnetPos);
      BreakBlockLogic(
        player,
        player.dimension,
        currentBlockPos,
        block.typeId,
        currentTool,
        dropPos,
      );
      recordVeinMined(player.id, minedTypeId);

      HandleDurability(player, currentTool, equipment);

      const toolAfterBreak = equipment.getEquipment(EquipmentSlot.Mainhand);
      if (!toolAfterBreak) {
        return StopMining(player, session);
      }
    } else {
      const dropPos = GetPlayerFeetPos(player, magnetPos);
      BreakBlockLogic(
        player,
        player.dimension,
        currentBlockPos,
        block.typeId,
        currentTool,
        dropPos,
      );
      recordVeinMined(player.id, minedTypeId);
    }
  }
}

export function FinishMining(player, session, initialCount) {
  DisplayActionBar(player, { type: 'finish', max: initialCount });
  if (session) {
    session.isMining = false;
  }
  highlightManager.clearHighlights(player);
  highlightManager.sessions.delete(player.id);
}

export function StopMining(player, session) {
  if (!session || session.isStopped) return;

  session.isStopped = true;
  session.isMining = false;

  if (session.queue) session.queue.length = 0;
  if (session.blockSet) session.blockSet.clear();

  highlightManager.clearHighlights(player);
  highlightManager.sessions.delete(player.id);

  DisplayActionBar(player, { type: 'stop' });
}