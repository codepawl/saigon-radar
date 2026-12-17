import { box, cylinder } from '@codepawlhq/crucible';
import { latLngToWorld } from '../shared/geo.js';
import { extrudeBuildingsSplitGeometry } from './geometry-builders.js';
import type { BuildingTextureSet } from './textures.js';

export interface ScenePart {
  name: string;
  geometry: unknown;
  matrix: Float32Array;
  material: {
    color: [number, number, number];
    metallic: number;
    roughness: number;
    emission: number;
    emissiveColor?: [number, number, number];
    map?: BuildingTextureSet['map'];
    emissiveMap?: BuildingTextureSet['emissiveMap'];
    normalMap?: BuildingTextureSet['normalMap'];
    normalScale?: [number, number];
  };
  castShadow?: boolean;
  receiveShadow?: boolean;
  visible?: boolean;
}

export interface LandmarkTag {
  id: string;
  part: ScenePart;
  dayColor: [number, number, number];
  nightColor: [number, number, number];
  nightEmission: number;
  nightEmissiveColor: [number, number, number];
}

export interface HeroBridgeSpan {
  id: string;
  start: readonly [number, number];
  end: readonly [number, number];
  pylon?: readonly [number, number];
  width: number;
  deckHeight: number;
  yDeck: number;
}

export const HERO_BRIDGE_SPANS: readonly HeroBridgeSpan[] = [
  {
    id: 'bason',
    start: [71.9, -46.8],
    end: [127.4, -14.4],
    pylon: [101.0, -29.8],
    width: 2.3,
    deckHeight: 1.38,
    yDeck: 1.56,
  },
  {
    id: 'thuthiem1',
    start: [173.2, -132.5],
    end: [211.7, -59.5],
    width: 2.3,
    deckHeight: 1.35,
    yDeck: 1.52,
  },
  {
    id: 'saigon-bridge',
    start: [235.0, -234.0],
    end: [338.5, -253.5],
    width: 2.8,
    deckHeight: 1.40,
    yDeck: 1.57,
  },
];

function makeTransformMatrix(
  tx: number,
  ty: number,
  tz: number,
  sx: number,
  sy: number,
  sz: number,
  yawRad = 0,
  tiltZRad = 0,
): Float32Array {
  const cy = Math.cos(yawRad);
  const syYaw = Math.sin(yawRad);
  const cz = Math.cos(tiltZRad);
  const szTilt = Math.sin(tiltZRad);

  return new Float32Array([
    cy * cz * sx,
    szTilt * sx,
    -syYaw * cz * sx,
    0,
    -cy * szTilt * sy,
    cz * sy,
    syYaw * szTilt * sy,
    0,
    syYaw * sz,
    0,
    cy * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ]);
}

function makeCableMatrix(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  thickness: number,
): Float32Array {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const len = Math.max(0.1, Math.hypot(dx, dy, dz));
  const yawRad = Math.atan2(-dz, dx);
  const horiz = Math.hypot(dx, dz);
  const pitchRad = Math.atan2(dy, horiz);
  return makeTransformMatrix((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5, len, thickness, thickness, yawRad, pitchRad);
}

export const HERO_LANDMARK_EXCLUSIONS: ReadonlyArray<{ x: number; z: number; radius: number }> = [
  { ...latLngToWorld(10.7949, 106.7219), radius: 5.5 }, // Landmark 81
  { ...latLngToWorld(10.7948, 106.7210), radius: 2.8 }, // Vinhomes Central 1
  { ...latLngToWorld(10.7962, 106.7224), radius: 2.8 }, // Vinhomes Park 5
  { ...latLngToWorld(10.7933, 106.7202), radius: 2.8 }, // Vinhomes Park 1
  { ...latLngToWorld(10.7966, 106.7205), radius: 2.8 }, // Vinhomes Landmark Plus
  { ...latLngToWorld(10.7938, 106.7233), radius: 2.8 }, // Vinhomes Aqua
  { ...latLngToWorld(10.7924, 106.7222), radius: 2.8 }, // Vinhomes Central 4
  { ...latLngToWorld(10.7716, 106.7044), radius: 4.0 }, // Bitexco
  { ...latLngToWorld(10.7725, 106.6980), radius: 5.5 }, // Cho Ben Thanh
  { ...latLngToWorld(10.7798, 106.6990), radius: 4.5 }, // Nha tho Duc Ba
  { ...latLngToWorld(10.7799, 106.6999), radius: 3.4 }, // Buu dien Trung tam Sai Gon
  { ...latLngToWorld(10.7758, 106.7059), radius: 3.8 }, // Vietcombank Tower
  { ...latLngToWorld(10.7745, 106.7037), radius: 3.4 }, // Times Square Saigon
  { ...latLngToWorld(10.7834, 106.7016), radius: 3.4 }, // Saigon Trade Center
  { ...latLngToWorld(10.7810, 106.7064), radius: 4.2 }, // Marina Central Tower
  { ...latLngToWorld(10.7731, 106.7008), radius: 4.5 }, // Saigon Centre
  { ...latLngToWorld(10.7766, 106.7010), radius: 4.2 }, // UBND TP.HCM
  { ...latLngToWorld(10.7784, 106.7145), radius: 3.6 }, // Metropole Thu Thiem North
  { ...latLngToWorld(10.7772, 106.7160), radius: 3.6 }, // Metropole Thu Thiem Crest
  { ...latLngToWorld(10.7758, 106.7142), radius: 3.8 }, // Empire City Thu Thiem
];

export function createSaigonLandmarks(facadeTextures?: BuildingTextureSet): { parts: ScenePart[]; tagged: LandmarkTag[] } {
  const unitBox = box();
  const unitCyl = cylinder();
  const parts: ScenePart[] = [];
  const tagged: LandmarkTag[] = [];

  function addPart(
    name: string,
    geometry: unknown,
    matrix: Float32Array,
    dayColor: [number, number, number],
    options: {
      metallic?: number;
      roughness?: number;
      nightColor?: [number, number, number];
      nightEmission?: number;
      nightEmissiveColor?: [number, number, number];
      castShadow?: boolean;
      useFacade?: boolean;
    } = {},
  ): void {
    const part: ScenePart = {
      name,
      geometry,
      matrix,
      material: {
        color: [...dayColor],
        metallic: options.metallic ?? 0.2,
        roughness: options.roughness ?? 0.35,
        emission: 0,
        emissiveColor: options.nightEmissiveColor ?? dayColor,
        ...(options.useFacade && facadeTextures
          ? {
              map: facadeTextures.map,
              emissiveMap: facadeTextures.emissiveMap,
              normalMap: facadeTextures.normalMap,
              normalScale: [0.7, 0.7] as [number, number],
            }
          : {}),
      },
      castShadow: options.castShadow ?? true,
      receiveShadow: true,
      visible: true,
    };
    parts.push(part);
    tagged.push({
      id: name,
      part,
      dayColor,
      nightColor: options.nightColor ?? dayColor,
      nightEmission: options.nightEmission ?? 0.15,
      nightEmissiveColor: options.nightEmissiveColor ?? dayColor,
    });
  }

  function addFacadeTower(
    name: string,
    cx: number,
    cz: number,
    widthX: number,
    height: number,
    depthZ: number,
    yawRad: number,
    dayColor: [number, number, number],
  ): void {
    const hx = widthX * 0.5;
    const hz = depthZ * 0.5;
    const cos = Math.cos(yawRad);
    const sin = Math.sin(yawRad);
    const corners: Array<[number, number]> = [
      [-hx, -hz],
      [hx, -hz],
      [hx, hz],
      [-hx, hz],
    ];
    const xz: number[] = [];
    for (const [lx, lz] of corners) {
      xz.push(cx + lx * cos - lz * sin, cz + lx * sin + lz * cos);
    }
    const split = extrudeBuildingsSplitGeometry([{ xz, height, baseY: 0, kind: 2 }]);
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    addPart(`${name}-walls`, split.walls, identity, dayColor, {
      metallic: 0.42,
      roughness: 0.24,
      nightColor: [0.24, 0.30, 0.40],
      nightEmission: 1.05,
      nightEmissiveColor: [1.0, 0.96, 0.88],
      useFacade: true,
    });
    addPart(`${name}-roof`, split.roofs, new Float32Array(identity), dayColor, {
      metallic: 0.2,
      roughness: 0.55,
      nightColor: [0.16, 0.19, 0.25],
      nightEmission: 0.0,
    });
  }

  // 1. Landmark 81 (461.2m -> 46.1 units, full 5x5 bundled bamboo-cluster silhouette with textured glass windows)
  const l81 = latLngToWorld(10.7949, 106.7219);
  const tubes: Array<[number, number, number]> = [
    [0, 0, 39.8],
    [1.05, 0, 34.5],
    [-1.05, 0, 35.8],
    [0, 1.05, 32.0],
    [0, -1.05, 29.5],
    [1.05, 1.05, 24.5],
    [-1.05, 1.05, 26.8],
    [1.05, -1.05, 22.8],
    [-1.05, -1.05, 21.0],
    [2.1, 0, 17.5],
    [-2.1, 0, 18.8],
    [0, 2.1, 16.0],
    [0, -2.1, 14.5],
    [2.1, 1.05, 12.2],
    [-2.1, 1.05, 13.0],
    [2.1, -1.05, 11.4],
    [-2.1, -1.05, 10.6],
  ];
  tubes.forEach(([ox, oz, height], index) => {
    addFacadeTower(
      `landmark81-tube-${index}`,
      l81.x + ox,
      l81.z + oz,
      1.04,
      height,
      1.04,
      0.35,
      [0.80, 0.88, 0.96],
    );
  });
  addPart(
    'landmark81-crown-beacon',
    unitCyl,
    makeTransformMatrix(l81.x, 43.0, l81.z, 0.22, 6.4, 0.22),
    [0.95, 0.96, 0.98],
    {
      metallic: 0.65,
      roughness: 0.18,
      nightEmission: 2.3,
      nightEmissiveColor: [1.0, 0.72, 0.36],
    },
  );

  // 2. Bitexco Financial Tower (262m -> 26.2 units, tapered lotus + helipad + strut)
  const bitexco = latLngToWorld(10.7716, 106.7044);
  const bitexcoTiers: Array<[number, number, number, number]> = [
    [5.0, 2.5, 1.85, 10.0],
    [13.5, 2.25, 1.65, 9.0],
    [21.5, 1.95, 1.45, 8.6],
  ];
  bitexcoTiers.forEach(([cy, sx, sz, height], tierIndex) => {
    addPart(
      `bitexco-tier-${tierIndex}`,
      unitCyl,
      makeTransformMatrix(bitexco.x, cy, bitexco.z, sx, height, sz, 0.62),
      [0.64, 0.76, 0.88],
      {
        metallic: 0.62,
        roughness: 0.16,
        nightColor: [0.16, 0.22, 0.32],
        nightEmission: 0.05,
        nightEmissiveColor: [0.45, 0.65, 0.9],
      },
    );
  });
  addPart(
    'bitexco-helipad',
    unitCyl,
    makeTransformMatrix(bitexco.x + 1.8, 19.1, bitexco.z + 1.0, 1.75, 0.30, 1.75),
    [0.92, 0.93, 0.95],
    {
      metallic: 0.45,
      roughness: 0.28,
      nightEmission: 1.45,
      nightEmissiveColor: [1.0, 0.70, 0.30],
    },
  );
  addPart(
    'bitexco-helipad-strut',
    unitBox,
    makeCableMatrix(bitexco.x + 0.6, 16.4, bitexco.z + 0.3, bitexco.x + 2.2, 19.0, bitexco.z + 1.2, 0.22),
    [0.82, 0.84, 0.88],
    { metallic: 0.6, roughness: 0.3 },
  );

  // 3. Cau Ba Son (Thu Thiem 2 cable-stayed bridge aligned to exact OSM bridge span)
  const basonSpan = HERO_BRIDGE_SPANS[0];
  const basonStart = { x: basonSpan.start[0], z: basonSpan.start[1] };
  const basonEnd = { x: basonSpan.end[0], z: basonSpan.end[1] };
  const bridgeCenterX = (basonStart.x + basonEnd.x) * 0.5;
  const bridgeCenterZ = (basonStart.z + basonEnd.z) * 0.5;
  const bridgeDx = basonEnd.x - basonStart.x;
  const bridgeDz = basonEnd.z - basonStart.z;
  const bridgeLen = Math.hypot(bridgeDx, bridgeDz);
  const bridgeYaw = Math.atan2(-bridgeDz, bridgeDx);

  addPart(
    'bason-deck',
    unitBox,
    makeTransformMatrix(bridgeCenterX, basonSpan.deckHeight, bridgeCenterZ, bridgeLen, 0.34, basonSpan.width, bridgeYaw),
    [0.82, 0.84, 0.87],
    {
      metallic: 0.15,
      roughness: 0.6,
      nightColor: [0.22, 0.25, 0.32],
      nightEmission: 0.25,
      nightEmissiveColor: [0.95, 0.82, 0.56],
    },
  );
  const pylon = { x: basonSpan.pylon![0], z: basonSpan.pylon![1] };
  const pylonTopX = pylon.x + Math.cos(bridgeYaw) * 2.1;
  const pylonTopZ = pylon.z - Math.sin(bridgeYaw) * 2.1;
  addPart(
    'bason-pylon-main',
    unitBox,
    makeTransformMatrix(pylon.x, 6.6, pylon.z, 0.88, 11.4, 1.45, bridgeYaw, -0.22),
    [0.96, 0.96, 0.97],
    {
      metallic: 0.2,
      roughness: 0.32,
      nightColor: [0.85, 0.88, 0.94],
      nightEmission: 1.1,
      nightEmissiveColor: [0.98, 0.74, 0.38],
    },
  );
  for (const frac of [0.18, 0.42, 0.68, 0.88]) {
    const px = basonStart.x + bridgeDx * frac;
    const pz = basonStart.z + bridgeDz * frac;
    addPart(
      `bason-pier-${frac}`,
      unitBox,
      makeTransformMatrix(px, 0.65, pz, 0.7, 1.3, 1.5, bridgeYaw),
      [0.78, 0.79, 0.82],
      { metallic: 0.05, roughness: 0.85, castShadow: false },
    );
  }
  for (const frac of [0.14, 0.22, 0.30, 0.38, 0.60, 0.70, 0.80, 0.90]) {
    const anchorX = basonStart.x + bridgeDx * frac;
    const anchorZ = basonStart.z + bridgeDz * frac;
    addPart(
      `bason-cable-${frac}`,
      unitBox,
      makeCableMatrix(pylonTopX, 11.5, pylonTopZ, anchorX, 1.52, anchorZ, 0.07),
      [0.92, 0.94, 0.96],
      {
        metallic: 0.4,
        roughness: 0.3,
        nightEmission: 0.75,
        nightEmissiveColor: [0.95, 0.78, 0.48],
        castShadow: false,
      },
    );
  }

  // 4. Cau Thu Thiem 1 & Cau Sai Gon river bridges aligned to exact OSM spans
  for (const bridge of HERO_BRIDGE_SPANS.slice(1)) {
    const startW = { x: bridge.start[0], z: bridge.start[1] };
    const endW = { x: bridge.end[0], z: bridge.end[1] };
    const dx = endW.x - startW.x;
    const dz = endW.z - startW.z;
    const len = Math.hypot(dx, dz);
    const yaw = Math.atan2(-dz, dx);
    addPart(
      `bridge-${bridge.id}`,
      unitBox,
      makeTransformMatrix((startW.x + endW.x) * 0.5, bridge.deckHeight, (startW.z + endW.z) * 0.5, len, 0.32, bridge.width, yaw),
      [0.78, 0.80, 0.84],
      {
        metallic: 0.05,
        roughness: 0.75,
        nightColor: [0.22, 0.24, 0.30],
        nightEmission: 0.28,
        nightEmissiveColor: [0.92, 0.76, 0.45],
      },
    );
    for (const frac of [0.25, 0.5, 0.75]) {
      addPart(
        `bridge-${bridge.id}-pier-${frac}`,
        unitBox,
        makeTransformMatrix(startW.x + dx * frac, bridge.deckHeight * 0.5, startW.z + dz * frac, 0.8, bridge.deckHeight, bridge.width * 0.85, yaw),
        [0.70, 0.72, 0.75],
        { castShadow: false },
      );
    }
  }

  // 5. Cho Ben Thanh (colonial cream base + terracotta roof + clock tower)
  const benthanh = latLngToWorld(10.7725, 106.6980);
  addPart(
    'benthanh-hall',
    unitBox,
    makeTransformMatrix(benthanh.x, 0.85, benthanh.z, 8.2, 1.7, 6.8, -0.25),
    [0.93, 0.86, 0.68],
    {
      metallic: 0.04,
      roughness: 0.78,
      nightColor: [0.48, 0.40, 0.28],
      nightEmission: 0.28,
      nightEmissiveColor: [1.0, 0.84, 0.52],
    },
  );
  addPart(
    'benthanh-terracotta-roof',
    unitBox,
    makeTransformMatrix(benthanh.x, 1.88, benthanh.z, 8.0, 0.42, 6.6, -0.25),
    [0.74, 0.35, 0.26],
    { roughness: 0.82, nightColor: [0.42, 0.20, 0.16] },
  );
  addPart(
    'benthanh-tower',
    unitBox,
    makeTransformMatrix(benthanh.x + 2.8, 2.3, benthanh.z + 2.0, 1.35, 3.8, 1.35, -0.25),
    [0.95, 0.88, 0.70],
    {
      roughness: 0.7,
      nightEmission: 0.78,
      nightEmissiveColor: [1.0, 0.86, 0.55],
    },
  );
  addPart(
    'benthanh-cupola',
    unitCyl,
    makeTransformMatrix(benthanh.x + 2.8, 4.45, benthanh.z + 2.0, 0.75, 0.55, 0.75),
    [0.74, 0.35, 0.26],
    { roughness: 0.7, nightEmission: 0.65, nightEmissiveColor: [1.0, 0.8, 0.46] },
  );

  // 6. Nha tho Duc Ba (brick nave + transept + twin bell towers + spires)
  const ducba = latLngToWorld(10.7798, 106.6990);
  addPart(
    'ducba-nave',
    unitBox,
    makeTransformMatrix(ducba.x, 1.3, ducba.z, 4.8, 2.6, 2.6, 0.72),
    [0.74, 0.36, 0.25],
    {
      metallic: 0.04,
      roughness: 0.82,
      nightColor: [0.45, 0.23, 0.17],
      nightEmission: 0.24,
      nightEmissiveColor: [1.0, 0.66, 0.38],
    },
  );
  addPart(
    'ducba-transept',
    unitBox,
    makeTransformMatrix(ducba.x + 0.4, 1.15, ducba.z + 0.4, 2.4, 2.3, 4.2, 0.72),
    [0.72, 0.35, 0.24],
    { roughness: 0.82 },
  );
  addPart(
    'ducba-spire-north',
    unitBox,
    makeTransformMatrix(ducba.x - 1.1, 3.0, ducba.z - 0.9, 0.86, 5.8, 0.86, 0.72),
    [0.78, 0.39, 0.28],
    { roughness: 0.76, nightEmission: 0.42, nightEmissiveColor: [1.0, 0.72, 0.42] },
  );
  addPart(
    'ducba-spire-south',
    unitBox,
    makeTransformMatrix(ducba.x - 0.4, 3.0, ducba.z - 1.6, 0.86, 5.8, 0.86, 0.72),
    [0.78, 0.39, 0.28],
    { roughness: 0.76, nightEmission: 0.42, nightEmissiveColor: [1.0, 0.72, 0.42] },
  );

  // 7. Vietcombank Tower (206m -> 20.6 units, with textured lit facade windows)
  const vcb = latLngToWorld(10.7758, 106.7059);
  addFacadeTower('vietcombank-podium', vcb.x, vcb.z, 4.2, 4.4, 3.8, 0.2, [0.80, 0.86, 0.92]);
  addFacadeTower('vietcombank-shaft', vcb.x, vcb.z, 2.8, 20.6, 2.5, 0.2, [0.72, 0.82, 0.92]);

  // 8. Marina Central Tower (Ba Son waterfront 55-floor stepped glass landmark)
  const marina = latLngToWorld(10.7810, 106.7064);
  addFacadeTower('marina-podium', marina.x, marina.z, 5.0, 5.2, 4.2, -0.3, [0.78, 0.84, 0.90]);
  addFacadeTower('marina-tower', marina.x + 0.3, marina.z - 0.2, 3.3, 24.0, 2.9, -0.3, [0.70, 0.82, 0.94]);

  // 9. Saigon Centre / Takashimaya + UBND TP.HCM
  const sgc = latLngToWorld(10.7731, 106.7008);
  addFacadeTower('saigon-centre-podium', sgc.x, sgc.z, 5.6, 4.8, 4.0, -0.22, [0.88, 0.90, 0.92]);
  addFacadeTower('saigon-centre-tower', sgc.x - 0.8, sgc.z, 3.0, 19.6, 2.6, -0.22, [0.74, 0.84, 0.92]);

  const ubnd = latLngToWorld(10.7766, 106.7010);
  addPart(
    'ubnd-city-hall',
    unitBox,
    makeTransformMatrix(ubnd.x, 0.95, ubnd.z, 6.2, 1.9, 3.2, -0.58),
    [0.95, 0.89, 0.70],
    { roughness: 0.72, nightEmission: 0.55, nightEmissiveColor: [1.0, 0.84, 0.50] },
  );
  addPart(
    'ubnd-belfry',
    unitBox,
    makeTransformMatrix(ubnd.x, 2.35, ubnd.z, 1.1, 1.8, 1.1, -0.58),
    [0.97, 0.91, 0.74],
    { roughness: 0.68, nightEmission: 0.85, nightEmissiveColor: [1.0, 0.86, 0.54] },
  );

  // 10. Vinhomes Central Park skyline cluster flanking Landmark 81
  const vinhomesTowers: Array<{ lat: number; lng: number; width: number; depth: number; height: number; yaw: number }> = [
    { lat: 10.7948, lng: 106.7210, width: 3.4, depth: 2.0, height: 18.2, yaw: 0.42 },
    { lat: 10.7962, lng: 106.7224, width: 3.2, depth: 2.0, height: 16.8, yaw: 0.38 },
    { lat: 10.7933, lng: 106.7202, width: 3.0, depth: 1.9, height: 15.6, yaw: 0.45 },
    { lat: 10.7966, lng: 106.7205, width: 3.1, depth: 1.9, height: 16.2, yaw: 0.40 },
    { lat: 10.7938, lng: 106.7233, width: 3.3, depth: 2.1, height: 17.4, yaw: 0.32 },
    { lat: 10.7924, lng: 106.7222, width: 2.9, depth: 1.9, height: 14.8, yaw: 0.44 },
  ];
  vinhomesTowers.forEach((tower, index) => {
    const pos = latLngToWorld(tower.lat, tower.lng);
    addFacadeTower(`vinhomes-tower-${index}`, pos.x, pos.z, tower.width, tower.height, tower.depth, tower.yaw, [0.80, 0.87, 0.94]);
  });

  // 11. Times Square Saigon (164m dual-slab twin glass landmark on Nguyen Hue / Dong Khoi)
  const timesSquare = latLngToWorld(10.7745, 106.7037);
  addFacadeTower('times-square-podium', timesSquare.x, timesSquare.z, 4.6, 3.6, 3.2, -0.58, [0.84, 0.86, 0.90]);
  addFacadeTower('times-square-east', timesSquare.x + 0.85, timesSquare.z - 0.55, 2.0, 16.4, 2.4, -0.58, [0.70, 0.82, 0.93]);
  addFacadeTower('times-square-west', timesSquare.x - 0.85, timesSquare.z + 0.55, 2.0, 15.2, 2.4, -0.58, [0.74, 0.84, 0.94]);

  // 12. Saigon Trade Center (145m octagonal dual-rotated glass tower with lit facade + crown spire)
  const stc = latLngToWorld(10.7834, 106.7016);
  addFacadeTower('stc-tower', stc.x, stc.z, 3.0, 14.5, 3.0, 0.3, [0.66, 0.80, 0.88]);
  addFacadeTower('stc-crown', stc.x, stc.z, 2.0, 16.0, 2.0, 1.08, [0.72, 0.84, 0.92]);
  addPart(
    'stc-spire',
    unitCyl,
    makeTransformMatrix(stc.x, 17.0, stc.z, 0.22, 2.4, 0.22),
    [0.90, 0.92, 0.95],
    { metallic: 0.6, roughness: 0.2, nightEmission: 1.4, nightEmissiveColor: [1.0, 0.45, 0.35] },
  );

  // 13. Buu dien Trung tam Sai Gon (Saigon Central Post Office beside Nha tho Duc Ba)
  const postOffice = latLngToWorld(10.7799, 106.6999);
  addPart(
    'central-post-office-hall',
    unitBox,
    makeTransformMatrix(postOffice.x, 0.75, postOffice.z, 4.8, 1.5, 2.6, 0.72),
    [0.94, 0.83, 0.56],
    {
      roughness: 0.76,
      nightColor: [0.50, 0.42, 0.26],
      nightEmission: 0.42,
      nightEmissiveColor: [1.0, 0.84, 0.50],
    },
  );
  addPart(
    'central-post-office-vault',
    unitCyl,
    makeTransformMatrix(postOffice.x, 1.62, postOffice.z, 1.6, 0.55, 4.5, 0.72),
    [0.66, 0.35, 0.26],
    { roughness: 0.8, nightColor: [0.36, 0.20, 0.16] },
  );

  // 14. The Metropole Thu Thiem & Empire City waterfront blocks across Cau Ba Son
  const thuThiemTowers: Array<{ lat: number; lng: number; width: number; depth: number; height: number; yaw: number }> = [
    { lat: 10.7784, lng: 106.7145, width: 3.6, depth: 2.4, height: 11.8, yaw: -0.42 },
    { lat: 10.7772, lng: 106.7160, width: 3.8, depth: 2.2, height: 13.4, yaw: -0.42 },
    { lat: 10.7758, lng: 106.7142, width: 4.0, depth: 2.6, height: 14.6, yaw: -0.48 },
    { lat: 10.7746, lng: 106.7155, width: 3.4, depth: 2.2, height: 12.2, yaw: -0.48 },
  ];
  thuThiemTowers.forEach((tower, index) => {
    const pos = latLngToWorld(tower.lat, tower.lng);
    addFacadeTower(`thuthiem-waterfront-${index}`, pos.x, pos.z, tower.width, tower.height, tower.depth, tower.yaw, [0.82, 0.88, 0.94]);
  });

  return { parts, tagged };
}
