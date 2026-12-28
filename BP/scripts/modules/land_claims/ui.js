import { world, system } from '@minecraft/server';
import { DS } from '../../core/ds.js';
import { ClaimManager } from './manager.js';
import { PermissionTypes, PlayerPermissions, Claim } from './classes/data_model.js';
import { areaOf, cancelClaiming, findProblem, getSession, startClaim } from './claiming.js';
import { PermissionRegistry } from '../../core/permission_registry.js';

export class ClaimUI {
static openMainMenu(player, targetData = null) {
 const pd = targetData || ClaimManager.getOrCreatePlayer(player);
 pd.viewingClaim = false;

 const title = targetData ? `Manage §e${targetData.name}'s§r claims` : 'Land claims';

 const hourly = ClaimManager.settings.hourlyClaimBlockPayment;
 let desc = `§6Claims §e${pd.claims.length}§6 of §e${ClaimManager.settings.maxClaimAmount}\n§6Claim blocks §e${pd.claimBlocks.amount}`;

 if (hourly > 0) {
 const now = Date.now();
 const diff = now - pd.lastClaimBlockPayment;
 const remainingMs = 3600000 - diff;
 const remainingMins = Math.ceil(remainingMs / 60000);

 if (remainingMins > 0) {
  desc += `\n§7Next payment in §e${remainingMins}m`;
 } else {
  desc += `\n§aPayment due soon`;
 }
 }

 const form = DS.ui.action(title, desc);

 if (!targetData) {
 if (getSession(player)) form.button('Cancel claiming', () => cancelClaiming(player));
 else form.button('New claim', () => startClaim(player));
 }

 for (const claim of pd.claims) {
 if (!claim || !claim.start || !claim.end) continue;
 const dx = Math.abs(claim.start.x - claim.end.x) + 1;
 const dz = Math.abs(claim.start.z - claim.end.z) + 1;
 const area = dx * dz;

 form.button(`${claim.name}§r\n${area} blocks`, () => {
  this.openClaimDetails(player, claim, targetData);
 });
 }

  form.button('Player settings', () => {
    this.openPlayerSettings(player, pd, targetData);
  });

  form.show(player).then(res => {
  if (res.canceled && targetData) this.openOpPlayerManageMenu(player, targetData);
 });
}

static openReplaceClaimMenu(player) {
 const pd = ClaimManager.getOrCreatePlayer(player);
 const form = DS.ui.action(
 'Delete a claim',
 `You reached the claim limit of §e${ClaimManager.settings.maxClaimAmount}§r. Choose a claim to delete to make room for a new one`,
 );
 for (const claim of pd.claims) {
 if (!claim || !claim.start || !claim.end) continue;
 form.button(`${claim.name}§r\n${areaOf(claim.start, claim.end)} blocks`, () => {
  this.deleteClaim(player, claim, null, {
  deleted: () => startClaim(player),
  canceled: () => this.openReplaceClaimMenu(player),
  });
 });
 }
 form.show(player).then(res => {
 if (res.canceled) this.openMainMenu(player);
 });
}

static openClaimDetails(player, claim, targetData = null) {
 const dx = Math.abs(claim.start.x - claim.end.x) + 1;
 const dz = Math.abs(claim.start.z - claim.end.z) + 1;
 const area = dx * dz;

 DS.ui.action(claim.name, `§6Area §e${area} §6blocks §7(${dx}x${dz})`)
 .button('Config', () => this.openConfig(player, claim, targetData))
 .button('Global permissions', () => this.openGlobalPermissions(player, claim, targetData))
 .button('Player permissions', () => this.openPlayerList(player, claim, targetData))
 .button('Reset permissions', () => this.resetPermissions(player, claim, targetData))
 .button('Delete claim', () => this.deleteClaim(player, claim, targetData))
 .show(player).then(res => {
  if (res.canceled) this.openMainMenu(player, targetData);
 });
}

static openPlayerSettings(player, pd, targetData = null) {
  DS.ui.modal('Player settings')
  .toggle('Show other players\' claim particles', pd.showClaimParticles)
  .submit(response => {
    if (response.canceled) {
      this.openMainMenu(player, targetData);
      return;
    }
    const [showClaimParticles] = response.formValues;
    pd.showClaimParticles = showClaimParticles;
    ClaimManager.save();
    player.sendMessage('§aSettings updated');
    this.openMainMenu(player, targetData);
  })
  .show(player);
}

static openConfig(player, claim, targetData = null) {
 DS.ui.modal('Config')
 .textField('Claim name', 'Enter claim name', claim.name)
 .toggle('Show particles to others', claim.particlesEnabled)
 .toggle('Show title to others', claim.showTitle)
 .submit(response => {
  if (response.canceled) {
  this.openClaimDetails(player, claim, targetData);
  return;
  }
  const [newName, showParticles, showTitle] = response.formValues;

  if (claim.name !== newName && newName.trim() !== '') {
  claim.name = newName;
  player.sendMessage(`§aRenamed to §f${claim.name}`);
  }
  claim.particlesEnabled = showParticles;
  claim.showTitle = showTitle;
  ClaimManager.save();
  player.sendMessage('§aConfig updated');
  this.openClaimDetails(player, claim, targetData);
 })
 .show(player);
}

static openGlobalPermissions(player, claim, targetData = null) {
 const form = DS.ui.modal('Global permissions');

 const permissions = PermissionRegistry.getAll();
 for (const perm of permissions) {
 form.toggle(perm.label, claim.permissions.get(perm.key));
 }

 form.submit(response => {
 if (response.canceled) {
  this.openClaimDetails(player, claim, targetData);
  return;
 }

 const formValues = response.formValues;
 for (let i = 0; i < permissions.length; i++) {
  const perm = permissions[i];
  claim.permissions.set(perm.key, formValues[i]);
 }

 ClaimManager.save();
 player.sendMessage('§aGlobal permissions updated');
 this.openClaimDetails(player, claim, targetData);
 });

 form.show(player);
}

static openPlayerList(player, claim, targetData = null) {
 const form = DS.ui.action('Player permissions');

 let rawPlayers = ClaimManager.database;

 const nameMap = new Map();
 for (const p of rawPlayers) {
 const existing = nameMap.get(p.name);
 if (!existing) {
  nameMap.set(p.name, p);
 } else {
  if ((p.lastSeen || 0) > (existing.lastSeen || 0)) {
  nameMap.set(p.name, p);
  }
 }
 }
 let allPlayers = Array.from(nameMap.values());

 const ownerId = targetData ? targetData.id : player.id;
 allPlayers = allPlayers.filter(p => p.id !== ownerId);

 allPlayers.sort((a, b) => a.name.localeCompare(b.name));

 for (const pData of allPlayers) {
 form.button(pData.name, () => {
  let pp = claim.playerPermissionsList.find(pp => pp.id === pData.id);
  if (!pp) {
  pp = new PlayerPermissions(pData.id, pData.name);
  claim.addPlayerPermissions(pp);
  ClaimManager.save();
  }
  this.openPlayerSpecificPermissions(player, claim, pp, targetData);
 });
 }

 form.show(player).then(res => {
 if (res.canceled) this.openClaimDetails(player, claim, targetData);
 });
}

static openPlayerSpecificPermissions(player, claim, pp, targetData = null) {
 const form = DS.ui.modal(pp.name + ' permissions');

  const permissions = PermissionRegistry.getAll();
  const playerPermissions = permissions.filter(p => !p.globalOnly);

  for (const perm of playerPermissions) {
    form.toggle(perm.label, pp.get(perm.key));
  }

  const isTrusted = claim.playerPermissionsList.some(p => p.id === pp.id);
 form.toggle('Remove player', !isTrusted);

 form.submit(response => {
 if (response.canceled) {
  this.openPlayerList(player, claim, targetData);
  return;
 }

 const formValues = response.formValues;

 const isRemove = formValues[formValues.length - 1];
 if (isRemove) {
  claim.removePlayerPermissions(pp.id);
  ClaimManager.save();
  player.sendMessage(`§aRemoved §f${pp.name}`);
  this.openPlayerList(player, claim, targetData);
  return;
 }

  for (let i = 0; i < playerPermissions.length; i++) {
   const perm = playerPermissions[i];
   pp.set(perm.key, formValues[i]);
  }

  ClaimManager.save();
 player.sendMessage(`§aUpdated §f${pp.name}`);
 this.openPlayerList(player, claim, targetData);
 });

 form.show(player);
}

static resetPermissions(player, claim, targetData = null) {
 DS.ui.message('Reset permissions?', 'This will reset global permissions to defaults AND remove all trusted players.')
 .button('Confirm', () => {
  const permissions = PermissionRegistry.getAll();
  for (const perm of permissions) {
  claim.permissions.set(perm.key, perm.defaultValue);
  }
  claim.playerPermissionsList = [];

  ClaimManager.save();
  player.sendMessage('§aPermissions reset');
  this.openClaimDetails(player, claim, targetData);
 })
 .button('Cancel', () => this.openClaimDetails(player, claim, targetData))
 .show(player).then(res => {
  if (res.canceled) this.openClaimDetails(player, claim, targetData);
 });
}

static deleteClaim(player, claim, targetData = null, next = {}) {
 const canceled = next.canceled ?? (() => this.openClaimDetails(player, claim, targetData));
 const deleted = next.deleted ?? (() => this.openMainMenu(player, targetData));
 DS.ui.message('Delete ' + claim.name + '?', 'This action cannot be undone')
 .button('Confirm delete', () => {
  const pd = targetData || ClaimManager.getOrCreatePlayer(player);
  if (!pd.claims.includes(claim)) return;
  pd.removeClaim(claim);
  ClaimManager.rebuildCache();

  const dx = Math.abs(claim.start.x - claim.end.x) + 1;
  const dz = Math.abs(claim.start.z - claim.end.z) + 1;
  pd.claimBlocks.amount += (dx * dz);

  ClaimManager.save();
  player.sendMessage('§cClaim deleted');
  deleted();
 })
 .button('Cancel', () => {
  canceled();
 })
 .show(player).then(res => {
  if (res.canceled) canceled();
 });
}

static openAdminMenu(player) {
 DS.ui.action('Land claim settings')
 .button('General settings', () => this.openAdminConfigMenu(player))
 .button('Disallowed blocks', () => this.openDisallowedBlocksMenu(player))
 .show(player).then(res => {
  if (res.canceled) DS.events.emit('32k:admin_open', { player });
 });
}

static openOpPlayerList(player) {
 const form = DS.ui.action('Manage players');

 const allPlayers = ClaimManager.database;
 allPlayers.sort((a, b) => a.name.localeCompare(b.name));

 for (const pData of allPlayers) {
 form.button(pData.name, () => {
  this.openOpPlayerManageMenu(player, pData);
 });
 }

 form.show(player).then(res => {
 if (res.canceled) DS.events.emit('32k:admin_open', { player });
 });
}

static openOpPlayerManageMenu(player, targetData) {
  let body = `ID: ${targetData.id}\n§6Claims: §e${targetData.claims.length}`;

  const eventPayload = {
    player: player,
    targetData: targetData,
    body: body,
    buttons: []
  };

  DS.events.emit('32k:op_player_manage_ui', eventPayload);

  const form = DS.ui.action(`Manage: §e${targetData.name}`, eventPayload.body)
    .button('Manage claims', () => {
      this.openMainMenu(player, targetData);
    });

  for (const btn of eventPayload.buttons) {
    form.button(btn.text, () => btn.action(this));
  }

 form.button('Delete data', () => {
 DS.ui.message('Delete all data?', `This will remove all claims and permissions for ${targetData.name}.`)
  .button('Confirm delete', () => {
  ClaimManager.deletePlayer(targetData.id);
  player.sendMessage(`§aDeleted data for §f${targetData.name}`);
  this.openOpPlayerList(player);
  })
  .button('Cancel', () => this.openOpPlayerManageMenu(player, targetData))
  .show(player);
 })
 .show(player).then(res => {
  if (res.canceled) this.openOpPlayerList(player);
 });
}

static openAdminConfigMenu(player) {
 const settings = ClaimManager.settings;
 DS.ui.modal('General settings')
 .textField('Min claim size', 'Default 8', settings.claimMinimumWidth.toString())
 .textField('Max claims per player', 'Default 3', settings.maxClaimAmount.toString())
 .textField('Hourly claim blocks', 'Default 100', settings.hourlyClaimBlockPayment.toString())
 .submit(response => {
  if (response.canceled) {
  this.openAdminMenu(player);
  return;
  }

  const [minSizeStr, maxClaimsStr, hourlyStr] = response.formValues;

  const minSize = parseInt(minSizeStr);
  const maxClaims = parseInt(maxClaimsStr);
  const hourly = parseInt(hourlyStr);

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
 .show(player);
}

static openDisallowedBlocksMenu(player) {
 const settings = ClaimManager.settings;
 const list = settings.disallowedBlocks || [];

 const form = DS.ui.action('Disallowed blocks', 'Items/blocks that cannot be used in claims');

 form.button('Add block/item', () => this.openAddDisallowedBlockMenu(player));

 for (const id of list) {
 form.button(`${id}`, () => {
  DS.ui.message(`Remove ${id}?`, 'Allow this block/item in claims again?')
  .button('Remove', () => {
   settings.disallowedBlocks = list.filter(i => i !== id);
   ClaimManager.save();
   player.sendMessage(`§aRemoved §f${id}§a from disallowed list`);
   this.openDisallowedBlocksMenu(player);
  })
  .button('Cancel', () => this.openDisallowedBlocksMenu(player))
  .show(player);
 });
 }

 form.show(player).then(res => {
 if (res.canceled) this.openAdminMenu(player);
 });
}

static openAddDisallowedBlockMenu(player) {
 DS.ui.modal('Add disallowed block')
 .textField('Block/item id', 'minecraft:tnt', '')
 .submit(response => {
  if (response.canceled) {
  this.openDisallowedBlocksMenu(player);
  return;
  }
  const [id] = response.formValues;

  if (!id || id.trim() === '') {
  player.sendMessage('§cInvalid ID');
  return;
  }

  if (!ClaimManager.settings.disallowedBlocks) ClaimManager.settings.disallowedBlocks = [];
  if (ClaimManager.settings.disallowedBlocks.includes(id)) {
  player.sendMessage('§cAlready allowed');
  return;
  }

  ClaimManager.settings.disallowedBlocks.push(id.trim());
  ClaimManager.save();
  player.sendMessage(`§aAdded §f${id}§a to disallowed list`);
  this.openDisallowedBlocksMenu(player);
 })
 .show(player);
}
static openNewClaimMenu(player, start, end, area) {
 DS.ui.modal('Name your claim')
 .textField('', 'Claim name', '')
 .toggle('Particles', true)
 .submit(response => {
  if (response.canceled) {
  player.sendMessage('§7Claim creation canceled');
  return;
  }
  let [name, particles] = response.formValues;

  if (!name || name.trim().length === 0) name = `${player.name}'s Claim`;

  const pd = ClaimManager.getOrCreatePlayer(player);

  const problem = findProblem(player, start, end);
  if (problem) {
  player.sendMessage(problem);
  return;
  }

  const newClaim = new Claim(name, start, end);
  newClaim.particlesEnabled = particles;
  pd.claims.push(newClaim);
  ClaimManager.rebuildCache();
  pd.claimBlocks.amount -= area;
  ClaimManager.save();

 player.sendMessage(`§aClaim §f${name}§a created. Cost §6${area}§a blocks`);
  player.playSound('random.levelup');
 })
 .show(player);
}

static openResizeConfirmMenu(player, claim, start, end, newArea) {
 const costDiff = newArea - areaOf(claim.start, claim.end);
 const pd = ClaimManager.getOrCreatePlayer(player);
 const costMsg = (costDiff > 0) ? `\n§6Cost §c${costDiff} blocks` : `\n§6Refund §a${Math.abs(costDiff)} blocks`;

 DS.ui.message(`Resize §f${claim.name}?`, `§6New area §e${newArea} blocks${costMsg}`)
 .button('Confirm resize', () => {
  const problem = findProblem(player, start, end, claim);
  if (problem) {
  player.sendMessage(problem);
  return;
  }
  const cost = newArea - areaOf(claim.start, claim.end);
  claim.start = start;
  claim.end = end;
  ClaimManager.rebuildCache();

  pd.claimBlocks.amount -= cost;

  ClaimManager.save();
  player.sendMessage('§aClaim resized successfully');
  player.playSound('random.levelup');
 })
 .button('Cancel', () => {
  player.sendMessage('§7Resize canceled');
 })
 .show(player);
}
}
