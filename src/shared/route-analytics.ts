import { buildCumulativeDistances, sampleFlatPolylineAtMeters } from './geo.js';
import { METRO_LINE_1_STATIONS, getMetroWorldTrack, type MetroTrainState } from './metro.js';
import type { CityStaticData, RouteVariantData, StopData } from '../scene/radar-scene.js';

export interface VehicleLiveryInfo {
  id: 'electric' | 'express' | 'trunk' | 'feeder' | 'metro';
  label: string;
  fillHex: string;
  badgeBg: string;
  badgeFg: string;
}

export interface TimelineStopEntry {
  id: string;
  name: string;
  street: string;
  distMeters: number;
  status: 'passed' | 'current' | 'upcoming';
  etaMinutes: number | null;
  x: number;
  z: number;
}

export interface RouteStructureCounts {
  bridgeCount: number;
  tunnelCount: number;
}

export interface SplitRoutePolyline {
  passedXZ: number[];
  upcomingXZ: number[];
  splitX: number;
  splitZ: number;
}

const EXPRESS_ROUTES = new Set(['109', '86', '103', '150', '72-1', '104']);
const structureCache = new Map<string, RouteStructureCounts>();

export function classifyBusLivery(routeNo: string): VehicleLiveryInfo {
  const normalized = routeNo.trim().toUpperCase();
  if (normalized === 'M1') {
    return {
      id: 'metro',
      label: 'Metro Line 1',
      fillHex: '#1E63C6',
      badgeBg: '#1E63C6',
      badgeFg: '#FFFFFF',
    };
  }
  const numeric = Number.parseInt(normalized.replace(/\D/g, ''), 10) || 0;
  if (normalized.startsWith('D') || normalized.startsWith('GRP') || numeric === 1 || numeric === 152) {
    return {
      id: 'electric',
      label: 'Electric / Green',
      fillHex: '#1F9D55',
      badgeBg: '#1F9D55',
      badgeFg: '#FFFFFF',
    };
  }
  if (EXPRESS_ROUTES.has(normalized) || normalized.includes('-')) {
    return {
      id: 'express',
      label: 'Express',
      fillHex: '#E6392E',
      badgeBg: '#E6392E',
      badgeFg: '#FFFFFF',
    };
  }
  if (numeric > 0 && numeric <= 39) {
    return {
      id: 'trunk',
      label: 'Trunk Route',
      fillHex: '#F29F2E',
      badgeBg: '#F29F2E',
      badgeFg: '#2B2626',
    };
  }
  return {
    id: 'feeder',
    label: 'City Bus',
    fillHex: '#249EA8',
    badgeBg: '#249EA8',
    badgeFg: '#FFFFFF',
  };
}

export function projectPointOntoPolylineMeters(
  pointX: number,
  pointZ: number,
  flatXZ: readonly number[],
  cumulativeMeters: readonly number[],
): number {
  let bestDistanceSq = Infinity;
  let bestMeters = 0;

  for (let offset = 0; offset + 3 < flatXZ.length; offset += 2) {
    const startX = flatXZ[offset];
    const startZ = flatXZ[offset + 1];
    const endX = flatXZ[offset + 2];
    const endZ = flatXZ[offset + 3];
    const deltaX = endX - startX;
    const deltaZ = endZ - startZ;
    const lengthSquared = deltaX * deltaX + deltaZ * deltaZ;
    const projection =
      lengthSquared > 1e-8
        ? Math.max(0, Math.min(1, ((pointX - startX) * deltaX + (pointZ - startZ) * deltaZ) / lengthSquared))
        : 0;
    const closestX = startX + projection * deltaX;
    const closestZ = startZ + projection * deltaZ;
    const distSq = (pointX - closestX) * (pointX - closestX) + (pointZ - closestZ) * (pointZ - closestZ);
    if (distSq < bestDistanceSq) {
      bestDistanceSq = distSq;
      const startMeters = cumulativeMeters[offset / 2] ?? 0;
      const endMeters = cumulativeMeters[offset / 2 + 1] ?? startMeters;
      bestMeters = startMeters + (endMeters - startMeters) * projection;
    }
  }

  return bestMeters;
}

/**
 * Projects a bus variant's stops onto its polyline and computes passed/current/upcoming stop states + ETA.
 */
export function buildRouteStopTimeline(
  variant: RouteVariantData,
  stopsMap: Record<string, StopData>,
  currentDistMeters: number,
  currentSpeedKmh: number,
): TimelineStopEntry[] {
  const cumulative = buildCumulativeDistances(variant.flatXZ);
  const effectiveSpeedMps = Math.max(3.6, (currentSpeedKmh * 1000) / 3600);
  const rawStops: Array<{ stop: StopData; distMeters: number }> = [];
  let lastDistMeters = 0;

  for (const stopId of variant.stopIds) {
    const stop = stopsMap[String(stopId)];
    if (!stop) continue;
    let projectedMeters = projectPointOntoPolylineMeters(stop.x, stop.z, variant.flatXZ, cumulative);
    if (projectedMeters < lastDistMeters) {
      projectedMeters = lastDistMeters;
    }
    lastDistMeters = projectedMeters;
    rawStops.push({ stop, distMeters: projectedMeters });
  }

  let currentFound = false;
  return rawStops.map(({ stop, distMeters }) => {
    let status: TimelineStopEntry['status'] = 'passed';
    let etaMinutes: number | null = null;
    if (distMeters >= currentDistMeters - 35) {
      if (!currentFound) {
        status = 'current';
        currentFound = true;
      } else {
        status = 'upcoming';
      }
      const deltaMeters = Math.max(0, distMeters - currentDistMeters);
      etaMinutes = Math.max(1, Math.round(deltaMeters / effectiveSpeedMps / 60));
    }
    return {
      id: String(stop.id),
      name: stop.name,
      street: stop.street || stop.zone,
      distMeters,
      status,
      etaMinutes,
      x: stop.x,
      z: stop.z,
    };
  });
}

/**
 * Builds an ordered timeline of Metro Line 1 stations for an active train.
 */
export function buildMetroStopTimeline(train: MetroTrainState): TimelineStopEntry[] {
  const track = getMetroWorldTrack();
  const totalMeters = buildCumulativeDistances(track.flatXZ).at(-1) ?? 19700;
  const ordered =
    train.direction === 'outbound'
      ? track.stations.map(station => ({ station, distMeters: station.distMeters }))
      : [...track.stations]
          .reverse()
          .map(station => ({ station, distMeters: Math.max(0, totalMeters - station.distMeters) }));

  const currentMeters = train.progress * totalMeters;
  const effectiveSpeedMps = Math.max(6, (train.speedKmh * 1000) / 3600);
  let currentFound = false;

  return ordered.map(({ station, distMeters }) => {
    let status: TimelineStopEntry['status'] = 'passed';
    let etaMinutes: number | null = null;
    if (distMeters >= currentMeters - 120) {
      if (!currentFound) {
        status = 'current';
        currentFound = true;
      } else {
        status = 'upcoming';
      }
      etaMinutes = Math.max(1, Math.round(Math.max(0, distMeters - currentMeters) / effectiveSpeedMps / 60));
    }
    return {
      id: station.id,
      name: `${station.name} Station`,
      street: station.elevated ? 'Elevated viaduct' : 'Underground section',
      distMeters,
      status,
      etaMinutes,
      x: station.x,
      z: station.z,
    };
  });
}

/**
 * Splits a flat XZ polyline into completed (`passedXZ`) and remaining (`upcomingXZ`) segments at `splitMeters`.
 */
export function splitPolylineAtDistance(
  flatXZ: readonly number[],
  cumulativeMeters: readonly number[],
  splitMeters: number,
): SplitRoutePolyline {
  if (flatXZ.length < 4 || cumulativeMeters.length < 2) {
    return { passedXZ: [...flatXZ], upcomingXZ: [...flatXZ], splitX: flatXZ[0] ?? 0, splitZ: flatXZ[1] ?? 0 };
  }

  const totalMeters = cumulativeMeters[cumulativeMeters.length - 1] ?? 0;
  const clampedMeters = Math.max(0, Math.min(totalMeters, splitMeters));
  const sampled = sampleFlatPolylineAtMeters(flatXZ as number[], cumulativeMeters as number[], clampedMeters);

  const passedXZ: number[] = [];
  const upcomingXZ: number[] = [sampled.x, sampled.z];
  let splitInserted = false;

  for (let vertexIndex = 0; vertexIndex < cumulativeMeters.length; vertexIndex++) {
    const vertexMeters = cumulativeMeters[vertexIndex];
    const pointX = flatXZ[vertexIndex * 2];
    const pointZ = flatXZ[vertexIndex * 2 + 1];
    if (vertexMeters <= clampedMeters) {
      passedXZ.push(pointX, pointZ);
    } else {
      if (!splitInserted) {
        passedXZ.push(sampled.x, sampled.z);
        splitInserted = true;
      }
      upcomingXZ.push(pointX, pointZ);
    }
  }

  if (!splitInserted) {
    passedXZ.push(sampled.x, sampled.z);
  }

  return {
    passedXZ,
    upcomingXZ,
    splitX: sampled.x,
    splitZ: sampled.z,
  };
}

function pointToSegmentDistSq(
  pointX: number,
  pointZ: number,
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
): number {
  const deltaX = endX - startX;
  const deltaZ = endZ - startZ;
  const lengthSquared = deltaX * deltaX + deltaZ * deltaZ;
  const projection =
    lengthSquared > 1e-8
      ? Math.max(0, Math.min(1, ((pointX - startX) * deltaX + (pointZ - startZ) * deltaZ) / lengthSquared))
      : 0;
  const closestX = startX + projection * deltaX;
  const closestZ = startZ + projection * deltaZ;
  return (pointX - closestX) * (pointX - closestX) + (pointZ - closestZ) * (pointZ - closestZ);
}

/**
 * Counts distinct Overture bridges and tunnels touched along a route polyline (cached per cacheKey).
 */
export function countRouteStructures(
  flatXZ: readonly number[],
  cityData: Pick<CityStaticData, 'roads' | 'tunnels'>,
  cacheKey?: string,
): RouteStructureCounts {
  if (cacheKey && structureCache.has(cacheKey)) {
    return structureCache.get(cacheKey)!;
  }

  const sampledRoutePoints: Array<{ x: number; z: number }> = [];
  for (let offset = 0; offset + 3 < flatXZ.length; offset += 2) {
    const startX = flatXZ[offset];
    const startZ = flatXZ[offset + 1];
    const endX = flatXZ[offset + 2];
    const endZ = flatXZ[offset + 3];
    const stepDistance = Math.hypot(endX - startX, endZ - startZ);
    const steps = Math.max(1, Math.ceil(stepDistance / 3));
    for (let step = 0; step < steps; step++) {
      const fraction = step / steps;
      sampledRoutePoints.push({
        x: startX + (endX - startX) * fraction,
        z: startZ + (endZ - startZ) * fraction,
      });
    }
  }
  if (flatXZ.length >= 2) {
    sampledRoutePoints.push({ x: flatXZ[flatXZ.length - 2], z: flatXZ[flatXZ.length - 1] });
  }

  const matchedBridges = new Set<string>();
  const matchedTunnels = new Set<string>();
  const PROXIMITY_SQ = 2.4 * 2.4;

  const polylineTouchesRoute = (polylineXZ: readonly number[]): boolean => {
    for (let offset = 0; offset + 3 < polylineXZ.length; offset += 2) {
      const ax = polylineXZ[offset];
      const az = polylineXZ[offset + 1];
      const bx = polylineXZ[offset + 2];
      const bz = polylineXZ[offset + 3];
      for (const sample of sampledRoutePoints) {
        if (Math.abs(sample.x - ax) > 12 && Math.abs(sample.x - bx) > 12) continue;
        if (Math.abs(sample.z - az) > 12 && Math.abs(sample.z - bz) > 12) continue;
        if (pointToSegmentDistSq(sample.x, sample.z, ax, az, bx, bz) <= PROXIMITY_SQ) {
          return true;
        }
      }
    }
    return false;
  };

  for (const road of cityData.roads) {
    if (!road.bridge || road.xz.length < 4) continue;
    const bridgeId = road.name
      ? `n:${road.name.toLowerCase()}`
      : `c:${Math.round(road.xz[0] / 6)},${Math.round(road.xz[1] / 6)}`;
    if (matchedBridges.has(bridgeId)) continue;
    if (polylineTouchesRoute(road.xz)) {
      matchedBridges.add(bridgeId);
    }
  }

  for (const tunnel of cityData.tunnels ?? []) {
    if (tunnel.xz.length < 4) continue;
    const tunnelId = tunnel.name
      ? `n:${tunnel.name.toLowerCase()}`
      : `c:${Math.round(tunnel.xz[0] / 6)},${Math.round(tunnel.xz[1] / 6)}`;
    if (matchedTunnels.has(tunnelId)) continue;
    if (polylineTouchesRoute(tunnel.xz)) {
      matchedTunnels.add(tunnelId);
    }
  }

  const result = { bridgeCount: matchedBridges.size, tunnelCount: matchedTunnels.size };
  if (cacheKey) {
    structureCache.set(cacheKey, result);
  }
  return result;
}

/**
 * Formats world XZ headingRad (0 = +X East, PI/2 = -Z North) into compass label and bearing degrees.
 */
export function formatCompassHeading(headingRad: number): string {
  const degreesFromNorth = Math.round((((90 - (headingRad * 180) / Math.PI) % 360) + 360) % 360);
  const sectors = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const sectorLabel = sectors[Math.round(degreesFromNorth / 45) % 8];
  return `${sectorLabel} / ${degreesFromNorth}°`;
}

export function getMetroStationCount(): number {
  return METRO_LINE_1_STATIONS.length;
}
