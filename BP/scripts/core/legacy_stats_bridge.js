import { world, system } from '@minecraft/server';

const REGISTRY_KEY = '32k:stats_registry';
const SNAPSHOT_PREFIX = '32k:stats_p:';
const LEGACY_KEYS = [
  '32k:stats_core',
  '32k:stats_travel',
  '32k:stats_combat',
  '32k:stats_blocks',
  '32k:stats_items',
  '32k:stats_interactions',
  '32k:stats_misc',
];
const CHUNK_SIZE = 1400;

let seq = 0;
let receiverReady = false;
let flushing = false;
const pendingQueue = [];
const queuedIds = new Set();

function parseJson(raw) {
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readEntityLegacy(player) {
  const stats = {};
  let found = false;
  for (const key of LEGACY_KEYS) {
    try {
      const parsed = parseJson(player.getDynamicProperty(key));
      if (parsed && typeof parsed === 'object') {
        stats[key] = parsed;
        found = true;
      }
    } catch {}
  }
  return found ? stats : null;
}

function clearEntityLegacy(player) {
  for (const key of LEGACY_KEYS) {
    try {
      if (player.getDynamicProperty(key) !== undefined) {
        player.setDynamicProperty(key, undefined);
      }
    } catch {}
  }
}

function mergeLegacyMaps(snap, ent) {
  if (!snap) return ent;
  if (!ent) return snap;
  const out = { ...snap };
  for (const [k, v] of Object.entries(ent)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && Array.isArray(out[k])) {
      out[k] = Array.from(new Set([...out[k], ...v]));
    } else if (typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object' && out[k] !== null && !Array.isArray(out[k])) {
      out[k] = mergeLegacyMaps(out[k], v);
    } else if (typeof v === 'number' && typeof out[k] === 'number') {
      out[k] = k === 'firstJoined' || k === 'lowest' ? Math.min(out[k], v) : Math.max(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function combinePlayerStats(snapStats, entStats) {
  if (!snapStats) return entStats;
  if (!entStats) return snapStats;
  const out = { ...snapStats };
  for (const key of LEGACY_KEYS) {
    if (entStats[key]) {
      out[key] = out[key] ? mergeLegacyMaps(out[key], entStats[key]) : entStats[key];
    }
  }
  return out;
}

function collectPending() {
  let registry = parseJson(world.getDynamicProperty(REGISTRY_KEY));
  const registryPlayers = registry?.players ?? {};
  const ids = new Set(Object.keys(registryPlayers));

  try {
    for (const key of world.getDynamicPropertyIds()) {
      if (key.startsWith(SNAPSHOT_PREFIX)) {
        ids.add(key.slice(SNAPSHOT_PREFIX.length));
      }
    }
  } catch {}

  const onlineById = new Map();
  for (const p of world.getAllPlayers()) {
    if (p?.isValid) onlineById.set(p.id, p);
  }

  for (const id of ids) {
    if (queuedIds.has(id)) continue;
    const snap = parseJson(world.getDynamicProperty(SNAPSHOT_PREFIX + id));
    const online = onlineById.get(id);
    const ent = online ? readEntityLegacy(online) : null;
    if (!snap && !ent) {
      cleanupWorldRecord(id);
      continue;
    }
    const merged = combinePlayerStats(snap, ent);
    const entry = registryPlayers[id] ?? {};
    enqueuePayload({
      id,
      name: online?.name ?? entry.name ?? '',
      lastSeen: online ? Date.now() : (entry.lastSeen ?? 0),
      mode: snap ? (ent ? 'both' : 'world') : 'entity',
      stats: merged,
    });
  }

  for (const online of onlineById.values()) {
    if (queuedIds.has(online.id)) continue;
    const ent = readEntityLegacy(online);
    if (!ent) continue;
    enqueuePayload({
      id: online.id,
      name: online.name,
      lastSeen: Date.now(),
      mode: 'entity',
      stats: ent,
    });
  }
}

function enqueuePayload(record) {
  if (!record?.id || !record.stats || queuedIds.has(record.id)) return;
  queuedIds.add(record.id);
  pendingQueue.push(record);
  if (receiverReady && !flushing) {
    pumpQueue();
  }
}

function pumpQueue() {
  if (flushing || !receiverReady) return;
  const next = pendingQueue.shift();
  if (!next) return;
  flushing = true;

  const payload = JSON.stringify(next);
  const total = Math.max(1, Math.ceil(payload.length / CHUNK_SIZE));
  const msgSeq = ++seq;
  let chunkIdx = 0;

  const sendNextChunk = () => {
    const slice = payload.slice(chunkIdx * CHUNK_SIZE, (chunkIdx + 1) * CHUNK_SIZE);
    try {
      system.sendScriptEvent('32k:stats_legacy_chunk', `${msgSeq}|${chunkIdx}|${total}|${slice}`);
    } catch {}
    chunkIdx++;
    if (chunkIdx < total) {
      system.run(sendNextChunk);
    } else {
      flushing = false;
      if (pendingQueue.length > 0) {
        system.run(pumpQueue);
      }
    }
  };

  sendNextChunk();
}

function cleanupWorldRecord(playerId) {
  try {
    world.setDynamicProperty(SNAPSHOT_PREFIX + playerId, undefined);
  } catch {}

  try {
    const registry = parseJson(world.getDynamicProperty(REGISTRY_KEY));
    if (registry?.players && Object.prototype.hasOwnProperty.call(registry.players, playerId)) {
      delete registry.players[playerId];
      if (Object.keys(registry.players).length === 0) {
        world.setDynamicProperty(REGISTRY_KEY, undefined);
      } else {
        world.setDynamicProperty(REGISTRY_KEY, JSON.stringify(registry));
      }
    }
  } catch {}
}

function removeAllWorldKeys() {
  try {
    const reg = parseJson(world.getDynamicProperty(REGISTRY_KEY));
    if (reg?.players && Object.keys(reg.players).length === 0) {
      world.setDynamicProperty(REGISTRY_KEY, undefined);
    }
  } catch {}
}

system.afterEvents.scriptEventReceive.subscribe(({ id, message }) => {
  if (id === '32k:stats_legacy_ready') {
    receiverReady = true;
    collectPending();
    if (!flushing && pendingQueue.length > 0) {
      pumpQueue();
    }
    return;
  }

  if (id === '32k:stats_legacy_ack') {
    let ack;
    try {
      ack = JSON.parse(message);
    } catch {
      ack = { id: message };
    }
    const playerId = ack?.id;
    if (!playerId) return;
    queuedIds.delete(playerId);
    cleanupWorldRecord(playerId);
    const online = world.getAllPlayers().find((p) => p.id === playerId);
    if (online?.isValid) {
      clearEntityLegacy(online);
    }
    removeAllWorldKeys();
  }
});

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn || !player?.isValid) return;
  system.run(() => {
    if (!player.isValid) return;
    const ent = readEntityLegacy(player);
    if (!ent) return;
    const snap = parseJson(world.getDynamicProperty(SNAPSHOT_PREFIX + player.id));
    enqueuePayload({
      id: player.id,
      name: player.name,
      lastSeen: Date.now(),
      mode: snap ? 'both' : 'entity',
      stats: combinePlayerStats(snap, ent),
    });
  });
});

system.run(() => {
  collectPending();
  try {
    system.sendScriptEvent('32k:stats_legacy_ping', '1');
  } catch {}
});