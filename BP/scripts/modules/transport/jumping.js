import { world, system } from '@minecraft/server';
import { FeatureFlags } from '../../core/feature_flags.js';
import { isBot, realPlayers } from '../../core/bot.js';

const PUSH_PER_LEVEL = 0.05;
const MAX_LEVELS = 5;
const MAX_EFFECT_TICKS = 20000000;
const JOIN_GRACE_TICKS = 20;
const SAME_EFFECT_TICKS = 40;

const boosted = new Map();
const joinedAt = new Map();
const wasOnGround = new Set();

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (initialSpawn && !isBot(player)) joinedAt.set(player.id, system.currentTick);
});

world.afterEvents.effectAdd.subscribe(({ entity, effect }) => {
  try {
    if (!entity?.isValid || entity.typeId !== 'minecraft:player') return;
    if (effect.typeId.replace('minecraft:', '') !== 'jump_boost') return;
    const now = system.currentTick;
    if (now - (joinedAt.get(entity.id) ?? -JOIN_GRACE_TICKS) < JOIN_GRACE_TICKS) return;
    const { amplifier } = effect;
    const duration = effect.duration > 0 ? Math.min(effect.duration, MAX_EFFECT_TICKS) : MAX_EFFECT_TICKS;
    const own = boosted.get(entity.id);
    if (own?.amplifier === amplifier && Math.abs(now + duration - own.endsAt) <= SAME_EFFECT_TICKS) return;
    if (amplifier >= 255) return;
    boosted.set(entity.id, { amplifier: amplifier + 1, endsAt: now + duration });
    entity.addEffect('jump_boost', duration, { amplifier: amplifier + 1 });
  } catch (err) {
    console.warn('JUMP BOOST: ' + err);
  }
}, { entityTypes: ['minecraft:player'] });

function pushForward(player) {
  const speed = player.getEffect('speed');
  const jump = player.getEffect('jump_boost');
  if (!speed && !jump) return;
  if (!FeatureFlags.isEnabled(FeatureFlags.FEATURES.SPRINT_JUMP)) return;
  const levels = Math.min(MAX_LEVELS, (speed ? speed.amplifier + 1 : 0) + (jump ? Math.max(1, jump.amplifier) * 0.5 : 0));
  const yaw = (player.getRotation().y * Math.PI) / 180;
  player.applyImpulse({
    x: -Math.sin(yaw) * levels * PUSH_PER_LEVEL,
    y: 0,
    z: Math.cos(yaw) * levels * PUSH_PER_LEVEL,
  });
}

system.runInterval(() => {
  for (const player of realPlayers()) {
    try {
      if (player.isOnGround) {
        wasOnGround.add(player.id);
        continue;
      }
      if (!wasOnGround.delete(player.id)) continue;
      if (!player.isJumping || !player.isSprinting || player.isFlying || player.isGliding || player.isInWater) continue;
      if (player.getComponent('minecraft:riding')) continue;
      pushForward(player);
    } catch {}
  }
}, 1);

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  boosted.delete(playerId);
  joinedAt.delete(playerId);
  wasOnGround.delete(playerId);
});