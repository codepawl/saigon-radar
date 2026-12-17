import { sampleFlatPolylineAtMeters } from '../shared/geo.js';
import type { TrafficSegment } from '../../worker/traffic.js';
import type { InterpolatedBus, RouteVariantLookup } from './fleet-interpolator.js';

export type TrafficSeverity = 'smooth' | 'busy' | 'congested';

export interface LiveTrafficRibbon {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  speedKmh: number;
  ratio: number;
  severity: TrafficSeverity;
  probeCount: number;
  source: 'ebms-probe' | 'tomtom';
}

export interface TrafficHotspot {
  id: string;
  x: number;
  z: number;
  avgSpeedKmh: number;
  busCount: number;
  label: string;
  severity: 'congested' | 'busy';
}

export interface CityTrafficSummary {
  activeProbeCount: number;
  averageSpeedKmh: number;
  congestedBusCount: number;
  busyBusCount: number;
  smoothBusCount: number;
  corridorCount: number;
  hotspotCount: number;
  source: 'tomtom+ebms' | 'ebms-probes';
}

export interface LiveTrafficResult {
  ribbons: LiveTrafficRibbon[];
  hotspots: TrafficHotspot[];
  summary: CityTrafficSummary;
}

export const SMOOTH_SPEED_KMH = 22;
export const CONGESTED_SPEED_KMH = 12;

export function classifyTrafficSpeed(speedKmh: number): TrafficSeverity {
  if (speedKmh < CONGESTED_SPEED_KMH) return 'congested';
  if (speedKmh < SMOOTH_SPEED_KMH) return 'busy';
  return 'smooth';
}

export function trafficSpeedRatio(speedKmh: number): number {
  return Math.max(0.08, Math.min(1, speedKmh / 34));
}

export function trafficSeverityColor(severity: TrafficSeverity): [number, number, number] {
  if (severity === 'congested') return [0.94, 0.24, 0.24];
  if (severity === 'busy') return [0.96, 0.62, 0.12];
  return [0.10, 0.78, 0.48];
}

function cleanStopLabel(rawStopName: string): string {
  const trimmed = rawStopName.trim().replace(/\s+/g, ' ');
  if (!trimmed) return 'Khu vực trung tâm';
  if (trimmed.length <= 22) return trimmed;
  return `${trimmed.slice(0, 21).trim()}...`;
}

interface CorridorAccumulator {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  speedSum: number;
  count: number;
  centerDistanceSq: number;
}

interface HotspotBucket {
  sumX: number;
  sumZ: number;
  speedSum: number;
  count: number;
  labelCounts: Map<string, number>;
}

/**
 * Derives live street traffic flow ribbons and congestion hotspots directly
 * from real-time EBMS GPS bus probe speeds along OSM-matched road corridors,
 * seamlessly merging TomTom flow segments when configured.
 */
export function computeLiveTrafficFlow(
  activeBuses: readonly InterpolatedBus[],
  getVariantLookup: (routeId: number, varId: number) => RouteVariantLookup | undefined,
  tomTomSegments: readonly TrafficSegment[] = [],
  maxRibbons = 320,
  maxHotspots = 8,
  resolveLocationLabel?: (x: number, z: number) => string | null,
): LiveTrafficResult {
  const corridorBuckets = new Map<string, CorridorAccumulator>();
  const hotspotBuckets = new Map<string, HotspotBucket>();

  let speedTotal = 0;
  let validProbeCount = 0;
  let congestedBusCount = 0;
  let busyBusCount = 0;
  let smoothBusCount = 0;

  for (const bus of activeBuses) {
    if (!Number.isFinite(bus.speedKmh) || bus.speedKmh < 0 || bus.speedKmh > 95) continue;
    validProbeCount += 1;
    speedTotal += bus.speedKmh;

    const severity = classifyTrafficSpeed(bus.speedKmh);
    if (severity === 'congested') congestedBusCount += 1;
    else if (severity === 'busy') busyBusCount += 1;
    else smoothBusCount += 1;

    // Collect slow probes for congestion hotspot detection
    if (bus.speedKmh < 14 && Math.abs(bus.x) <= 520 && Math.abs(bus.z) <= 520) {
      const cellX = Math.floor(bus.x / 18);
      const cellZ = Math.floor(bus.z / 18);
      const bucketKey = `${cellX},${cellZ}`;
      let bucket = hotspotBuckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          sumX: 0,
          sumZ: 0,
          speedSum: 0,
          count: 0,
          labelCounts: new Map<string, number>(),
        };
        hotspotBuckets.set(bucketKey, bucket);
      }
      bucket.sumX += bus.x;
      bucket.sumZ += bus.z;
      bucket.speedSum += bus.speedKmh;
      bucket.count += 1;
      const stopLabel = cleanStopLabel(bus.nextStopName);
      bucket.labelCounts.set(stopLabel, (bucket.labelCounts.get(stopLabel) ?? 0) + 1);
    }

    // Trace a tight road-hugging arterial corridor around this live bus along its OSM-matched polyline
    const lookup = getVariantLookup(bus.routeId, bus.varId);
    if (lookup && lookup.flatXZ.length >= 4 && lookup.totalMeters > 20) {
      const spanStart = Math.max(0, bus.distAlongRoute - 90);
      const spanEnd = Math.min(lookup.totalMeters, bus.distAlongRoute + 115);
      const stepMeters = 28;
      const sampleCount = Math.max(2, Math.min(8, Math.ceil((spanEnd - spanStart) / stepMeters) + 1));

      let previousPoint = sampleFlatPolylineAtMeters(lookup.flatXZ, lookup.cumDist, spanStart);
      for (let stepIndex = 1; stepIndex < sampleCount; stepIndex++) {
        const fraction = stepIndex / (sampleCount - 1);
        const sampleMeters = spanStart + (spanEnd - spanStart) * fraction;
        const nextPoint = sampleFlatPolylineAtMeters(lookup.flatXZ, lookup.cumDist, sampleMeters);
        const deltaX = nextPoint.x - previousPoint.x;
        const deltaZ = nextPoint.z - previousPoint.z;
        const segmentLength = Math.hypot(deltaX, deltaZ);

        if (segmentLength >= 0.7 && segmentLength <= 5.2) {
          const midX = (previousPoint.x + nextPoint.x) * 0.5;
          const midZ = (previousPoint.z + nextPoint.z) * 0.5;
          const orientationBucket = Math.round(((Math.atan2(deltaZ, deltaX) + Math.PI) % Math.PI) / (Math.PI / 6));
          const corridorKey = `${Math.round(midX / 4.2)},${Math.round(midZ / 4.2)},${orientationBucket}`;
          const existing = corridorBuckets.get(corridorKey);
          if (existing) {
            existing.speedSum += bus.speedKmh;
            existing.count += 1;
          } else {
            corridorBuckets.set(corridorKey, {
              ax: previousPoint.x,
              az: previousPoint.z,
              bx: nextPoint.x,
              bz: nextPoint.z,
              speedSum: bus.speedKmh,
              count: 1,
              centerDistanceSq: midX * midX + midZ * midZ,
            });
          }
        }
        previousPoint = nextPoint;
      }
    } else {
      // Fallback when variant polyline is unavailable: short segment along heading
      const halfSpan = 2.6;
      const cosHeading = Math.cos(bus.headingRad);
      const sinHeading = Math.sin(bus.headingRad);
      const ax = bus.x - cosHeading * halfSpan;
      const az = bus.z + sinHeading * halfSpan;
      const bx = bus.x + cosHeading * halfSpan;
      const bz = bus.z - sinHeading * halfSpan;
      const corridorKey = `${Math.round(bus.x / 4.5)},${Math.round(bus.z / 4.5)},f`;
      const existing = corridorBuckets.get(corridorKey);
      if (existing) {
        existing.speedSum += bus.speedKmh;
        existing.count += 1;
      } else {
        corridorBuckets.set(corridorKey, {
          ax,
          az,
          bx,
          bz,
          speedSum: bus.speedKmh,
          count: 1,
          centerDistanceSq: bus.x * bus.x + bus.z * bus.z,
        });
      }
    }
  }

  const ribbons: LiveTrafficRibbon[] = [];

  // Optional TomTom segments always take priority when configured
  for (const segment of tomTomSegments) {
    if (segment.xz.length < 4) continue;
    for (let index = 0; index + 3 < segment.xz.length; index += 2) {
      if (ribbons.length >= maxRibbons) break;
      const ax = segment.xz[index];
      const az = segment.xz[index + 1];
      const bx = segment.xz[index + 2];
      const bz = segment.xz[index + 3];
      if (Math.hypot(bx - ax, bz - az) < 0.8) continue;
      const severity: TrafficSeverity =
        segment.ratio >= 0.7 ? 'smooth' : segment.ratio >= 0.42 ? 'busy' : 'congested';
      ribbons.push({
        ax,
        az,
        bx,
        bz,
        speedKmh: segment.currentSpeed,
        ratio: segment.ratio,
        severity,
        probeCount: 1,
        source: 'tomtom',
      });
    }
  }

  // Rank EBMS probe corridors: congested & busy corridors + multi-bus arterials near Saigon core first
  const probeCorridors: Array<LiveTrafficRibbon & { priority: number }> = [];
  for (const bucket of corridorBuckets.values()) {
    const averageSpeed = bucket.speedSum / bucket.count;
    const severity = classifyTrafficSpeed(averageSpeed);
    const severityBoost = severity === 'congested' ? 400 : severity === 'busy' ? 180 : 40;
    const coreBonus = Math.max(0, 120 - Math.sqrt(bucket.centerDistanceSq) * 0.25);
    const priority = severityBoost + bucket.count * 26 + coreBonus;
    probeCorridors.push({
      ax: bucket.ax,
      az: bucket.az,
      bx: bucket.bx,
      bz: bucket.bz,
      speedKmh: averageSpeed,
      ratio: trafficSpeedRatio(averageSpeed),
      severity,
      probeCount: bucket.count,
      source: 'ebms-probe',
      priority,
    });
  }
  probeCorridors.sort((first, second) => second.priority - first.priority);

  const remainingSlots = Math.max(0, maxRibbons - ribbons.length);
  for (let index = 0; index < Math.min(remainingSlots, probeCorridors.length); index++) {
    const item = probeCorridors[index];
    ribbons.push({
      ax: item.ax,
      az: item.az,
      bx: item.bx,
      bz: item.bz,
      speedKmh: item.speedKmh,
      ratio: item.ratio,
      severity: item.severity,
      probeCount: item.probeCount,
      source: item.source,
    });
  }

  // Extract top congestion hotspots with spatial separation and accurate local street naming
  const rawHotspots: Array<TrafficHotspot & { score: number }> = [];
  for (const [key, bucket] of hotspotBuckets.entries()) {
    const avgSpeedKmh = bucket.speedSum / bucket.count;
    if (bucket.count < 2 && avgSpeedKmh > 6) continue;
    const centerX = bucket.sumX / bucket.count;
    const centerZ = bucket.sumZ / bucket.count;
    const streetName = resolveLocationLabel?.(centerX, centerZ);
    let bestLabel = streetName ? cleanStopLabel(streetName) : 'Khu vực trung tâm';
    if (!streetName) {
      let bestLabelCount = -1;
      for (const [label, labelCount] of bucket.labelCounts.entries()) {
        if (labelCount > bestLabelCount) {
          bestLabelCount = labelCount;
          bestLabel = label;
        }
      }
    }
    const severity: 'congested' | 'busy' = avgSpeedKmh < CONGESTED_SPEED_KMH ? 'congested' : 'busy';
    const score = bucket.count * 35 + Math.max(0, 18 - avgSpeedKmh) * 6;
    rawHotspots.push({
      id: `hotspot-${key}`,
      x: centerX,
      z: centerZ,
      avgSpeedKmh,
      busCount: bucket.count,
      label: bestLabel,
      severity,
      score,
    });
  }
  rawHotspots.sort((first, second) => second.score - first.score);

  const hotspots: TrafficHotspot[] = [];
  const usedLabels = new Set<string>();
  for (const candidate of rawHotspots) {
    if (hotspots.length >= maxHotspots) break;
    const tooClose = hotspots.some(
      existing => Math.hypot(existing.x - candidate.x, existing.z - candidate.z) < 32,
    );
    if (tooClose) continue;
    const labelKey = candidate.label.toLowerCase();
    if (usedLabels.has(labelKey) && hotspots.length >= 2) continue;
    usedLabels.add(labelKey);
    hotspots.push({
      id: candidate.id,
      x: candidate.x,
      z: candidate.z,
      avgSpeedKmh: Math.round(candidate.avgSpeedKmh),
      busCount: candidate.busCount,
      label: candidate.label,
      severity: candidate.severity,
    });
  }

  return {
    ribbons,
    hotspots,
    summary: {
      activeProbeCount: validProbeCount,
      averageSpeedKmh: validProbeCount > 0 ? Math.round(speedTotal / validProbeCount) : 0,
      congestedBusCount,
      busyBusCount,
      smoothBusCount,
      corridorCount: ribbons.length,
      hotspotCount: hotspots.length,
      source: tomTomSegments.length > 0 ? 'tomtom+ebms' : 'ebms-probes',
    },
  };
}
