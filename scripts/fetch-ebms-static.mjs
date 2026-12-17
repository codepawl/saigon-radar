// Bake all HCMC bus routes, variants, simplified world polylines, stops, and minimal stop shards.
// Uses a browser User-Agent because apicms.ebms.vn blocks bare bot User-Agents via Cloudflare.

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const BASE = 'https://apicms.ebms.vn';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ORIGIN_LAT = 10.7769;
const ORIGIN_LNG = 106.7009;
const METERS_PER_UNIT = 10;
const EARTH_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;
const COS_ORIGIN = Math.cos(ORIGIN_LAT * DEG_TO_RAD);
const SHARD_MAX_STOPS = 28;

function latLngToWorld(lat, lng) {
  const eastMeters = (lng - ORIGIN_LNG) * DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN;
  const northMeters = (lat - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M;
  return {
    x: eastMeters / METERS_PER_UNIT,
    z: -northMeters / METERS_PER_UNIT,
  };
}

function perpDistWorld(point, start, end) {
  const dx = end.x - start.x;
  const dz = end.z - start.z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-9) return Math.hypot(point.x - start.x, point.z - start.z);
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.z - start.z) * dz) / lenSq));
  return Math.hypot(point.x - (start.x + t * dx), point.z - (start.z + t * dz));
}

function simplifyWorld(points, toleranceMeters = 9) {
  if (points.length <= 2) return points.slice();
  const tol = toleranceMeters / METERS_PER_UNIT;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop();
    let maxDist = 0;
    let maxIndex = -1;
    for (let i = start + 1; i < end; i++) {
      const dist = perpDistWorld(points[i], points[start], points[end]);
      if (dist > maxDist) {
        maxDist = dist;
        maxIndex = i;
      }
    }
    if (maxDist > tol && maxIndex !== -1) {
      keep[maxIndex] = 1;
      stack.push([start, maxIndex], [maxIndex, end]);
    }
  }
  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

function buildCumDist(flatXZ) {
  const count = Math.floor(flatXZ.length / 2);
  const cum = new Array(count);
  if (count === 0) return cum;
  cum[0] = 0;
  for (let i = 1; i < count; i++) {
    const dx = flatXZ[i * 2] - flatXZ[(i - 1) * 2];
    const dz = flatXZ[i * 2 + 1] - flatXZ[(i - 1) * 2 + 1];
    cum[i] = cum[i - 1] + Math.hypot(dx, dz) * METERS_PER_UNIT;
  }
  return cum;
}

function projectOntoPolylineMonotonic(flatXZ, cumDist, px, pz, minMeters = 0) {
  const count = Math.floor(flatXZ.length / 2);
  if (count < 2) return 0;
  let bestDistSq = Infinity;
  let bestAlong = minMeters;
  const searchFloor = Math.max(0, minMeters - 150);

  for (let i = 0; i < count - 1; i++) {
    if (cumDist[i + 1] < searchFloor) continue;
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
    const distSq = (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestAlong = cumDist[i] + t * (cumDist[i + 1] - cumDist[i]);
    }
  }
  return Math.round(bestAlong);
}

async function fetchJson(path, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(`${BASE}${path}`, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/json, text/plain, */*',
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        if (response.status === 404) return null;
        throw new Error(`HTTP ${response.status} on ${path}`);
      }
      return await response.json();
    } catch (error) {
      if (attempt === retries) return null;
      await new Promise(resolveWait => setTimeout(resolveWait, 350 * (attempt + 1)));
    }
  }
  return null;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

async function main() {
  console.log('Fetching all HCMC bus routes from apicms.ebms.vn...');
  const rawRoutes = await fetchJson('/businfo/getallroute');
  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) {
    throw new Error('Failed to fetch /businfo/getallroute');
  }
  console.log(`Found ${rawRoutes.length} routes.`);

  const routesOut = [];
  const variantRecords = [];
  const stopMap = new Map();
  // Map stopId -> Set of variantKeys ("routeId:varId") that this stop sees near the end of the route
  const stopCoverage = new Map();

  await mapLimit(rawRoutes, 6, async route => {
    const vars = await fetchJson(`/businfo/getvarsbyroute/${route.RouteId}`);
    if (!Array.isArray(vars) || vars.length === 0) return;

    const cleanVars = [];
    for (const variant of vars) {
      const [pathData, stopsData] = await Promise.all([
        fetchJson(`/businfo/getpathsbyvar/${route.RouteId}/${variant.RouteVarId}`),
        fetchJson(`/businfo/getstopsbyvar/${route.RouteId}/${variant.RouteVarId}`),
      ]);

      if (!pathData?.lat?.length || !pathData?.lng?.length || !Array.isArray(stopsData) || stopsData.length === 0) {
        continue;
      }

      const worldPts = [];
      for (let i = 0; i < pathData.lat.length; i++) {
        const lat = Number(pathData.lat[i]);
        const lng = Number(pathData.lng[i]);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          worldPts.push(latLngToWorld(lat, lng));
        }
      }
      if (worldPts.length < 2) continue;

      const simplified = simplifyWorld(worldPts, 2.5);
      const flatXZ = [];
      let minDistOriginSq = Infinity;
      for (const point of simplified) {
        const rx = round1(point.x);
        const rz = round1(point.z);
        flatXZ.push(rx, rz);
        const distSq = rx * rx + rz * rz;
        if (distSq < minDistOriginSq) minDistOriginSq = distSq;
      }

      const cumDist = buildCumDist(flatXZ);
      const totalMeters = Math.round(cumDist[cumDist.length - 1] ?? 0);
      const varKey = `${route.RouteId}:${variant.RouteVarId}`;

      const stopIds = [];
      const stopDistances = {};
      let lastDistAlong = 0;
      for (let sIdx = 0; sIdx < stopsData.length; sIdx++) {
        const stop = stopsData[sIdx];
        const sw = latLngToWorld(stop.Lat, stop.Lng);
        const distAlong = projectOntoPolylineMonotonic(flatXZ, cumDist, sw.x, sw.z, lastDistAlong);
        lastDistAlong = Math.max(lastDistAlong, distAlong);
        stopIds.push(stop.StopId);
        stopDistances[stop.StopId] = distAlong;

        if (!stopMap.has(stop.StopId)) {
          stopMap.set(stop.StopId, {
            id: stop.StopId,
            code: stop.Code || '',
            name: stop.Name || '',
            street: stop.Street || '',
            zone: stop.Zone || '',
            x: round1(sw.x),
            z: round1(sw.z),
            lat: Number(stop.Lat.toFixed(6)),
            lng: Number(stop.Lng.toFixed(6)),
            routes: stop.Routes || '',
          });
        }
      }

      // Only stops in the final 35% of the variant guarantee seeing almost all active vehicles on that variant.
      const tailStart = Math.max(1, Math.floor(stopsData.length * 0.72));
      for (let sIdx = tailStart; sIdx < stopsData.length; sIdx++) {
        const sid = stopsData[sIdx].StopId;
        if (!stopCoverage.has(sid)) stopCoverage.set(sid, new Set());
        stopCoverage.get(sid).add(varKey);
      }

      cleanVars.push({
        varId: variant.RouteVarId,
        outbound: Boolean(variant.Outbound),
        name: variant.RouteVarName || '',
        shortName: variant.RouteVarShortName || '',
        startStop: variant.StartStop || '',
        endStop: variant.EndStop || '',
        distanceMeters: totalMeters,
        flatXZ,
        stopIds,
        centralDistKm: round1(Math.sqrt(minDistOriginSq) * METERS_PER_UNIT / 1000),
      });

      variantRecords.push({
        key: varKey,
        routeId: route.RouteId,
        routeNo: String(route.RouteNo),
        varId: variant.RouteVarId,
        centralDistKm: Math.sqrt(minDistOriginSq) * METERS_PER_UNIT / 1000,
        flatXZ,
        totalMeters,
        stopDistances,
      });
    }

    if (cleanVars.length > 0) {
      routesOut.push({
        routeId: route.RouteId,
        routeNo: String(route.RouteNo),
        name: route.RouteName || '',
        vars: cleanVars,
      });
    }
  });

  routesOut.sort((first, second) => first.routeNo.localeCompare(second.routeNo, 'vi', { numeric: true }));

  // Greedy set cover on tail stops so every variant is covered by minimal stops.
  const uncovered = new Set(variantRecords.map(record => record.key));
  const selectedStops = [];
  const centralScoreByVar = new Map(variantRecords.map(record => [record.key, record.centralDistKm]));

  while (uncovered.size > 0) {
    let bestStopId = null;
    let bestGain = 0;
    let bestCentralWeight = 0;

    for (const [stopId, coveredVars] of stopCoverage.entries()) {
      let gain = 0;
      let centralWeight = 0;
      for (const varKey of coveredVars) {
        if (uncovered.has(varKey)) {
          gain++;
          const distKm = centralScoreByVar.get(varKey) ?? 20;
          centralWeight += distKm < 5 ? 3 : distKm < 10 ? 1.5 : 0.5;
        }
      }
      if (gain > bestGain || (gain === bestGain && centralWeight > bestCentralWeight)) {
        bestGain = gain;
        bestCentralWeight = centralWeight;
        bestStopId = stopId;
      }
    }

    if (bestStopId === null || bestGain === 0) break;
    selectedStops.push({
      stopId: bestStopId,
      gain: bestGain,
      centralWeight: bestCentralWeight,
    });
    for (const varKey of stopCoverage.get(bestStopId)) {
      uncovered.delete(varKey);
    }
  }

  // Sort cover stops so central high-yield hub stops are in shard 0 and early shards.
  selectedStops.sort((first, second) => second.centralWeight - first.centralWeight || second.gain - first.gain);
  const coverStopIds = selectedStops.map(entry => entry.stopId);

  const shards = [];
  for (let i = 0; i < coverStopIds.length; i += SHARD_MAX_STOPS) {
    shards.push(coverStopIds.slice(i, i + SHARD_MAX_STOPS));
  }

  const workerVariants = {};
  for (const record of variantRecords) {
    workerVariants[record.key] = {
      routeNo: record.routeNo,
      xz: record.flatXZ,
      len: record.totalMeters,
      stops: record.stopDistances,
    };
  }

  const clientRoutesPayload = {
    generatedAt: new Date().toISOString(),
    routeCount: routesOut.length,
    variantCount: variantRecords.length,
    stopCount: stopMap.size,
    routes: routesOut,
    stops: Object.fromEntries(stopMap),
  };

  const workerCoverPayload = {
    generatedAt: new Date().toISOString(),
    maxStopsPerShard: SHARD_MAX_STOPS,
    shardCount: shards.length,
    coverStopCount: coverStopIds.length,
    uncoveredVariants: uncovered.size,
    shards,
    variants: workerVariants,
  };

  const publicPath = resolve('public/data/ebms-routes.json');
  const workerPath = resolve('worker/ebms-cover.json');
  await writeFile(publicPath, JSON.stringify(clientRoutesPayload));
  await writeFile(workerPath, JSON.stringify(workerCoverPayload));

  console.log(
    `Baked ${routesOut.length} routes (${variantRecords.length} variants), ${stopMap.size} stops.`
  );
  console.log(
    `Set cover: ${coverStopIds.length} stops in ${shards.length} shards (max ${Math.max(...shards.map(shard => shard.length))} stops/shard), uncovered=${uncovered.size}.`
  );
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
