// Bake central Ho Chi Minh City OSM buildings, Saigon River/canals (including multipolygon relations),
// parks, urban tree positions, major & secondary/tertiary roads, and bridge flags.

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
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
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

function classifyBuildingKind(tags = {}, heightMeters = 10) {
  const type = String(tags.building || '').toLowerCase();
  if (
    type === 'civic' ||
    type === 'public' ||
    type === 'church' ||
    type === 'cathedral' ||
    type === 'temple' ||
    type === 'hospital' ||
    type === 'university' ||
    type === 'school' ||
    type === 'government' ||
    type === 'train_station'
  ) {
    return 3; // heritage / civic
  }
  if (heightMeters >= 38 || type === 'office' || type === 'commercial' || type === 'hotel') {
    return 2; // modern glass / high-rise tower
  }
  if (heightMeters >= 16 || type === 'apartments' || type === 'retail') {
    return 1; // mid-rise urban block
  }
  return 0; // Vietnamese shophouse / residential
}

function parseBuildingHeightMeters(tags = {}, areaSqM = 100, centerWorld = { x: 0, z: 0 }) {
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
  const distCenter = Math.hypot(centerWorld.x, centerWorld.z);
  const centralBoost = distCenter < 140 ? 1.35 : distCenter < 280 ? 1.15 : 1.0;
  if (areaSqM > 2200) return Math.round(28 * centralBoost);
  if (areaSqM > 900) return Math.round(20 * centralBoost);
  if (areaSqM > 350) return Math.round(14 * centralBoost);
  return Math.round(10.5 * centralBoost);
}

async function queryOverpass(query) {
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Querying Overpass: ${endpoint}`);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'SaigonRadarBake/1.1 (+https://radar.codepawl.com)',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(65000),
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

function stitchWayChains(wayArrays) {
  const chains = wayArrays.map(wayNodes => wayNodes.slice());
  const closedLoops = [];

  while (chains.length > 0) {
    let current = chains.shift();
    let changed = true;
    while (changed) {
      changed = false;
      const head = current[0];
      const tail = current[current.length - 1];
      if (current.length > 3 && head === tail) break;

      for (let i = 0; i < chains.length; i++) {
        const candidate = chains[i];
        if (candidate[0] === tail) {
          current = current.concat(candidate.slice(1));
          chains.splice(i, 1);
          changed = true;
          break;
        }
        if (candidate[candidate.length - 1] === tail) {
          current = current.concat(candidate.slice(0, -1).reverse());
          chains.splice(i, 1);
          changed = true;
          break;
        }
        if (candidate[candidate.length - 1] === head) {
          current = candidate.slice(0, -1).concat(current);
          chains.splice(i, 1);
          changed = true;
          break;
        }
        if (candidate[0] === head) {
          current = candidate.slice(1).reverse().concat(current);
          chains.splice(i, 1);
          changed = true;
          break;
        }
      }
    }
    if (current.length >= 4) {
      closedLoops.push(current);
    }
  }
  return closedLoops;
}

function pseudoRandom(seed) {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

// Curated Saigon River main channel fallback (used underneath real OSM water polygons so no gaps exist).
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
[out:json][timeout:60];
(
  way["building"](${BBOX});
  relation["building"](${BBOX});
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary)$"](${BBOX});
  way["natural"="water"](${BBOX});
  relation["natural"="water"](${BBOX});
  way["waterway"~"^(river|riverbank|canal)$"](${BBOX});
  relation["waterway"="riverbank"](${BBOX});
  way["leisure"="park"](${BBOX});
  relation["leisure"="park"](${BBOX});
  way["landuse"~"^(grass|forest|meadow|recreation_ground|village_green)$"](${BBOX});
  way["natural"="wood"](${BBOX});
);
out body;
>;
out skel qt;
`;

  const data = await queryOverpass(query);
  const nodes = new Map();
  const waysById = new Map();

  for (const element of data.elements) {
    if (element.type === 'node') {
      nodes.set(element.id, { lat: element.lat, lng: element.lon });
    } else if (element.type === 'way') {
      waysById.set(element.id, element);
    }
  }

  const buildings = [];
  const roads = [];
  const waterPolys = [];
  const waterways = [];
  const parks = [];

  function pushPolygonFromNodeIds(nodeIds, targetKind, tags = {}) {
    const worldPts = [];
    for (const nodeId of nodeIds) {
      const node = nodes.get(nodeId);
      if (node) worldPts.push(latLngToWorld(node.lat, node.lng));
    }
    if (worldPts.length < 3) return;
    const closed =
      worldPts.length > 3 &&
      Math.hypot(worldPts[0].x - worldPts[worldPts.length - 1].x, worldPts[0].z - worldPts[worldPts.length - 1].z) < 0.2
        ? worldPts.slice(0, -1)
        : worldPts;
    if (closed.length < 3) return;

    const areaSqM = polygonAreaMetersSq(closed);

    if (targetKind === 'building') {
      if (closed.length > 48 || areaSqM < 40) return;
      let cx = 0;
      let cz = 0;
      for (const pt of closed) {
        cx += pt.x;
        cz += pt.z;
      }
      cx /= closed.length;
      cz /= closed.length;

      const heightMeters = parseBuildingHeightMeters(tags, areaSqM, { x: cx, z: cz });
      const flatXZ = [];
      for (const point of closed) {
        flatXZ.push(round1(point.x), round1(point.z));
      }
      buildings.push({
        xz: flatXZ,
        h: round1(heightMeters / METERS_PER_UNIT),
        k: classifyBuildingKind(tags, heightMeters),
        cx,
        cz,
      });
    } else if (targetKind === 'water') {
      if (areaSqM < 350) return;
      const simplified = simplifyWorld(closed, 7);
      if (simplified.length < 3) return;
      const flatXZ = [];
      for (const point of simplified) {
        flatXZ.push(round1(point.x), round1(point.z));
      }
      waterPolys.push(flatXZ);
    } else if (targetKind === 'park') {
      if (areaSqM < 450) return;
      const simplified = simplifyWorld(closed, 6);
      if (simplified.length < 3) return;
      const flatXZ = [];
      for (const point of simplified) {
        flatXZ.push(round1(point.x), round1(point.z));
      }
      parks.push(flatXZ);
    }
  }

  for (const element of data.elements) {
    if (element.type === 'way' && Array.isArray(element.nodes) && element.nodes.length >= 2) {
      const tags = element.tags || {};
      if (tags.building) {
        pushPolygonFromNodeIds(element.nodes, 'building', tags);
      } else if (tags.highway) {
        const worldPts = [];
        for (const nodeId of element.nodes) {
          const node = nodes.get(nodeId);
          if (node) worldPts.push(latLngToWorld(node.lat, node.lng));
        }
        if (worldPts.length < 2) continue;
        const simplified = simplifyWorld(worldPts, 5);
        if (simplified.length < 2) continue;
        const flatXZ = [];
        for (const point of simplified) {
          flatXZ.push(round1(point.x), round1(point.z));
        }
        const isBridge = tags.bridge === 'yes' || tags.bridge === 'viaduct';
        roads.push({
          kind: tags.highway,
          name: tags.name || '',
          bridge: isBridge ? 1 : 0,
          xz: flatXZ,
        });
      } else if (tags.natural === 'water' || tags.waterway === 'riverbank') {
        pushPolygonFromNodeIds(element.nodes, 'water', tags);
      } else if (tags.waterway === 'river' || tags.waterway === 'canal') {
        const worldPts = [];
        for (const nodeId of element.nodes) {
          const node = nodes.get(nodeId);
          if (node) worldPts.push(latLngToWorld(node.lat, node.lng));
        }
        const simplified = simplifyWorld(worldPts, 7);
        if (simplified.length < 2) continue;
        const flatXZ = [];
        for (const point of simplified) {
          flatXZ.push(round1(point.x), round1(point.z));
        }
        waterways.push({
          kind: tags.waterway,
          xz: flatXZ,
        });
      } else if (
        tags.leisure === 'park' ||
        tags.natural === 'wood' ||
        ['grass', 'forest', 'meadow', 'recreation_ground', 'village_green'].includes(tags.landuse)
      ) {
        pushPolygonFromNodeIds(element.nodes, 'park', tags);
      }
    } else if (element.type === 'relation' && Array.isArray(element.members)) {
      const tags = element.tags || {};
      const isBuilding = Boolean(tags.building);
      const isWater = tags.natural === 'water' || tags.waterway === 'riverbank';
      const isPark = tags.leisure === 'park';
      if (!isBuilding && !isWater && !isPark) continue;

      const outerWayNodeLists = [];
      for (const member of element.members) {
        if (member.type !== 'way' || (member.role && member.role !== 'outer')) continue;
        const way = waysById.get(member.ref);
        if (way?.nodes?.length >= 2) {
          outerWayNodeLists.push(way.nodes);
        }
      }
      const loops = stitchWayChains(outerWayNodeLists);
      const kind = isBuilding ? 'building' : isWater ? 'water' : 'park';
      for (const loop of loops) {
        pushPolygonFromNodeIds(loop, kind, tags);
      }
    }
  }

  // Prioritize tall skyscrapers & central urban core density up to 22,000 buildings.
  buildings.sort((first, second) => {
    const scoreA = first.h * 3 - Math.hypot(first.cx, first.cz) * 0.04;
    const scoreB = second.h * 3 - Math.hypot(second.cx, second.cz) * 0.04;
    return scoreB - scoreA;
  });
  const keptBuildings = buildings.slice(0, 22000).map(({ xz, h, k }) => ({ xz, h, k }));

  // Generate ~1,600 realistic tropical tree coordinates inside real OSM parks + major avenues.
  const treePoints = [];
  let seed = 101;
  for (const parkPoly of parks) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < parkPoly.length; i += 2) {
      minX = Math.min(minX, parkPoly[i]);
      maxX = Math.max(maxX, parkPoly[i]);
      minZ = Math.min(minZ, parkPoly[i + 1]);
      maxZ = Math.max(maxZ, parkPoly[i + 1]);
    }
    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    const targetTrees = Math.min(95, Math.max(4, Math.round((spanX * spanZ) / 14)));
    let placed = 0;
    let tries = targetTrees * 4;
    while (placed < targetTrees && tries-- > 0 && treePoints.length < 4800) {
      const rx = minX + pseudoRandom(seed++) * spanX;
      const rz = minZ + pseudoRandom(seed++) * spanZ;
      if (pointInWorldPolygon(rx, rz, parkPoly)) {
        const scale = round1(0.75 + pseudoRandom(seed++) * 0.65);
        treePoints.push(round1(rx), round1(rz), scale);
        placed++;
      }
    }
  }

  // Add avenue trees along primary/trunk roads without bridges
  for (let i = 0; i < roads.length && treePoints.length < 5100; i += 4) {
    const road = roads[i];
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
    treePoints.push(round1(tx), round1(tz), round1(0.8 + pseudoRandom(seed++) * 0.35));
  }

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
    parkCount: parks.length,
    treeCount: Math.floor(treePoints.length / 3),
    buildings: keptBuildings,
    roads,
    waterPolys,
    waterways,
    parks,
    treePoints,
    saigonRiverRibbon: riverCenterXZ,
  };

  const outPath = resolve('public/data/saigon-city.json');
  const raw = JSON.stringify(cityPayload);
  await writeFile(outPath, raw);
  console.log(
    `Baked saigon-city.json: ${(raw.length / 1024 / 1024).toFixed(2)} MB | buildings=${keptBuildings.length}/${buildings.length} | roads=${roads.length} | waterPolys=${waterPolys.length} | parks=${parks.length} | trees=${Math.floor(treePoints.length / 3)}`
  );
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
