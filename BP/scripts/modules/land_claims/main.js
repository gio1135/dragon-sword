import { world, system } from '@minecraft/server';
import { ClaimManager } from './manager.js';
import { SHOVEL_ID, useShovel } from './claiming.js';
import { FeatureFlags } from '../../core/feature_flags.js';
import './protection.js';
import './visuals.js';
import { isBot, realPlayers } from '../../core/bot.js';

const REPEAT_TICKS = 6;
const lastUse = new Map();

function onShovelUse(player) {
  const now = system.currentTick;
  const last = lastUse.get(player.id) ?? -REPEAT_TICKS;
  lastUse.set(player.id, now);
  if (now - last < REPEAT_TICKS) return;
  const sneaking = player.isSneaking;
  system.run(() => {
    if (player.isValid) useShovel(player, sneaking);
  });
}

world.beforeEvents.itemUse.subscribe((ev) => {
  if (ev.itemStack?.typeId !== SHOVEL_ID) return;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.LAND_CLAIMS)) return;
  ev.cancel = true;
  onShovelUse(ev.source);
});

world.beforeEvents.playerInteractWithBlock.subscribe((ev) => {
  if (ev.itemStack?.typeId !== SHOVEL_ID) return;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.LAND_CLAIMS)) return;
  ev.cancel = true;
  onShovelUse(ev.player);
});

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  lastUse.delete(playerId);
});

world.afterEvents.playerSpawn.subscribe(ev => {
if (!isBot(ev.player)) ClaimManager.getOrCreatePlayer(ev.player);
});

world.beforeEvents.playerBreakBlock.subscribe((ev) => {
  if (ev.itemStack?.typeId !== SHOVEL_ID) return;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.LAND_CLAIMS)) return;
  // Allow players to dig normally if they are not resizing
  ev.cancel = true;
});

system.runInterval(() => {
 const paymentAmount = ClaimManager.settings.hourlyClaimBlockPayment;
 if (paymentAmount <= 0) return;

 const TICKS_PER_HOUR = 72000;

 for (const player of realPlayers()) {
  const pd = ClaimManager.getOrCreatePlayer(player);
  if (!pd) continue;

  if (pd.outlawStatus && pd.outlawStatus.stage >= 2) continue;

  if (!pd.playtimeTicks) pd.playtimeTicks = 0;
  pd.playtimeTicks += 20;

  if (pd.playtimeTicks >= TICKS_PER_HOUR) {
   pd.claimBlocks.amount += paymentAmount;
   pd.playtimeTicks -= TICKS_PER_HOUR;

   player.sendMessage(`§aReceived §6${paymentAmount} §aclaim blocks`);
   player.playSound('random.levelup');
   ClaimManager.save();
  }
 }
}, 20);
