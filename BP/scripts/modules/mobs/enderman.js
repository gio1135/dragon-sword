import { system, world } from '@minecraft/server';
import { isBot, realPlayers } from '../../core/bot.js';

system.runInterval(() => {
  const seenEndermen = new Set();
  for (const player of realPlayers()) {
    if (!player.isValid) continue;
    const dimension = player.dimension;
    let endermen;
    try {
      endermen = dimension.getEntities({
        type: 'minecraft:enderman',
        location: player.location,
        maxDistance: 32,
      });
    } catch {
      continue;
    }

    for (const enderman of endermen) {
      if (!enderman.isValid) continue;
      if (seenEndermen.has(enderman.id)) continue;
      seenEndermen.add(enderman.id);

      const healthComp = enderman.getComponent('minecraft:health');
      if (!healthComp) continue;

      if (healthComp.currentValue <= 30) {
        const ridingComp = enderman.getComponent('minecraft:riding');
        if (ridingComp && ridingComp.entityRidingOn) continue;

        const players = dimension.getPlayers({
          location: enderman.location,
          maxDistance: 32,
        }).filter((player) => !isBot(player));
        if (players.length > 0) {
          const target = players[0];

          const dx = target.location.x - enderman.location.x;
          const dz = target.location.z - enderman.location.z;
          const dist = Math.sqrt(dx * dx + dz * dz);

          if (dist > 4) {
            const currentTick = system.currentTick;
            const lastTp = enderman.getDynamicProperty('lastAggroTpTick') || 0;

            if (currentTick - lastTp > 40) {
              const dirX = dx / dist;
              const dirZ = dz / dist;

              const tpLoc = {
                x: target.location.x - dirX * 2,
                y: target.location.y,
                z: target.location.z - dirZ * 2,
              };

              try {
                enderman.teleport(tpLoc, {
                  dimension: dimension,
                  facingLocation: target.location,
                });
                dimension.spawnParticle('minecraft:endrod', enderman.location);
                dimension.playSound('mob.endermen.portal', enderman.location);
                enderman.setDynamicProperty('lastAggroTpTick', currentTick);
              } catch (e) {}
            }
          }
        }
      }
    }
  }
}, 20);
