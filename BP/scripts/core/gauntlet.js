import { world } from '@minecraft/server';

const EVENT_DIMENSIONS = ['32k:gauntlet', '32k:lobby'];
const EVENT_KEY = '32k:nether_event';
const PORTAL_REACH = 8;

export const isGauntlet = (dimensionId) => EVENT_DIMENSIONS.includes(dimensionId);

export const inGauntlet = (entity) => isGauntlet(entity.dimension.id);

export function netherEvent() {
  const raw = world.getDynamicProperty(EVENT_KEY);
  return typeof raw === 'string' ? JSON.parse(raw) : undefined;
}

export function setNetherEvent(portal) {
  world.setDynamicProperty(EVENT_KEY, portal ? JSON.stringify(portal) : undefined);
}

export function nearEventPortal(dimensionId, { x, y, z }) {
  const portal = netherEvent();
  return Boolean(portal) && portal.dimension === dimensionId &&
    Math.max(Math.abs(x - portal.x), Math.abs(y - portal.y), Math.abs(z - portal.z)) <= PORTAL_REACH;
}