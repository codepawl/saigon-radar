// Tangent-plane geographic projection centered on District 1, Ho Chi Minh City.
// Scale: 1 world unit = 10 meters (+X = East, -Z = North, +Y = Up).

export const ORIGIN_LAT = 10.7769;
export const ORIGIN_LNG = 106.7009;
export const METERS_PER_WORLD_UNIT = 10;

const EARTH_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;
const COS_ORIGIN = Math.cos(ORIGIN_LAT * DEG_TO_RAD);

export interface WorldPoint {
  x: number;
  z: number;
}

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface PolylineSample {
  x: number;
  z: number;
  lat: number;
  lng: number;
  headingRad: number;
}

export function latLngToWorld(lat: number, lng: number): WorldPoint {
  const eastMeters = (lng - ORIGIN_LNG) * DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN;
  const northMeters = (lat - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M;
  return {
    x: eastMeters / METERS_PER_WORLD_UNIT,
    z: -northMeters / METERS_PER_WORLD_UNIT,
  };
}

export function worldToLatLng(x: number, z: number): LatLngPoint {
  const eastMeters = x * METERS_PER_WORLD_UNIT;
  const northMeters = -z * METERS_PER_WORLD_UNIT;
  return {
    lat: ORIGIN_LAT + (northMeters / EARTH_RADIUS_M) / DEG_TO_RAD,
    lng: ORIGIN_LNG + (eastMeters / (EARTH_RADIUS_M * COS_ORIGIN)) / DEG_TO_RAD,
  };
}

export function worldDistanceMeters(first: WorldPoint, second: WorldPoint): number {
  return Math.hypot(second.x - first.x, second.z - first.z) * METERS_PER_WORLD_UNIT;
}

export function haversineMeters(first: LatLngPoint, second: LatLngPoint): number {
  const dLat = (second.lat - first.lat) * DEG_TO_RAD;
  const dLng = (second.lng - first.lng) * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(first.lat * DEG_TO_RAD) * Math.cos(second.lat * DEG_TO_RAD) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function perpendicularDistanceWorld(point: WorldPoint, start: WorldPoint, end: WorldPoint): number {
  const dx = end.x - start.x;
  const dz = end.z - start.z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-9) return Math.hypot(point.x - start.x, point.z - start.z);
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.z - start.z) * dz) / lenSq));
  return Math.hypot(point.x - (start.x + t * dx), point.z - (start.z + t * dz));
}

export function simplifyWorldPolyline(points: WorldPoint[], toleranceMeters = 8): WorldPoint[] {
  if (points.length <= 2) return points.slice();
  const tolWorld = toleranceMeters / METERS_PER_WORLD_UNIT;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    let maxDist = 0;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const dist = perpendicularDistanceWorld(points[i], points[start], points[end]);
      if (dist > maxDist) {
        maxDist = dist;
        maxIdx = i;
      }
    }
    if (maxDist > tolWorld && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: WorldPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

/**
 * Computes cumulative distance in meters for a flat [x0, z0, x1, z1, ...] world polyline.
 */
export function buildCumulativeDistances(flatXZ: number[]): number[] {
  const count = Math.floor(flatXZ.length / 2);
  const cum = new Array<number>(count);
  if (count === 0) return cum;
  cum[0] = 0;
  for (let i = 1; i < count; i++) {
    const dx = flatXZ[i * 2] - flatXZ[(i - 1) * 2];
    const dz = flatXZ[i * 2 + 1] - flatXZ[(i - 1) * 2 + 1];
    cum[i] = cum[i - 1] + Math.hypot(dx, dz) * METERS_PER_WORLD_UNIT;
  }
  return cum;
}

/**
 * Projects a world point onto a flat [x, z, ...] polyline and returns distance from start in meters.
 */
export function projectPointOntoPolylineMeters(flatXZ: number[], cumDist: number[], px: number, pz: number): number {
  const count = Math.floor(flatXZ.length / 2);
  if (count < 2) return 0;
  let bestDistSq = Infinity;
  let bestAlong = 0;

  for (let i = 0; i < count - 1; i++) {
    const ax = flatXZ[i * 2];
    const az = flatXZ[i * 2 + 1];
    const bx = flatXZ[(i + 1) * 2];
    const bz = flatXZ[(i + 1) * 2 + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq)) : 0;
    const cx = ax + t * dx;
    const cz = az + t * dz;
    const dSq = (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      const segMeters = cumDist[i + 1] - cumDist[i];
      bestAlong = cumDist[i] + t * segMeters;
    }
  }
  return bestAlong;
}

/**
 * Samples a flat [x, z, ...] world polyline at `distMeters` from its start.
 * headingRad follows Crucible Y-rotation where local +X faces travel direction: atan2(-dz, dx).
 */
export function sampleFlatPolylineAtMeters(
  flatXZ: number[],
  cumDist: number[],
  distMeters: number,
): PolylineSample {
  const count = Math.floor(flatXZ.length / 2);
  if (count === 0) return { x: 0, z: 0, lat: ORIGIN_LAT, lng: ORIGIN_LNG, headingRad: 0 };
  if (count === 1) {
    const ll = worldToLatLng(flatXZ[0], flatXZ[1]);
    return { x: flatXZ[0], z: flatXZ[1], lat: ll.lat, lng: ll.lng, headingRad: 0 };
  }

  const total = cumDist[count - 1];
  const clamped = Math.max(0, Math.min(total, distMeters));

  let lo = 0;
  let hi = count - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumDist[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }

  const segStart = cumDist[lo];
  const segEnd = cumDist[lo + 1];
  const segLen = segEnd - segStart;
  const t = segLen > 1e-6 ? Math.max(0, Math.min(1, (clamped - segStart) / segLen)) : 0;

  const ax = flatXZ[lo * 2];
  const az = flatXZ[lo * 2 + 1];
  const bx = flatXZ[(lo + 1) * 2];
  const bz = flatXZ[(lo + 1) * 2 + 1];

  const x = ax + (bx - ax) * t;
  const z = az + (bz - az) * t;
  const headingRad = Math.atan2(-(bz - az), bx - ax);
  const ll = worldToLatLng(x, z);

  return { x, z, lat: ll.lat, lng: ll.lng, headingRad };
}
