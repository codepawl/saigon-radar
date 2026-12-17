import type { InterpolatedBus } from '../scene/fleet-interpolator.js';
import type { EbmsStaticData, RouteData, StopData } from '../scene/radar-scene.js';

export type SearchMatch =
  | { kind: 'bus'; bus: InterpolatedBus; label: string; meta: string }
  | { kind: 'route'; route: RouteData; label: string; meta: string }
  | { kind: 'stop'; stop: StopData; label: string; meta: string };

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .trim();
}

export function queryRadarSearch(
  rawQuery: string,
  ebmsData: EbmsStaticData,
  liveBuses: readonly InterpolatedBus[],
  limit = 10,
): SearchMatch[] {
  const query = normalizeText(rawQuery);
  if (!query) return [];

  const looksLikePlate = /^\d{2}[a-z]/.test(query);

  const busMatches: SearchMatch[] = [];
  for (const bus of liveBuses) {
    if (normalizeText(bus.plate).includes(query)) {
      busMatches.push({
        kind: 'bus',
        bus,
        label: `Bus ${bus.plate} (Route ${bus.routeNo})`,
        meta: `${Math.round(bus.speedKmh)} km/h`,
      });
      if (busMatches.length >= (looksLikePlate ? 7 : 4)) break;
    }
  }

  const routeExact: RouteData[] = [];
  const routePrefix: RouteData[] = [];
  const routeName: RouteData[] = [];
  for (const route of ebmsData.routes) {
    const noNorm = normalizeText(route.routeNo);
    const nameNorm = normalizeText(route.name);
    if (noNorm === query) {
      routeExact.push(route);
    } else if (noNorm.startsWith(query)) {
      routePrefix.push(route);
    } else if (nameNorm.includes(query)) {
      routeName.push(route);
    }
  }

  const routeMatches: SearchMatch[] = [...routeExact, ...routePrefix, ...routeName]
    .slice(0, looksLikePlate ? 2 : 5)
    .map(route => ({
      kind: 'route',
      route,
      label: `Route ${route.routeNo}: ${route.name}`,
      meta: `${route.vars.length} ${route.vars.length === 1 ? 'direction' : 'directions'}`,
    }));

  const stopMatches: SearchMatch[] = [];
  for (const stop of Object.values(ebmsData.stops)) {
    if (normalizeText(stop.name).includes(query) || normalizeText(stop.street).includes(query)) {
      stopMatches.push({
        kind: 'stop',
        stop,
        label: `Stop ${stop.name}`,
        meta: stop.routes ? `Routes ${stop.routes}` : stop.zone,
      });
      if (stopMatches.length >= 3) break;
    }
  }

  const ordered = looksLikePlate
    ? [...busMatches, ...routeMatches, ...stopMatches]
    : [...routeMatches, ...stopMatches, ...busMatches];

  return ordered.slice(0, limit);
}
