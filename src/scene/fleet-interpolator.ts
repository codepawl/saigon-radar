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

    // Evict stale buses unseen for > 95 seconds
    for (const [plate, entry] of this.tracked.entries()) {
      if (nowMs - entry.observedAtMs > 95000) {
        this.tracked.delete(plate);
      }
    }
  }

  sampleAll(nowMs: number, filterRouteNo?: string | null): InterpolatedBus[] {
    const out: InterpolatedBus[] = [];
    const normalizedFilter = filterRouteNo?.trim().toLowerCase() || '';

    for (const entry of this.tracked.values()) {
      const record = entry.record;
      if (normalizedFilter && record.routeNo.toLowerCase() !== normalizedFilter) {
        continue;
      }

      const elapsedSec = Math.max(0, Math.min(22, (nowMs - entry.observedAtMs) / 1000));
      const speedMetersPerSec = (record.speedKmh * 1000) / 3600;
      const lookup = this.variantIndex.get(`${record.routeId}:${record.varId}`);

      let x = record.x;
      let z = record.z;
      let lat = record.lat;
      let lng = record.lng;
      let headingRad = record.headingRad;

      if (lookup && lookup.flatXZ.length >= 4) {
        // Dead-reckon smoothly along the actual curved route polyline
        const targetDist = Math.min(lookup.totalMeters, entry.baseDistMeters + speedMetersPerSec * elapsedSec * 0.72);
        const sample = sampleFlatPolylineAtMeters(lookup.flatXZ, lookup.cumDist, targetDist);
        x = sample.x;
        z = sample.z;
        lat = sample.lat;
        lng = sample.lng;
        headingRad = sample.headingRad;
      }

      const dtsMs = record.dts ? Date.parse(record.dts) : entry.observedAtMs;
      const ageSec = Math.max(0, Math.round((nowMs - (Number.isFinite(dtsMs) ? dtsMs : entry.observedAtMs)) / 1000));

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
        etaSec: Math.max(0, Math.round(record.etaSec - elapsedSec)),
        dts: record.dts,
        ageSec,
      });
    }

    return out;
  }

  count(): number {
    return this.tracked.size;
  }
}
