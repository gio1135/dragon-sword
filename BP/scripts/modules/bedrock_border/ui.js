import { DS } from '../../core/ds.js';
import { BedrockBorderManager } from './manager.js';
import { COLORS, DEFAULTS } from './constants.js';

const DIMENSION_NAMES = {
  overworld: 'Overworld',
  nether: 'Nether',
  end: 'End',
};

export const BedrockBorderUI = {
  openMenu: (player) => {
    if (player.commandPermissionLevel < 1) {
      player.playSound('random.pop');
      return;
    }

    const menu = DS.ui.menu(player, 'World border');
    for (const [dimension, name] of Object.entries(DIMENSION_NAMES)) {
      const { enabled, sizeChunks } = BedrockBorderManager.config[dimension];
      menu.button(`${name}: ${enabled ? `${sizeChunks} chunks` : 'Off'}`, () =>
        BedrockBorderUI.openDimensionSettings(player, dimension),
      );
    }
    menu.back(() => DS.events.emit('32k:admin_open', { player })).show();
  },

  openDimensionSettings: (player, dimension) => {
    const config = BedrockBorderManager.config[dimension];
    const name = DIMENSION_NAMES[dimension];

    DS.ui
      .menu(player, `${name} border`)
      .toggle('Enabled', config.enabled)
      .textField('Chunks from center', config.sizeChunks)
      .textField('Center X', config.centerX)
      .textField('Center Z', config.centerZ)
      .submit((enabled, sizeText, centerXText, centerZText) => {
        const sizeChunks = parseInt(sizeText);
        if (isNaN(sizeChunks) || sizeChunks < DEFAULTS.MIN_BORDER_SIZE_CHUNKS) {
          player.sendMessage(
            `${COLORS.ERROR}Invalid size. Must be at least ${DEFAULTS.MIN_BORDER_SIZE_CHUNKS} chunk(s)`,
          );
          return;
        }

        config.enabled = enabled;
        config.sizeChunks = sizeChunks;
        config.centerX = parseInt(centerXText) || 0;
        config.centerZ = parseInt(centerZText) || 0;
        BedrockBorderManager.saveConfig();
        player.sendMessage(`${COLORS.SUCCESS}${name} border updated`);
        BedrockBorderUI.openMenu(player);
      })
      .back(() => BedrockBorderUI.openMenu(player))
      .show();
  },
};