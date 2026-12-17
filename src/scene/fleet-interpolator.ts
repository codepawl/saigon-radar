import { buildCumulativeDistances, sampleFlatPolylineAtMeters } from '../shared/geo.js';
import type { LiveBusRecord } from '../../worker/ebms.js';

export interface RouteVariantLookup {
  routeNo: string;
  flatXZ: number[];
  cumDist: number[];
  totalMeters: number;
}

export interface InterpolatedBus {
  plate: string;
  routeId: number;
  routeNo: string;
  varId: number;
  x: number;
  z: number;
  lat: number;
  lng: number;
  headingRad: number;
  speedKmh: number;
  distAlongRoute: number;
  nextStopName: string;
  etaSec: number;
  dts: string;
  ageSec: number;
}

export interface VehiclePose3D {
  x: number;
  y: number;
  z: number;
  headingRad: number;
}

interface TrackedBusState {
  record: LiveBusRecord;
  recordTimestampMs: number;
  observedAtMs: number;
  baseDistMeters: number;
  renderedDistMeters: number;
  queuedDistMeters: number;
  renderedSpeedKmh: number;
  currentVelocityMps: number;
  sourceStopRemainMeters: number;
  renderedHeadingRad: number;
  lastSampleMs: number;
  hasSampled: boolean;
}

const MIN_CONVOY_GAP_METERS = 16;
const SAME_TRIP_MAX_DELTA_METERS = 420;
const MAX_PHYSICAL_BUS_SPEED_MPS = 15.5;
const MAX_DEAD_RECKON_LEAD_METERS = 550;

export function lerpAngleRadians(current: number, target: number, factor: number): number {
  let delta = target - current;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return current + delta * factor;
}

/**
 * Smoothly damps a vehicle's world-space pose across frames so lane-snaps and bridge ramps never cause jumps,
 * while resetting immediately on genuine terminus turnaround jumps (>= 9 world units).
 */
export function stepSmoothVehiclePose(
  currentPose: VehiclePose3D | null,
  targetPose: VehiclePose3D,
  deltaSeconds: number,
): VehiclePose3D {
  if (!currentPose) {
    return { ...targetPose };
  }
  const planarJump = Math.hypot(targetPose.x - currentPose.x, targetPose.z - currentPose.z);
  if (planarJump >= 9.0) {
    return { ...targetPose };
  }
  const safeDelta = Math.max(0, Math.min(0.15, deltaSeconds));
  if (safeDelta === 0) {
    return { ...currentPose };
  }
  const positionAlpha = 1 - Math.exp(-safeDelta * 4.5);
  const elevationAlpha = 1 - Math.exp(-safeDelta * 7.0);
  const headingAlpha = 1 - Math.exp(-safeDelta * 5.2);
  return {
    x: currentPose.x + (targetPose.x - currentPose.x) * positionAlpha,
    y: currentPose.y + (targetPose.y - currentPose.y) * elevationAlpha,
    z: currentPose.z + (targetPose.z - currentPose.z) * positionAlpha,
    headingRad: lerpAngleRadians(currentPose.headingRad, targetPose.headingRad, headingAlpha),
  };
}

export class FleetInterpolator {
  private tracked = new Map<string, TrackedBusState>();
  private variantIndex = new Map<string, RouteVariantLookup>();

  registerVariants(
    routes: Array<{
      routeId: number;
      routeNo: string;
      vars: Array<{ varId: number; flatXZ: number[]; distanceMeters: number }>;
    }>,
  ): void {
    this.variantIndex.clear();
    for (const route of routes) {
      for (const variant of route.vars) {
        const cumDist = buildCumulativeDistances(variant.flatXZ);
        const totalMeters = cumDist[cumDist.length - 1] ?? variant.distanceMeters;
        this.variantIndex.set(`${route.routeId}:${variant.varId}`, {
          routeNo: route.routeNo,
          flatXZ: variant.flatXZ,
          cumDist,
          totalMeters,
        });
      }
    }
  }

  ingestShard(buses: LiveBusRecord[], nowMs: number): void {
    for (const bus of buses) {
      const existing = this.tracked.get(bus.plate);
      const parsedTimestamp = bus.dts ? Date.parse(bus.dts) : Number.NaN;
      const busTimestampMs = Number.isFinite(parsedTimestamp) ? parsedTimestamp : nowMs;
      const sameVariant =
        existing !== undefined &&
        existing.record.routeId === bus.routeId &&
        existing.record.varId === bus.varId &&
        Math.abs(existing.renderedDistMeters - bus.distAlongRoute) <= SAME_TRIP_MAX_DELTA_METERS;

      if (existing && sameVariant && busTimestampMs < existing.recordTimestampMs - 500) {
        continue;
      }

      const incomingRemain =
        typeof bus.sourceStopRemainMeters === 'number' && Number.isFinite(bus.sourceStopRemainMeters)
          ? bus.sourceStopRemainMeters
          : Number.POSITIVE_INFINITY;
      const existingRemain = existing?.sourceStopRemainMeters ?? Number.POSITIVE_INFINITY;
      if (
        existing &&
        sameVariant &&
        Number.isFinite(existingRemain) &&
        Number.isFinite(incomingRemain) &&
        incomingRemain > existingRemain + 600 &&
        busTimestampMs < existing.recordTimestampMs + 18000 &&
        Math.abs(bus.distAlongRoute - existing.baseDistMeters) > 45
      ) {
        continue;
      }

      if (!existing || busTimestampMs >= existing.recordTimestampMs - 5000) {
        const smoothedSpeed = sameVariant
          ? existing.renderedSpeedKmh * 0.6 + bus.speedKmh * 0.4
          : bus.speedKmh;
        const initialVelocityMps = Math.min(MAX_PHYSICAL_BUS_SPEED_MPS, Math.max(0, smoothedSpeed / 3.6));

        this.tracked.set(bus.plate, {
          record: bus,
          recordTimestampMs: busTimestampMs,
          observedAtMs: nowMs,
          baseDistMeters: bus.distAlongRoute,
          renderedDistMeters: sameVariant ? existing.renderedDistMeters : bus.distAlongRoute,
          queuedDistMeters: sameVariant ? existing.queuedDistMeters : bus.distAlongRoute,
          renderedSpeedKmh: smoothedSpeed,
          currentVelocityMps: sameVariant ? existing.currentVelocityMps : initialVelocityMps,
          sourceStopRemainMeters: incomingRemain,
          renderedHeadingRad: sameVariant ? existing.renderedHeadingRad : bus.headingRad,
          lastSampleMs: sameVariant ? existing.lastSampleMs : nowMs,
          hasSampled: sameVariant ? existing.hasSampled : false,
        });
      }
    }

    for (const [plate, entry] of this.tracked.entries()) {
      if (nowMs - entry.observedAtMs > 95000) {
        this.tracked.delete(plate);
      }
    }
  }

  sampleAll(nowMs: number, filterRouteNo?: string | null): InterpolatedBus[] {
    const out: InterpolatedBus[] = [];
    const normalizedFilter = filterRouteNo?.trim().toLowerCase() || '';

    interface PendingSample {
      entry: TrackedBusState;
      varKey: string;
      targetDist: number;
      elapsedSec: number;
      frameDeltaSec: number;
    }

    const byVariant = new Map<string, PendingSample[]>();

    for (const entry of this.tracked.values()) {
      const record = entry.record;
      if (normalizedFilter && record.routeNo.toLowerCase() !== normalizedFilter) {
        continue;
      }

      const elapsedSec = Math.max(0, Math.min(75, (nowMs - entry.observedAtMs) / 1000));
      const frameDeltaSec = Math.max(0, Math.min(0.25, (nowMs - entry.lastSampleMs) / 1000));
      const speedMetersPerSec = Math.min(MAX_PHYSICAL_BUS_SPEED_MPS, Math.max(0, (entry.renderedSpeedKmh * 1000) / 3600));
      const cruiseSpeedMps =
        entry.renderedSpeedKmh >= 4
          ? Math.min(MAX_PHYSICAL_BUS_SPEED_MPS, Math.max(1.8, speedMetersPerSec * 0.92))
          : entry.renderedSpeedKmh > 0
            ? 1.6
            : entry.record.speedKmh === 0 && entry.renderedSpeedKmh < 1.5
              ? 0
              : 1.4;
      const varKey = `${record.routeId}:${record.varId}`;
      const lookup = this.variantIndex.get(varKey);
      const maxDist = lookup ? lookup.totalMeters : record.routeLength;

      // Continuous Metro-style linear forward cruising keeps buses flowing between 11s shard polls
      const deadReckonAdvance = Math.min(MAX_DEAD_RECKON_LEAD_METERS, cruiseSpeedMps * elapsedSec);
      const predictedDist = Math.max(0, Math.min(maxDist, entry.baseDistMeters + deadReckonAdvance));

      const gap = predictedDist - entry.renderedDistMeters;
      let smoothedDist = entry.renderedDistMeters;
      if (Math.abs(gap) > SAME_TRIP_MAX_DELTA_METERS) {
        // Genuine terminus turnaround or trip reset
        smoothedDist = predictedDist;
        entry.queuedDistMeters = predictedDist;
        entry.currentVelocityMps = cruiseSpeedMps;
      } else if (frameDeltaSec > 0) {
        if (gap > 0) {
          const desiredVelocityMps = Math.min(
            MAX_PHYSICAL_BUS_SPEED_MPS,
            Math.max(cruiseSpeedMps + gap * 0.24, Math.min(9.5, gap * 0.65)),
          );
          const velocityAlpha = 1 - Math.exp(-frameDeltaSec * 3.5);
          entry.currentVelocityMps += (desiredVelocityMps - entry.currentVelocityMps) * velocityAlpha;
          const stepMeters = Math.min(gap, Math.max(0, entry.currentVelocityMps) * frameDeltaSec);
          smoothedDist = Math.min(maxDist, entry.renderedDistMeters + stepMeters);
        } else if (cruiseSpeedMps > 0.5 && gap > -110) {
          // Gentle continuous forward glide on mild dead-reckon lead instead of stalling while waiting for next shard
          const glideSpeedMps = Math.max(0.55, cruiseSpeedMps * 0.35 * Math.max(0.25, 1 + gap / 110));
          const velocityAlpha = 1 - Math.exp(-frameDeltaSec * 3.0);
          entry.currentVelocityMps += (glideSpeedMps - entry.currentVelocityMps) * velocityAlpha;
          smoothedDist = Math.min(maxDist, entry.renderedDistMeters + Math.max(0, entry.currentVelocityMps) * frameDeltaSec);
        } else {
          entry.currentVelocityMps *= Math.exp(-frameDeltaSec * 5.0);
          smoothedDist = entry.renderedDistMeters;
        }
      }
      entry.renderedDistMeters = smoothedDist;
      entry.lastSampleMs = nowMs;

      if (!byVariant.has(varKey)) byVariant.set(varKey, []);
      byVariant.get(varKey)!.push({ entry, varKey, targetDist: smoothedDist, elapsedSec, frameDeltaSec });
    }

    // Queue buses along the actual curved polyline without ever pulling a bus backward
    for (const group of byVariant.values()) {
      group.sort((first, second) => second.targetDist - first.targetDist);
      let prevPlacedDist = Infinity;

      for (const item of group) {
        let targetQueuedDist = item.targetDist;
        if (prevPlacedDist - targetQueuedDist < MIN_CONVOY_GAP_METERS) {
          targetQueuedDist = Math.max(0, prevPlacedDist - MIN_CONVOY_GAP_METERS);
        }
        prevPlacedDist = targetQueuedDist;

        const queueDelta = targetQueuedDist - item.entry.queuedDistMeters;
        let finalDist = item.entry.queuedDistMeters;
        if (!item.entry.hasSampled || Math.abs(queueDelta) > SAME_TRIP_MAX_DELTA_METERS) {
          finalDist = targetQueuedDist;
        } else if (item.frameDeltaSec <= 0 || queueDelta <= 0) {
          finalDist = item.entry.queuedDistMeters;
        } else {
          const queueAlpha = 1 - Math.exp(-item.frameDeltaSec * 3.4);
          const maxQueueStep = MAX_PHYSICAL_BUS_SPEED_MPS * item.frameDeltaSec;
          finalDist = Math.min(targetQueuedDist, item.entry.queuedDistMeters + Math.min(maxQueueStep, queueDelta * queueAlpha));
        }
        item.entry.queuedDistMeters = finalDist;
        item.entry.hasSampled = true;

        const record = item.entry.record;
        const lookup = this.variantIndex.get(item.varKey);
        let x = record.x;
        let z = record.z;
        let lat = record.lat;
        let lng = record.lng;
        let headingRad = record.headingRad;

        if (lookup && lookup.flatXZ.length >= 4) {
          const sample = sampleFlatPolylineAtMeters(lookup.flatXZ, lookup.cumDist, finalDist);
          const headingAlpha = item.frameDeltaSec > 0 ? 1 - Math.exp(-item.frameDeltaSec * 5.5) : 1;
          const smoothHeading = lerpAngleRadians(item.entry.renderedHeadingRad, sample.headingRad, headingAlpha);
          item.entry.renderedHeadingRad = smoothHeading;
          x = sample.x;
          z = sample.z;
          lat = sample.lat;
          lng = sample.lng;
          headingRad = smoothHeading;
        }

        const dtsMs = record.dts ? Date.parse(record.dts) : item.entry.observedAtMs;
        const ageSec = Math.max(0, Math.round((nowMs - (Number.isFinite(dtsMs) ? dtsMs : item.entry.observedAtMs)) / 1000));

        out.push({
          plate: record.plate,
          routeId: record.routeId,
          routeNo: record.routeNo,
          varId: record.varId,
          x,
          z,
          lat,
          lng,
          headingRad,
          speedKmh: record.speedKmh,
          distAlongRoute: finalDist,
          nextStopName: record.nextStopName,
          etaSec: Math.max(0, Math.round(record.etaSec - item.elapsedSec)),
          dts: record.dts,
          ageSec,
        });
      }
    }

    return out;
  }

  count(): number {
    return this.tracked.size;
  }

  getVariantLookup(routeId: number, varId: number): RouteVariantLookup | undefined {
    return this.variantIndex.get(`${routeId}:${varId}`);
  }
}
