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
  liveBuses: InterpolatedBus[],
  limit = 10,
): SearchMatch[] {
  const query = normalizeText(rawQuery);
  if (!query) return [];

  const matches: SearchMatch[] = [];

  // 1. Live bus plates
  for (const bus of liveBuses) {
    if (normalizeText(bus.plate).includes(query)) {
      matches.push({
        kind: 'bus',
        bus,
        label: `Xe ${bus.plate} (Tuyến ${bus.routeNo})`,
        meta: `${Math.round(bus.speedKmh)} km/h`,
      });
      if (matches.length >= limit) return matches;
    }
  }

  // 2. Routes (exact routeNo match first, then name)
  const routeExact: RouteData[] = [];
  const routePartial: RouteData[] = [];
  for (const route of ebmsData.routes) {
    const noNorm = normalizeText(route.routeNo);
    const nameNorm = normalizeText(route.name);
    if (noNorm === query) {
      routeExact.push(route);
    } else if (noNorm.startsWith(query) || nameNorm.includes(query)) {
      routePartial.push(route);
    }
  }
  for (const route of [...routeExact, ...routePartial]) {
    matches.push({
      kind: 'route',
      route,
      label: `Tuyến ${route.routeNo}: ${route.name}`,
      meta: `${route.vars.length} chiều`,
    });
    if (matches.length >= limit) return matches;
  }

  // 3. Bus stops
  for (const stop of Object.values(ebmsData.stops)) {
    if (normalizeText(stop.name).includes(query) || normalizeText(stop.street).includes(query)) {
      matches.push({
        kind: 'stop',
        stop,
        label: `Trạm ${stop.name}`,
        meta: stop.routes ? `Tuyến ${stop.routes}` : stop.zone,
      });
      if (matches.length >= limit) return matches;
    }
  }

  return matches;
}
