import { DS } from '../../core/ds.js';
import { ClaimManager } from './manager.js';
import { PlayerPermissions, Claim } from './classes/data_model.js';
import { areaOf, cancelClaiming, findProblem, getSession, startClaim } from './claiming.js';
import { PermissionRegistry } from '../../core/permission_registry.js';

const isComplete = (claim) => Boolean(claim?.start && claim.end);

function claimLabel({ name, start, end }) {
  return `${name} (${Math.abs(start.x - end.x) + 1} x ${Math.abs(start.z - end.z) + 1})`;
}

export class ClaimUI {
  static openMainMenu(player, targetData = null) {
    const pd = targetData || ClaimManager.getOrCreatePlayer(player);
    pd.viewingClaim = false;

    const menu = DS.ui.menu(player, targetData ? `${targetData.name}'s claims` : 'Land claims');
    menu.header(`Claim blocks: ${pd.claimBlocks.amount}`);

    if (!targetData) {
      if (getSession(player)) menu.button('Cancel claiming', () => cancelClaiming(player));
      else menu.button('New claim', () => startClaim(player));
    }

    menu.header(`Claims: ${pd.claims.length} of ${ClaimManager.settings.maxClaimAmount}`);
    for (const claim of pd.claims) {
      if (!isComplete(claim)) continue;
      menu.button(claimLabel(claim), () => this.openClaimDetails(player, claim, targetData));
    }

    menu.spacer().toggle('Show other players\' claim particles', pd.showClaimParticles, (on) => {
      pd.showClaimParticles = on;
      ClaimManager.save();
    });

    if (targetData) menu.back(() => this.openOpPlayerManageMenu(player, targetData));
    menu.show();
  }

  static openReplaceClaimMenu(player) {
    const pd = ClaimManager.getOrCreatePlayer(player);
    const menu = DS.ui.menu(player, 'Delete a claim');
    menu.header(`Claim limit reached: ${ClaimManager.settings.maxClaimAmount}`);
    for (const claim of pd.claims) {
      if (!isComplete(claim)) continue;
      menu.button(claimLabel(claim), () => {
        this.deleteClaim(player, claim, null, {
          deleted: () => startClaim(player),
          canceled: () => this.openReplaceClaimMenu(player),
        });
      });
    }
    menu.back(() => this.openMainMenu(player)).show();
  }

  static openClaimDetails(player, claim, targetData = null) {
    DS.ui
      .menu(player, claim.name)
      .button('Config', () => this.openConfig(player, claim, targetData))
      .button('Global permissions', () => this.openGlobalPermissions(player, claim, targetData))
      .button('Player permissions', () => this.openPlayerList(player, claim, targetData))
      .button('Reset permissions', () => this.resetPermissions(player, claim, targetData))
      .button('Delete claim', () => this.deleteClaim(player, claim, targetData))
      .back(() => this.openMainMenu(player, targetData))
      .show();
  }

  static openConfig(player, claim, targetData = null) {
    const back = () => this.openClaimDetails(player, claim, targetData);
    DS.ui
      .menu(player, 'Config')
      .textField('Claim name', claim.name)
      .toggle('Show particles to others', claim.particlesEnabled)
      .toggle('Show title to others', claim.showTitle)
      .submit((newName, showParticles, showTitle) => {
        if (newName.trim() !== '') claim.name = newName;
        claim.particlesEnabled = showParticles;
        claim.showTitle = showTitle;
        ClaimManager.save();
        player.sendMessage('§aConfig updated');
        back();
      })
      .back(back)
      .show();
  }

  static openGlobalPermissions(player, claim, targetData = null) {
    const back = () => this.openClaimDetails(player, claim, targetData);
    const permissions = PermissionRegistry.getAll();
    const menu = DS.ui.menu(player, 'Global permissions');
    for (const perm of permissions) menu.toggle(perm.label, claim.permissions.get(perm.key));

    menu
      .submit((...values) => {
        permissions.forEach((perm, i) => claim.permissions.set(perm.key, values[i]));
        ClaimManager.save();
        player.sendMessage('§aGlobal permissions updated');
        back();
      })
      .back(back)
      .show();
  }

  static openPlayerList(player, claim, targetData = null) {
    const newest = new Map();
    for (const pData of ClaimManager.database) {
      const existing = newest.get(pData.name);
      if (!existing || (pData.lastSeen || 0) > (existing.lastSeen || 0)) newest.set(pData.name, pData);
    }

    const ownerId = targetData ? targetData.id : player.id;
    const others = [...newest.values()]
      .filter((pData) => pData.id !== ownerId)
      .sort((a, b) => a.name.localeCompare(b.name));

    const menu = DS.ui.menu(player, 'Player permissions');
    for (const pData of others) {
      menu.button(pData.name, () => {
        let pp = claim.playerPermissionsList.find((entry) => entry.id === pData.id);
        if (!pp) {
          pp = new PlayerPermissions(pData.id, pData.name);
          for (const { key } of PermissionRegistry.getAll()) {
            pp.set(key, claim.hasPermission(key, pData, ClaimManager.database));
          }
        }
        this.openPlayerSpecificPermissions(player, claim, pp, targetData);
      });
    }
    menu.back(() => this.openClaimDetails(player, claim, targetData)).show();
  }

  static openPlayerSpecificPermissions(player, claim, pp, targetData = null) {
    const back = () => this.openPlayerList(player, claim, targetData);
    const permissions = PermissionRegistry.getAll().filter((perm) => !perm.globalOnly);
    const isTrusted = claim.playerPermissionsList.some((entry) => entry.id === pp.id);

    const menu = DS.ui.menu(player, `${pp.name} permissions`);
    for (const perm of permissions) menu.toggle(perm.label, pp.get(perm.key));

    menu.submit((...values) => {
      permissions.forEach((perm, i) => pp.set(perm.key, values[i]));
      if (!claim.playerPermissionsList.some((entry) => entry.id === pp.id)) claim.addPlayerPermissions(pp);
      ClaimManager.save();
      player.sendMessage(`§aUpdated §f${pp.name}`);
      back();
    });
    if (isTrusted) {
      menu.button('Remove player', () => {
        claim.removePlayerPermissions(pp.id);
        ClaimManager.save();
        player.sendMessage(`§aRemoved §f${pp.name}`);
        back();
      });
    }
    menu.back(back).show();
  }

  static resetPermissions(player, claim, targetData = null) {
    const back = () => this.openClaimDetails(player, claim, targetData);
    DS.ui
      .menu(player, 'Reset permissions?')
      .header('Every trusted player is removed too')
      .button('Reset', () => {
        for (const perm of PermissionRegistry.getAll()) claim.permissions.set(perm.key, perm.defaultValue);
        claim.playerPermissionsList = [];
        ClaimManager.save();
        player.sendMessage('§aPermissions reset');
        back();
      })
      .button('Cancel', back)
      .show();
  }

  static deleteClaim(player, claim, targetData = null, next = {}) {
    const canceled = next.canceled ?? (() => this.openClaimDetails(player, claim, targetData));
    const deleted = next.deleted ?? (() => this.openMainMenu(player, targetData));
    DS.ui
      .menu(player, `Delete ${claim.name}?`)
      .button('Delete', () => {
        const pd = targetData || ClaimManager.getOrCreatePlayer(player);
        if (!pd.claims.includes(claim)) return;
        pd.removeClaim(claim);
        ClaimManager.rebuildCache();
        pd.claimBlocks.amount += areaOf(claim.start, claim.end);
        ClaimManager.save();
        player.sendMessage('§cClaim deleted');
        deleted();
      })
      .button('Cancel', canceled)
      .show();
  }

  static openAdminMenu(player) {
    DS.ui
      .menu(player, 'Land claim settings')
      .button('General settings', () => this.openAdminConfigMenu(player))
      .button('Disallowed blocks', () => this.openDisallowedBlocksMenu(player))
      .back(() => DS.events.emit('32k:admin_open', { player }))
      .show();
  }

  static openOpPlayerList(player) {
    const menu = DS.ui.menu(player, 'Manage players');
    ClaimManager.database.sort((a, b) => a.name.localeCompare(b.name));
    for (const pData of ClaimManager.database) {
      menu.button(pData.name, () => this.openOpPlayerManageMenu(player, pData));
    }
    menu.back(() => DS.events.emit('32k:admin_open', { player })).show();
  }

  static openOpPlayerManageMenu(player, targetData) {
    const payload = { player, targetData, buttons: [] };
    DS.events.emit('32k:op_player_manage_ui', payload);

    const menu = DS.ui
      .menu(player, targetData.name)
      .button(`Claims (${targetData.claims.length})`, () => this.openMainMenu(player, targetData));
    for (const { text, action } of payload.buttons) menu.button(text, () => action(this));
    menu
      .button('Delete data', () => this.deletePlayerData(player, targetData))
      .back(() => this.openOpPlayerList(player))
      .show();
  }

  static deletePlayerData(player, targetData) {
    DS.ui
      .menu(player, `Delete ${targetData.name}'s data?`)
      .header('Removes all claims and permissions')
      .button('Delete', () => {
        ClaimManager.deletePlayer(targetData.id);
        player.sendMessage(`§aDeleted data for §f${targetData.name}`);
        this.openOpPlayerList(player);
      })
      .button('Cancel', () => this.openOpPlayerManageMenu(player, targetData))
      .show();
  }

  static openAdminConfigMenu(player) {
    const settings = ClaimManager.settings;
    DS.ui
      .menu(player, 'General settings')
      .textField('Minimum claim size', settings.claimMinimumWidth)
      .textField('Claims per player', settings.maxClaimAmount)
      .textField('Claim blocks per hour', settings.hourlyClaimBlockPayment)
      .submit((...values) => {
        const [minSize, maxClaims, hourly] = values.map((value) => parseInt(value));
        if (isNaN(minSize) || isNaN(maxClaims) || isNaN(hourly)) {
          player.sendMessage('§cInvalid values entered');
          return;
        }
        settings.claimMinimumWidth = minSize;
        settings.maxClaimAmount = maxClaims;
        settings.hourlyClaimBlockPayment = hourly;
        ClaimManager.save();
        player.sendMessage('§aSettings updated');
        this.openAdminMenu(player);
      })
      .back(() => this.openAdminMenu(player))
      .show();
  }

  static openDisallowedBlocksMenu(player) {
    const settings = ClaimManager.settings;
    const list = settings.disallowedBlocks || [];
    const menu = DS.ui.menu(player, 'Disallowed blocks');
    menu.button('Add', () => this.openAddDisallowedBlockMenu(player)).spacer();
    for (const id of list) {
      menu.button(id, () => {
        DS.ui
          .menu(player, `Allow ${id}?`)
          .button('Allow', () => {
            settings.disallowedBlocks = list.filter((other) => other !== id);
            ClaimManager.save();
            player.sendMessage(`§aRemoved §f${id}§a from disallowed list`);
            this.openDisallowedBlocksMenu(player);
          })
          .button('Cancel', () => this.openDisallowedBlocksMenu(player))
          .show();
      });
    }
    menu.back(() => this.openAdminMenu(player)).show();
  }

  static openAddDisallowedBlockMenu(player) {
    const back = () => this.openDisallowedBlocksMenu(player);
    DS.ui
      .menu(player, 'Add disallowed block')
      .textField('Block or item id')
      .submit((text) => {
        const id = text.trim();
        if (!id) {
          player.sendMessage('§cInvalid ID');
          return;
        }
        const list = (ClaimManager.settings.disallowedBlocks ??= []);
        if (list.includes(id)) {
          player.sendMessage('§cAlready disallowed');
          return;
        }
        list.push(id);
        ClaimManager.save();
        player.sendMessage(`§aAdded §f${id}§a to disallowed list`);
        back();
      }, 'Add')
      .back(back)
      .show();
  }

  static openNewClaimMenu(player, start, end, area) {
    DS.ui
      .menu(player, 'Name your claim')
      .textField('Claim name')
      .toggle('Particles', true)
      .submit((name, particles) => {
        const problem = findProblem(player, start, end);
        if (problem) {
          player.sendMessage(problem);
          return;
        }

        const claim = new Claim(name.trim() ? name : `${player.name}'s Claim`, start, end);
        claim.particlesEnabled = particles;
        const pd = ClaimManager.getOrCreatePlayer(player);
        pd.claims.push(claim);
        ClaimManager.rebuildCache();
        pd.claimBlocks.amount -= area;
        ClaimManager.save();
        player.sendMessage(`§aClaim §f${claim.name}§a created. Cost §6${area}§a blocks`);
        player.playSound('random.levelup');
      }, 'Create claim')
      .show()
      .then((pressed) => {
        if (!pressed && player.isValid) player.sendMessage('§7Claim creation canceled');
      });
  }

  static openResizeConfirmMenu(player, claim, start, end, newArea) {
    const difference = newArea - areaOf(claim.start, claim.end);
    DS.ui
      .menu(player, `Resize ${claim.name}?`)
      .header(`${difference > 0 ? 'Cost' : 'Refund'}: ${Math.abs(difference)} blocks`)
      .button('Resize', () => {
        const problem = findProblem(player, start, end, claim);
        if (problem) {
          player.sendMessage(problem);
          return;
        }
        const cost = newArea - areaOf(claim.start, claim.end);
        claim.start = start;
        claim.end = end;
        ClaimManager.rebuildCache();
        ClaimManager.getOrCreatePlayer(player).claimBlocks.amount -= cost;
        ClaimManager.save();
        player.sendMessage('§aClaim resized successfully');
        player.playSound('random.levelup');
      })
      .button('Cancel', () => player.sendMessage('§7Resize canceled'))
      .show();
  }
}