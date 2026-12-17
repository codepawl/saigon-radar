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
  nextStopName: string;
  etaSec: number;
  dts: string;
  ageSec: number;
}

interface TrackedBusState {
  record: LiveBusRecord;
  observedAtMs: number;
  baseDistMeters: number;
}

const MIN_CONVOY_GAP_METERS = 16;
const RIGHT_LANE_OFFSET_WORLD = 0.16; // 1.6m right of centerline (stays strictly inside paved lane for 0.41-wide bus)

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
        this.tracked.set(bus.plate, {
          record: bus,
          observedAtMs: nowMs,
          baseDistMeters: bus.distAlongRoute,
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
      const speedMetersPerSec = (record.speedKmh * 1000) / 3600;
      const varKey = `${record.routeId}:${record.varId}`;
      const lookup = this.variantIndex.get(varKey);
      const maxDist = lookup ? lookup.totalMeters : record.routeLength;
      const targetDist = Math.max(0, Math.min(maxDist, entry.baseDistMeters + speedMetersPerSec * elapsedSec * 0.72));

      if (!byVariant.has(varKey)) byVariant.set(varKey, []);
      byVariant.get(varKey)!.push({ entry, varKey, targetDist, elapsedSec });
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
          // Slight right-hand traffic lane offset perpendicular to travel heading (stays inside road width)
          const rightX = Math.sin(sample.headingRad) * RIGHT_LANE_OFFSET_WORLD;
          const rightZ = Math.cos(sample.headingRad) * RIGHT_LANE_OFFSET_WORLD;
          x = sample.x + rightX;
          z = sample.z + rightZ;
          lat = sample.lat;
          lng = sample.lng;
          headingRad = sample.headingRad;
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
}
