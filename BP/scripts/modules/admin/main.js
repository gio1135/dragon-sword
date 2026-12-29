import { system, world } from '@minecraft/server';
import { ObservableBoolean } from '@minecraft/server-ui';
import { DS } from '../../core/ds.js';
import { DimensionLock } from '../dimension_lock/main.js';
import { ServerLock } from './server_lock.js';

import { FeatureFlags } from '../../core/feature_flags.js';
import { openOfflineTridentKillerMenu } from '../offline_trident_killer/main.js';
import { MODULES } from '../../core/generated_registry.js';

const PACKS = [
  ['Bedrock advancements', '32k:open_advancements_admin'],
  ['Bedrock statistics', '32k:open_statistics_admin'],
  ['Dynamic lights', '32k:open_dynamic_lights_admin'],
  ['Holobuild', '32k:open_holobuild_admin'],
  ['Jade', '32k:open_jade_admin'],
  ['Nether boss', '32k:open_nether_boss_admin'],
  ['Villager news', '32k:open_vn'],
];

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

const PROBE_TICKS = 10;
const PROBE_ATTEMPTS = 20;
const present = new Set();
system.afterEvents.scriptEventReceive.subscribe(
  ({ id, message }) => {
    if (id === '32k:admin_opened') present.add(message);
  },
  { namespaces: ['32k'] },
);

function findPacks() {
  for (const [, event] of PACKS) {
    if (!present.has(event)) system.sendScriptEvent(event, '');
  }
}

let probes = 0;
const probing = system.runInterval(() => {
  if (probes++ >= PROBE_ATTEMPTS || present.size === PACKS.length) return system.clearRun(probing);
  findPacks();
}, PROBE_TICKS);

function openFeatureTogglesUI(player) {
  const flags = FeatureFlags.getFlags();
  const menu = DS.ui.menu(player, 'Feature toggles');
  for (const mod of MODULES) {
    if (!mod.featureToggle) continue;
    menu.toggle(mod.name, flags[mod.id], (on) => {
      FeatureFlags.setEnabled(mod.id, on);
      DS.events.emit('32k:claims_sync');
    });
  }
  menu.back(() => openAdminMenu(player)).show();
}

function openDimensionManagement(player) {
  DS.ui
    .menu(player, 'Dimension management')
    .toggle('Nether locked', DimensionLock.isNetherLocked(), (locked) => {
      if (locked !== DimensionLock.isNetherLocked()) DimensionLock.toggleNether();
    })
    .toggle('End locked', DimensionLock.isEndLocked(), (locked) => {
      if (locked !== DimensionLock.isEndLocked()) DimensionLock.toggleEnd();
    })
    .back(() => openAdminMenu(player))
    .show();
}

function purgeLegacyStructures(player) {
  try {
    const allIds = world.structureManager.getWorldStructureIds();
    const legacy = allIds.filter((id) => id.startsWith('slc:') || id.startsWith('ds_kits:') || (id.startsWith('32k:') && !id.startsWith('32k:nb_')));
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
  const menu = DS.ui.menu(player, 'Admin menu');

  // One global switch for admin UIs across all 32k packs. Packs read
  // `32k:features.admin_ui`. Default off unless enabled here.
  let adminUiEnabled = false;
  try { adminUiEnabled = FeatureFlags.getFlags()['admin_ui'] === true; } catch { adminUiEnabled = false; }
  const holobuildVisible = new ObservableBoolean(adminUiEnabled);
  menu
    .toggle('Admin UIs', adminUiEnabled, (on) => {
      FeatureFlags.setEnabled('admin_ui', on);
      syncAdminUI();
      holobuildVisible.setData(on);
    })
    .toggle('Server locked', ServerLock.isLocked(), (locked) => ServerLock.setLocked(locked));

  menu.header('Dragon sword');
  for (const mod of MODULES) {
    if (mod.adminUI) {
      const uis = Array.isArray(mod.adminUI) ? mod.adminUI : [mod.adminUI];
      for (const uiObj of uis) {
        menu.button(uiObj.label, () => uiObj.method(player));
      }
    }
  }
  menu
    .button('Offline trident killer', () => openOfflineTridentKillerMenu(player))
    .button('Dimension management', () => openDimensionManagement(player))
    .button('Feature toggles', () => openFeatureTogglesUI(player))
    .button('Purge legacy structures', () => purgeLegacyStructures(player));

  const packs = PACKS.filter(([, event]) => present.has(event));
  const optionsOf = (name) => (name === 'Holobuild' ? { visible: holobuildVisible } : {});
  if (packs.length) menu.header('Packs', packs.length === 1 ? optionsOf(packs[0][0]) : {});
  for (const [name, event] of packs) {
    menu.button(name, () => player.runCommand(`scriptevent ${event}`), optionsOf(name));
  }
  menu.show();
}