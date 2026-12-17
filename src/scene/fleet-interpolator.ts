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

interface TrackedBusState {
  record: LiveBusRecord;
  observedAtMs: number;
  baseDistMeters: number;
  renderedDistMeters: number;
  renderedHeadingRad: number;
  lastSampleMs: number;
}

const MIN_CONVOY_GAP_METERS = 16;

function lerpAngleRadians(current: number, target: number, factor: number): number {
  let delta = target - current;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return current + delta * factor;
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
      const busTs = bus.dts ? Date.parse(bus.dts) || nowMs : nowMs;
      if (!existing || busTs >= Date.parse(existing.record.dts || '0') - 5000) {
        const sameVariant =
          existing &&
          existing.record.routeId === bus.routeId &&
          existing.record.varId === bus.varId &&
          Math.abs(existing.renderedDistMeters - bus.distAlongRoute) < 320;
        this.tracked.set(bus.plate, {
          record: bus,
          observedAtMs: nowMs,
          baseDistMeters: bus.distAlongRoute,
          renderedDistMeters: sameVariant ? existing.renderedDistMeters : bus.distAlongRoute,
          renderedHeadingRad: sameVariant ? existing.renderedHeadingRad : bus.headingRad,
          lastSampleMs: sameVariant ? existing.lastSampleMs : nowMs,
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
    }

    const byVariant = new Map<string, PendingSample[]>();

    for (const entry of this.tracked.values()) {
      const record = entry.record;
      if (normalizedFilter && record.routeNo.toLowerCase() !== normalizedFilter) {
        continue;
      }

      const elapsedSec = Math.max(0, Math.min(22, (nowMs - entry.observedAtMs) / 1000));
      const frameDeltaSec = Math.max(0, Math.min(0.25, (nowMs - entry.lastSampleMs) / 1000));
      const speedMetersPerSec = (record.speedKmh * 1000) / 3600;
      const varKey = `${record.routeId}:${record.varId}`;
      const lookup = this.variantIndex.get(varKey);
      const maxDist = lookup ? lookup.totalMeters : record.routeLength;
      const predictedDist = Math.max(0, Math.min(maxDist, entry.baseDistMeters + speedMetersPerSec * elapsedSec * 0.72));

      // Smoothly glide distance toward live EBMS updates instead of snapping every 3.5s shard refresh
      let smoothedDist = predictedDist;
      if (frameDeltaSec > 0 && Math.abs(predictedDist - entry.renderedDistMeters) < 280) {
        const advancedDist = entry.renderedDistMeters + speedMetersPerSec * frameDeltaSec * 0.72;
        const blendFactor = 1 - Math.exp(-frameDeltaSec * 2.6);
        smoothedDist = Math.max(0, Math.min(maxDist, advancedDist + (predictedDist - advancedDist) * blendFactor));
      }
      entry.renderedDistMeters = smoothedDist;
      entry.lastSampleMs = nowMs;

      if (!byVariant.has(varKey)) byVariant.set(varKey, []);
      byVariant.get(varKey)!.push({ entry, varKey, targetDist: smoothedDist, elapsedSec });
    }

    // Queue buses along the actual curved polyline (never displace off-road!)
    for (const group of byVariant.values()) {
      group.sort((first, second) => second.targetDist - first.targetDist);
      let prevPlacedDist = Infinity;

      for (const item of group) {
        let finalDist = item.targetDist;
        if (prevPlacedDist - finalDist < MIN_CONVOY_GAP_METERS) {
          finalDist = Math.max(0, prevPlacedDist - MIN_CONVOY_GAP_METERS);
        }
        prevPlacedDist = finalDist;

        const record = item.entry.record;
        const lookup = this.variantIndex.get(item.varKey);
        let x = record.x;
        let z = record.z;
        let lat = record.lat;
        let lng = record.lng;
        let headingRad = record.headingRad;

        if (lookup && lookup.flatXZ.length >= 4) {
          const sample = sampleFlatPolylineAtMeters(lookup.flatXZ, lookup.cumDist, finalDist);
          const smoothHeading = lerpAngleRadians(item.entry.renderedHeadingRad, sample.headingRad, 0.45);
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
