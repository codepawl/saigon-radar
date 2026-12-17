// Bake Ho Chi Minh City OSM buildings, accurate river/canal shorelines, auto-detected water-crossing bridges,
// parks, urban trees, and complete street coverage. Supports `--roads-only` to reuse cached buildings/water/parks.

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const ORIGIN_LAT = 10.7769;
const ORIGIN_LNG = 106.7009;
const METERS_PER_UNIT = 10;
const EARTH_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;
const COS_ORIGIN = Math.cos(ORIGIN_LAT * DEG_TO_RAD);

const INNER_CITY_BBOX = '10.745,106.655,10.812,106.742';
const CORE_RESIDENTIAL_BBOX = '10.760,106.675,10.795,106.720';
const METRO_ROADS_BBOX = '10.742,106.652,10.816,10.746';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

function latLngToWorld(lat, lng) {
  const eastMeters = (lng - ORIGIN_LNG) * DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN;
  const northMeters = (lat - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M;
  return {
    x: eastMeters / METERS_PER_UNIT,
    z: -northMeters / METERS_PER_UNIT,
  };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function isTunnelRoadName(roadName) {
  return /(^|\s)(hầm|ham\s+chui)\b|\btunnel\b/i.test(roadName || '');
}

function isRoadInsideSaigon(flatXZ) {
  if (!Array.isArray(flatXZ) || flatXZ.length < 4) return false;
  for (let i = 0; i + 1 < flatXZ.length; i += 2) {
    if (Math.abs(flatXZ[i]) > 1000 || Math.abs(flatXZ[i + 1]) > 1000) {
      return false;
    }
  }
  return true;
}

function polygonAreaMetersSq(worldPts) {
  let sum = 0;
  for (let i = 0; i < worldPts.length; i++) {
    const current = worldPts[i];
    const next = worldPts[(i + 1) % worldPts.length];
    sum += current.x * next.z - next.x * current.z;
  }
  return Math.abs(sum) * 0.5 * METERS_PER_UNIT * METERS_PER_UNIT;
}

function pointInWorldPolygon(px, pz, flatXZ) {
  const count = Math.floor(flatXZ.length / 2);
  let inside = false;
  for (let i = 0, j = count - 1; i < count; j = i++) {
    const xi = flatXZ[i * 2];
    const zi = flatXZ[i * 2 + 1];
    const xj = flatXZ[j * 2];
    const zj = flatXZ[j * 2 + 1];
    const intersect = zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function computeBBox(flatXZ) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 1 < flatXZ.length; i += 2) {
    if (flatXZ[i] < minX) minX = flatXZ[i];
    if (flatXZ[i] > maxX) maxX = flatXZ[i];
    if (flatXZ[i + 1] < minZ) minZ = flatXZ[i + 1];
    if (flatXZ[i + 1] > maxZ) maxZ = flatXZ[i + 1];
  }
  return { minX, maxX, minZ, maxZ };
}

function pointInAnyWaterPoly(px, pz, waterRecords) {
  for (const record of waterRecords) {
    const box = record.box;
    if (px < box.minX || px > box.maxX || pz < box.minZ || pz > box.maxZ) continue;
    if (pointInWorldPolygon(px, pz, record.xz)) return true;
  }
  return false;
}

async function queryOverpass(query) {
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Querying Overpass: ${endpoint}`);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'SaigonRadarBake/1.3 (+https://radar.codepawl.com)',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(70000),
      });
      if (!response.ok) {
        console.warn(`Overpass ${endpoint} returned ${response.status}`);
        continue;
      }
      return await response.json();
    } catch (error) {
      console.warn(`Overpass ${endpoint} failed: ${error.message}`);
    }
  }
  throw new Error('All Overpass endpoints failed');
}

function perpDistWorld(point, start, end) {
  const dx = end.x - start.x;
  const dz = end.z - start.z;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-9) return Math.hypot(point.x - start.x, point.z - start.z);
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.z - start.z) * dz) / lenSq));
  return Math.hypot(point.x - (start.x + t * dx), point.z - (start.z + t * dz));
}

function simplifyWorld(points, toleranceMeters = 4) {
  if (points.length <= 3) return points.slice();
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
  return points.filter((_, index) => keep[index]);
}

function pseudoRandom(seed) {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function classifyBuildingKind(tags = {}, heightMeters = 10) {
  const type = String(tags.building || '').toLowerCase();
  if (['civic', 'public', 'church', 'cathedral', 'temple', 'hospital', 'university', 'school', 'government', 'train_station'].includes(type)) {
    return 3;
  }
  if (heightMeters >= 38 || ['office', 'commercial', 'hotel'].includes(type)) return 2;
  if (heightMeters >= 16 || ['apartments', 'retail'].includes(type)) return 1;
  return 0;
}

function parseBuildingHeightMeters(tags = {}, areaSqM = 100, centerWorld = { x: 0, z: 0 }) {
  if (tags.height) {
    const parsed = parseFloat(String(tags.height).replace(/[^0-9.]/g, ''));
    if (Number.isFinite(parsed) && parsed > 2 && parsed < 500) return parsed;
  }
  if (tags['building:levels']) {
    const levels = parseFloat(String(tags['building:levels']));
    if (Number.isFinite(levels) && levels > 0 && levels < 130) return Math.max(4, levels * 3.6);
  }
  const distCenter = Math.hypot(centerWorld.x, centerWorld.z);
  const centralBoost = distCenter < 140 ? 1.35 : distCenter < 280 ? 1.15 : 1.0;
  if (areaSqM > 2200) return Math.round(28 * centralBoost);
  if (areaSqM > 900) return Math.round(20 * centralBoost);
  if (areaSqM > 350) return Math.round(14 * centralBoost);
  return Math.round(10.5 * centralBoost);
}

async function main() {
  const outPath = resolve('public/data/saigon-city.json');
  const roadsOnly = process.argv.includes('--roads-only');

  let existing = null;
  if (roadsOnly) {
    existing = JSON.parse(await readFile(outPath, 'utf8'));
    console.log(`Reusing cached buildings=${existing.buildings.length}, waterPolys=${existing.waterPolys.length}, parks=${existing.parks.length}`);
  }

  let keptBuildings = existing?.buildings ?? [];
  let waterPolys = existing?.waterPolys ?? [];
  let parks = existing?.parks ?? [];
  let rawCanals = existing?.waterways?.filter(way => way.kind === 'canal') ?? [];

  if (!existing) {
    const coreQuery = `
[out:json][timeout:60];
(
  way["building"](${INNER_CITY_BBOX});
  way["natural"="water"](${INNER_CITY_BBOX});
  way["waterway"~"^(riverbank|canal)$"](${INNER_CITY_BBOX});
  way["leisure"="park"](${INNER_CITY_BBOX});
  way["landuse"~"^(grass|forest|meadow|recreation_ground|village_green)$"](${INNER_CITY_BBOX});
);
out body;
>;
out skel qt;
`;
    const coreData = await queryOverpass(coreQuery);
    const coreNodes = new Map();
    for (const element of coreData.elements) {
      if (element.type === 'node') coreNodes.set(element.id, { lat: element.lat, lng: element.lon });
    }
    const buildingsRaw = [];
    for (const element of coreData.elements) {
      if (element.type !== 'way' || !Array.isArray(element.nodes) || element.nodes.length < 2) continue;
      const tags = element.tags || {};
      const worldPts = [];
      for (const nodeId of element.nodes) {
        const node = coreNodes.get(nodeId);
        if (node) worldPts.push(latLngToWorld(node.lat, node.lng));
      }
      if (worldPts.length < 2) continue;
      if (tags.building && worldPts.length >= 3) {
        const closed = Math.hypot(worldPts[0].x - worldPts.at(-1).x, worldPts[0].z - worldPts.at(-1).z) < 0.2 ? worldPts.slice(0, -1) : worldPts;
        if (closed.length < 3 || closed.length > 48) continue;
        const areaSqM = polygonAreaMetersSq(closed);
        if (areaSqM < 40) continue;
        const cx = closed.reduce((sum, pt) => sum + pt.x, 0) / closed.length;
        const cz = closed.reduce((sum, pt) => sum + pt.z, 0) / closed.length;
        const heightMeters = parseBuildingHeightMeters(tags, areaSqM, { x: cx, z: cz });
        buildingsRaw.push({ xz: closed.flatMap(pt => [round1(pt.x), round1(pt.z)]), h: round1(heightMeters / METERS_PER_UNIT), k: classifyBuildingKind(tags, heightMeters), cx, cz });
      } else if ((tags.natural === 'water' || tags.waterway === 'riverbank') && worldPts.length >= 3) {
        const simplified = simplifyWorld(worldPts, 5);
        if (simplified.length >= 3) waterPolys.push(simplified.flatMap(pt => [round1(pt.x), round1(pt.z)]));
      } else if (tags.waterway === 'canal') {
        const simplified = simplifyWorld(worldPts, 5);
        if (simplified.length >= 2) rawCanals.push({ kind: 'canal', xz: simplified.flatMap(pt => [round1(pt.x), round1(pt.z)]) });
      } else if ((tags.leisure === 'park' || ['grass', 'forest', 'meadow', 'recreation_ground', 'village_green'].includes(tags.landuse)) && worldPts.length >= 3) {
        const simplified = simplifyWorld(worldPts, 6);
        if (simplified.length >= 3) parks.push(simplified.flatMap(pt => [round1(pt.x), round1(pt.z)]));
      }
    }
    buildingsRaw.sort((first, second) => second.h * 3 - first.h * 3);
    keptBuildings = buildingsRaw.slice(0, 22000).map(({ xz, h, k }) => ({ xz, h, k }));
  }

  const waterRecords = waterPolys.map(xz => ({ xz, box: computeBBox(xz) }));
  const waterways = rawCanals.filter(canal => {
    const midIdx = Math.floor(canal.xz.length / 4) * 2;
    return !pointInAnyWaterPoly(canal.xz[midIdx], canal.xz[midIdx + 1], waterRecords);
  });

  function segmentCrossesAnyWater(ax, az, bx, bz) {
    const mx = (ax + bx) * 0.5;
    const mz = (az + bz) * 0.5;
    if (
      pointInAnyWaterPoly(mx, mz, waterRecords) ||
      pointInAnyWaterPoly(ax * 0.25 + bx * 0.75, az * 0.25 + bz * 0.75, waterRecords) ||
      pointInAnyWaterPoly(ax * 0.75 + bx * 0.25, az * 0.75 + bz * 0.25, waterRecords)
    ) {
      return true;
    }
    for (const canal of waterways) {
      const cxz = canal.xz;
      for (let k = 0; k + 3 < cxz.length; k += 2) {
        const cx1 = cxz[k];
        const cz1 = cxz[k + 1];
        const cx2 = cxz[k + 2];
        const cz2 = cxz[k + 3];
        const d1 = (bx - ax) * (cz1 - az) - (bz - az) * (cx1 - ax);
        const d2 = (bx - ax) * (cz2 - az) - (bz - az) * (cx2 - ax);
        const d3 = (cx2 - cx1) * (az - cz1) - (cz2 - cz1) * (ax - cx1);
        const d4 = (cx2 - cx1) * (bz - cz1) - (cz2 - cz1) * (bx - cx1);
        if (d1 * d2 < 0 && d3 * d4 < 0) return true;
      }
    }
    return false;
  }

  // Query Overpass for complete roads (including inner residential lanes), with fallback to existing roads if Overpass is unreachable.
  let roads = existing?.roads ?? [];
  let autoBridged = 0;

  try {
    const roadsQuery = `
[out:json][timeout:60];
(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary)$"](${METRO_ROADS_BBOX});
  way["highway"~"^(residential|unclassified)$"](${CORE_RESIDENTIAL_BBOX});
);
out body;
>;
out skel qt;
`;
    const roadData = await queryOverpass(roadsQuery);
    const roadNodes = new Map();
    for (const element of roadData.elements) {
      if (element.type === 'node') roadNodes.set(element.id, { lat: element.lat, lng: element.lon });
    }

    const freshRoads = [];
    for (const element of roadData.elements) {
      if (element.type !== 'way' || !Array.isArray(element.nodes) || element.nodes.length < 2) continue;
      const tags = element.tags || {};
      if (!tags.highway) continue;
      if (tags.tunnel && tags.tunnel !== 'no') continue;
      if (tags.layer && Number.parseFloat(String(tags.layer)) < 0) continue;
      const worldPts = [];
      for (const nodeId of element.nodes) {
        const node = roadNodes.get(nodeId);
        if (node) worldPts.push(latLngToWorld(node.lat, node.lng));
      }
      if (worldPts.length < 2) continue;
      const tol = tags.highway === 'residential' || tags.highway === 'unclassified' ? 4 : 3.5;
      const simplified = simplifyWorld(worldPts, tol);
      if (simplified.length < 2) continue;
      const flatXZ = simplified.flatMap(pt => [round1(pt.x), round1(pt.z)]);

      const taggedBridge = (tags.bridge && tags.bridge !== 'no') || (tags.layer && Number.parseFloat(String(tags.layer)) >= 1);
      freshRoads.push({
        kind: tags.highway,
        name: tags.name || '',
        bridge: taggedBridge ? 1 : 0,
        xz: flatXZ,
      });
    }
    if (freshRoads.length > 0) {
      roads = freshRoads;
      console.log(`Fetched ${roads.length} roads from Overpass.`);
    }
  } catch (error) {
    console.warn(`Road query failed (${error.message}), refining existing ${roads.length} roads.`);
  }

  // Strip tunnels and out-of-Saigon roads from both fresh and cached sets, then split bridge spans over water.
  roads = roads.filter(road => !isTunnelRoadName(road.name) && isRoadInsideSaigon(road.xz));
  const refinedRoads = [];
  for (const road of roads) {
    if (road.bridge) {
      refinedRoads.push(road);
      continue;
    }
    const xz = road.xz;
    let currentRun = [];
    let currentIsBridge = null;

    for (let i = 0; i + 3 < xz.length; i += 2) {
      const ax = xz[i];
      const az = xz[i + 1];
      const bx = xz[i + 2];
      const bz = xz[i + 3];
      const mx = (ax + bx) * 0.5;
      const mz = (az + bz) * 0.5;
      const segCrossesWater = segmentCrossesAnyWater(ax, az, bx, bz);
      if (segCrossesWater) autoBridged++;

      if (currentIsBridge === null) {
        currentIsBridge = segCrossesWater;
        currentRun = [ax, az, bx, bz];
      } else if (currentIsBridge === segCrossesWater) {
        currentRun.push(bx, bz);
      } else {
        refinedRoads.push({ kind: road.kind, name: road.name, bridge: currentIsBridge ? 1 : 0, xz: currentRun });
        currentIsBridge = segCrossesWater;
        currentRun = [ax, az, bx, bz];
      }
    }
    if (currentRun.length >= 4) {
      refinedRoads.push({ kind: road.kind, name: road.name, bridge: currentIsBridge ? 1 : 0, xz: currentRun });
    }
  }

  // Filter buildings & trees so zero sit inside waterPolys
  keptBuildings = keptBuildings.filter(building => building.xz.length >= 2 && !pointInAnyWaterPoly(building.xz[0], building.xz[1], waterRecords));

  const treePoints = [];
  let seed = 101;
  for (const parkPoly of parks) {
    const box = computeBBox(parkPoly);
    const spanX = box.maxX - box.minX;
    const spanZ = box.maxZ - box.minZ;
    const targetTrees = Math.min(95, Math.max(4, Math.round((spanX * spanZ) / 14)));
    let placed = 0;
    let tries = targetTrees * 4;
    while (placed < targetTrees && tries-- > 0 && treePoints.length < 4800) {
      const rx = box.minX + pseudoRandom(seed++) * spanX;
      const rz = box.minZ + pseudoRandom(seed++) * spanZ;
      if (pointInWorldPolygon(rx, rz, parkPoly) && !pointInAnyWaterPoly(rx, rz, waterRecords)) {
        treePoints.push(round1(rx), round1(rz), round1(0.75 + pseudoRandom(seed++) * 0.65));
        placed++;
      }
    }
  }

  for (let i = 0; i < refinedRoads.length && treePoints.length < 5100; i += 8) {
    const road = refinedRoads[i];
    if (road.bridge || (road.kind !== 'trunk' && road.kind !== 'primary')) continue;
    if (road.xz.length < 4) continue;
    const ax = road.xz[0];
    const az = road.xz[1];
    const bx = road.xz[2];
    const bz = road.xz[3];
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz);
    if (len < 3) continue;
    const side = i % 2 === 0 ? 1 : -1;
    const tx = ax + dx * 0.5 + (-dz / len) * 1.15 * side;
    const tz = az + dz * 0.5 + (dx / len) * 1.15 * side;
    if (pointInAnyWaterPoly(tx, tz, waterRecords)) continue;
    treePoints.push(round1(tx), round1(tz), round1(0.8 + pseudoRandom(seed++) * 0.35));
  }

  const cityPayload = {
    generatedAt: new Date().toISOString(),
    bbox: METRO_ROADS_BBOX,
    buildingCount: keptBuildings.length,
    roadCount: refinedRoads.length,
    waterPolyCount: waterPolys.length,
    waterwayCount: waterways.length,
    parkCount: parks.length,
    treeCount: Math.floor(treePoints.length / 3),
    buildings: keptBuildings,
    roads: refinedRoads,
    waterPolys,
    waterways,
    parks,
    treePoints,
    saigonRiverRibbon: [],
  };

  const raw = JSON.stringify(cityPayload);
  await writeFile(outPath, raw);
  console.log(
    `Baked saigon-city.json: ${(raw.length / 1024 / 1024).toFixed(2)} MB | buildings=${keptBuildings.length} | roads=${refinedRoads.length} (waterBridgedSegs=${autoBridged}) | waterPolys=${waterPolys.length} | canals=${waterways.length} | parks=${parks.length} | trees=${Math.floor(treePoints.length / 3)}`
  );
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
