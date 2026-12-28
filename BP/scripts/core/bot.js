import { world } from '@minecraft/server';

const BOT_TAG = 'bedrockrelay:bot';
const BOT_NAME = /^BedrockRelay\d*$/i;

export function isBot(player) {
  try {
    return BOT_NAME.test(player.name) || player.hasTag(BOT_TAG);
  } catch {
    return false;
  }
}

export function realPlayers() {
  return world.getAllPlayers().filter((player) => player && !isBot(player));
}