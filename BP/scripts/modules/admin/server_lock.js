import { world, system } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { isBot, realPlayers } from '../../core/bot.js';

export class ServerLock {
  static get PROPERTY_ID() {
    return '32k:server_locked';
  }

  static isLocked() {
    const val = world.getDynamicProperty(this.PROPERTY_ID);
    return val === true;
  }

  static setLocked(locked) {
    world.setDynamicProperty(this.PROPERTY_ID, locked);
    if (locked) {
      this.kickNonOps();
    }
  }

  static toggle() {
    const newState = !this.isLocked();
    this.setLocked(newState);
    return newState;
  }

  static initialize() {
    world.afterEvents.playerSpawn.subscribe((ev) => {
      if (ev.player && ev.player.isValid && !isBot(ev.player)) {
        this.checkPlayer(ev.player, 0);
      }
    });
  }

  static isPlayerOp(player) {
    if (
      player.hasTag('admin') ||
      player.hasTag('staff') ||
      player.hasTag('operator')
    ) {
      return true;
    }

    let isOp = false;
    if (player.isOp && typeof player.isOp === 'function') {
      isOp = player.isOp();
    } else {
      isOp = player.commandPermissionLevel >= 1;
    }

    return isOp;
  }

  static checkPlayer(player, attempt = 0) {
    if (!this.isLocked()) return;

    if (this.isPlayerOp(player)) {
      return;
    }

    if (attempt < 3) {
      if (attempt === 0)
        player.sendMessage(
          '§e[ServerLock] Server is LOCKED. Verifying admin status..',
        );

      system.runTimeout(() => {
        if (player.isValid) this.checkPlayer(player, attempt + 1);
      }, 40);
      return;
    }

    this.kick(player);
  }

  static kickNonOps() {
    const players = realPlayers();
    for (const player of players) {
      if (!this.isPlayerOp(player)) {
        this.kick(player);
      }
    }
  }

  static kick(player) {
    try {
      player.runCommand(
        `kick "${player.name}" §cServer is in LOCKDOWN MODE. Only Operators may join.`,
      );
    } catch (e) {
      DS.log(`Failed to kick ${player.name}: ${e}`);
    }
  }
}

ServerLock.initialize();