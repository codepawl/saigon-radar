// Bake central Ho Chi Minh City OSM buildings, Saigon River/canals, major roads, and Metro Line 1.

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const ORIGIN_LAT = 10.7769;
const ORIGIN_LNG = 106.7009;
const METERS_PER_UNIT = 10;
const EARTH_RADIUS_M = 6378137;
const DEG_TO_RAD = Math.PI / 180;
const COS_ORIGIN = Math.cos(ORIGIN_LAT * DEG_TO_RAD);

// Central HCMC bounding box covering Q1, Q3, Q4, Q5 (Cho Lon), Q10, Binh Thanh, Phu Nhuan, Thu Thiem, Thao Dien.
const BBOX = '10.745,106.655,10.812,106.742';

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

function polygonAreaMetersSq(worldPts) {
  let sum = 0;
  for (let i = 0; i < worldPts.length; i++) {
    const current = worldPts[i];
    const next = worldPts[(i + 1) % worldPts.length];
    sum += current.x * next.z - next.x * current.z;
  }
  return Math.abs(sum) * 0.5 * METERS_PER_UNIT * METERS_PER_UNIT;
}

function parseBuildingHeightMeters(tags = {}, areaSqM = 100) {
  if (tags.height) {
    const parsed = parseFloat(String(tags.height).replace(/[^0-9.]/g, ''));
    if (Number.isFinite(parsed) && parsed > 2 && parsed < 500) return parsed;
  }
  if (tags['building:levels']) {
    const levels = parseFloat(String(tags['building:levels']));
    if (Number.isFinite(levels) && levels > 0 && levels < 130) {
      return Math.max(4, levels * 3.6);
    }
  }
  if (areaSqM > 2200) return 26;
  if (areaSqM > 900) return 18;
  if (areaSqM > 350) return 13;
  return 9.5;
}

async function queryOverpass(query) {
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Querying Overpass: ${endpoint}`);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'SaigonRadarBake/1.0 (+https://radar.codepawl.com)',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(45000),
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

function simplifyWorld(points, toleranceMeters = 5) {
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

// Curated Saigon River main channel fallback (used if OSM riverbank multipolygons are incomplete in bbox).
const SAIGON_RIVER_FALLBACK_LATLNG = [
  [10.818, 106.726],
  [10.809, 106.729],
  [10.799, 106.726],
  [10.789, 106.716],
  [10.780, 106.708],
  [10.771, 106.707],
  [10.761, 106.713],
  [10.751, 106.724],
  [10.742, 106.736],
];

async function main() {
  const query = `
[out:json][timeout:45];
(
  way["building"](${BBOX});
  way["highway"~"^(motorway|trunk|primary|secondary)$"](${BBOX});
  way["natural"="water"](${BBOX});
  way["waterway"~"^(river|riverbank|canal)$"](${BBOX});
);
out body;
>;
out skel qt;
`;

  const data = await queryOverpass(query);
  const nodes = new Map();
  for (const element of data.elements) {
    if (element.type === 'node') {
      nodes.set(element.id, { lat: element.lat, lng: element.lon });
    }
  }

  const buildings = [];
  const roads = [];
  const waterPolys = [];
  const waterways = [];

  for (const element of data.elements) {
    if (element.type !== 'way' || !Array.isArray(element.nodes) || element.nodes.length < 2) continue;
    const tags = element.tags || {};
    const worldPts = [];
    for (const nodeId of element.nodes) {
      const node = nodes.get(nodeId);
      if (node) worldPts.push(latLngToWorld(node.lat, node.lng));
    }
    if (worldPts.length < 2) continue;

    if (tags.building) {
      const closed =
        worldPts.length > 3 &&
        Math.hypot(worldPts[0].x - worldPts[worldPts.length - 1].x, worldPts[0].z - worldPts[worldPts.length - 1].z) < 0.1
          ? worldPts.slice(0, -1)
          : worldPts;
      if (closed.length < 3 || closed.length > 36) continue;
      const areaSqM = polygonAreaMetersSq(closed);
      if (areaSqM < 45) continue;
      const heightMeters = parseBuildingHeightMeters(tags, areaSqM);
      const flatXZ = [];
      for (const point of closed) {
        flatXZ.push(round1(point.x), round1(point.z));
      }
      buildings.push({
        xz: flatXZ,
        h: round1(heightMeters / METERS_PER_UNIT),
      });
    } else if (tags.highway) {
      const simplified = simplifyWorld(worldPts, 6);
      if (simplified.length < 2) continue;
      const flatXZ = [];
      for (const point of simplified) {
        flatXZ.push(round1(point.x), round1(point.z));
      }
      roads.push({
        kind: tags.highway,
        name: tags.name || '',
        xz: flatXZ,
      });
    } else if (tags.natural === 'water' || tags.waterway === 'riverbank') {
      const closed =
        worldPts.length > 3 &&
        Math.hypot(worldPts[0].x - worldPts[worldPts.length - 1].x, worldPts[0].z - worldPts[worldPts.length - 1].z) < 0.2
          ? worldPts.slice(0, -1)
          : worldPts;
      if (closed.length < 3) continue;
      if (polygonAreaMetersSq(closed) < 400) continue;
      const simplified = simplifyWorld(closed, 8);
      if (simplified.length < 3) continue;
      const flatXZ = [];
      for (const point of simplified) {
        flatXZ.push(round1(point.x), round1(point.z));
      }
      waterPolys.push(flatXZ);
    } else if (tags.waterway === 'river' || tags.waterway === 'canal') {
      const simplified = simplifyWorld(worldPts, 8);
      if (simplified.length < 2) continue;
      const flatXZ = [];
      for (const point of simplified) {
        flatXZ.push(round1(point.x), round1(point.z));
      }
      waterways.push({
        kind: tags.waterway,
        xz: flatXZ,
      });
    }
  }

  // Cap buildings to keep static asset fast while preserving skyline & central density.
  buildings.sort((first, second) => second.h - first.h);
  const keptBuildings = buildings.slice(0, 14000);

  const riverCenterXZ = [];
  for (const [lat, lng] of SAIGON_RIVER_FALLBACK_LATLNG) {
    const world = latLngToWorld(lat, lng);
    riverCenterXZ.push(round1(world.x), round1(world.z));
  }

  const cityPayload = {
    generatedAt: new Date().toISOString(),
    bbox: BBOX,
    buildingCount: keptBuildings.length,
    roadCount: roads.length,
    waterPolyCount: waterPolys.length,
    waterwayCount: waterways.length,
    buildings: keptBuildings,
    roads,
    waterPolys,
    waterways,
    saigonRiverRibbon: riverCenterXZ,
  };

  const outPath = resolve('public/data/saigon-city.json');
  const raw = JSON.stringify(cityPayload);
  await writeFile(outPath, raw);
  console.log(
    `Baked saigon-city.json: ${(raw.length / 1024 / 1024).toFixed(2)} MB | buildings=${keptBuildings.length}/${buildings.length} | roads=${roads.length} | waterPolys=${waterPolys.length} | waterways=${waterways.length}`
  );
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
