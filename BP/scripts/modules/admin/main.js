import { system, world } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { DimensionLock } from '../dimension_lock/main.js';
import { ServerLock } from './server_lock.js';

import { FeatureFlags } from '../../core/feature_flags.js';
import { openOfflineTridentKillerMenu } from '../offline_trident_killer/main.js';
import { MODULES } from '../../core/generated_registry.js';

function syncAdminUI() {
  try {
    world.getDynamicProperty(FeatureFlags.KEY);
    system.sendScriptEvent('32k:admin_ui_sync', FeatureFlags.getFlags()['admin_ui'] === true ? '1' : '0');
  } catch {
  }
}

system.afterEvents.scriptEventReceive.subscribe(
  ({ id }) => {
    if (id === '32k:admin_ui_request') system.run(syncAdminUI);
  },
  { namespaces: ['32k'] },
);
system.run(syncAdminUI);

async function openFeatureTogglesUI(player) {
  const flags = FeatureFlags.getFlags();
  const form = DS.ui.modal('Feature toggles');

  const toggles = [];
  for (const mod of MODULES) {
    if (mod.featureToggle) {
      form.toggle(mod.name, flags[mod.id]);
      toggles.push(mod.id);
    }
  }

  const res = await form.submit().show(player);
  if (res.canceled) {
    DS.events.emit('32k:admin_open', { player });
    return;
  }

  for (let i = 0; i < toggles.length; i++) {
    FeatureFlags.setEnabled(toggles[i], res.formValues[i]);
  }

  DS.events.emit('32k:claims_sync');
  player.sendMessage('§aFeature flags updated');
}

function openDimensionManagement(player) {
  const netherLocked = DimensionLock.isNetherLocked();
  const endLocked = DimensionLock.isEndLocked();
  const C = DS.config.Colors;

  DS.ui
    .action('Dimension management')
    .button(netherLocked ? 'Unlock nether' : 'Lock nether', () => {
      const newVal = DimensionLock.toggleNether();
      player.sendMessage(
        newVal
          ? `${C.Red}Nether is now locked`
          : `${C.Green}Nether is now unlocked`,
      );
      system.run(() => openDimensionManagement(player));
    })
    .button(endLocked ? 'Unlock end' : 'Lock end', () => {
      const newVal = DimensionLock.toggleEnd();
      player.sendMessage(
        newVal
          ? `${C.Red}The end is now locked`
          : `${C.Green}The end is now unlocked`,
      );
      system.run(() => openDimensionManagement(player));
    })
    .back(() => {
      openAdminMenu(player);
    })
    .show(player);
}

function purgeLegacyStructures(player) {
  try {
    const allIds = world.structureManager.getWorldStructureIds();
    const legacy = allIds.filter((id) => id.startsWith('slc:') || id.startsWith('ds_kits:') || id.startsWith('32k:'));
    if (!legacy.length) {
      player.sendMessage('§eNo legacy structures found in world database');
      return;
    }
    player.sendMessage(`§ePurging ${legacy.length} legacy structures in background`);
    let index = 0;
    let ticks = 0;
    const intervalHandle = system.runInterval(() => {
      try {
        const start = Date.now();
        while (index < legacy.length && Date.now() - start < 25) {
          try {
            world.structureManager.delete(legacy[index]);
          } catch {
          }
          index++;
        }
        ticks++;
        if (ticks % 20 === 0 && index < legacy.length) {
          player.sendMessage(`§ePurged ${index}/${legacy.length} legacy structures`);
        }
        if (index >= legacy.length) {
          system.clearRun(intervalHandle);
          player.sendMessage(`§aPurged ${legacy.length} legacy structures from world database`);
        }
      } catch {
        system.clearRun(intervalHandle);
      }
    }, 1);
  } catch {
    player.sendMessage('§cFailed to purge legacy structures');
  }
}

DS.events.on('32k:admin_open', (data) => {
  const { player } = data;
  if (player.commandPermissionLevel < 1) return;
  openAdminMenu(player);
});

function openAdminMenu(player) {
  if (player.commandPermissionLevel < 1) return;
  const serverLocked = ServerLock.isLocked();
  const C = DS.config.Colors;

  const ui = DS.ui.action('Admin menu');

  // One global switch for admin UIs across all 32k packs. Packs read
  // `32k:features.admin_ui`. Default off unless enabled here.
  let adminUiEnabled = false;
  try { adminUiEnabled = FeatureFlags.getFlags()['admin_ui'] === true; } catch { adminUiEnabled = false; }
  ui.button(adminUiEnabled ? 'Admin UIs: ON' : 'Admin UIs: OFF', () => {
    FeatureFlags.setEnabled('admin_ui', !adminUiEnabled);
    syncAdminUI();
    system.run(() => openAdminMenu(player));
  });

  for (const mod of MODULES) {
    if (mod.adminUI) {
      const uis = Array.isArray(mod.adminUI) ? mod.adminUI : [mod.adminUI];
      for (const uiObj of uis) {
        ui.button(uiObj.label, () => uiObj.method(player));
      }
    }
  }

  ui.button('Offline trident killer', () => {
    openOfflineTridentKillerMenu(player);
  })
    .button('Dimension management', () => {
      openDimensionManagement(player);
    })
    .button('Feature toggles', () => {
      openFeatureTogglesUI(player);
    })
    .button('Bedrock advancements', () => {
      player.runCommand('scriptevent 32k:open_advancements_admin');
    })
    .button('Bedrock statistics', () => {
      player.runCommand('scriptevent 32k:open_statistics_admin');
    })
    .button('Dynamic lights', () => {
      player.runCommand('scriptevent 32k:open_dynamic_lights_admin');
    });
  if (adminUiEnabled) {
    ui.button('Holobuild', () => {
      player.runCommand('scriptevent 32k:open_holobuild_admin');
    });
  }
  ui.button('Jade', () => {
    player.runCommand('scriptevent 32k:open_jade_admin');
  })
    .button('Villager news settings', () => {
      player.runCommand('scriptevent 32k:open_vn');
    })
    .button('Purge legacy structures', () => {
      purgeLegacyStructures(player);
    })
    .button(serverLocked ? 'Unlock server' : 'Lock server', () => {
      const newVal = ServerLock.toggle();
      player.sendMessage(
        newVal
          ? `${C.Red}Server is now LOCKED`
          : `${C.Green}Server is now UNLOCKED`,
      );
      system.run(() => openAdminMenu(player));
    })
    .show(player);
}