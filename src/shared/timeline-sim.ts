import { buildCumulativeDistances, sampleFlatPolylineAtMeters } from './geo.js';
import { getVietnamTimeParts } from './metro.js';
import type { InterpolatedBus } from '../scene/fleet-interpolator.js';
import type { RouteData, StopData } from '../scene/radar-scene.js';

const OPERATING_START_HOUR = 5.0;
const OPERATING_END_HOUR = 22.0;
const MAX_SIMULATED_FLEET = 860;

interface VariantStopMarker {
  name: string;
  distMeters: number;
}

interface PreparedSimVariant {
  routeId: number;
  routeNo: string;
  varId: number;
  flatXZ: number[];
  cumDist: number[];
  totalMeters: number;
  baseSpeedMps: number;
  phaseOffsetSec: number;
  slotCount: number;
  stops: VariantStopMarker[];
}

export function isBusOperatingHour(decimalHour: number): boolean {
  return decimalHour >= OPERATING_START_HOUR && decimalHour < OPERATING_END_HOUR;
}

function hashRoutePhase(routeId: number, varId: number): number {
  const combined = ((routeId * 2654435761) ^ (varId * 40503)) >>> 0;
  return (combined % 10000) / 10000;
}

function computeContinuousEffectiveSeconds(decimalHour: number): number {
  const knots: ReadonlyArray<readonly [number, number]> = [
    [0.0, 1.0],
    [5.0, 1.0],
    [6.5, 0.96],
    [7.5, 0.62],
    [9.0, 0.88],
    [12.0, 0.94],
    [16.5, 0.90],
    [17.8, 0.58],
    [19.5, 0.86],
    [22.0, 1.0],
    [24.0, 1.0],
  ];
  const clampedHour = Math.max(0, Math.min(24, decimalHour));
  let areaHours = 0;
  for (let knotIndex = 0; knotIndex < knots.length - 1; knotIndex++) {
    const startHour = knots[knotIndex][0];
    const startRate = knots[knotIndex][1];
    const endHour = knots[knotIndex + 1][0];
    const endRate = knots[knotIndex + 1][1];
    if (clampedHour <= startHour) break;
    const upperHour = Math.min(clampedHour, endHour);
    const span = upperHour - startHour;
    const endFraction = (upperHour - startHour) / Math.max(1e-6, endHour - startHour);
    const interpolatedRate = startRate + (endRate - startRate) * endFraction;
    areaHours += span * (startRate + interpolatedRate) * 0.5;
  }
  return areaHours * 3600;
}

function projectPointDistMeters(
  flatXZ: readonly number[],
  cumDist: readonly number[],
  targetX: number,
  targetZ: number,
  minDistMeters: number,
): number {
  let bestDistMeters = minDistMeters;
  let bestDistanceSq = Infinity;
  for (let offset = 0; offset + 3 < flatXZ.length; offset += 2) {
    const segStartMeters = cumDist[offset / 2] ?? 0;
    const segEndMeters = cumDist[offset / 2 + 1] ?? segStartMeters;
    if (segEndMeters < minDistMeters - 120) continue;
    const ax = flatXZ[offset];
    const az = flatXZ[offset + 1];
    const bx = flatXZ[offset + 2];
    const bz = flatXZ[offset + 3];
    const deltaX = bx - ax;
    const deltaZ = bz - az;
    const lengthSq = deltaX * deltaX + deltaZ * deltaZ;
    const fraction =
      lengthSq > 1e-8
        ? Math.max(0, Math.min(1, ((targetX - ax) * deltaX + (targetZ - az) * deltaZ) / lengthSq))
        : 0;
    const projX = ax + deltaX * fraction;
    const projZ = az + deltaZ * fraction;
    const distanceSq = (targetX - projX) ** 2 + (targetZ - projZ) ** 2;
    const candidateDistMeters = segStartMeters + (segEndMeters - segStartMeters) * fraction;
    if (candidateDistMeters >= minDistMeters - 40 && distanceSq < bestDistanceSq) {
      bestDistanceSq = distanceSq;
      bestDistMeters = Math.max(minDistMeters, candidateDistMeters);
    }
  }
  return bestDistMeters;
}

export class TimelineFleetSimulator {
  private preparedVariants: PreparedSimVariant[] = [];

  constructor(routes: readonly RouteData[], stopsMap: Record<string, StopData>) {
    for (const route of routes) {
      for (const variant of route.vars.slice(0, 2)) {
        if (!variant || variant.flatXZ.length < 4) continue;
        const cumDist = buildCumulativeDistances(variant.flatXZ);
        const totalMeters = cumDist[cumDist.length - 1] ?? variant.distanceMeters;
        if (!Number.isFinite(totalMeters) || totalMeters < 250) continue;

        const stopMarkers: VariantStopMarker[] = [];
        let cursorMeters = 0;
        for (const stopId of variant.stopIds) {
          const stop = stopsMap[String(stopId)];
          if (!stop) continue;
          cursorMeters = projectPointDistMeters(variant.flatXZ, cumDist, stop.x, stop.z, cursorMeters);
          stopMarkers.push({ name: stop.name, distMeters: cursorMeters });
        }

        const slotCount = Math.max(2, Math.min(5, Math.round(totalMeters / 4000)));
        const phaseRatio = hashRoutePhase(route.routeId, variant.varId);
        const baseSpeedMps = 5.4 + phaseRatio * 1.4;

        this.preparedVariants.push({
          routeId: route.routeId,
          routeNo: route.routeNo,
          varId: variant.varId,
          flatXZ: variant.flatXZ,
          cumDist,
          totalMeters,
          baseSpeedMps,
          phaseOffsetSec: phaseRatio * 2400,
          slotCount,
          stops: stopMarkers,
        });
      }
    }
  }

  sampleAtEpochMs(epochMs: number): InterpolatedBus[] {
    const vnTime = getVietnamTimeParts(epochMs);
    if (!isBusOperatingHour(vnTime.decimalHour)) {
      return [];
    }

    const effectiveSeconds = computeContinuousEffectiveSeconds(vnTime.decimalHour);
    const isMorningPeak = vnTime.decimalHour >= 6.5 && vnTime.decimalHour <= 9.2;
    const isEveningPeak = vnTime.decimalHour >= 16.5 && vnTime.decimalHour <= 19.6;
    const peakIntensity = isMorningPeak
      ? Math.sin(((vnTime.decimalHour - 6.5) / 2.7) * Math.PI)
      : isEveningPeak
      ? Math.sin(((vnTime.decimalHour - 16.5) / 3.1) * Math.PI)
      : 0;
    const isoTimestamp = new Date(epochMs).toISOString();

    const buses: InterpolatedBus[] = [];
    const maxSlots = 5;

    for (let slotIndex = 0; slotIndex < maxSlots; slotIndex++) {
      for (const variant of this.preparedVariants) {
        if (buses.length >= MAX_SIMULATED_FLEET) return buses;
        if (slotIndex >= variant.slotCount) continue;

        const cycleLengthMeters = variant.totalMeters;
        const spacingMeters = cycleLengthMeters / variant.slotCount;
        const rawProgress =
          (effectiveSeconds + variant.phaseOffsetSec) * variant.baseSpeedMps + slotIndex * spacingMeters;
        const distAlongRoute = ((rawProgress % cycleLengthMeters) + cycleLengthMeters) % cycleLengthMeters;
        const sample = sampleFlatPolylineAtMeters(variant.flatXZ, variant.cumDist, distAlongRoute);
        const backPoint = sampleFlatPolylineAtMeters(
          variant.flatXZ,
          variant.cumDist,
          Math.max(0, distAlongRoute - 12),
        );
        const aheadPoint = sampleFlatPolylineAtMeters(
          variant.flatXZ,
          variant.cumDist,
          Math.min(cycleLengthMeters, distAlongRoute + 12),
        );
        const chordDx = aheadPoint.x - backPoint.x;
        const chordDz = aheadPoint.z - backPoint.z;
        const smoothHeadingRad =
          Math.hypot(chordDx, chordDz) > 0.05 ? Math.atan2(-chordDz, chordDx) : sample.headingRad;

        const isCoreDistrict = Math.abs(sample.x) < 185 && Math.abs(sample.z) < 185;
        const coreLoad = isCoreDistrict ? 0.65 : Math.abs(sample.x) < 420 && Math.abs(sample.z) < 420 ? 0.32 : 0.10;
        const slotVariance = hashRoutePhase(variant.routeId + slotIndex * 13, variant.varId);
        const nominalSpeedKmh = variant.baseSpeedMps * 3.6;
        const rushDrag = peakIntensity * (isCoreDistrict ? 13.5 : 6.0) + coreLoad * 4.5;
        const speedKmh = Math.max(
          7.0,
          Math.min(34.0, Math.round((nominalSpeedKmh - rushDrag + (slotVariance - 0.5) * 4.0) * 10) / 10),
        );

        let nextStopName = '';
        let remainingMeters = Math.max(80, variant.totalMeters - distAlongRoute);
        for (const marker of variant.stops) {
          if (marker.distMeters >= distAlongRoute + 15) {
            nextStopName = marker.name;
            remainingMeters = marker.distMeters - distAlongRoute;
            break;
          }
        }
        const etaSec = Math.max(15, Math.round(remainingMeters / Math.max(2.0, speedKmh / 3.6)));

        buses.push({
          plate: `SIM-${variant.routeNo}-${variant.varId}-${slotIndex + 1}`,
          routeId: variant.routeId,
          routeNo: variant.routeNo,
          varId: variant.varId,
          x: sample.x,
          z: sample.z,
          lat: sample.lat,
          lng: sample.lng,
          headingRad: smoothHeadingRad,
          speedKmh,
          distAlongRoute: Math.round(distAlongRoute),
          nextStopName,
          etaSec,
          dts: isoTimestamp,
          ageSec: 0,
        });
      }
    }

    return buses;
  }
}
