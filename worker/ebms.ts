import { buildCumulativeDistances, sampleFlatPolylineAtMeters } from '../src/shared/geo.js';

export interface CoverVariant {
  routeNo: string;
  xz: number[];
  len: number;
  stops: Record<string, number>;
}

export interface EbmsCoverData {
  shardCount: number;
  coverStopCount: number;
  shards: number[][];
  variants: Record<string, CoverVariant>;
}

export interface EbmsArrivalItem {
  v?: string; // License plate string
  d?: number; // Distance remaining to queried stop (meters)
  s?: number; // Speed (km/h)
  t?: number; // ETA seconds
  dts?: string; // ISO timestamp (+07:00)
}

export interface EbmsStopRoutePrediction {
  r: number;
  rNo?: string;
  v: number; // VariantId
  s: number; // StopId
  sN?: string;
  arrs?: EbmsArrivalItem[];
}

export interface LiveBusRecord {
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
  routeLength: number;
  nextStopName: string;
  etaSec: number;
  dts: string;
  sourceStopRemainMeters?: number;
}

const cumCache = new Map<string, number[]>();

function getCumDist(varKey: string, flatXZ: number[]): number[] {
  let cached = cumCache.get(varKey);
  if (!cached) {
    cached = buildCumulativeDistances(flatXZ);
    cumCache.set(varKey, cached);
  }
  return cached;
}

/**
 * Projects raw EBMS `predictbystopid` responses for one shard into world/lat-lng coordinates
 * and deduplicates by license plate, keeping the closest positive stop observation / freshest timestamp.
 */
export function parseShardPredictions(
  stopPayloads: Array<{ stopId: number; data: EbmsStopRoutePrediction[] | null }>,
  cover: EbmsCoverData,
  nowMs?: number,
): LiveBusRecord[] {
  const byPlate = new Map<string, { record: LiveBusRecord; remainingDist: number; timestampMs: number }>();

  for (const entry of stopPayloads) {
    if (!Array.isArray(entry.data)) continue;
    for (const routePred of entry.data) {
      if (!Array.isArray(routePred.arrs) || routePred.arrs.length === 0) continue;
      const varKey = `${routePred.r}:${routePred.v}`;
      const variant = cover.variants[varKey];
      if (!variant) continue;

      const stopDistMeters = variant.stops[String(entry.stopId)];
      if (typeof stopDistMeters !== 'number') continue;

      const cumDist = getCumDist(varKey, variant.xz);
      const totalLength = cumDist[cumDist.length - 1] ?? variant.len;

      for (const arrival of routePred.arrs) {
        const plate = typeof arrival.v === 'string' ? arrival.v.trim() : '';
        if (!plate) continue;
        const dts = typeof arrival.dts === 'string' ? arrival.dts : '';
        const timestampMs = dts ? Date.parse(dts) || 0 : 0;
        if (typeof nowMs === 'number' && timestampMs > 0 && nowMs - timestampMs > 600000) {
          continue;
        }
        const remainingMeters = typeof arrival.d === 'number' && Number.isFinite(arrival.d) ? Math.max(0, arrival.d) : 0;
        const distAlongRoute = Math.max(0, Math.min(totalLength, stopDistMeters - remainingMeters));
        const sample = sampleFlatPolylineAtMeters(variant.xz, cumDist, distAlongRoute);
        const speedKmh = typeof arrival.s === 'number' && Number.isFinite(arrival.s) ? Math.max(0, Math.round(arrival.s * 10) / 10) : 0;
        const etaSec = typeof arrival.t === 'number' && Number.isFinite(arrival.t) ? Math.max(0, Math.round(arrival.t)) : 0;

        const record: LiveBusRecord = {
          plate,
          routeId: routePred.r,
          routeNo: routePred.rNo || variant.routeNo,
          varId: routePred.v,
          x: Math.round(sample.x * 100) / 100,
          z: Math.round(sample.z * 100) / 100,
          lat: Number(sample.lat.toFixed(6)),
          lng: Number(sample.lng.toFixed(6)),
          headingRad: Math.round(sample.headingRad * 1000) / 1000,
          speedKmh,
          distAlongRoute: Math.round(distAlongRoute),
          routeLength: Math.round(totalLength),
          nextStopName: routePred.sN || '',
          etaSec,
          dts,
          sourceStopRemainMeters: Math.round(remainingMeters),
        };

        const existing = byPlate.get(plate);
        if (!existing) {
          byPlate.set(plate, { record, remainingDist: remainingMeters, timestampMs });
          continue;
        }
        // Prefer fresher telemetry (> 10s newer), else prefer closer downstream stop for tighter accuracy.
        if (timestampMs > existing.timestampMs + 10000 || (Math.abs(timestampMs - existing.timestampMs) <= 10000 && remainingMeters < existing.remainingDist)) {
          byPlate.set(plate, { record, remainingDist: remainingMeters, timestampMs });
        }
      }
    }
  }

  return Array.from(byPlate.values(), item => item.record);
}
