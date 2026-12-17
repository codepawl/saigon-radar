import { buildCumulativeDistances, haversineMeters, sampleFlatPolylineAtMeters } from './geo.js';
import { classifyBusLivery, projectPointOntoPolylineMeters } from './route-analytics.js';
import type { InterpolatedBus } from '../scene/fleet-interpolator.js';
import type { EbmsStaticData, RouteData, RouteVariantData, StopData } from '../scene/radar-scene.js';

export interface StopRouteBinding {
  route: RouteData;
  variant: RouteVariantData;
  stopIndex: number;
}

export interface IncomingBusArrival {
  bus: InterpolatedBus;
  route: RouteData;
  variant: RouteVariantData;
  remainingMeters: number;
  stopsAway: number;
  etaSeconds: number;
  status: 'arriving' | 'soon' | 'enroute';
  approachXZ: number[];
  liveryColorHex: string;
}

export interface StopArrivalBoard {
  servingRoutes: RouteData[];
  arrivals: IncomingBusArrival[];
  closestArrival: IncomingBusArrival | null;
}

export interface NearbyStopMatch {
  stop: StopData;
  distanceMeters: number;
  walkMinutes: number;
}

const PINNED_STOPS_STORAGE_KEY = 'saigon-radar:pinned-stops:v1';
const MAX_PINNED_STOPS = 8;
const MAX_UPSTREAM_METERS = 12000;
const MIN_PASSED_TOLERANCE_METERS = -35;

interface VariantGeometryCache {
  cumulativeMeters: number[];
  stopMetersById: Map<number, number>;
}

const variantCache = new WeakMap<RouteVariantData, VariantGeometryCache>();

function getVariantGeometryCache(variant: RouteVariantData): VariantGeometryCache {
  let cached = variantCache.get(variant);
  if (!cached) {
    cached = {
      cumulativeMeters: buildCumulativeDistances(variant.flatXZ),
      stopMetersById: new Map<number, number>(),
    };
    variantCache.set(variant, cached);
  }
  return cached;
}

function getStopMetersAlongVariant(variant: RouteVariantData, stop: StopData): number {
  const cached = getVariantGeometryCache(variant);
  const existing = cached.stopMetersById.get(stop.id);
  if (existing !== undefined) return existing;
  const projected =
    variant.flatXZ.length >= 4
      ? projectPointOntoPolylineMeters(stop.x, stop.z, variant.flatXZ, cached.cumulativeMeters)
      : 0;
  cached.stopMetersById.set(stop.id, projected);
  return projected;
}

/**
 * Indexes every bus stop ID to the ordered route variants that pass through it.
 */
export function buildStopRouteIndex(ebmsData: EbmsStaticData): Map<number, StopRouteBinding[]> {
  const indexMap = new Map<number, StopRouteBinding[]>();
  for (const route of ebmsData.routes) {
    for (const variant of route.vars) {
      for (let stopIndex = 0; stopIndex < variant.stopIds.length; stopIndex++) {
        const stopId = variant.stopIds[stopIndex];
        let bindings = indexMap.get(stopId);
        if (!bindings) {
          bindings = [];
          indexMap.set(stopId, bindings);
        }
        bindings.push({ route, variant, stopIndex });
      }
    }
  }
  return indexMap;
}

/**
 * Extracts a polyline slice `[x, z, ...]` along a route variant from `startMeters` to `endMeters`.
 */
export function slicePolylineBetweenMeters(
  flatXZ: readonly number[],
  cumulativeMeters: readonly number[],
  startMeters: number,
  endMeters: number,
): number[] {
  if (flatXZ.length < 4 || cumulativeMeters.length < 2) return [];
  const totalMeters = cumulativeMeters[cumulativeMeters.length - 1] ?? 0;
  const clampedStart = Math.max(0, Math.min(totalMeters, Math.min(startMeters, endMeters)));
  const clampedEnd = Math.max(0, Math.min(totalMeters, Math.max(startMeters, endMeters)));
  if (clampedEnd - clampedStart < 2) return [];

  const mutableFlat = flatXZ as number[];
  const mutableCumulative = cumulativeMeters as number[];
  const firstSample = sampleFlatPolylineAtMeters(mutableFlat, mutableCumulative, clampedStart);
  const sliced: number[] = [firstSample.x, firstSample.z];

  for (let vertexIndex = 0; vertexIndex < cumulativeMeters.length; vertexIndex++) {
    const vertexMeters = cumulativeMeters[vertexIndex];
    if (vertexMeters > clampedStart && vertexMeters < clampedEnd) {
      sliced.push(flatXZ[vertexIndex * 2], flatXZ[vertexIndex * 2 + 1]);
    }
  }

  const lastSample = sampleFlatPolylineAtMeters(mutableFlat, mutableCumulative, clampedEnd);
  sliced.push(lastSample.x, lastSample.z);
  return sliced;
}

/**
 * Computes live incoming buses heading toward a specific bus stop, sorted by ETA.
 */
export function computeStopArrivals(
  stop: StopData,
  activeBuses: readonly InterpolatedBus[],
  ebmsData: EbmsStaticData,
  stopIndexMap: ReadonlyMap<number, readonly StopRouteBinding[]>,
  filterRouteNo?: string | null,
): StopArrivalBoard {
  const bindings = stopIndexMap.get(stop.id) ?? [];
  const routeById = new Map<number, RouteData>();
  const bindingByVariantKey = new Map<string, StopRouteBinding>();

  for (const binding of bindings) {
    if (!routeById.has(binding.route.routeId)) {
      routeById.set(binding.route.routeId, binding.route);
    }
    const key = `${binding.route.routeId}:${binding.variant.varId}`;
    if (!bindingByVariantKey.has(key)) {
      bindingByVariantKey.set(key, binding);
    }
  }

  const servingRoutes = Array.from(routeById.values()).sort((left, right) => {
    const leftNumber = Number.parseInt(left.routeNo.replace(/\D/g, ''), 10) || 999;
    const rightNumber = Number.parseInt(right.routeNo.replace(/\D/g, ''), 10) || 999;
    if (leftNumber !== rightNumber) return leftNumber - rightNumber;
    return left.routeNo.localeCompare(right.routeNo);
  });

  const normalizedFilter = filterRouteNo ? filterRouteNo.trim().toUpperCase() : null;
  const bestArrivalByPlate = new Map<string, IncomingBusArrival>();

  for (const bus of activeBuses) {
    if (normalizedFilter && bus.routeNo.trim().toUpperCase() !== normalizedFilter) continue;

    const binding = bindingByVariantKey.get(`${bus.routeId}:${bus.varId}`);
    if (!binding) continue;

    const geometryCache = getVariantGeometryCache(binding.variant);
    const stopMeters = getStopMetersAlongVariant(binding.variant, stop);
    const remainingMeters = stopMeters - bus.distAlongRoute;
    if (remainingMeters < MIN_PASSED_TOLERANCE_METERS || remainingMeters > MAX_UPSTREAM_METERS) continue;

    const clampedRemaining = Math.max(0, remainingMeters);
    let stopsAway = 0;
    for (let index = binding.stopIndex - 1; index >= 0; index--) {
      const upstreamStop = ebmsData.stops[String(binding.variant.stopIds[index])];
      if (!upstreamStop) continue;
      const upstreamMeters = getStopMetersAlongVariant(binding.variant, upstreamStop);
      if (upstreamMeters > bus.distAlongRoute) {
        stopsAway += 1;
      } else {
        break;
      }
    }

    const effectiveSpeedKmh = bus.speedKmh >= 6 ? Math.min(48, bus.speedKmh) : 15;
    const speedMetersPerSec = (effectiveSpeedKmh * 1000) / 3600;
    const etaSeconds = Math.max(8, Math.round(clampedRemaining / speedMetersPerSec) + stopsAway * 12);
    const status: IncomingBusArrival['status'] =
      clampedRemaining <= 200 ? 'arriving' : clampedRemaining <= 900 ? 'soon' : 'enroute';

    const approachXZ = slicePolylineBetweenMeters(
      binding.variant.flatXZ,
      geometryCache.cumulativeMeters,
      bus.distAlongRoute,
      stopMeters,
    );
    const livery = classifyBusLivery(bus.routeNo);
    const candidate: IncomingBusArrival = {
      bus,
      route: binding.route,
      variant: binding.variant,
      remainingMeters: Math.round(clampedRemaining),
      stopsAway,
      etaSeconds,
      status,
      approachXZ,
      liveryColorHex: livery.fillHex,
    };

    const existing = bestArrivalByPlate.get(bus.plate);
    if (!existing || candidate.remainingMeters < existing.remainingMeters) {
      bestArrivalByPlate.set(bus.plate, candidate);
    }
  }

  const arrivals = Array.from(bestArrivalByPlate.values()).sort((left, right) => {
    if (left.etaSeconds !== right.etaSeconds) return left.etaSeconds - right.etaSeconds;
    return left.remainingMeters - right.remainingMeters;
  });

  return {
    servingRoutes,
    arrivals,
    closestArrival: arrivals[0] ?? null,
  };
}

/**
 * Finds the nearest bus stops inside the mapped Saigon radar region for a given GPS coordinate.
 */
export function findNearestStops(
  userLat: number,
  userLng: number,
  stops: Readonly<Record<string, StopData>>,
  maxResults = 6,
): NearbyStopMatch[] {
  const candidates: NearbyStopMatch[] = [];
  for (const stop of Object.values(stops)) {
    if (stop.x < -4900 || stop.x > 9600 || stop.z < -8400 || stop.z > 5800) continue;
    const distanceMeters = Math.round(haversineMeters({ lat: userLat, lng: userLng }, { lat: stop.lat, lng: stop.lng }));
    const walkMinutes = Math.max(1, Math.round(distanceMeters / 75));
    candidates.push({ stop, distanceMeters, walkMinutes });
  }
  candidates.sort((left, right) => left.distanceMeters - right.distanceMeters);
  return candidates.slice(0, maxResults);
}

/**
 * Resolves a gentle upstream approach coordinate for the 3D curbside wait camera when no bus is nearby.
 */
export function resolveStopApproachPoint(
  stop: StopData,
  stopIndexMap: ReadonlyMap<number, readonly StopRouteBinding[]>,
): { x: number; z: number } {
  const binding = stopIndexMap.get(stop.id)?.[0];
  if (!binding || binding.variant.flatXZ.length < 4) {
    return { x: stop.x - 10, z: stop.z };
  }
  const geometryCache = getVariantGeometryCache(binding.variant);
  const stopMeters = getStopMetersAlongVariant(binding.variant, stop);
  const upstreamMeters = Math.max(0, stopMeters - 90);
  const sample = sampleFlatPolylineAtMeters(
    binding.variant.flatXZ,
    geometryCache.cumulativeMeters,
    upstreamMeters,
  );
  if (Math.hypot(sample.x - stop.x, sample.z - stop.z) < 0.5) {
    return { x: stop.x - 10, z: stop.z };
  }
  return { x: sample.x, z: sample.z };
}

export function loadPinnedStopIds(): number[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(PINNED_STOPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(item => Number(item))
      .filter(value => Number.isInteger(value) && value > 0)
      .slice(0, MAX_PINNED_STOPS);
  } catch {
    return [];
  }
}

export function togglePinnedStopId(stopId: number): number[] {
  const current = loadPinnedStopIds();
  const exists = current.includes(stopId);
  const next = exists
    ? current.filter(item => item !== stopId)
    : [stopId, ...current].slice(0, MAX_PINNED_STOPS);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PINNED_STOPS_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage quota / private mode failures gracefully.
  }
  return next;
}
