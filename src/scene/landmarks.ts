import { box, cylinder } from '@codepawlhq/crucible';
import { latLngToWorld } from '../shared/geo.js';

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
  };
  castShadow?: boolean;
  receiveShadow?: boolean;
  hidden?: boolean;
}

export interface LandmarkTag {
  id: string;
  part: ScenePart;
  dayColor: [number, number, number];
  nightColor: [number, number, number];
  nightEmission: number;
  nightEmissiveColor: [number, number, number];
}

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

  // R = Ry(yaw) * Rz(tiltZ) * S(sx, sy, sz)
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

export function createSaigonLandmarks(): { parts: ScenePart[]; tagged: LandmarkTag[] } {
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
      },
      castShadow: true,
      receiveShadow: true,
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

  // 1. Landmark 81 (461.2m -> ~46 world units tall, bundled 5x5 stepped tubes)
  const l81 = latLngToWorld(10.7949, 106.7219);
  const tubes: Array<[number, number, number]> = [
    [0, 0, 40.0],
    [1.1, 0, 32.5],
    [-1.1, 0, 34.0],
    [0, 1.1, 30.0],
    [0, -1.1, 28.0],
    [1.1, 1.1, 22.0],
    [-1.1, 1.1, 24.5],
    [1.1, -1.1, 20.5],
    [-1.1, -1.1, 18.0],
    [2.1, 0, 14.0],
    [-2.1, 0, 15.5],
    [0, 2.1, 13.0],
    [0, -2.1, 11.5],
  ];
  tubes.forEach(([ox, oz, height], index) => {
    const isTopCore = index < 4;
    addPart(
      `landmark81-tube-${index}`,
      unitBox,
      makeTransformMatrix(l81.x + ox, height * 0.5, l81.z + oz, 1.08, height, 1.08, 0.35),
      [0.84, 0.88, 0.94],
      {
        metallic: 0.45,
        roughness: 0.22,
        nightColor: [0.35, 0.42, 0.56],
        nightEmission: isTopCore ? 0.55 : 0.22,
        nightEmissiveColor: isTopCore ? [0.85, 0.92, 1.0] : [0.45, 0.65, 0.95],
      },
    );
  });
  addPart(
    'landmark81-spire',
    unitCyl,
    makeTransformMatrix(l81.x, 43.2, l81.z, 0.22, 6.4, 0.22),
    [0.95, 0.96, 0.98],
    {
      metallic: 0.6,
      roughness: 0.2,
      nightEmission: 2.2,
      nightEmissiveColor: [1.0, 0.72, 0.36],
    },
  );

  // 2. Bitexco Financial Tower (262m -> 26.2 world units tall + iconic helipad at 19.1 units)
  const bitexco = latLngToWorld(10.7716, 106.7044);
  addPart(
    'bitexco-shaft',
    unitCyl,
    makeTransformMatrix(bitexco.x, 13.1, bitexco.z, 2.3, 26.2, 1.65, 0.6),
    [0.72, 0.80, 0.88],
    {
      metallic: 0.5,
      roughness: 0.2,
      nightColor: [0.24, 0.32, 0.45],
      nightEmission: 0.14,
      nightEmissiveColor: [0.55, 0.78, 1.0],
    },
  );
  addPart(
    'bitexco-helipad',
    unitCyl,
    makeTransformMatrix(bitexco.x + 1.6, 19.1, bitexco.z + 0.9, 1.65, 0.32, 1.65),
    [0.9, 0.92, 0.94],
    {
      metallic: 0.4,
      roughness: 0.3,
      nightEmission: 1.35,
      nightEmissiveColor: [1.0, 0.68, 0.28],
    },
  );

  // 3. Cau Ba Son (Thu Thiem 2 cable-stayed bridge across Saigon River)
  const basonStart = latLngToWorld(10.7801, 106.7056);
  const basonEnd = latLngToWorld(10.7827, 106.7128);
  const bridgeCenterX = (basonStart.x + basonEnd.x) * 0.5;
  const bridgeCenterZ = (basonStart.z + basonEnd.z) * 0.5;
  const bridgeDx = basonEnd.x - basonStart.x;
  const bridgeDz = basonEnd.z - basonStart.z;
  const bridgeLen = Math.hypot(bridgeDx, bridgeDz);
  const bridgeYaw = Math.atan2(-bridgeDz, bridgeDx);

  addPart(
    'bason-deck',
    unitBox,
    makeTransformMatrix(bridgeCenterX, 1.45, bridgeCenterZ, bridgeLen, 0.36, 1.9, bridgeYaw),
    [0.88, 0.89, 0.91],
    {
      metallic: 0.15,
      roughness: 0.55,
      nightColor: [0.25, 0.28, 0.34],
      nightEmission: 0.25,
      nightEmissiveColor: [0.95, 0.82, 0.56],
    },
  );
  const pylon = latLngToWorld(10.7815, 106.7094);
  addPart(
    'bason-pylon',
    unitBox,
    makeTransformMatrix(pylon.x, 6.8, pylon.z, 0.85, 11.4, 1.4, bridgeYaw, -0.22),
    [0.96, 0.96, 0.97],
    {
      metallic: 0.2,
      roughness: 0.35,
      nightColor: [0.85, 0.88, 0.94],
      nightEmission: 1.15,
      nightEmissiveColor: [0.98, 0.72, 0.35],
    },
  );

  // 4. Cho Ben Thanh (Market hall + signature clock tower)
  const benthanh = latLngToWorld(10.7725, 106.6980);
  addPart(
    'benthanh-hall',
    unitBox,
    makeTransformMatrix(benthanh.x, 1.1, benthanh.z, 8.2, 2.2, 6.8, -0.25),
    [0.91, 0.83, 0.64],
    {
      metallic: 0.05,
      roughness: 0.75,
      nightColor: [0.46, 0.38, 0.26],
      nightEmission: 0.32,
      nightEmissiveColor: [1.0, 0.84, 0.52],
    },
  );
  addPart(
    'benthanh-tower',
    unitBox,
    makeTransformMatrix(benthanh.x + 2.8, 2.6, benthanh.z + 2.0, 1.35, 4.4, 1.35, -0.25),
    [0.94, 0.86, 0.68],
    {
      metallic: 0.05,
      roughness: 0.7,
      nightEmission: 0.75,
      nightEmissiveColor: [1.0, 0.86, 0.55],
    },
  );

  // 5. Nha tho Duc Ba (Notre-Dame Cathedral twin brick spires)
  const ducba = latLngToWorld(10.7798, 106.6990);
  addPart(
    'ducba-nave',
    unitBox,
    makeTransformMatrix(ducba.x, 1.4, ducba.z, 4.6, 2.8, 2.8, 0.72),
    [0.74, 0.38, 0.27],
    {
      metallic: 0.04,
      roughness: 0.82,
      nightColor: [0.45, 0.24, 0.18],
      nightEmission: 0.22,
      nightEmissiveColor: [1.0, 0.65, 0.38],
    },
  );
  addPart(
    'ducba-spire-north',
    unitBox,
    makeTransformMatrix(ducba.x - 1.1, 3.2, ducba.z - 0.9, 0.85, 5.8, 0.85, 0.72),
    [0.78, 0.40, 0.29],
    {
      metallic: 0.04,
      roughness: 0.78,
      nightEmission: 0.4,
      nightEmissiveColor: [1.0, 0.7, 0.42],
    },
  );
  addPart(
    'ducba-spire-south',
    unitBox,
    makeTransformMatrix(ducba.x - 0.4, 3.2, ducba.z - 1.6, 0.85, 5.8, 0.85, 0.72),
    [0.78, 0.40, 0.29],
    {
      metallic: 0.04,
      roughness: 0.78,
      nightEmission: 0.4,
      nightEmissiveColor: [1.0, 0.7, 0.42],
    },
  );

  return { parts, tagged };
}
