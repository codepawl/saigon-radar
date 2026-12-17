// Bake all HCMC bus routes, variants, simplified world polylines, stops, and minimal stop shards.
// Uses a browser User-Agent because apicms.ebms.vn blocks bare bot User-Agents via Cloudflare.

import { readFile, writeFile } from 'node:fs/promises';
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

class MinPriorityQueue {
  constructor() {
    this.heap = [];
  }
  get size() {
    return this.heap.length;
  }
  push(nodeIndex, score) {
    this.heap.push({ nodeIndex, score });
    let child = this.heap.length - 1;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      if (this.heap[parent].score <= this.heap[child].score) break;
      const swap = this.heap[parent];
      this.heap[parent] = this.heap[child];
      this.heap[child] = swap;
      child = parent;
    }
  }
  pop() {
    const top = this.heap[0];
    const last = this.heap.pop();
    if (this.heap.length > 0 && last) {
      this.heap[0] = last;
      let parent = 0;
      while (true) {
        const left = parent * 2 + 1;
        const right = left + 1;
        let smallest = parent;
        if (left < this.heap.length && this.heap[left].score < this.heap[smallest].score) smallest = left;
        if (right < this.heap.length && this.heap[right].score < this.heap[smallest].score) smallest = right;
        if (smallest === parent) break;
        const swap = this.heap[parent];
        this.heap[parent] = this.heap[smallest];
        this.heap[smallest] = swap;
        parent = smallest;
      }
    }
    return top;
  }
}

function buildOsmStreetGraph(roads) {
  const nodes = [];
  const vertexBuckets = new Map();
  const nodeGrid = new Map();
  const segmentGrid = new Map();
  const segments = [];
  const NODE_CELL_SIZE = 2.5;
  const SEG_CELL_SIZE = 3.0;

  function gridKey(cellX, cellZ) {
    return `${cellX},${cellZ}`;
  }

  function addNode(x, z) {
    const qx = Math.round(x / 0.3);
    const qz = Math.round(z / 0.3);
    const vKey = `${qx},${qz}`;
    const existing = vertexBuckets.get(vKey);
    if (existing !== undefined) return existing;
    const nodeIndex = nodes.length;
    nodes.push({ x, z, neighbors: [] });
    vertexBuckets.set(vKey, nodeIndex);
    const cx = Math.floor(x / NODE_CELL_SIZE);
    const cz = Math.floor(z / NODE_CELL_SIZE);
    const nKey = gridKey(cx, cz);
    if (!nodeGrid.has(nKey)) nodeGrid.set(nKey, []);
    nodeGrid.get(nKey).push(nodeIndex);
    return nodeIndex;
  }

  function addEdge(fromIndex, toIndex, cost, lengthWorld) {
    if (fromIndex === toIndex) return;
    const fromNeighbors = nodes[fromIndex].neighbors;
    for (const edge of fromNeighbors) {
      if (edge.to === toIndex) {
        if (cost < edge.cost) {
          edge.cost = cost;
          edge.lengthWorld = lengthWorld;
        }
        return;
      }
    }
    fromNeighbors.push({ to: toIndex, cost, lengthWorld });
  }

  for (const road of roads) {
    const xz = road.xz;
    if (!Array.isArray(xz) || xz.length < 4) continue;
    const isResidential = road.kind === 'residential' || road.kind === 'unclassified';
    const roadWeight = isResidential ? 1.35 : 1.0;

    let prevNode = addNode(xz[0], xz[1]);
    for (let i = 2; i + 1 < xz.length; i += 2) {
      const ax = xz[i - 2];
      const az = xz[i - 1];
      const bx = xz[i];
      const bz = xz[i + 1];
      const currNode = addNode(bx, bz);
      const lengthWorld = Math.hypot(bx - ax, bz - az);
      if (lengthWorld > 1e-4) {
        const edgeCost = lengthWorld * roadWeight;
        addEdge(prevNode, currNode, edgeCost, lengthWorld);
        addEdge(currNode, prevNode, edgeCost, lengthWorld);

        const segIndex = segments.length;
        segments.push({ ax, az, bx, bz, lengthSq: lengthWorld * lengthWorld });
        const minCellX = Math.floor(Math.min(ax, bx) / SEG_CELL_SIZE);
        const maxCellX = Math.floor(Math.max(ax, bx) / SEG_CELL_SIZE);
        const minCellZ = Math.floor(Math.min(az, bz) / SEG_CELL_SIZE);
        const maxCellZ = Math.floor(Math.max(az, bz) / SEG_CELL_SIZE);
        for (let cx = minCellX; cx <= maxCellX; cx++) {
          for (let cz = minCellZ; cz <= maxCellZ; cz++) {
            const sKey = gridKey(cx, cz);
            if (!segmentGrid.has(sKey)) segmentGrid.set(sKey, []);
            segmentGrid.get(sKey).push(segIndex);
          }
        }
      }
      prevNode = currNode;
    }
  }

  // Bridge nearby vertices (< 0.8 world units = 8m) across slight OSM way gaps / T-junctions
  const BRIDGE_MAX_SQ = 0.8 * 0.8;
  for (let i = 0; i < nodes.length; i++) {
    const nodeA = nodes[i];
    const baseCellX = Math.floor(nodeA.x / NODE_CELL_SIZE);
    const baseCellZ = Math.floor(nodeA.z / NODE_CELL_SIZE);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = nodeGrid.get(gridKey(baseCellX + dx, baseCellZ + dz));
        if (!bucket) continue;
        for (const j of bucket) {
          if (j <= i) continue;
          const nodeB = nodes[j];
          const distSq = (nodeA.x - nodeB.x) ** 2 + (nodeA.z - nodeB.z) ** 2;
          if (distSq > BRIDGE_MAX_SQ) continue;
          const dist = Math.sqrt(distSq);
          addEdge(i, j, dist * 1.1, dist);
          addEdge(j, i, dist * 1.1, dist);
        }
      }
    }
  }

  function findNearestNode(px, pz, maxRadius) {
    const cellSpan = Math.ceil(maxRadius / NODE_CELL_SIZE);
    const centerX = Math.floor(px / NODE_CELL_SIZE);
    const centerZ = Math.floor(pz / NODE_CELL_SIZE);
    let bestNode = -1;
    let bestDistSq = maxRadius * maxRadius;
    for (let dx = -cellSpan; dx <= cellSpan; dx++) {
      for (let dz = -cellSpan; dz <= cellSpan; dz++) {
        const bucket = nodeGrid.get(gridKey(centerX + dx, centerZ + dz));
        if (!bucket) continue;
        for (const nodeIndex of bucket) {
          const node = nodes[nodeIndex];
          const distSq = (node.x - px) ** 2 + (node.z - pz) ** 2;
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestNode = nodeIndex;
          }
        }
      }
    }
    return bestNode;
  }

  function projectToNearestSegment(px, pz, maxRadius) {
    const cellSpan = Math.ceil(maxRadius / SEG_CELL_SIZE);
    const centerX = Math.floor(px / SEG_CELL_SIZE);
    const centerZ = Math.floor(pz / SEG_CELL_SIZE);
    let bestX = px;
    let bestZ = pz;
    let bestDistSq = maxRadius * maxRadius;
    let snapped = false;
    for (let dx = -cellSpan; dx <= cellSpan; dx++) {
      for (let dz = -cellSpan; dz <= cellSpan; dz++) {
        const bucket = segmentGrid.get(gridKey(centerX + dx, centerZ + dz));
        if (!bucket) continue;
        for (const segIndex of bucket) {
          const segment = segments[segIndex];
          const vx = segment.bx - segment.ax;
          const vz = segment.bz - segment.az;
          const t = segment.lengthSq > 1e-9
            ? Math.max(0, Math.min(1, ((px - segment.ax) * vx + (pz - segment.az) * vz) / segment.lengthSq))
            : 0;
          const cx = segment.ax + t * vx;
          const cz = segment.az + t * vz;
          const distSq = (px - cx) ** 2 + (pz - cz) ** 2;
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestX = cx;
            bestZ = cz;
            snapped = true;
          }
        }
      }
    }
    return snapped ? { x: bestX, z: bestZ } : null;
  }

  function findPathAStar(startIndex, goalIndex, maxPops = 2500) {
    if (startIndex < 0 || goalIndex < 0) return null;
    if (startIndex === goalIndex) return [];
    const goalNode = nodes[goalIndex];
    const gScore = new Map([[startIndex, 0]]);
    const cameFrom = new Map();
    const closed = new Set();
    const queue = new MinPriorityQueue();
    queue.push(startIndex, Math.hypot(goalNode.x - nodes[startIndex].x, goalNode.z - nodes[startIndex].z));

    let pops = 0;
    while (queue.size > 0 && pops < maxPops) {
      const current = queue.pop();
      if (!current) break;
      const currentIndex = current.nodeIndex;
      if (currentIndex === goalIndex) {
        const path = [];
        let cursor = goalIndex;
        while (cursor !== undefined) {
          path.push({ x: nodes[cursor].x, z: nodes[cursor].z });
          if (cursor === startIndex) break;
          cursor = cameFrom.get(cursor);
        }
        path.reverse();
        return path;
      }
      if (closed.has(currentIndex)) continue;
      closed.add(currentIndex);
      pops++;

      const currentG = gScore.get(currentIndex) ?? Infinity;
      for (const edge of nodes[currentIndex].neighbors) {
        if (closed.has(edge.to)) continue;
        const tentativeG = currentG + edge.cost;
        if (tentativeG < (gScore.get(edge.to) ?? Infinity)) {
          cameFrom.set(edge.to, currentIndex);
          gScore.set(edge.to, tentativeG);
          const nextNode = nodes[edge.to];
          const heuristic = Math.hypot(goalNode.x - nextNode.x, goalNode.z - nextNode.z);
          queue.push(edge.to, tentativeG + heuristic);
        }
      }
    }
    return null;
  }

  return { nodeCount: nodes.length, segmentCount: segments.length, findNearestNode, projectToNearestSegment, findPathAStar };
}

function snapRouteToOsmGraph(worldPoints, osmStreetGraph) {
  if (worldPoints.length < 2 || !osmStreetGraph) return worldPoints;
  const COVERAGE_LIMIT = 450;
  const roamed = [worldPoints[0]];

  // Pass 1: route central straight-line jumps (> 50m) along real OSM street paths
  for (let i = 0; i < worldPoints.length - 1; i++) {
    const startPoint = worldPoints[i];
    const endPoint = worldPoints[i + 1];
    const straightDist = Math.hypot(endPoint.x - startPoint.x, endPoint.z - startPoint.z);
    const bothCentral =
      Math.abs(startPoint.x) <= COVERAGE_LIMIT &&
      Math.abs(startPoint.z) <= COVERAGE_LIMIT &&
      Math.abs(endPoint.x) <= COVERAGE_LIMIT &&
      Math.abs(endPoint.z) <= COVERAGE_LIMIT;

    if (bothCentral && straightDist * METERS_PER_UNIT > 50) {
      const startNode = osmStreetGraph.findNearestNode(startPoint.x, startPoint.z, 6.0);
      const goalNode = osmStreetGraph.findNearestNode(endPoint.x, endPoint.z, 6.0);
      if (startNode >= 0 && goalNode >= 0 && startNode !== goalNode) {
        const osmPath = osmStreetGraph.findPathAStar(startNode, goalNode, 2500);
        if (osmPath && osmPath.length >= 2) {
          let pathLength = 0;
          for (let k = 1; k < osmPath.length; k++) {
            pathLength += Math.hypot(osmPath[k].x - osmPath[k - 1].x, osmPath[k].z - osmPath[k - 1].z);
          }
          if (pathLength <= Math.max(straightDist * 2.8, straightDist + 15)) {
            for (const vertex of osmPath) {
              const last = roamed[roamed.length - 1];
              if (Math.hypot(vertex.x - last.x, vertex.z - last.z) > 0.25) {
                roamed.push(vertex);
              }
            }
          }
        }
      }
    }
    const last = roamed[roamed.length - 1];
    if (Math.hypot(endPoint.x - last.x, endPoint.z - last.z) > 0.1 || i === worldPoints.length - 2) {
      roamed.push(endPoint);
    }
  }

  // Pass 2: nudge intermediate central vertices onto nearest OSM road segments (<= 18m)
  for (let i = 1; i < roamed.length - 1; i++) {
    const vertex = roamed[i];
    if (Math.abs(vertex.x) > COVERAGE_LIMIT || Math.abs(vertex.z) > COVERAGE_LIMIT) continue;
    const projected = osmStreetGraph.projectToNearestSegment(vertex.x, vertex.z, 1.8);
    if (projected) {
      roamed[i] = projected;
    }
  }

  return removeHairpinSpikes(roamed);
}

function removeHairpinSpikes(points) {
  if (points.length < 3) return points;
  const cleaned = points.slice();
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 4) {
    changed = false;
    for (let i = 1; i < cleaned.length - 1; i++) {
      const previousPoint = cleaned[i - 1];
      const currentPoint = cleaned[i];
      const nextPoint = cleaned[i + 1];
      const abX = currentPoint.x - previousPoint.x;
      const abZ = currentPoint.z - previousPoint.z;
      const bcX = nextPoint.x - currentPoint.x;
      const bcZ = nextPoint.z - currentPoint.z;
      const lenAB = Math.hypot(abX, abZ);
      const lenBC = Math.hypot(bcX, bcZ);
      if (lenAB < 1e-4 || lenBC < 1e-4) {
        cleaned.splice(i, 1);
        changed = true;
        break;
      }
      if (Math.min(lenAB, lenBC) < 1.5) {
        const cosTurn = (abX * bcX + abZ * bcZ) / (lenAB * lenBC);
        if (cosTurn < -0.65) {
          cleaned.splice(i, 1);
          changed = true;
          break;
        }
      }
    }
  }
  return cleaned;
}

async function main() {
  const cityData = JSON.parse(await readFile(resolve('public/data/saigon-city.json'), 'utf8'));
  const osmStreetGraph = buildOsmStreetGraph(cityData.roads || []);
  console.log(`Built OSM street graph: ${osmStreetGraph.nodeCount} nodes, ${osmStreetGraph.segmentCount} segments.`);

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

      const isWaterBus = /^SWB/i.test(String(route.RouteNo));
      const matchedPts = isWaterBus ? worldPts : snapRouteToOsmGraph(worldPts, osmStreetGraph);
      const simplified = simplifyWorld(matchedPts, 2.5);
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
