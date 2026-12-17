export interface CrucibleGeometry {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  colors?: Float32Array;
  uvs?: Float32Array;
  tangents?: Float32Array;
}

type RgbColor = readonly [number, number, number];

export interface ExtrudePolygonInput {
  xz: number[];
  height: number;
  baseY?: number;
  kind?: number;
}

function signedArea2D(flatXZ: number[]): number {
  const count = Math.floor(flatXZ.length / 2);
  let area = 0;
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count;
    area += flatXZ[i * 2] * flatXZ[next * 2 + 1] - flatXZ[next * 2] * flatXZ[i * 2 + 1];
  }
  return area * 0.5;
}

function pointInTriangle2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const c1 = (bx - ax) * (pz - az) - (bz - az) * (px - ax);
  const c2 = (cx - bx) * (pz - bz) - (cz - bz) * (px - bx);
  const c3 = (ax - cx) * (pz - cz) - (az - cz) * (px - cx);
  return c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6;
}

/**
 * Ear-clipping triangulation on a simple 2D polygon in XZ plane.
 * Returns vertex index triplets in CCW (in X,-Z => upward +Y normal) winding.
 */
function triangulateXZ(flatXZ: number[]): { pointsXZ: number[]; triangles: number[] } {
  const count = Math.floor(flatXZ.length / 2);
  if (count < 3) return { pointsXZ: flatXZ, triangles: [] };

  // Ensure positive signed area in (x, z) so winding is predictable
  let oriented = flatXZ;
  if (signedArea2D(flatXZ) < 0) {
    oriented = new Array<number>(count * 2);
    for (let i = 0; i < count; i++) {
      const src = count - 1 - i;
      oriented[i * 2] = flatXZ[src * 2];
      oriented[i * 2 + 1] = flatXZ[src * 2 + 1];
    }
  }

  const remaining: number[] = [];
  for (let i = 0; i < count; i++) remaining.push(i);
  const triangles: number[] = [];
  let guard = count * count + 16;

  while (remaining.length > 3 && guard-- > 0) {
    let clipped = false;
    const len = remaining.length;
    for (let i = 0; i < len; i++) {
      const prevIdx = remaining[(i - 1 + len) % len];
      const currIdx = remaining[i];
      const nextIdx = remaining[(i + 1) % len];

      const ax = oriented[prevIdx * 2];
      const az = oriented[prevIdx * 2 + 1];
      const bx = oriented[currIdx * 2];
      const bz = oriented[currIdx * 2 + 1];
      const cx = oriented[nextIdx * 2];
      const cz = oriented[nextIdx * 2 + 1];

      const cross = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
      if (cross <= 1e-6) continue;

      let containsOther = false;
      for (let j = 0; j < len; j++) {
        const testIdx = remaining[j];
        if (testIdx === prevIdx || testIdx === currIdx || testIdx === nextIdx) continue;
        if (pointInTriangle2D(oriented[testIdx * 2], oriented[testIdx * 2 + 1], ax, az, bx, bz, cx, cz)) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) continue;

      // Notice in X-Z right-handed coordinates (+X right, +Z toward viewer, +Y up),
      // (a, c, b) has upward +Y normal when (b-a)x(c-a) > 0 in (x,z).
      triangles.push(prevIdx, nextIdx, currIdx);
      remaining.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }

  if (remaining.length === 3) {
    triangles.push(remaining[0], remaining[2], remaining[1]);
  }
  return { pointsXZ: oriented, triangles };
}

function pushTriangle(
  positions: number[],
  normals: number[],
  indices: number[],
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  nx: number,
  ny: number,
  nz: number,
): void {
  const base = positions.length / 3;
  positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  indices.push(base, base + 1, base + 2);
}

function buildingColorPalette(kind: number, seed: number): { wall: RgbColor; roof: RgbColor } {
  const jitter = (Math.sin(seed * 19.17) * 0.5 + 0.5) * 0.08 - 0.04;
  if (kind === 2) {
    return {
      wall: [0.76 + jitter, 0.84 + jitter, 0.94 + jitter * 0.5],
      roof: [0.74, 0.78, 0.84],
    };
  }
  if (kind === 3) {
    return {
      wall: [0.96 + jitter * 0.5, 0.91 + jitter * 0.5, 0.80 + jitter * 0.5],
      roof: [0.78, 0.44, 0.34],
    };
  }
  if (kind === 1) {
    return {
      wall: [0.90 + jitter, 0.90 + jitter, 0.91 + jitter],
      roof: [0.80 + jitter, 0.81 + jitter, 0.83 + jitter],
    };
  }
  const roofVariant = Math.abs(Math.sin(seed * 7.31));
  const roofColor: RgbColor =
    roofVariant > 0.68
      ? [0.72, 0.46, 0.38]
      : roofVariant > 0.34
      ? [0.58, 0.66, 0.74]
      : [0.82, 0.83, 0.84];
  return {
    wall: [0.93 + jitter, 0.91 + jitter, 0.87 + jitter],
    roof: roofColor,
  };
}

/**
 * Extrudes buildings into two clean static meshes (`walls` with story-scaled UVs/tangents, `roofs` solid-capped).
 */
export function extrudeBuildingsSplitGeometry(
  polygons: ExtrudePolygonInput[],
): { walls: CrucibleGeometry; roofs: CrucibleGeometry } {
  const wallPositions: number[] = [];
  const wallNormals: number[] = [];
  const wallColors: number[] = [];
  const wallUvs: number[] = [];
  const wallTangents: number[] = [];
  const wallIndices: number[] = [];

  const roofPositions: number[] = [];
  const roofNormals: number[] = [];
  const roofColors: number[] = [];
  const roofIndices: number[] = [];

  for (let polyIndex = 0; polyIndex < polygons.length; polyIndex++) {
    const poly = polygons[polyIndex];
    if (poly.xz.length < 6 || poly.height <= 0) continue;
    const { pointsXZ, triangles } = triangulateXZ(poly.xz);
    const pointCount = Math.floor(pointsXZ.length / 2);
    const baseY = poly.baseY ?? 0;
    const topY = baseY + poly.height;
    const seed = poly.xz[0] * 0.73 + poly.xz[1] * 1.19 + polyIndex * 0.01;
    const palette = buildingColorPalette(poly.kind ?? 0, seed);

    for (let i = 0; i < triangles.length; i += 3) {
      const i0 = triangles[i];
      const i1 = triangles[i + 1];
      const i2 = triangles[i + 2];
      const base = roofPositions.length / 3;
      roofPositions.push(
        pointsXZ[i0 * 2], topY, pointsXZ[i0 * 2 + 1],
        pointsXZ[i1 * 2], topY, pointsXZ[i1 * 2 + 1],
        pointsXZ[i2 * 2], topY, pointsXZ[i2 * 2 + 1],
      );
      roofNormals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
      roofColors.push(
        palette.roof[0], palette.roof[1], palette.roof[2],
        palette.roof[0], palette.roof[1], palette.roof[2],
        palette.roof[0], palette.roof[1], palette.roof[2],
      );
      roofIndices.push(base, base + 1, base + 2);
    }

    if (poly.height >= 3.2 && pointCount >= 4) {
      let minFootX = Infinity;
      let maxFootX = -Infinity;
      let minFootZ = Infinity;
      let maxFootZ = -Infinity;
      let sumFootX = 0;
      let sumFootZ = 0;
      for (let vertexIndex = 0; vertexIndex < pointCount; vertexIndex++) {
        const vx = pointsXZ[vertexIndex * 2];
        const vz = pointsXZ[vertexIndex * 2 + 1];
        sumFootX += vx;
        sumFootZ += vz;
        if (vx < minFootX) minFootX = vx;
        if (vx > maxFootX) maxFootX = vx;
        if (vz < minFootZ) minFootZ = vz;
        if (vz > maxFootZ) maxFootZ = vz;
      }
      const spanX = maxFootX - minFootX;
      const spanZ = maxFootZ - minFootZ;
      if (spanX >= 0.7 && spanZ >= 0.7) {
        const penthouseWidth = Math.min(spanX * 0.44, 1.4);
        const penthouseDepth = Math.min(spanZ * 0.44, 1.4);
        const penthouseHeight = Math.min(0.55, poly.height * 0.08);
        const penthouseRgb: RgbColor = [
          palette.roof[0] * 0.84,
          palette.roof[1] * 0.84,
          palette.roof[2] * 0.86,
        ];
        appendColoredBox(
          roofPositions,
          roofNormals,
          roofColors,
          roofIndices,
          sumFootX / pointCount,
          topY + penthouseHeight * 0.5,
          sumFootZ / pointCount,
          penthouseWidth,
          penthouseHeight,
          penthouseDepth,
          penthouseRgb,
        );
      }
    }

    const vRepeat = poly.height / 2.88;
    const wallBottomRgb: RgbColor = [
      palette.wall[0] * 0.78,
      palette.wall[1] * 0.78,
      palette.wall[2] * 0.78,
    ];
    const wallTopRgb: RgbColor = [
      Math.min(1.0, palette.wall[0] * 1.04),
      Math.min(1.0, palette.wall[1] * 1.04),
      Math.min(1.0, palette.wall[2] * 1.04),
    ];
    for (let i = 0; i < pointCount; i++) {
      const next = (i + 1) % pointCount;
      const ax = pointsXZ[i * 2];
      const az = pointsXZ[i * 2 + 1];
      const bx = pointsXZ[next * 2];
      const bz = pointsXZ[next * 2 + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 1e-4) continue;
      const nx = dz / edgeLen;
      const nz = -dx / edgeLen;
      const tx = dx / edgeLen;
      const tz = dz / edgeLen;
      const uRepeat = edgeLen / 3.84;

      const base = wallPositions.length / 3;
      wallPositions.push(
        ax, baseY, az,
        bx, baseY, bz,
        bx, topY, bz,
        ax, topY, az,
      );
      wallNormals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz);
      wallTangents.push(tx, 0, tz, 1, tx, 0, tz, 1, tx, 0, tz, 1, tx, 0, tz, 1);
      wallUvs.push(0, vRepeat, uRepeat, vRepeat, uRepeat, 0, 0, 0);
      wallColors.push(
        wallBottomRgb[0], wallBottomRgb[1], wallBottomRgb[2],
        wallBottomRgb[0], wallBottomRgb[1], wallBottomRgb[2],
        wallTopRgb[0], wallTopRgb[1], wallTopRgb[2],
        wallTopRgb[0], wallTopRgb[1], wallTopRgb[2],
      );
      wallIndices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }
  }

  return {
    walls: {
      positions: new Float32Array(wallPositions),
      normals: new Float32Array(wallNormals),
      colors: new Float32Array(wallColors),
      uvs: new Float32Array(wallUvs),
      tangents: new Float32Array(wallTangents),
      indices: new Uint32Array(wallIndices),
    },
    roofs: {
      positions: new Float32Array(roofPositions),
      normals: new Float32Array(roofNormals),
      colors: new Float32Array(roofColors),
      indices: new Uint32Array(roofIndices),
    },
  };
}

/**
 * Extrudes many 2D footprint polygons into one merged static flat-shaded Crucible geometry.
 */
export function extrudePolygonsToGeometry(polygons: ExtrudePolygonInput[]): CrucibleGeometry {
  const { walls, roofs } = extrudeBuildingsSplitGeometry(polygons);
  const mergedPositions = new Float32Array(walls.positions.length + roofs.positions.length);
  mergedPositions.set(walls.positions, 0);
  mergedPositions.set(roofs.positions, walls.positions.length);
  const mergedNormals = new Float32Array(walls.normals.length + roofs.normals.length);
  mergedNormals.set(walls.normals, 0);
  mergedNormals.set(roofs.normals, walls.normals.length);
  const mergedIndices = new Uint32Array(walls.indices.length + roofs.indices.length);
  mergedIndices.set(walls.indices, 0);
  const vertexOffset = walls.positions.length / 3;
  for (let i = 0; i < roofs.indices.length; i++) {
    mergedIndices[walls.indices.length + i] = roofs.indices[i] + vertexOffset;
  }
  return { positions: mergedPositions, normals: mergedNormals, indices: mergedIndices };
}

/**
 * Triangulates flat polygons (water, parks, ground) at a fixed Y elevation with world-scaled UVs & tangents.
 */
export function buildFlatPolygonsGeometry(polygonsXZ: number[][], yElevation: number, uvScale = 0.08): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const tangents: number[] = [];
  const indices: number[] = [];

  for (const poly of polygonsXZ) {
    if (poly.length < 6) continue;
    const { pointsXZ, triangles } = triangulateXZ(poly);
    for (let i = 0; i < triangles.length; i += 3) {
      const i0 = triangles[i];
      const i1 = triangles[i + 1];
      const i2 = triangles[i + 2];
      const x0 = pointsXZ[i0 * 2];
      const z0 = pointsXZ[i0 * 2 + 1];
      const x1 = pointsXZ[i1 * 2];
      const z1 = pointsXZ[i1 * 2 + 1];
      const x2 = pointsXZ[i2 * 2];
      const z2 = pointsXZ[i2 * 2 + 1];
      pushTriangle(positions, normals, indices, x0, yElevation, z0, x1, yElevation, z1, x2, yElevation, z2, 0, 1, 0);
      uvs.push(x0 * uvScale, z0 * uvScale, x1 * uvScale, z1 * uvScale, x2 * uvScale, z2 * uvScale);
      tangents.push(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1);
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    tangents: new Float32Array(tangents),
    indices: new Uint32Array(indices),
  };
}

/**
 * Builds an axis-aligned textured quad on XZ from -halfExtent to +halfExtent at yElevation.
 * North (-Z) maps to v=0 (top row of raster) and East (+X) maps to u=1 (right column).
 */
export function buildTexturedQuadGeometry(halfExtent: number, yElevation: number): CrucibleGeometry {
  const positions = new Float32Array([
    -halfExtent, yElevation, -halfExtent,
    halfExtent, yElevation, -halfExtent,
    halfExtent, yElevation, halfExtent,
    -halfExtent, yElevation, halfExtent,
  ]);
  const normals = new Float32Array([
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  const tangents = new Float32Array([
    1, 0, 0, 1,
    1, 0, 0, 1,
    1, 0, 0, 1,
    1, 0, 0, 1,
  ]);
  const indices = new Uint32Array([0, 2, 1, 0, 3, 2]);
  return { positions, normals, uvs, tangents, indices };
}

export interface LandZonePolygonInput {
  xz: number[];
  kind: number;
}

function landZonePalette(kind: number, seed: number): { color: RgbColor; yOffset: number } {
  const jitter = (Math.sin(seed * 13.7) * 0.5 + 0.5) * 0.04 - 0.02;
  if (kind === 0) {
    // Botanical parks, lawns, and urban tree belts
    return { color: [0.56 + jitter, 0.76 + jitter, 0.54 + jitter], yOffset: 0.018 };
  }
  if (kind === 1) {
    // Pedestrian plazas, promenades, and civic squares
    return { color: [0.92 + jitter * 0.5, 0.89 + jitter * 0.5, 0.83 + jitter * 0.5], yOffset: 0.014 };
  }
  if (kind === 2) {
    // University campuses, hospitals, stadiums, institutional grounds
    return { color: [0.83 + jitter * 0.5, 0.86 + jitter * 0.5, 0.84 + jitter * 0.5], yOffset: 0.010 };
  }
  if (kind === 4) {
    // Open sand-clay lots (Thu Thiem / waterfront development)
    return { color: [0.87 + jitter * 0.5, 0.84 + jitter * 0.5, 0.78 + jitter * 0.5], yOffset: 0.008 };
  }
  // Broad urban block pads (subtle figure-ground lift)
  return { color: [0.88 + jitter * 0.4, 0.89 + jitter * 0.4, 0.91 + jitter * 0.4], yOffset: 0.005 };
}

/**
 * Triangulates Overture Maps vector land_use & land_cover zones into one vertex-colored architectural clay mesh.
 */
export function buildLandZonesGeometry(zones: LandZonePolygonInput[], baseElevationY: number): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  for (let zoneIndex = 0; zoneIndex < zones.length; zoneIndex++) {
    const zone = zones[zoneIndex];
    if (zone.xz.length < 6) continue;
    const { pointsXZ, triangles } = triangulateXZ(zone.xz);
    const seed = zone.xz[0] * 0.41 + zone.xz[1] * 0.67 + zoneIndex * 0.03;
    const style = landZonePalette(zone.kind, seed);
    const elevationY = baseElevationY + style.yOffset;

    for (let i = 0; i < triangles.length; i += 3) {
      const i0 = triangles[i];
      const i1 = triangles[i + 1];
      const i2 = triangles[i + 2];
      const base = positions.length / 3;
      positions.push(
        pointsXZ[i0 * 2], elevationY, pointsXZ[i0 * 2 + 1],
        pointsXZ[i1 * 2], elevationY, pointsXZ[i1 * 2 + 1],
        pointsXZ[i2 * 2], elevationY, pointsXZ[i2 * 2 + 1],
      );
      normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
      colors.push(
        style.color[0], style.color[1], style.color[2],
        style.color[0], style.color[1], style.color[2],
        style.color[0], style.color[1], style.color[2],
      );
      indices.push(base, base + 1, base + 2);
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    indices: new Uint32Array(indices),
  };
}

interface MeshBufferBuilder {
  positions: number[];
  normals: number[];
  uvs: number[];
  tangents: number[];
  indices: number[];
}

function createMeshBufferBuilder(): MeshBufferBuilder {
  return { positions: [], normals: [], uvs: [], tangents: [], indices: [] };
}

function finishMeshBufferBuilder(builder: MeshBufferBuilder): CrucibleGeometry {
  return {
    positions: new Float32Array(builder.positions),
    normals: new Float32Array(builder.normals),
    uvs: new Float32Array(builder.uvs),
    tangents: new Float32Array(builder.tangents),
    indices: new Uint32Array(builder.indices),
  };
}

function pushUpwardTriangle(
  builder: MeshBufferBuilder,
  x0: number,
  z0: number,
  u0: number,
  v0: number,
  x1: number,
  z1: number,
  u1: number,
  v1: number,
  x2: number,
  z2: number,
  u2: number,
  v2: number,
  yElevation: number,
): void {
  const crossY = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
  if (Math.abs(crossY) < 1e-8) return;
  const base = builder.positions.length / 3;
  if (crossY > 0) {
    builder.positions.push(x0, yElevation, z0, x1, yElevation, z1, x2, yElevation, z2);
    builder.uvs.push(u0, v0, u1, v1, u2, v2);
  } else {
    builder.positions.push(x0, yElevation, z0, x2, yElevation, z2, x1, yElevation, z1);
    builder.uvs.push(u0, v0, u2, v2, u1, v1);
  }
  builder.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
  builder.tangents.push(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1);
  builder.indices.push(base, base + 1, base + 2);
}

function pushUpwardQuad(
  builder: MeshBufferBuilder,
  ax: number,
  az: number,
  au: number,
  av: number,
  bx: number,
  bz: number,
  bu: number,
  bv: number,
  cx: number,
  cz: number,
  cu: number,
  cv: number,
  dx: number,
  dz: number,
  du: number,
  dv: number,
  yElevation: number,
): void {
  pushUpwardTriangle(builder, ax, az, au, av, bx, bz, bu, bv, cx, cz, cu, cv, yElevation);
  pushUpwardTriangle(builder, ax, az, au, av, cx, cz, cu, cv, dx, dz, du, dv, yElevation);
}

function pushRoundCap(
  builder: MeshBufferBuilder,
  centerX: number,
  centerZ: number,
  radius: number,
  startAngle: number,
  sweepAngle: number,
  segments: number,
  yElevation: number,
  uCenter = 0.30,
): void {
  if (radius <= 1e-4 || Math.abs(sweepAngle) <= 1e-4) return;
  for (let step = 0; step < segments; step++) {
    const angle0 = startAngle + (sweepAngle * step) / segments;
    const angle1 = startAngle + (sweepAngle * (step + 1)) / segments;
    const x1 = centerX + Math.cos(angle0) * radius;
    const z1 = centerZ + Math.sin(angle0) * radius;
    const x2 = centerX + Math.cos(angle1) * radius;
    const z2 = centerZ + Math.sin(angle1) * radius;
    pushUpwardTriangle(
      builder,
      centerX,
      centerZ,
      uCenter,
      0.5,
      x1,
      z1,
      uCenter,
      0.5,
      x2,
      z2,
      uCenter,
      0.5,
      yElevation,
    );
  }
}

function pushSideWall(
  builder: MeshBufferBuilder,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  topY: number,
  bottomY: number,
  normalX: number,
  normalZ: number,
): void {
  const base = builder.positions.length / 3;
  builder.positions.push(ax, bottomY, az, bx, bottomY, bz, bx, topY, bz, ax, topY, az);
  builder.normals.push(normalX, 0, normalZ, normalX, 0, normalZ, normalX, 0, normalZ, normalX, 0, normalZ);
  builder.uvs.push(0, 0, 0, 0, 0, 0, 0, 0);
  builder.tangents.push(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1);
  builder.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/**
 * Appends a smooth mitered/beveled polyline strip into `builder` (zero outer wedge gaps, zero inner overlaps).
 */
function appendSmoothPolylineStrip(
  builder: MeshBufferBuilder,
  flatXZ: number[],
  width: number,
  yElevation: number,
  thickness: number,
  uvVScale: number,
  addRoundCaps: boolean,
  uLeft = 0,
  uRight = 1,
): void {
  const rawPoints: Array<{ x: number; z: number }> = [];
  for (let i = 0; i + 1 < flatXZ.length; i += 2) {
    const px = flatXZ[i];
    const pz = flatXZ[i + 1];
    const previous = rawPoints[rawPoints.length - 1];
    if (!previous || Math.hypot(px - previous.x, pz - previous.z) > 1e-3) {
      rawPoints.push({ x: px, z: pz });
    }
  }
  const pointCount = rawPoints.length;
  if (pointCount < 2) return;

  const halfWidth = width * 0.5;
  const directions: Array<{ dx: number; dz: number; length: number; rightX: number; rightZ: number }> = [];
  for (let i = 0; i < pointCount - 1; i++) {
    const dx = rawPoints[i + 1].x - rawPoints[i].x;
    const dz = rawPoints[i + 1].z - rawPoints[i].z;
    const length = Math.hypot(dx, dz) || 1;
    const unitX = dx / length;
    const unitZ = dz / length;
    directions.push({
      dx: unitX,
      dz: unitZ,
      length,
      rightX: -unitZ,
      rightZ: unitX,
    });
  }

  // Per-segment start/end left & right shoulder coordinates
  const segmentCount = directions.length;
  const startLeftX = new Float64Array(segmentCount);
  const startLeftZ = new Float64Array(segmentCount);
  const startRightX = new Float64Array(segmentCount);
  const startRightZ = new Float64Array(segmentCount);
  const endLeftX = new Float64Array(segmentCount);
  const endLeftZ = new Float64Array(segmentCount);
  const endRightX = new Float64Array(segmentCount);
  const endRightZ = new Float64Array(segmentCount);

  for (let i = 0; i < segmentCount; i++) {
    const startPoint = rawPoints[i];
    const endPoint = rawPoints[i + 1];
    const direction = directions[i];
    const offsetX = direction.rightX * halfWidth;
    const offsetZ = direction.rightZ * halfWidth;
    startLeftX[i] = startPoint.x - offsetX;
    startLeftZ[i] = startPoint.z - offsetZ;
    startRightX[i] = startPoint.x + offsetX;
    startRightZ[i] = startPoint.z + offsetZ;
    endLeftX[i] = endPoint.x - offsetX;
    endLeftZ[i] = endPoint.z - offsetZ;
    endRightX[i] = endPoint.x + offsetX;
    endRightZ[i] = endPoint.z + offsetZ;
  }

  // Compute clean miter joins on gentle bends and smooth rounded bevel fans on sharp bends
  const cornerFans: Array<{
    centerX: number;
    centerZ: number;
    fromX: number;
    fromZ: number;
    toX: number;
    toZ: number;
    radius: number;
  }> = [];

  for (let i = 1; i < pointCount - 1; i++) {
    const incoming = directions[i - 1];
    const outgoing = directions[i];
    const corner = rawPoints[i];
    const dotProduct = incoming.dx * outgoing.dx + incoming.dz * outgoing.dz;

    // Average right-normal bisector for miter join
    const bisectorX = incoming.rightX + outgoing.rightX;
    const bisectorZ = incoming.rightZ + outgoing.rightZ;
    const bisectorLen = Math.hypot(bisectorX, bisectorZ);

    if (dotProduct >= 0.15 && bisectorLen > 1e-4) {
      const unitBisectorX = bisectorX / bisectorLen;
      const unitBisectorZ = bisectorZ / bisectorLen;
      const cosineHalf = unitBisectorX * incoming.rightX + unitBisectorZ * incoming.rightZ;
      const miterRatio = cosineHalf > 0.25 ? Math.min(1.45, 1 / cosineHalf) : 1.45;
      const miterX = unitBisectorX * halfWidth * miterRatio;
      const miterZ = unitBisectorZ * halfWidth * miterRatio;

      endLeftX[i - 1] = corner.x - miterX;
      endLeftZ[i - 1] = corner.z - miterZ;
      startLeftX[i] = corner.x - miterX;
      startLeftZ[i] = corner.z - miterZ;

      endRightX[i - 1] = corner.x + miterX;
      endRightZ[i - 1] = corner.z + miterZ;
      startRightX[i] = corner.x + miterX;
      startRightZ[i] = corner.z + miterZ;
    } else {
      // Sharp turn or acute V-bend: clamp inner shoulder to corner pivot and round-fan the outer corner
      const turnCross = incoming.dx * outgoing.dz - incoming.dz * outgoing.dx;
      const clampedPull = Math.min(halfWidth * 0.45, Math.min(incoming.length, outgoing.length) * 0.35);
      const innerPivotX = corner.x + (turnCross > 0 ? -incoming.rightX - outgoing.rightX : incoming.rightX + outgoing.rightX) * (clampedPull * 0.35);
      const innerPivotZ = corner.z + (turnCross > 0 ? -incoming.rightZ - outgoing.rightZ : incoming.rightZ + outgoing.rightZ) * (clampedPull * 0.35);

      if (turnCross > 0) {
        // Turning toward right (+right normal): right side is inner, left side is outer
        endRightX[i - 1] = innerPivotX;
        endRightZ[i - 1] = innerPivotZ;
        startRightX[i] = innerPivotX;
        startRightZ[i] = innerPivotZ;
        cornerFans.push({
          centerX: corner.x,
          centerZ: corner.z,
          fromX: endLeftX[i - 1],
          fromZ: endLeftZ[i - 1],
          toX: startLeftX[i],
          toZ: startLeftZ[i],
          radius: halfWidth,
        });
      } else {
        // Turning toward left: left side is inner, right side is outer
        endLeftX[i - 1] = innerPivotX;
        endLeftZ[i - 1] = innerPivotZ;
        startLeftX[i] = innerPivotX;
        startLeftZ[i] = innerPivotZ;
        cornerFans.push({
          centerX: corner.x,
          centerZ: corner.z,
          fromX: endRightX[i - 1],
          fromZ: endRightZ[i - 1],
          toX: startRightX[i],
          toZ: startRightZ[i],
          radius: halfWidth,
        });
      }
    }
  }

  let vCursor = 0;
  for (let i = 0; i < segmentCount; i++) {
    const vNext = vCursor + directions[i].length * uvVScale;
    pushUpwardQuad(
      builder,
      startLeftX[i],
      startLeftZ[i],
      uLeft,
      vCursor,
      startRightX[i],
      startRightZ[i],
      uRight,
      vCursor,
      endRightX[i],
      endRightZ[i],
      uRight,
      vNext,
      endLeftX[i],
      endLeftZ[i],
      uLeft,
      vNext,
      yElevation,
    );

    if (thickness > 0) {
      const bottomY = yElevation - thickness;
      pushSideWall(
        builder,
        startLeftX[i],
        startLeftZ[i],
        endLeftX[i],
        endLeftZ[i],
        yElevation,
        bottomY,
        -directions[i].rightX,
        -directions[i].rightZ,
      );
      pushSideWall(
        builder,
        endRightX[i],
        endRightZ[i],
        startRightX[i],
        startRightZ[i],
        yElevation,
        bottomY,
        directions[i].rightX,
        directions[i].rightZ,
      );
    }
    vCursor = vNext;
  }

  // Emit smooth 4-step outer bevel arcs on sharp bends
  const uSolid = (uLeft + uRight) * 0.5;
  for (const fan of cornerFans) {
    const startAngle = Math.atan2(fan.fromZ - fan.centerZ, fan.fromX - fan.centerX);
    let endAngle = Math.atan2(fan.toZ - fan.centerZ, fan.toX - fan.centerX);
    let delta = endAngle - startAngle;
    while (delta > Math.PI) delta -= Math.PI * 2;
    while (delta < -Math.PI) delta += Math.PI * 2;
    pushRoundCap(builder, fan.centerX, fan.centerZ, fan.radius, startAngle, delta, 4, yElevation, uSolid);
  }

  // Optional clean semicircular end caps on flat ribbons
  if (addRoundCaps && thickness === 0) {
    const firstDir = directions[0];
    const startAngle = Math.atan2(-firstDir.rightZ, -firstDir.rightX);
    const backSweep = -Math.PI;
    pushRoundCap(builder, rawPoints[0].x, rawPoints[0].z, halfWidth, startAngle, backSweep, 4, yElevation, uSolid);

    const lastDir = directions[segmentCount - 1];
    const endPoint = rawPoints[pointCount - 1];
    const endStartAngle = Math.atan2(lastDir.rightZ, lastDir.rightX);
    pushRoundCap(builder, endPoint.x, endPoint.z, halfWidth, endStartAngle, -Math.PI, 4, yElevation, uSolid);
  }
}

/**
 * Builds smooth mitered/beveled road, river, bridge, or route ribbons at a fixed Y elevation with continuous UVs.
 */
export function buildRibbonsGeometry(
  polylines: Array<{ xz: number[]; width: number }>,
  yElevation: number,
  thickness = 0,
  uvVScale = 0.55,
): CrucibleGeometry {
  const builder = createMeshBufferBuilder();
  for (const line of polylines) {
    appendSmoothPolylineStrip(builder, line.xz, line.width, yElevation, thickness, uvVScale, thickness === 0);
  }
  return finishMeshBufferBuilder(builder);
}

export interface RoadPolylineInput {
  xz: number[];
  width: number;
  tier: number;
  oneway?: boolean;
}

export interface RoadNetworkGeometries {
  curbs: CrucibleGeometry;
  asphalt: CrucibleGeometry;
  junctions: CrucibleGeometry;
  markings: CrucibleGeometry;
}

export interface TunnelPolylineInput {
  xz: number[];
  width: number;
  name?: string;
}

export interface TunnelGeometries {
  portals: CrucibleGeometry;
  paths: CrucibleGeometry;
}

interface RoadGraphEdge {
  neighborKey: string;
  dx: number;
  dz: number;
  angle: number;
  segmentLength: number;
  halfWidth: number;
  tier: number;
  roadIndex: number;
}

function quantizeRoadNodeKey(px: number, pz: number): string {
  return `${Math.round(px * 4)},${Math.round(pz * 4)}`;
}

/**
 * Builds a seamless 3-layer road network (`curbs` casing beneath, `asphalt` trimmed tiered lanes, and `junctions`
 * filleted pure-asphalt intersection pads) with automatic T-junction snapping, zero gaps, and zero z-fighting.
 */
export function buildRoadNetworkGeometry(
  roads: RoadPolylineInput[],
  baseElevationY: number,
): RoadNetworkGeometries {
  const CURB_OVERHANG = 0.22;
  const CURB_Y = baseElevationY - 0.008;
  const JUNCTION_Y = baseElevationY + 0.0046;
  const MARKING_Y = baseElevationY + 0.0064;

  // Step 1: Parse polylines into mutable point arrays
  const workingRoads: Array<{ points: Array<{ x: number; z: number }>; width: number; tier: number; oneway: boolean }> = [];
  for (const road of roads) {
    const points: Array<{ x: number; z: number }> = [];
    for (let i = 0; i + 1 < road.xz.length; i += 2) {
      const px = road.xz[i];
      const pz = road.xz[i + 1];
      const previous = points[points.length - 1];
      if (!previous || Math.hypot(px - previous.x, pz - previous.z) > 1e-3) {
        points.push({ x: px, z: pz });
      }
    }
    if (points.length >= 2) {
      workingRoads.push({ points, width: road.width, tier: road.tier, oneway: Boolean(road.oneway) });
    }
  }

  // Step 2: Snap dead-end T-junction stubs (<= 1.2 world units = 12m) onto interior points of crossed road segments
  const initialDegree = new Map<string, number>();
  for (const road of workingRoads) {
    for (let i = 0; i < road.points.length; i++) {
      const key = quantizeRoadNodeKey(road.points[i].x, road.points[i].z);
      const increment = i === 0 || i === road.points.length - 1 ? 1 : 2;
      initialDegree.set(key, (initialDegree.get(key) ?? 0) + increment);
    }
  }

  const CELL_SIZE = 3.5;
  const segmentRefs: Array<{ roadIndex: number; segIndex: number; ax: number; az: number; bx: number; bz: number }> = [];
  const spatialGrid = new Map<string, number[]>();
  for (let roadIndex = 0; roadIndex < workingRoads.length; roadIndex++) {
    const pts = workingRoads[roadIndex].points;
    for (let segIndex = 0; segIndex < pts.length - 1; segIndex++) {
      const ax = pts[segIndex].x;
      const az = pts[segIndex].z;
      const bx = pts[segIndex + 1].x;
      const bz = pts[segIndex + 1].z;
      const refId = segmentRefs.length;
      segmentRefs.push({ roadIndex, segIndex, ax, az, bx, bz });
      const minCellX = Math.floor(Math.min(ax, bx) / CELL_SIZE);
      const maxCellX = Math.floor(Math.max(ax, bx) / CELL_SIZE);
      const minCellZ = Math.floor(Math.min(az, bz) / CELL_SIZE);
      const maxCellZ = Math.floor(Math.max(az, bz) / CELL_SIZE);
      for (let cx = minCellX; cx <= maxCellX; cx++) {
        for (let cz = minCellZ; cz <= maxCellZ; cz++) {
          const cellKey = `${cx},${cz}`;
          let bucket = spatialGrid.get(cellKey);
          if (!bucket) {
            bucket = [];
            spatialGrid.set(cellKey, bucket);
          }
          bucket.push(refId);
        }
      }
    }
  }

  const pendingSplits = new Map<string, Array<{ t: number; x: number; z: number }>>();
  const SNAP_RADIUS_SQ = 1.2 * 1.2;

  for (let roadIndex = 0; roadIndex < workingRoads.length; roadIndex++) {
    const points = workingRoads[roadIndex].points;
    const endIndices = [0, points.length - 1];
    for (const endIdx of endIndices) {
      const endpoint = points[endIdx];
      const key = quantizeRoadNodeKey(endpoint.x, endpoint.z);
      if ((initialDegree.get(key) ?? 0) !== 1) continue;

      const centerX = Math.floor(endpoint.x / CELL_SIZE);
      const centerZ = Math.floor(endpoint.z / CELL_SIZE);
      let bestDistSq = SNAP_RADIUS_SQ;
      let bestRefId = -1;
      let bestT = 0;
      let bestX = endpoint.x;
      let bestZ = endpoint.z;

      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = spatialGrid.get(`${centerX + dx},${centerZ + dz}`);
          if (!bucket) continue;
          for (const refId of bucket) {
            const candidate = segmentRefs[refId];
            if (candidate.roadIndex === roadIndex) continue;
            const vx = candidate.bx - candidate.ax;
            const vz = candidate.bz - candidate.az;
            const lenSq = vx * vx + vz * vz;
            if (lenSq < 1e-4) continue;
            const t = Math.max(0, Math.min(1, ((endpoint.x - candidate.ax) * vx + (endpoint.z - candidate.az) * vz) / lenSq));
            const projX = candidate.ax + t * vx;
            const projZ = candidate.az + t * vz;
            const distSq = (endpoint.x - projX) ** 2 + (endpoint.z - projZ) ** 2;
            if (distSq < bestDistSq) {
              bestDistSq = distSq;
              bestRefId = refId;
              bestT = t;
              bestX = projX;
              bestZ = projZ;
            }
          }
        }
      }

      if (bestRefId >= 0) {
        const target = segmentRefs[bestRefId];
        if (bestT <= 0.05) {
          points[endIdx] = { x: target.ax, z: target.az };
        } else if (bestT >= 0.95) {
          points[endIdx] = { x: target.bx, z: target.bz };
        } else {
          points[endIdx] = { x: bestX, z: bestZ };
          const splitKey = `${target.roadIndex}:${target.segIndex}`;
          let list = pendingSplits.get(splitKey);
          if (!list) {
            list = [];
            pendingSplits.set(splitKey, list);
          }
          list.push({ t: bestT, x: bestX, z: bestZ });
        }
      }
    }
  }

  // Step 2B: Detect interior segment-segment X-crossings (where OSM ways cross mid-segment without sharing a node)
  const recordSplit = (roadIndex: number, segIndex: number, t: number, ix: number, iz: number) => {
    const splitKey = `${roadIndex}:${segIndex}`;
    let list = pendingSplits.get(splitKey);
    if (!list) {
      list = [];
      pendingSplits.set(splitKey, list);
    }
    list.push({ t, x: ix, z: iz });
  };

  for (const [cellKey, bucket] of spatialGrid.entries()) {
    if (bucket.length < 2) continue;
    const commaIdx = cellKey.indexOf(',');
    const cellX = Number.parseInt(cellKey.slice(0, commaIdx), 10);
    const cellZ = Number.parseInt(cellKey.slice(commaIdx + 1), 10);

    for (let aIdx = 0; aIdx < bucket.length; aIdx++) {
      const refA = segmentRefs[bucket[aIdx]];
      const dx1 = refA.bx - refA.ax;
      const dz1 = refA.bz - refA.az;
      for (let bIdx = aIdx + 1; bIdx < bucket.length; bIdx++) {
        const refB = segmentRefs[bucket[bIdx]];
        if (refA.roadIndex === refB.roadIndex) continue;
        const dx2 = refB.bx - refB.ax;
        const dz2 = refB.bz - refB.az;
        const denom = dx1 * dz2 - dz1 * dx2;
        if (Math.abs(denom) < 1e-4) continue;
        const diffX = refB.ax - refA.ax;
        const diffZ = refB.az - refA.az;
        const t1 = (diffX * dz2 - diffZ * dx2) / denom;
        const t2 = (diffX * dz1 - diffZ * dx1) / denom;
        if (t1 <= 0.015 || t1 >= 0.985 || t2 <= 0.015 || t2 >= 0.985) continue;
        const ix = refA.ax + t1 * dx1;
        const iz = refA.az + t1 * dz1;
        // Process each crossing exactly once in the cell containing the intersection point
        if (Math.floor(ix / CELL_SIZE) !== cellX || Math.floor(iz / CELL_SIZE) !== cellZ) continue;
        recordSplit(refA.roadIndex, refA.segIndex, t1, ix, iz);
        recordSplit(refB.roadIndex, refB.segIndex, t2, ix, iz);
      }
    }
  }

  // Apply recorded segment splits so T-junctions share exact topological vertices
  if (pendingSplits.size > 0) {
    for (let roadIndex = 0; roadIndex < workingRoads.length; roadIndex++) {
      const original = workingRoads[roadIndex].points;
      let hasSplit = false;
      for (let segIndex = 0; segIndex < original.length - 1; segIndex++) {
        if (pendingSplits.has(`${roadIndex}:${segIndex}`)) {
          hasSplit = true;
          break;
        }
      }
      if (!hasSplit) continue;
      const rebuilt: Array<{ x: number; z: number }> = [original[0]];
      for (let segIndex = 0; segIndex < original.length - 1; segIndex++) {
        const splits = pendingSplits.get(`${roadIndex}:${segIndex}`);
        if (splits && splits.length > 0) {
          splits.sort((first, second) => first.t - second.t);
          for (const splitPoint of splits) {
            const last = rebuilt[rebuilt.length - 1];
            if (Math.hypot(splitPoint.x - last.x, splitPoint.z - last.z) > 0.05) {
              rebuilt.push({ x: splitPoint.x, z: splitPoint.z });
            }
          }
        }
        const nextEnd = original[segIndex + 1];
        const last = rebuilt[rebuilt.length - 1];
        if (Math.hypot(nextEnd.x - last.x, nextEnd.z - last.z) > 0.05) {
          rebuilt.push(nextEnd);
        }
      }
      workingRoads[roadIndex].points = rebuilt;
    }
  }

  // Step 3: Build topological junction graph from snapped/split polylines
  const nodePositions = new Map<string, { x: number; z: number; maxHalfWidth: number; edges: RoadGraphEdge[] }>();
  const ensureNode = (px: number, pz: number, halfWidth: number) => {
    const key = quantizeRoadNodeKey(px, pz);
    let node = nodePositions.get(key);
    if (!node) {
      node = { x: px, z: pz, maxHalfWidth: halfWidth, edges: [] };
      nodePositions.set(key, node);
    } else if (halfWidth > node.maxHalfWidth) {
      node.maxHalfWidth = halfWidth;
    }
    return { key, node };
  };

  for (let roadIndex = 0; roadIndex < workingRoads.length; roadIndex++) {
    const road = workingRoads[roadIndex];
    const halfWidth = road.width * 0.5;
    for (let i = 0; i < road.points.length - 1; i++) {
      const startPt = road.points[i];
      const endPt = road.points[i + 1];
      const dx = endPt.x - startPt.x;
      const dz = endPt.z - startPt.z;
      const segmentLength = Math.hypot(dx, dz);
      if (segmentLength < 1e-3) continue;

      const startInfo = ensureNode(startPt.x, startPt.z, halfWidth);
      const endInfo = ensureNode(endPt.x, endPt.z, halfWidth);
      if (startInfo.key === endInfo.key) continue;

      startInfo.node.edges.push({
        neighborKey: endInfo.key,
        dx: dx / segmentLength,
        dz: dz / segmentLength,
        angle: Math.atan2(dz, dx),
        segmentLength,
        halfWidth,
        tier: road.tier,
        roadIndex,
      });
      endInfo.node.edges.push({
        neighborKey: startInfo.key,
        dx: -dx / segmentLength,
        dz: -dz / segmentLength,
        angle: Math.atan2(-dz, -dx),
        segmentLength,
        halfWidth,
        tier: road.tier,
        roadIndex,
      });
    }
  }

  const curbBuilder = createMeshBufferBuilder();
  const asphaltBuilder = createMeshBufferBuilder();
  const junctionBuilder = createMeshBufferBuilder();
  const markingBuilder = createMeshBufferBuilder();

  // Helper: emits crisp geometric dashed lane centerlines stopped cleanly back from intersections
  const appendDashedCenterline = (
    ax: number,
    az: number,
    bx: number,
    bz: number,
    insetStart: number,
    insetEnd: number,
    lineY: number,
  ) => {
    const deltaX = bx - ax;
    const deltaZ = bz - az;
    const totalLength = Math.hypot(deltaX, deltaZ);
    const usableLength = totalLength - insetStart - insetEnd;
    if (usableLength < 1.2) return;

    const unitX = deltaX / totalLength;
    const unitZ = deltaZ / totalLength;
    const halfStripeWidth = 0.032;
    const rightX = -unitZ * halfStripeWidth;
    const rightZ = unitX * halfStripeWidth;

    const dashLength = 1.15;
    const gapLength = 1.45;
    const stride = dashLength + gapLength;
    let cursor = insetStart + 0.25;
    const maxCursor = totalLength - insetEnd - 0.25;

    while (cursor < maxCursor) {
      const dashEnd = Math.min(cursor + dashLength, maxCursor);
      if (dashEnd - cursor >= 0.45) {
        const startX = ax + unitX * cursor;
        const startZ = az + unitZ * cursor;
        const endX = ax + unitX * dashEnd;
        const endZ = az + unitZ * dashEnd;
        pushUpwardQuad(
          markingBuilder,
          startX - rightX, startZ - rightZ, 0, 0,
          startX + rightX, startZ + rightZ, 1, 0,
          endX + rightX, endZ + rightZ, 1, 1,
          endX - rightX, endZ - rightZ, 0, 1,
          lineY,
        );
      }
      cursor += stride;
    }
  };

  // Step 4: Emit continuous curb casing + full-length non-trimmed stripe-free asphalt (zero cracks, zero z-fighting)
  for (let roadIndex = 0; roadIndex < workingRoads.length; roadIndex++) {
    const road = workingRoads[roadIndex];
    const flatXZ: number[] = [];
    for (const point of road.points) {
      flatXZ.push(point.x, point.z);
    }
    // Exterior curb/sidewalk casing beneath the road
    appendSmoothPolylineStrip(curbBuilder, flatXZ, road.width + CURB_OVERHANG, CURB_Y, 0, 0.45, true, 0.30, 0.30);

    // Deterministic per-tier + per-road sub-millimeter Y stratification eliminates 100% of coplanar z-fighting
    const tierOffset = road.tier * 0.00055;
    const microOffset = (roadIndex % 32) * 0.000032;
    const laneY = baseElevationY + tierOffset + microOffset;

    // Emit full vertex-to-vertex asphalt strip with exact half-width round caps (NEVER trimmed short -> zero gaps)
    appendSmoothPolylineStrip(asphaltBuilder, flatXZ, road.width, laneY, 0, 0.45, true, 0.30, 0.30);

    // Emit crisp geometric dashed lane centerlines ONLY on wide arterial roads, stopped back before junctions
    if (road.width >= 0.96) {
      for (let i = 0; i < road.points.length - 1; i++) {
        const startPt = road.points[i];
        const endPt = road.points[i + 1];
        const startNode = nodePositions.get(quantizeRoadNodeKey(startPt.x, startPt.z));
        const endNode = nodePositions.get(quantizeRoadNodeKey(endPt.x, endPt.z));
        const insetStart = startNode && startNode.edges.length >= 3 ? startNode.maxHalfWidth * 1.55 : 0.25;
        const insetEnd = endNode && endNode.edges.length >= 3 ? endNode.maxHalfWidth * 1.55 : 0.25;
        appendDashedCenterline(startPt.x, startPt.z, endPt.x, endPt.z, insetStart, insetEnd, MARKING_Y);
      }
    }
  }

  // Step 5: Emit seamless filleted pure-asphalt junction pads (and matching curb casing pads) at every node >= 2
  const emitJunctionPad = (
    targetBuilder: MeshBufferBuilder,
    centerX: number,
    centerZ: number,
    sortedBranches: Array<{
      dx: number;
      dz: number;
      angle: number;
      segmentLength: number;
      halfWidth: number;
    }>,
    widthPadding: number,
    padY: number,
  ) => {
    const branchCount = sortedBranches.length;
    let maxHalfWidth = 0;
    for (const branch of sortedBranches) {
      if (branch.halfWidth > maxHalfWidth) maxHalfWidth = branch.halfWidth;
    }

    const perimeter: Array<{ x: number; z: number }> = [];
    const shoulders: Array<{ leftX: number; leftZ: number; rightX: number; rightZ: number; dx: number; dz: number }> = [];

    for (const branch of sortedBranches) {
      const effectiveHalf = branch.halfWidth + widthPadding;
      const setback = Math.min(branch.segmentLength * 0.42, maxHalfWidth * 1.15);
      const baseX = centerX + branch.dx * setback;
      const baseZ = centerZ + branch.dz * setback;
      const rightX = -branch.dz;
      const rightZ = branch.dx;
      shoulders.push({
        leftX: baseX - rightX * effectiveHalf,
        leftZ: baseZ - rightZ * effectiveHalf,
        rightX: baseX + rightX * effectiveHalf,
        rightZ: baseZ + rightZ * effectiveHalf,
        dx: branch.dx,
        dz: branch.dz,
      });
    }

    for (let branchIndex = 0; branchIndex < branchCount; branchIndex++) {
      const current = shoulders[branchIndex];
      const next = shoulders[(branchIndex + 1) % branchCount];
      // Add current branch's left & right threshold points (note: in CCW angle order, left comes before right)
      perimeter.push({ x: current.leftX, z: current.leftZ });
      perimeter.push({ x: current.rightX, z: current.rightZ });

      // Smooth quadratic Bezier corner fillet from current.right -> next.left
      let angleDiff = sortedBranches[(branchIndex + 1) % branchCount].angle - sortedBranches[branchIndex].angle;
      while (angleDiff <= 0) angleDiff += Math.PI * 2;

      if (angleDiff > 0.42 && angleDiff < 2.88) {
        // Compute line-line intersection of the two outer curb rails for natural Bezier corner control point
        const det = current.dx * next.dz - current.dz * next.dx;
        let controlX = (current.rightX + next.leftX) * 0.5;
        let controlZ = (current.rightZ + next.leftZ) * 0.5;
        if (Math.abs(det) > 0.12) {
          const rx = next.leftX - current.rightX;
          const rz = next.leftZ - current.rightZ;
          const paramT = (rx * next.dz - rz * next.dx) / det;
          const intersectX = current.rightX + current.dx * paramT;
          const intersectZ = current.rightZ + current.dz * paramT;
          const maxControlDist = (maxHalfWidth + widthPadding) * 1.65;
          if (Math.hypot(intersectX - centerX, intersectZ - centerZ) <= maxControlDist) {
            // Pull control slightly inward toward center for a crisp rounded street-corner radius
            controlX = centerX + (intersectX - centerX) * 0.85;
            controlZ = centerZ + (intersectZ - centerZ) * 0.85;
          }
        }

        const filletSteps = 3;
        for (let step = 1; step < filletSteps; step++) {
          const t = step / filletSteps;
          const oneMinus = 1 - t;
          const fx = oneMinus * oneMinus * current.rightX + 2 * oneMinus * t * controlX + t * t * next.leftX;
          const fz = oneMinus * oneMinus * current.rightZ + 2 * oneMinus * t * controlZ + t * t * next.leftZ;
          perimeter.push({ x: fx, z: fz });
        }
      }
    }

    // Fan-triangulate the smooth junction perimeter around the center using pure-asphalt UVs (u in [0.24, 0.36])
    const uvScale = 0.04;
    for (let i = 0; i < perimeter.length; i++) {
      const p1 = perimeter[i];
      const p2 = perimeter[(i + 1) % perimeter.length];
      const u1 = Math.max(0.22, Math.min(0.38, 0.30 + (p1.x - centerX) * uvScale));
      const v1 = (p1.z - centerZ) * 0.45;
      const u2 = Math.max(0.22, Math.min(0.38, 0.30 + (p2.x - centerX) * uvScale));
      const v2 = (p2.z - centerZ) * 0.45;
      pushUpwardTriangle(targetBuilder, centerX, centerZ, 0.30, 0, p1.x, p1.z, u1, v1, p2.x, p2.z, u2, v2, padY);
    }
  };

  for (const node of nodePositions.values()) {
    if (node.edges.length < 2) continue;

    // Deduplicate near-identical outgoing angles (e.g. overlapping corridor + OSM way along same segment)
    const sorted = node.edges.slice().sort((first, second) => first.angle - second.angle);
    const mergedBranches: Array<{
      dx: number;
      dz: number;
      angle: number;
      segmentLength: number;
      halfWidth: number;
      roadIndex: number;
    }> = [];
    for (const edge of sorted) {
      const previous = mergedBranches[mergedBranches.length - 1];
      if (previous && Math.abs(edge.angle - previous.angle) < 0.12) {
        if (edge.halfWidth > previous.halfWidth) {
          previous.halfWidth = edge.halfWidth;
          previous.dx = edge.dx;
          previous.dz = edge.dz;
          previous.angle = edge.angle;
        }
        if (edge.segmentLength > previous.segmentLength) {
          previous.segmentLength = edge.segmentLength;
        }
      } else {
        mergedBranches.push({
          dx: edge.dx,
          dz: edge.dz,
          angle: edge.angle,
          segmentLength: edge.segmentLength,
          halfWidth: edge.halfWidth,
          roadIndex: edge.roadIndex,
        });
      }
    }
    if (mergedBranches.length >= 2) {
      const firstBranch = mergedBranches[0];
      const lastBranch = mergedBranches[mergedBranches.length - 1];
      if (Math.PI * 2 - (lastBranch.angle - firstBranch.angle) < 0.12) {
        if (lastBranch.halfWidth > firstBranch.halfWidth) {
          firstBranch.halfWidth = lastBranch.halfWidth;
        }
        mergedBranches.pop();
      }
    }

    // Emit smooth filleted junction pads ONLY for true >= 3-way intersections (no oversized circles on straight roads!)
    if (mergedBranches.length >= 3) {
      emitJunctionPad(junctionBuilder, node.x, node.z, mergedBranches, 0.01, JUNCTION_Y);
      emitJunctionPad(curbBuilder, node.x, node.z, mergedBranches, CURB_OVERHANG * 0.5 + 0.01, CURB_Y);
    }
  }

  return {
    curbs: finishMeshBufferBuilder(curbBuilder),
    asphalt: finishMeshBufferBuilder(asphaltBuilder),
    junctions: finishMeshBufferBuilder(junctionBuilder),
    markings: finishMeshBufferBuilder(markingBuilder),
  };
}

/**
 * Builds 3D architectural tunnel portals (concrete brow, flanking retaining wing walls, recessed dark opening)
 * at both entrances of every Saigon tunnel, plus a crisp dashed subterranean alignment trace under rivers/roads.
 */
export function buildTunnelPortalsGeometry(
  tunnels: TunnelPolylineInput[],
  baseElevationY: number,
  waterElevationY: number,
): TunnelGeometries {
  const portalPositions: number[] = [];
  const portalNormals: number[] = [];
  const portalColors: number[] = [];
  const portalIndices: number[] = [];
  const pathBuilder = createMeshBufferBuilder();

  const CONCRETE_LIGHT: RgbColor = [0.80, 0.81, 0.83];
  const CONCRETE_WALL: RgbColor = [0.68, 0.70, 0.73];
  const DARK_INTERIOR: RgbColor = [0.06, 0.07, 0.09];
  const RAMP_ASPHALT: RgbColor = [0.20, 0.21, 0.24];

  const appendOrientedBox = (
    originX: number,
    originY: number,
    originZ: number,
    dirX: number,
    dirZ: number,
    localX: number,
    localY: number,
    localZ: number,
    sizeX: number,
    sizeY: number,
    sizeZ: number,
    color: RgbColor,
  ) => {
    const rightX = -dirZ;
    const rightZ = dirX;
    const halfX = sizeX * 0.5;
    const halfY = sizeY * 0.5;
    const halfZ = sizeZ * 0.5;

    const toWorld = (lx: number, ly: number, lz: number): [number, number, number] => {
      const fx = localX + lx;
      const fz = localZ + lz;
      return [
        originX + dirX * fx + rightX * fz,
        originY + localY + ly,
        originZ + dirZ * fx + rightZ * fz,
      ];
    };

    const corners: Array<[number, number, number]> = [
      toWorld(-halfX, -halfY, -halfZ),
      toWorld(halfX, -halfY, -halfZ),
      toWorld(halfX, halfY, -halfZ),
      toWorld(-halfX, halfY, -halfZ),
      toWorld(-halfX, -halfY, halfZ),
      toWorld(halfX, -halfY, halfZ),
      toWorld(halfX, halfY, halfZ),
      toWorld(-halfX, halfY, halfZ),
    ];

    const faces: Array<[number, number, number, number, [number, number, number]]> = [
      [3, 2, 6, 7, [0, 1, 0]],
      [0, 1, 2, 3, [-rightX, 0, -rightZ]],
      [5, 4, 7, 6, [rightX, 0, rightZ]],
      [1, 5, 6, 2, [dirX, 0, dirZ]],
      [4, 0, 3, 7, [-dirX, 0, -dirZ]],
    ];

    for (const [i0, i1, i2, i3, normal] of faces) {
      const base = portalPositions.length / 3;
      for (const vertexIndex of [i0, i1, i2, i3]) {
        const pt = corners[vertexIndex];
        portalPositions.push(pt[0], pt[1], pt[2]);
        portalNormals.push(normal[0], normal[1], normal[2]);
        portalColors.push(color[0], color[1], color[2]);
      }
      portalIndices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  };

  const emitPortalAt = (portalX: number, portalZ: number, inwardDirX: number, inwardDirZ: number, width: number) => {
    const portalWidth = Math.max(1.2, width + 0.34);
    const halfSpan = portalWidth * 0.5;
    const archHeight = Math.min(0.68, Math.max(0.42, width * 0.34));
    const baseY = baseElevationY;

    // Dark recessed tunnel mouth tucked behind the portal brow
    appendOrientedBox(
      portalX, baseY, portalZ, inwardDirX, inwardDirZ,
      0.55, archHeight * 0.45, 0,
      0.95, archHeight * 0.85, portalWidth - 0.24,
      DARK_INTERIOR,
    );
    // Overhead concrete portal brow / canopy
    appendOrientedBox(
      portalX, baseY, portalZ, inwardDirX, inwardDirZ,
      0.70, archHeight + 0.08, 0,
      1.35, 0.18, portalWidth + 0.22,
      CONCRETE_LIGHT,
    );
    // Left & right retaining wing walls descending smoothly along approach ramp
    for (const side of [-1, 1]) {
      const sideOffset = side * (halfSpan + 0.04);
      appendOrientedBox(
        portalX, baseY, portalZ, inwardDirX, inwardDirZ,
        0.55, archHeight * 0.52, sideOffset,
        1.55, archHeight * 1.04, 0.18,
        CONCRETE_WALL,
      );
      appendOrientedBox(
        portalX, baseY, portalZ, inwardDirX, inwardDirZ,
        -0.75, archHeight * 0.26, sideOffset,
        1.25, archHeight * 0.52, 0.16,
        CONCRETE_WALL,
      );
    }
    // Smooth dark approach ramp threshold connecting surface street to tunnel entrance
    appendOrientedBox(
      portalX, baseY, portalZ, inwardDirX, inwardDirZ,
      -0.35, 0.015, 0,
      1.55, 0.03, Math.max(0.9, width),
      RAMP_ASPHALT,
    );
  };

  const traceY = Math.max(baseElevationY + 0.008, waterElevationY + 0.022);
  const placedPortals: Array<{ x: number; z: number }> = [];

  for (const tunnel of tunnels) {
    const xz = tunnel.xz;
    if (xz.length < 4) continue;

    // Emit subtle dashed subterranean path markers along the tunnel course
    const halfTraceWidth = Math.min(0.45, Math.max(0.18, tunnel.width * 0.24));
    for (let i = 0; i + 3 < xz.length; i += 2) {
      const ax = xz[i];
      const az = xz[i + 1];
      const bx = xz[i + 2];
      const bz = xz[i + 3];
      const deltaX = bx - ax;
      const deltaZ = bz - az;
      const segmentLength = Math.hypot(deltaX, deltaZ);
      if (segmentLength < 0.2) continue;
      const unitX = deltaX / segmentLength;
      const unitZ = deltaZ / segmentLength;
      const rightX = -unitZ * halfTraceWidth;
      const rightZ = unitX * halfTraceWidth;

      let cursor = 0.6;
      const dashLength = 1.6;
      const stride = 3.2;
      while (cursor < segmentLength - 0.4) {
        const dashEnd = Math.min(cursor + dashLength, segmentLength - 0.2);
        if (dashEnd - cursor >= 0.45) {
          const sx = ax + unitX * cursor;
          const sz = az + unitZ * cursor;
          const ex = ax + unitX * dashEnd;
          const ez = az + unitZ * dashEnd;
          pushUpwardQuad(
            pathBuilder,
            sx - rightX, sz - rightZ, 0, 0,
            sx + rightX, sz + rightZ, 1, 0,
            ex + rightX, ez + rightZ, 1, 1,
            ex - rightX, ez - rightZ, 0, 1,
            traceY,
          );
        }
        cursor += stride;
      }
    }

    // Place 3D portals at both tunnel endpoints (deduplicated within 2.4 world units for twin-bore tunnels)
    const startX = xz[0];
    const startZ = xz[1];
    const nextX = xz[2];
    const nextZ = xz[3];
    const startLen = Math.hypot(nextX - startX, nextZ - startZ);
    if (startLen > 0.1 && !placedPortals.some(existing => Math.hypot(existing.x - startX, existing.z - startZ) < 2.2)) {
      placedPortals.push({ x: startX, z: startZ });
      emitPortalAt(startX, startZ, (nextX - startX) / startLen, (nextZ - startZ) / startLen, tunnel.width);
    }

    const endX = xz[xz.length - 2];
    const endZ = xz[xz.length - 1];
    const prevX = xz[xz.length - 4];
    const prevZ = xz[xz.length - 3];
    const endLen = Math.hypot(prevX - endX, prevZ - endZ);
    if (endLen > 0.1 && !placedPortals.some(existing => Math.hypot(existing.x - endX, existing.z - endZ) < 2.2)) {
      placedPortals.push({ x: endX, z: endZ });
      emitPortalAt(endX, endZ, (prevX - endX) / endLen, (prevZ - endZ) / endLen, tunnel.width);
    }
  }

  return {
    portals: {
      positions: new Float32Array(portalPositions),
      normals: new Float32Array(portalNormals),
      colors: new Float32Array(portalColors),
      indices: new Uint32Array(portalIndices),
    },
    paths: finishMeshBufferBuilder(pathBuilder),
  };
}

/**
 * Stylized low-poly tropical street/park tree (trunk + 2-tier emerald canopy) resting on y = 0.
 */
function appendTriangleWithNormal(
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[],
  vertexA: readonly [number, number, number],
  vertexB: readonly [number, number, number],
  vertexC: readonly [number, number, number],
  rgb: RgbColor,
): void {
  const abX = vertexB[0] - vertexA[0];
  const abY = vertexB[1] - vertexA[1];
  const abZ = vertexB[2] - vertexA[2];
  const acX = vertexC[0] - vertexA[0];
  const acY = vertexC[1] - vertexA[1];
  const acZ = vertexC[2] - vertexA[2];
  const rawNx = abY * acZ - abZ * acY;
  const rawNy = abZ * acX - abX * acZ;
  const rawNz = abX * acY - abY * acX;
  const normalMagnitude = Math.max(1e-6, Math.hypot(rawNx, rawNy, rawNz));
  const unitNx = rawNx / normalMagnitude;
  const unitNy = rawNy / normalMagnitude;
  const unitNz = rawNz / normalMagnitude;

  const baseIndex = positions.length / 3;
  positions.push(
    vertexA[0], vertexA[1], vertexA[2],
    vertexB[0], vertexB[1], vertexB[2],
    vertexC[0], vertexC[1], vertexC[2],
  );
  normals.push(unitNx, unitNy, unitNz, unitNx, unitNy, unitNz, unitNx, unitNy, unitNz);
  colors.push(rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2]);
  indices.push(baseIndex, baseIndex + 1, baseIndex + 2);
}

function appendTaperedTrunk(
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[],
  baseY: number,
  topY: number,
  bottomRadius: number,
  topRadius: number,
  sides: number,
  barkRgb: RgbColor,
): void {
  for (let sideIndex = 0; sideIndex < sides; sideIndex++) {
    const angle0 = (sideIndex / sides) * Math.PI * 2;
    const angle1 = ((sideIndex + 1) / sides) * Math.PI * 2;
    const cos0 = Math.cos(angle0);
    const sin0 = -Math.sin(angle0);
    const cos1 = Math.cos(angle1);
    const sin1 = -Math.sin(angle1);

    const b0: [number, number, number] = [cos0 * bottomRadius, baseY, sin0 * bottomRadius];
    const b1: [number, number, number] = [cos1 * bottomRadius, baseY, sin1 * bottomRadius];
    const t0: [number, number, number] = [cos0 * topRadius, topY, sin0 * topRadius];
    const t1: [number, number, number] = [cos1 * topRadius, topY, sin1 * topRadius];

    appendTriangleWithNormal(positions, normals, colors, indices, b0, b1, t1, barkRgb);
    appendTriangleWithNormal(positions, normals, colors, indices, b0, t1, t0, barkRgb);
  }
}

function appendFoliageCrown(
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[],
  centerX: number,
  centerY: number,
  centerZ: number,
  radiusXZ: number,
  radiusY: number,
  topRgb: RgbColor,
  bottomRgb: RgbColor,
): void {
  const sides = 6;
  const topVertex: [number, number, number] = [centerX, centerY + radiusY, centerZ];
  const bottomVertex: [number, number, number] = [centerX, centerY - radiusY * 0.72, centerZ];
  const ringVertices: Array<[number, number, number]> = [];
  for (let sideIndex = 0; sideIndex < sides; sideIndex++) {
    const angle = (sideIndex / sides) * Math.PI * 2;
    ringVertices.push([
      centerX + Math.cos(angle) * radiusXZ,
      centerY,
      centerZ - Math.sin(angle) * radiusXZ,
    ]);
  }
  for (let sideIndex = 0; sideIndex < sides; sideIndex++) {
    const currentVertex = ringVertices[sideIndex];
    const nextVertex = ringVertices[(sideIndex + 1) % sides];
    appendTriangleWithNormal(positions, normals, colors, indices, currentVertex, nextVertex, topVertex, topRgb);
    appendTriangleWithNormal(positions, normals, colors, indices, nextVertex, currentVertex, bottomVertex, bottomRgb);
  }
}

export function createTreeGeometry(): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  const barkColor: RgbColor = [0.36, 0.25, 0.17];
  const canopySunlit: RgbColor = [0.34, 0.60, 0.30];
  const canopyShadow: RgbColor = [0.18, 0.39, 0.22];

  appendTaperedTrunk(positions, normals, colors, indices, 0.0, 0.46, 0.075, 0.048, 6, barkColor);
  appendFoliageCrown(positions, normals, colors, indices, 0.0, 0.68, 0.0, 0.46, 0.36, canopySunlit, canopyShadow);
  appendFoliageCrown(positions, normals, colors, indices, 0.12, 0.90, -0.08, 0.32, 0.28, canopySunlit, canopyShadow);
  appendFoliageCrown(positions, normals, colors, indices, -0.14, 0.62, 0.12, 0.30, 0.25, canopySunlit, canopyShadow);

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    indices: new Uint32Array(indices),
  };
}

function appendColoredBox(
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[],
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  rgb: RgbColor,
): void {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const faces: Array<{ verts: number[][]; normal: RgbColor }> = [
    { normal: [0, 1, 0], verts: [[cx - hx, cy + hy, cz - hz], [cx - hx, cy + hy, cz + hz], [cx + hx, cy + hy, cz + hz], [cx + hx, cy + hy, cz - hz]] },
    { normal: [0, -1, 0], verts: [[cx - hx, cy - hy, cz + hz], [cx - hx, cy - hy, cz - hz], [cx + hx, cy - hy, cz - hz], [cx + hx, cy - hy, cz + hz]] },
    { normal: [1, 0, 0], verts: [[cx + hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz - hz], [cx + hx, cy + hy, cz - hz], [cx + hx, cy + hy, cz + hz]] },
    { normal: [-1, 0, 0], verts: [[cx - hx, cy - hy, cz - hz], [cx - hx, cy - hy, cz + hz], [cx - hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz - hz]] },
    { normal: [0, 0, 1], verts: [[cx - hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz + hz], [cx + hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz + hz]] },
    { normal: [0, 0, -1], verts: [[cx + hx, cy - hy, cz - hz], [cx - hx, cy - hy, cz - hz], [cx - hx, cy + hy, cz - hz], [cx + hx, cy + hy, cz - hz]] },
  ];

  for (const face of faces) {
    const base = positions.length / 3;
    for (const vertex of face.verts) {
      positions.push(vertex[0], vertex[1], vertex[2]);
      normals.push(face.normal[0], face.normal[1], face.normal[2]);
      colors.push(rgb[0], rgb[1], rgb[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

/**
 * Appends a tapered / sloped-front box along +X (useful for aerodynamic bus & Metro noses).
 */
function appendSlopedCabBox(
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[],
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  topBackOffset: number,
  rgb: RgbColor,
): void {
  const xMin = cx - sx * 0.5;
  const xMaxBot = cx + sx * 0.5;
  const xMaxTop = xMaxBot - topBackOffset;
  const yMin = cy - sy * 0.5;
  const yMax = cy + sy * 0.5;
  const zMin = cz - sz * 0.5;
  const zMax = cz + sz * 0.5;

  const slopeDx = xMaxTop - xMaxBot;
  const slopeDy = yMax - yMin;
  const slopeLen = Math.hypot(slopeDx, slopeDy) || 1;
  const frontNx = slopeDy / slopeLen;
  const frontNy = -slopeDx / slopeLen;

  const faces: Array<{ verts: number[][]; normal: RgbColor }> = [
    { normal: [0, 1, 0], verts: [[xMin, yMax, zMin], [xMin, yMax, zMax], [xMaxTop, yMax, zMax], [xMaxTop, yMax, zMin]] },
    { normal: [0, -1, 0], verts: [[xMin, yMin, zMax], [xMin, yMin, zMin], [xMaxBot, yMin, zMin], [xMaxBot, yMin, zMax]] },
    { normal: [frontNx, frontNy, 0], verts: [[xMaxBot, yMin, zMax], [xMaxBot, yMin, zMin], [xMaxTop, yMax, zMin], [xMaxTop, yMax, zMax]] },
    { normal: [-1, 0, 0], verts: [[xMin, yMin, zMin], [xMin, yMin, zMax], [xMin, yMax, zMax], [xMin, yMax, zMin]] },
    { normal: [0, 0, 1], verts: [[xMin, yMin, zMax], [xMaxBot, yMin, zMax], [xMaxTop, yMax, zMax], [xMin, yMax, zMax]] },
    { normal: [0, 0, -1], verts: [[xMaxBot, yMin, zMin], [xMin, yMin, zMin], [xMin, yMax, zMin], [xMaxTop, yMax, zMin]] },
  ];

  for (const face of faces) {
    const base = positions.length / 3;
    for (const vertex of face.verts) {
      positions.push(vertex[0], vertex[1], vertex[2]);
      normals.push(face.normal[0], face.normal[1], face.normal[2]);
      colors.push(rgb[0], rgb[1], rgb[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

/**
 * Appends a 3D wheel cylinder oriented along the Z axle, with rubber tread and metallic rim caps.
 */
function appendWheelCylinder(
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[],
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  width: number,
  segments: number,
  tireRgb: RgbColor,
  rimRgb: RgbColor,
): void {
  const zBack = cz - width * 0.5;
  const zFront = cz + width * 0.5;
  const rimRadius = radius * 0.58;

  for (let i = 0; i < segments; i++) {
    const angle0 = (i / segments) * Math.PI * 2;
    const angle1 = ((i + 1) / segments) * Math.PI * 2;
    const cos0 = Math.cos(angle0);
    const sin0 = Math.sin(angle0);
    const cos1 = Math.cos(angle1);
    const sin1 = Math.sin(angle1);

    const x0 = cx + cos0 * radius;
    const y0 = cy + sin0 * radius;
    const x1 = cx + cos1 * radius;
    const y1 = cy + sin1 * radius;

    // Tread quad
    const treadBase = positions.length / 3;
    positions.push(x0, y0, zBack, x1, y1, zBack, x1, y1, zFront, x0, y0, zFront);
    normals.push(cos0, sin0, 0, cos1, sin1, 0, cos1, sin1, 0, cos0, sin0, 0);
    for (let k = 0; k < 4; k++) colors.push(tireRgb[0], tireRgb[1], tireRgb[2]);
    indices.push(treadBase, treadBase + 2, treadBase + 1, treadBase, treadBase + 3, treadBase + 2);

    // Outer tire + alloy rim cap (+Z and -Z)
    for (const side of [1, -1]) {
      const zFace = side > 0 ? zFront : zBack;
      const centerBase = positions.length / 3;
      const rx0 = cx + cos0 * rimRadius;
      const ry0 = cy + sin0 * rimRadius;
      const rx1 = cx + cos1 * rimRadius;
      const ry1 = cy + sin1 * rimRadius;

      positions.push(cx, cy, zFace, rx0, ry0, zFace, rx1, ry1, zFace);
      normals.push(0, 0, side, 0, 0, side, 0, 0, side);
      for (let k = 0; k < 3; k++) colors.push(rimRgb[0], rimRgb[1], rimRgb[2]);
      if (side > 0) indices.push(centerBase, centerBase + 1, centerBase + 2);
      else indices.push(centerBase, centerBase + 2, centerBase + 1);

      const wallBase = positions.length / 3;
      positions.push(rx0, ry0, zFace, x0, y0, zFace, x1, y1, zFace, rx1, ry1, zFace);
      normals.push(0, 0, side, 0, 0, side, 0, 0, side, 0, 0, side);
      for (let k = 0; k < 4; k++) colors.push(tireRgb[0], tireRgb[1], tireRgb[2]);
      if (side > 0) indices.push(wallBase, wallBase + 1, wallBase + 2, wallBase, wallBase + 2, wallBase + 3);
      else indices.push(wallBase, wallBase + 2, wallBase + 1, wallBase, wallBase + 3, wallBase + 2);
    }
  }
}

export interface VehicleMeshSet {
  body: CrucibleGeometry;
  trim: CrucibleGeometry;
  headlights: CrucibleGeometry;
  taillights: CrucibleGeometry;
}

/**
 * Uniformly scales all vertex positions in a Crucible geometry while keeping y = 0 ground contact intact.
 */
function scaleGeometryUniform(geometry: CrucibleGeometry, factor: number): CrucibleGeometry {
  const scaledPositions = new Float32Array(geometry.positions.length);
  for (let i = 0; i < geometry.positions.length; i++) {
    scaledPositions[i] = geometry.positions[i] * factor;
  }
  return {
    ...geometry,
    positions: scaledPositions,
  };
}

/**
 * Builds a detailed multi-part 3D city bus oriented along +X with wheels resting on y = 0.
 * Scaled dimensions: ~1.14 long x 0.41 wide x 0.43 tall (world units, proportional inside road lanes).
 */
export function createDetailedBusMeshes(): VehicleMeshSet {
  const bodyPos: number[] = [];
  const bodyNorm: number[] = [];
  const bodyCol: number[] = [];
  const bodyIdx: number[] = [];

  const WHITE_ROOF: RgbColor = [0.97, 0.98, 0.99];
  const LIVERY: RgbColor = [1.0, 1.0, 1.0];
  const SKIRT: RgbColor = [0.76, 0.78, 0.82];
  const AC_WHITE: RgbColor = [0.92, 0.93, 0.95];

  // Lower skirt & bumpers
  appendColoredBox(bodyPos, bodyNorm, bodyCol, bodyIdx, 0.0, 0.24, 0, 2.58, 0.16, 0.94, SKIRT);
  // Main painted livery hull (sloped front nose)
  appendSlopedCabBox(bodyPos, bodyNorm, bodyCol, bodyIdx, 0.02, 0.48, 0, 2.56, 0.34, 0.92, 0.10, LIVERY);
  // Upper window pillars & roofline frame
  appendSlopedCabBox(bodyPos, bodyNorm, bodyCol, bodyIdx, -0.04, 0.77, 0, 2.40, 0.24, 0.88, 0.14, LIVERY);
  // Wing mirrors
  appendColoredBox(bodyPos, bodyNorm, bodyCol, bodyIdx, 1.15, 0.68, 0.50, 0.09, 0.14, 0.06, SKIRT);
  appendColoredBox(bodyPos, bodyNorm, bodyCol, bodyIdx, 1.15, 0.68, -0.50, 0.09, 0.14, 0.06, SKIRT);

  // Trim: white roof crown, HVAC pod, dark glossy panoramic windows, front grille, undercarriage, and 4 cylindrical 3D wheels
  const trimPos: number[] = [];
  const trimNorm: number[] = [];
  const trimCol: number[] = [];
  const trimIdx: number[] = [];

  // Crisp white roof crown + HVAC pod (placed on trim so route livery color never tints the roof)
  appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, -0.10, 0.90, 0, 2.24, 0.06, 0.84, WHITE_ROOF);
  appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, -0.18, 0.96, 0, 1.05, 0.09, 0.56, AC_WHITE);

  const GLASS: RgbColor = [0.08, 0.11, 0.15];
  const TIRE: RgbColor = [0.11, 0.12, 0.14];
  const RIM: RgbColor = [0.76, 0.79, 0.84];
  const CHASSIS: RgbColor = [0.16, 0.17, 0.20];

  // Undercarriage shadow chassis plate
  appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, 0, 0.14, 0, 2.28, 0.08, 0.74, CHASSIS);
  // Panoramic front windshield (slightly proud of sloped cab)
  appendSlopedCabBox(trimPos, trimNorm, trimCol, trimIdx, 1.16, 0.72, 0, 0.14, 0.24, 0.82, 0.12, GLASS);
  // Front radiator grille
  appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, 1.29, 0.28, 0, 0.04, 0.12, 0.56, CHASSIS);
  // Rear window
  appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, -1.25, 0.76, 0, 0.04, 0.20, 0.74, GLASS);
  // 4 side passenger window bays along both +Z and -Z flanks
  for (const xPos of [-0.88, -0.32, 0.24, 0.78]) {
    appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, xPos, 0.75, 0.445, 0.48, 0.21, 0.03, GLASS);
    appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, xPos, 0.75, -0.445, 0.48, 0.21, 0.03, GLASS);
  }
  // 4 cylindrical 3D wheels touching y = 0
  for (const xAxle of [-0.76, 0.76]) {
    for (const zSide of [-0.42, 0.42]) {
      appendWheelCylinder(trimPos, trimNorm, trimCol, trimIdx, xAxle, 0.19, zSide, 0.19, 0.13, 12, TIRE, RIM);
    }
  }

  // Headlights + LED destination board
  const headPos: number[] = [];
  const headNorm: number[] = [];
  const headCol: number[] = [];
  const headIdx: number[] = [];
  const HEAD_WHITE: RgbColor = [1.0, 0.96, 0.85];
  const LED_AMBER: RgbColor = [1.0, 0.80, 0.30];

  appendColoredBox(headPos, headNorm, headCol, headIdx, 1.29, 0.31, 0.33, 0.04, 0.07, 0.13, HEAD_WHITE);
  appendColoredBox(headPos, headNorm, headCol, headIdx, 1.29, 0.31, -0.33, 0.04, 0.07, 0.13, HEAD_WHITE);
  appendColoredBox(headPos, headNorm, headCol, headIdx, 1.07, 0.86, 0.0, 0.05, 0.06, 0.48, LED_AMBER);

  // Taillights (red)
  const tailPos: number[] = [];
  const tailNorm: number[] = [];
  const tailCol: number[] = [];
  const tailIdx: number[] = [];
  const TAIL_RED: RgbColor = [1.0, 0.18, 0.14];

  appendColoredBox(tailPos, tailNorm, tailCol, tailIdx, -1.29, 0.34, 0.34, 0.04, 0.08, 0.12, TAIL_RED);
  appendColoredBox(tailPos, tailNorm, tailCol, tailIdx, -1.29, 0.34, -0.34, 0.04, 0.08, 0.12, TAIL_RED);

  const BUS_GEOMETRY_SCALE = 0.44;
  return {
    body: scaleGeometryUniform({
      positions: new Float32Array(bodyPos),
      normals: new Float32Array(bodyNorm),
      colors: new Float32Array(bodyCol),
      indices: new Uint32Array(bodyIdx),
    }, BUS_GEOMETRY_SCALE),
    trim: scaleGeometryUniform({
      positions: new Float32Array(trimPos),
      normals: new Float32Array(trimNorm),
      colors: new Float32Array(trimCol),
      indices: new Uint32Array(trimIdx),
    }, BUS_GEOMETRY_SCALE),
    headlights: scaleGeometryUniform({
      positions: new Float32Array(headPos),
      normals: new Float32Array(headNorm),
      colors: new Float32Array(headCol),
      indices: new Uint32Array(headIdx),
    }, BUS_GEOMETRY_SCALE),
    taillights: scaleGeometryUniform({
      positions: new Float32Array(tailPos),
      normals: new Float32Array(tailNorm),
      colors: new Float32Array(tailCol),
      indices: new Uint32Array(tailIdx),
    }, BUS_GEOMETRY_SCALE),
  };
}

/**
 * Builds a 3-car articulated Hitachi HCMC Metro Line 1 train oriented along +X.
 */
export function createDetailedMetroMeshes(): VehicleMeshSet {
  const bodyPos: number[] = [];
  const bodyNorm: number[] = [];
  const bodyCol: number[] = [];
  const bodyIdx: number[] = [];

  const trimPos: number[] = [];
  const trimNorm: number[] = [];
  const trimCol: number[] = [];
  const trimIdx: number[] = [];

  const headPos: number[] = [];
  const headNorm: number[] = [];
  const headCol: number[] = [];
  const headIdx: number[] = [];

  const tailPos: number[] = [];
  const tailNorm: number[] = [];
  const tailCol: number[] = [];
  const tailIdx: number[] = [];

  const HULL_SILVER: RgbColor = [0.91, 0.93, 0.96];
  const METRO_BLUE: RgbColor = [0.10, 0.56, 0.92];
  const GLASS: RgbColor = [0.07, 0.10, 0.14];
  const TIRE: RgbColor = [0.18, 0.20, 0.24];
  const RIM: RgbColor = [0.68, 0.72, 0.78];

  for (const carX of [-2.6, 0, 2.6]) {
    if (carX === 2.6) {
      appendSlopedCabBox(bodyPos, bodyNorm, bodyCol, bodyIdx, carX, 0.50, 0, 2.35, 0.70, 0.96, 0.28, HULL_SILVER);
      appendSlopedCabBox(trimPos, trimNorm, trimCol, trimIdx, carX + 0.96, 0.64, 0, 0.18, 0.34, 0.84, 0.16, GLASS);
    } else if (carX === -2.6) {
      appendColoredBox(bodyPos, bodyNorm, bodyCol, bodyIdx, carX, 0.50, 0, 2.35, 0.70, 0.96, HULL_SILVER);
      appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, carX - 1.18, 0.64, 0, 0.04, 0.32, 0.82, GLASS);
    } else {
      appendColoredBox(bodyPos, bodyNorm, bodyCol, bodyIdx, carX, 0.50, 0, 2.35, 0.70, 0.96, HULL_SILVER);
    }
    // Signature Saigon Metro sky-blue waist band
    appendColoredBox(bodyPos, bodyNorm, bodyCol, bodyIdx, carX, 0.32, 0, 2.24, 0.11, 0.98, METRO_BLUE);
    // Roof HVAC unit
    appendColoredBox(bodyPos, bodyNorm, bodyCol, bodyIdx, carX, 0.89, 0, 1.35, 0.09, 0.58, [0.80, 0.83, 0.87]);
    // Side window ribbon
    appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, carX, 0.63, 0.485, 2.05, 0.24, 0.03, GLASS);
    appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, carX, 0.63, -0.485, 2.05, 0.24, 0.03, GLASS);
    // Bogie wheels
    for (const axleOffset of [-0.72, 0.72]) {
      for (const zSide of [-0.36, 0.36]) {
        appendWheelCylinder(trimPos, trimNorm, trimCol, trimIdx, carX + axleOffset, 0.14, zSide, 0.14, 0.10, 10, TIRE, RIM);
      }
    }
  }

  // Accordion gangway bellows between cars
  appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, -1.3, 0.48, 0, 0.34, 0.60, 0.76, [0.16, 0.18, 0.22]);
  appendColoredBox(trimPos, trimNorm, trimCol, trimIdx, 1.3, 0.48, 0, 0.34, 0.60, 0.76, [0.16, 0.18, 0.22]);

  // Headlights & taillights
  appendColoredBox(headPos, headNorm, headCol, headIdx, 3.79, 0.28, 0.30, 0.05, 0.08, 0.14, [1.0, 0.96, 0.86]);
  appendColoredBox(headPos, headNorm, headCol, headIdx, 3.79, 0.28, -0.30, 0.05, 0.08, 0.14, [1.0, 0.96, 0.86]);
  appendColoredBox(tailPos, tailNorm, tailCol, tailIdx, -3.79, 0.28, 0.30, 0.05, 0.08, 0.14, [1.0, 0.18, 0.14]);
  appendColoredBox(tailPos, tailNorm, tailCol, tailIdx, -3.79, 0.28, -0.30, 0.05, 0.08, 0.14, [1.0, 0.18, 0.14]);

  const METRO_GEOMETRY_SCALE = 0.68;
  return {
    body: scaleGeometryUniform({
      positions: new Float32Array(bodyPos),
      normals: new Float32Array(bodyNorm),
      colors: new Float32Array(bodyCol),
      indices: new Uint32Array(bodyIdx),
    }, METRO_GEOMETRY_SCALE),
    trim: scaleGeometryUniform({
      positions: new Float32Array(trimPos),
      normals: new Float32Array(trimNorm),
      colors: new Float32Array(trimCol),
      indices: new Uint32Array(trimIdx),
    }, METRO_GEOMETRY_SCALE),
    headlights: scaleGeometryUniform({
      positions: new Float32Array(headPos),
      normals: new Float32Array(headNorm),
      colors: new Float32Array(headCol),
      indices: new Uint32Array(headIdx),
    }, METRO_GEOMETRY_SCALE),
    taillights: scaleGeometryUniform({
      positions: new Float32Array(tailPos),
      normals: new Float32Array(tailNorm),
      colors: new Float32Array(tailCol),
      indices: new Uint32Array(tailIdx),
    }, METRO_GEOMETRY_SCALE),
  };
}

/** @deprecated Use createDetailedBusMeshes() */
export function createBusGeometry(): CrucibleGeometry {
  return createDetailedBusMeshes().body;
}

/** @deprecated Use createDetailedMetroMeshes() */
export function createMetroTrainGeometry(): CrucibleGeometry {
  return createDetailedMetroMeshes().body;
}

/**
 * Builds a flat upward-facing luminous radar halo ring centered at (0, 0, 0) in XZ.
 */
export function createRadarRingGeometry(
  innerRadius = 0.72,
  outerRadius = 1.0,
  segments = 32,
): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let index = 0; index <= segments; index++) {
    const angle = (index / segments) * Math.PI * 2;
    const cosAngle = Math.cos(angle);
    const sinAngle = Math.sin(angle);
    positions.push(
      cosAngle * innerRadius, 0, sinAngle * innerRadius,
      cosAngle * outerRadius, 0, sinAngle * outerRadius,
    );
    normals.push(0, 1, 0, 0, 1, 0);
  }

  for (let index = 0; index < segments; index++) {
    const base = index * 2;
    indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}

export interface CanalRibbonInput {
  xz: readonly number[];
  width: number;
}

function pointInPolygonXZ(pointX: number, pointZ: number, polygonXZ: readonly number[]): boolean {
  const vertexCount = Math.floor(polygonXZ.length / 2);
  let inside = false;
  for (let currentIndex = 0, previousIndex = vertexCount - 1; currentIndex < vertexCount; previousIndex = currentIndex++) {
    const currentX = polygonXZ[currentIndex * 2];
    const currentZ = polygonXZ[currentIndex * 2 + 1];
    const previousX = polygonXZ[previousIndex * 2];
    const previousZ = polygonXZ[previousIndex * 2 + 1];
    const crossesRay =
      currentZ > pointZ !== previousZ > pointZ &&
      pointX < ((previousX - currentX) * (pointZ - currentZ)) / (previousZ - currentZ + 1e-9) + currentX;
    if (crossesRay) {
      inside = !inside;
    }
  }
  return inside;
}

function pointToSegmentDistanceSquared(
  pointX: number,
  pointZ: number,
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
): number {
  const deltaX = endX - startX;
  const deltaZ = endZ - startZ;
  const lengthSquared = deltaX * deltaX + deltaZ * deltaZ;
  const projection =
    lengthSquared > 1e-9
      ? Math.max(0, Math.min(1, ((pointX - startX) * deltaX + (pointZ - startZ) * deltaZ) / lengthSquared))
      : 0;
  const closestX = startX + projection * deltaX;
  const closestZ = startZ + projection * deltaZ;
  const offsetX = pointX - closestX;
  const offsetZ = pointZ - closestZ;
  return offsetX * offsetX + offsetZ * offsetZ;
}

function isPointTooCloseToWater(
  pointX: number,
  pointZ: number,
  waterBoxes: ReadonlyArray<{
    xz: readonly number[];
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  }>,
  canalRibbons: readonly CanalRibbonInput[],
  minimumClearance: number,
  clearanceSquared: number,
): boolean {
  for (const box of waterBoxes) {
    if (
      pointX < box.minX - minimumClearance ||
      pointX > box.maxX + minimumClearance ||
      pointZ < box.minZ - minimumClearance ||
      pointZ > box.maxZ + minimumClearance
    ) {
      continue;
    }
    if (pointInPolygonXZ(pointX, pointZ, box.xz)) {
      return true;
    }
    const vertexCount = Math.floor(box.xz.length / 2);
    for (let currentIndex = 0, previousIndex = vertexCount - 1; currentIndex < vertexCount; previousIndex = currentIndex++) {
      const edgeStartX = box.xz[previousIndex * 2];
      const edgeStartZ = box.xz[previousIndex * 2 + 1];
      const edgeEndX = box.xz[currentIndex * 2];
      const edgeEndZ = box.xz[currentIndex * 2 + 1];
      if (pointToSegmentDistanceSquared(pointX, pointZ, edgeStartX, edgeStartZ, edgeEndX, edgeEndZ) < clearanceSquared) {
        return true;
      }
    }
  }

  for (const ribbon of canalRibbons) {
    const canalClearance = minimumClearance + ribbon.width * 0.5;
    const canalClearanceSquared = canalClearance * canalClearance;
    for (let offset = 0; offset + 3 < ribbon.xz.length; offset += 2) {
      const startX = ribbon.xz[offset];
      const startZ = ribbon.xz[offset + 1];
      const endX = ribbon.xz[offset + 2];
      const endZ = ribbon.xz[offset + 3];
      if (pointToSegmentDistanceSquared(pointX, pointZ, startX, startZ, endX, endZ) < canalClearanceSquared) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Filters packed `[x, z, scale, ...]` tree triplets so none sit inside or within `minimumClearance` of water polygons or canals.
 */
export function filterTreePointsAwayFromWater(
  treePoints: readonly number[],
  waterPolygons: readonly (readonly number[])[],
  canalRibbons: readonly CanalRibbonInput[] = [],
  minimumClearance = 1.5,
): number[] {
  const waterBoxes: Array<{
    xz: readonly number[];
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  }> = [];

  for (const polygonXZ of waterPolygons) {
    if (polygonXZ.length < 6) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let offset = 0; offset + 1 < polygonXZ.length; offset += 2) {
      const coordX = polygonXZ[offset];
      const coordZ = polygonXZ[offset + 1];
      if (coordX < minX) minX = coordX;
      if (coordX > maxX) maxX = coordX;
      if (coordZ < minZ) minZ = coordZ;
      if (coordZ > maxZ) maxZ = coordZ;
    }
    waterBoxes.push({ xz: polygonXZ, minX, maxX, minZ, maxZ });
  }

  const clearanceSquared = minimumClearance * minimumClearance;
  const filteredPoints: number[] = [];

  for (let offset = 0; offset + 2 < treePoints.length; offset += 3) {
    const treeX = treePoints[offset];
    const treeZ = treePoints[offset + 1];
    const treeScale = treePoints[offset + 2];
    if (
      isPointTooCloseToWater(
        treeX,
        treeZ,
        waterBoxes,
        canalRibbons,
        minimumClearance,
        clearanceSquared,
      )
    ) {
      continue;
    }
    filteredPoints.push(treeX, treeZ, treeScale);
  }

  return filteredPoints;
}

export interface HeroBridgeDeckBounds {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  halfWidth: number;
}

/**
 * Returns true only when a road/bridge segment lies inside a hero bridge corridor and aligns with its span axis,
 * preventing perpendicular Q1 approach viaduct ramps from being culled.
 */
export function isSegmentOnHeroBridge(
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
  bridgeDeck: HeroBridgeDeckBounds,
): boolean {
  const deckDeltaX = bridgeDeck.bx - bridgeDeck.ax;
  const deckDeltaZ = bridgeDeck.bz - bridgeDeck.az;
  const deckLength = Math.hypot(deckDeltaX, deckDeltaZ);
  if (deckLength < 1e-4) return false;

  const midpointX = (startX + endX) * 0.5;
  const midpointZ = (startZ + endZ) * 0.5;
  const fractionT =
    ((midpointX - bridgeDeck.ax) * deckDeltaX + (midpointZ - bridgeDeck.az) * deckDeltaZ) /
    (deckLength * deckLength);
  if (fractionT < 0.02 || fractionT > 0.98) {
    return false;
  }

  const distanceSquared = pointToSegmentDistanceSquared(
    midpointX,
    midpointZ,
    bridgeDeck.ax,
    bridgeDeck.az,
    bridgeDeck.bx,
    bridgeDeck.bz,
  );
  const lateralLimit = bridgeDeck.halfWidth + 1.15;
  if (distanceSquared > lateralLimit * lateralLimit) {
    return false;
  }

  const segmentDeltaX = endX - startX;
  const segmentDeltaZ = endZ - startZ;
  const segmentLength = Math.hypot(segmentDeltaX, segmentDeltaZ);
  if (segmentLength < 1e-4) return false;

  const cosAlignment = Math.abs(
    (segmentDeltaX * deckDeltaX + segmentDeltaZ * deckDeltaZ) / (segmentLength * deckLength),
  );
  return cosAlignment >= 0.85;
}

/**
 * Smooth cubic Hermite arch elevation along a bridge span from `startElevation` over `peakElevation` to `endElevation`.
 */
export function sampleArchBridgeElevation(
  fractionT: number,
  startElevation: number,
  peakElevation: number,
  endElevation: number,
): number {
  const clampedT = Math.max(0, Math.min(1, fractionT));
  if (clampedT <= 0.5) {
    const normalized = clampedT / 0.5;
    const smooth = normalized * normalized * (3 - 2 * normalized);
    return startElevation + (peakElevation - startElevation) * smooth;
  }
  const normalized = (clampedT - 0.5) / 0.5;
  const smooth = normalized * normalized * (3 - 2 * normalized);
  return peakElevation + (endElevation - peakElevation) * smooth;
}

/**
 * Smooth cubic Hermite arch elevation along Cầu Ba Son from Q1 viaduct (0.42) over the Saigon River (1.46)
 * down to Thủ Thiêm surface boulevard (0.085).
 */
export function sampleBaSonDeckElevation(fractionT: number): number {
  return sampleArchBridgeElevation(fractionT, 0.42, 1.46, 0.085);
}

export interface BaSonBridgeMeshes {
  deckSoffit: CrucibleGeometry;
  deckAsphalt: CrucibleGeometry;
  deckParapets: CrucibleGeometry;
  pylonConcrete: CrucibleGeometry;
  pylonSpire: CrucibleGeometry;
  cables: CrucibleGeometry;
}

interface SimpleGeometryBuffers {
  positions: number[];
  normals: number[];
  indices: number[];
}

type Point3D = readonly [number, number, number];
type Ring4 = readonly [Point3D, Point3D, Point3D, Point3D];

function createSimpleGeometryBuffers(): SimpleGeometryBuffers {
  return { positions: [], normals: [], indices: [] };
}

function finishSimpleGeometry(buffers: SimpleGeometryBuffers): CrucibleGeometry {
  return {
    positions: new Float32Array(buffers.positions),
    normals: new Float32Array(buffers.normals),
    indices: new Uint32Array(buffers.indices),
  };
}

function appendFlatQuad(
  buffers: SimpleGeometryBuffers,
  corner0: Point3D,
  corner1: Point3D,
  corner2: Point3D,
  corner3: Point3D,
): void {
  const edgeAX = corner1[0] - corner0[0];
  const edgeAY = corner1[1] - corner0[1];
  const edgeAZ = corner1[2] - corner0[2];
  const edgeBX = corner3[0] - corner0[0];
  const edgeBY = corner3[1] - corner0[1];
  const edgeBZ = corner3[2] - corner0[2];
  let normalX = edgeAY * edgeBZ - edgeAZ * edgeBY;
  let normalY = edgeAZ * edgeBX - edgeAX * edgeBZ;
  let normalZ = edgeAX * edgeBY - edgeAY * edgeBX;
  const normalMagnitude = Math.hypot(normalX, normalY, normalZ) || 1;
  normalX /= normalMagnitude;
  normalY /= normalMagnitude;
  normalZ /= normalMagnitude;

  const baseVertex = buffers.positions.length / 3;
  buffers.positions.push(
    corner0[0], corner0[1], corner0[2],
    corner1[0], corner1[1], corner1[2],
    corner2[0], corner2[1], corner2[2],
    corner3[0], corner3[1], corner3[2],
  );
  buffers.normals.push(
    normalX, normalY, normalZ,
    normalX, normalY, normalZ,
    normalX, normalY, normalZ,
    normalX, normalY, normalZ,
  );
  buffers.indices.push(baseVertex, baseVertex + 1, baseVertex + 2, baseVertex, baseVertex + 2, baseVertex + 3);
}

/**
 * Sweeps a closed sequence of 4-corner rings `[bottomLeft, bottomRight, topRight, topLeft]` into a solid manifold mesh.
 */
function appendSweptRings(buffers: SimpleGeometryBuffers, rings: readonly Ring4[]): void {
  if (rings.length < 2) return;
  for (let ringIndex = 0; ringIndex < rings.length - 1; ringIndex++) {
    const startRing = rings[ringIndex];
    const endRing = rings[ringIndex + 1];
    // Bottom face (0 -> 1 -> 1' -> 0')
    appendFlatQuad(buffers, startRing[0], startRing[1], endRing[1], endRing[0]);
    // Right face (1 -> 2 -> 2' -> 1')
    appendFlatQuad(buffers, startRing[1], startRing[2], endRing[2], endRing[1]);
    // Top face (2 -> 3 -> 3' -> 2')
    appendFlatQuad(buffers, startRing[2], startRing[3], endRing[3], endRing[2]);
    // Left face (3 -> 0 -> 0' -> 3')
    appendFlatQuad(buffers, startRing[3], startRing[0], endRing[0], endRing[3]);
  }
  const firstRing = rings[0];
  appendFlatQuad(buffers, firstRing[3], firstRing[2], firstRing[1], firstRing[0]);
  const lastRing = rings[rings.length - 1];
  appendFlatQuad(buffers, lastRing[0], lastRing[1], lastRing[2], lastRing[3]);
}

function appendLocalOrientedPrism(
  buffers: SimpleGeometryBuffers,
  centerX: number,
  centerY: number,
  centerZ: number,
  forwardX: number,
  forwardZ: number,
  rightX: number,
  rightZ: number,
  alongSize: number,
  heightSize: number,
  acrossSize: number,
): void {
  const halfAlong = alongSize * 0.5;
  const halfHeight = heightSize * 0.5;
  const halfAcross = acrossSize * 0.5;

  const makePoint = (alongOffset: number, heightOffset: number, acrossOffset: number): Point3D => [
    centerX + forwardX * alongOffset + rightX * acrossOffset,
    centerY + heightOffset,
    centerZ + forwardZ * alongOffset + rightZ * acrossOffset,
  ];

  const backRing: Ring4 = [
    makePoint(-halfAlong, -halfHeight, -halfAcross),
    makePoint(-halfAlong, -halfHeight, halfAcross),
    makePoint(-halfAlong, halfHeight, halfAcross),
    makePoint(-halfAlong, halfHeight, -halfAcross),
  ];
  const frontRing: Ring4 = [
    makePoint(halfAlong, -halfHeight, -halfAcross),
    makePoint(halfAlong, -halfHeight, halfAcross),
    makePoint(halfAlong, halfHeight, halfAcross),
    makePoint(halfAlong, halfHeight, -halfAcross),
  ];
  appendSweptRings(buffers, [backRing, frontRing]);
}

function appendSlenderCablePrism(
  buffers: SimpleGeometryBuffers,
  startPoint: Point3D,
  endPoint: Point3D,
  halfRadius: number,
): void {
  const deltaX = endPoint[0] - startPoint[0];
  const deltaY = endPoint[1] - startPoint[1];
  const deltaZ = endPoint[2] - startPoint[2];
  const cableLength = Math.hypot(deltaX, deltaY, deltaZ);
  if (cableLength < 0.05) return;

  const unitX = deltaX / cableLength;
  const unitY = deltaY / cableLength;
  const unitZ = deltaZ / cableLength;

  // Pick a non-collinear reference up vector to form an orthonormal cross section
  let sideX = -unitZ;
  let sideY = 0;
  let sideZ = unitX;
  let sideMag = Math.hypot(sideX, sideZ);
  if (sideMag < 0.15) {
    sideX = 1;
    sideY = 0;
    sideZ = 0;
    sideMag = 1;
  } else {
    sideX /= sideMag;
    sideZ /= sideMag;
  }

  const binormalX = unitY * sideZ - unitZ * sideY;
  const binormalY = unitZ * sideX - unitX * sideZ;
  const binormalZ = unitX * sideY - unitY * sideX;

  const ringAt = (anchor: Point3D): Ring4 => [
    [
      anchor[0] - sideX * halfRadius - binormalX * halfRadius,
      anchor[1] - sideY * halfRadius - binormalY * halfRadius,
      anchor[2] - sideZ * halfRadius - binormalZ * halfRadius,
    ],
    [
      anchor[0] + sideX * halfRadius - binormalX * halfRadius,
      anchor[1] + sideY * halfRadius - binormalY * halfRadius,
      anchor[2] + sideZ * halfRadius - binormalZ * halfRadius,
    ],
    [
      anchor[0] + sideX * halfRadius + binormalX * halfRadius,
      anchor[1] + sideY * halfRadius + binormalY * halfRadius,
      anchor[2] + sideZ * halfRadius + binormalZ * halfRadius,
    ],
    [
      anchor[0] - sideX * halfRadius + binormalX * halfRadius,
      anchor[1] - sideY * halfRadius + binormalY * halfRadius,
      anchor[2] - sideZ * halfRadius + binormalZ * halfRadius,
    ],
  ];

  appendSweptRings(buffers, [ringAt(startPoint), ringAt(endPoint)]);
}

/**
 * Builds the sculptural 6-part Cầu Ba Son (Thủ Thiêm 2) cable-stayed bridge aligned to its real Saigon River span.
 */
export function buildBaSonBridgeMeshes(
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
  deckWidth: number,
): BaSonBridgeMeshes {
  const spanDeltaX = endX - startX;
  const spanDeltaZ = endZ - startZ;
  const spanLength = Math.max(1, Math.hypot(spanDeltaX, spanDeltaZ));
  const forwardX = spanDeltaX / spanLength;
  const forwardZ = spanDeltaZ / spanLength;
  const rightX = -forwardZ;
  const rightZ = forwardX;

  const deckAtFraction = (fractionT: number, lateralOffset = 0, verticalOffset = 0): Point3D => {
    const centerX = startX + spanDeltaX * fractionT + rightX * lateralOffset;
    const centerZ = startZ + spanDeltaZ * fractionT + rightZ * lateralOffset;
    const elevationY = sampleBaSonDeckElevation(fractionT) + verticalOffset;
    return [centerX, elevationY, centerZ];
  };

  // 1. Aerodynamic trapezoidal box-girder soffit (28 stations)
  const soffitBuffers = createSimpleGeometryBuffers();
  const soffitRings: Ring4[] = [];
  const DECK_STATION_COUNT = 28;
  const topHalfWidth = (deckWidth + 0.14) * 0.5;
  const bottomHalfWidth = (deckWidth * 0.60) * 0.5;

  for (let stationIndex = 0; stationIndex <= DECK_STATION_COUNT; stationIndex++) {
    const fractionT = stationIndex / DECK_STATION_COUNT;
    const edgeTaper = Math.sin(Math.PI * fractionT);
    const girderDepth = 0.18 + 0.14 * Math.pow(edgeTaper, 0.55);
    const deckY = sampleBaSonDeckElevation(fractionT);
    const centerX = startX + spanDeltaX * fractionT;
    const centerZ = startZ + spanDeltaZ * fractionT;
    soffitRings.push([
      [centerX - rightX * bottomHalfWidth, deckY - girderDepth, centerZ - rightZ * bottomHalfWidth],
      [centerX + rightX * bottomHalfWidth, deckY - girderDepth, centerZ + rightZ * bottomHalfWidth],
      [centerX + rightX * topHalfWidth, deckY, centerZ + rightZ * topHalfWidth],
      [centerX - rightX * topHalfWidth, deckY, centerZ - rightZ * topHalfWidth],
    ]);
  }
  appendSweptRings(soffitBuffers, soffitRings);

  // 2. Smooth cambered roadway asphalt surface (+Y facing quad strip)
  const asphaltBuffers = createSimpleGeometryBuffers();
  const asphaltHalfWidth = (deckWidth - 0.24) * 0.5;
  for (let stationIndex = 0; stationIndex < DECK_STATION_COUNT; stationIndex++) {
    const t0 = stationIndex / DECK_STATION_COUNT;
    const t1 = (stationIndex + 1) / DECK_STATION_COUNT;
    const left0 = deckAtFraction(t0, -asphaltHalfWidth, 0.015);
    const right0 = deckAtFraction(t0, asphaltHalfWidth, 0.015);
    const right1 = deckAtFraction(t1, asphaltHalfWidth, 0.015);
    const left1 = deckAtFraction(t1, -asphaltHalfWidth, 0.015);
    appendFlatQuad(asphaltBuffers, left0, right0, right1, left1);
  }

  // 3. Outer concrete parapets & slender center median barrier
  const parapetBuffers = createSimpleGeometryBuffers();
  const parapetCenterOffset = deckWidth * 0.5 - 0.04;
  const parapetHalfWidth = 0.07;
  for (const lateralSign of [-1, 1]) {
    const parapetRings: Ring4[] = [];
    for (let stationIndex = 0; stationIndex <= DECK_STATION_COUNT; stationIndex++) {
      const fractionT = stationIndex / DECK_STATION_COUNT;
      const offsetCenter = lateralSign * parapetCenterOffset;
      const bottomLeft = deckAtFraction(fractionT, offsetCenter - parapetHalfWidth, 0);
      const bottomRight = deckAtFraction(fractionT, offsetCenter + parapetHalfWidth, 0);
      const topRight = deckAtFraction(fractionT, offsetCenter + parapetHalfWidth, 0.20);
      const topLeft = deckAtFraction(fractionT, offsetCenter - parapetHalfWidth, 0.20);
      parapetRings.push([bottomLeft, bottomRight, topRight, topLeft]);
    }
    appendSweptRings(parapetBuffers, parapetRings);
  }
  const medianRings: Ring4[] = [];
  for (let stationIndex = 0; stationIndex <= DECK_STATION_COUNT; stationIndex++) {
    const fractionT = stationIndex / DECK_STATION_COUNT;
    medianRings.push([
      deckAtFraction(fractionT, -0.06, 0.015),
      deckAtFraction(fractionT, 0.06, 0.015),
      deckAtFraction(fractionT, 0.05, 0.095),
      deckAtFraction(fractionT, -0.05, 0.095),
    ]);
  }
  appendSweptRings(parapetBuffers, medianRings);

  // 4. Concrete river pile-cap pedestal, crossbeam & sculpted approach piers
  const concreteBuffers = createSimpleGeometryBuffers();
  const PYLON_FRACTION = 0.58;
  const pylonBaseX = startX + spanDeltaX * PYLON_FRACTION;
  const pylonBaseZ = startZ + spanDeltaZ * PYLON_FRACTION;
  const pylonDeckY = sampleBaSonDeckElevation(PYLON_FRACTION);

  // Heavy chamfered river pile-cap foundation
  appendLocalOrientedPrism(
    concreteBuffers,
    pylonBaseX,
    0.29,
    pylonBaseZ,
    forwardX,
    forwardZ,
    rightX,
    rightZ,
    3.2,
    0.58,
    deckWidth + 2.3,
  );
  // Horizontal deck-support crossbeam tying the two pylon legs under the box girder
  appendLocalOrientedPrism(
    concreteBuffers,
    pylonBaseX + forwardX * 0.06,
    pylonDeckY - 0.26,
    pylonBaseZ + forwardZ * 0.06,
    forwardX,
    forwardZ,
    rightX,
    rightZ,
    0.95,
    0.34,
    deckWidth + 1.6,
  );
  // Sculpted twin-column + flared hammerhead approach piers
  for (const pierFraction of [0.06, 0.74, 0.88]) {
    const pierX = startX + spanDeltaX * pierFraction;
    const pierZ = startZ + spanDeltaZ * pierFraction;
    const pierTopY = Math.max(0.26, sampleBaSonDeckElevation(pierFraction) - 0.24);
    const columnHeight = Math.max(0.22, pierTopY - 0.14);
    for (const sideSign of [-1, 1]) {
      const colOffset = sideSign * (deckWidth * 0.26);
      appendLocalOrientedPrism(
        concreteBuffers,
        pierX + rightX * colOffset,
        columnHeight * 0.5,
        pierZ + rightZ * colOffset,
        forwardX,
        forwardZ,
        rightX,
        rightZ,
        0.52,
        columnHeight,
        0.38,
      );
    }
    appendLocalOrientedPrism(
      concreteBuffers,
      pierX,
      pierTopY - 0.08,
      pierZ,
      forwardX,
      forwardZ,
      rightX,
      rightZ,
      0.66,
      0.20,
      deckWidth * 0.78,
    );
  }

  // 5. Iconic asymmetric leaning inverted-Y / dragon-head white steel pylon spire
  const spireBuffers = createSimpleGeometryBuffers();
  const makeHorizontalSectionRing = (
    centerX: number,
    centerY: number,
    centerZ: number,
    halfAlong: number,
    halfAcross: number,
  ): Ring4 => [
    [
      centerX - forwardX * halfAlong - rightX * halfAcross,
      centerY,
      centerZ - forwardZ * halfAlong - rightZ * halfAcross,
    ],
    [
      centerX - forwardX * halfAlong + rightX * halfAcross,
      centerY,
      centerZ - forwardZ * halfAlong + rightZ * halfAcross,
    ],
    [
      centerX + forwardX * halfAlong + rightX * halfAcross,
      centerY,
      centerZ + forwardZ * halfAlong + rightZ * halfAcross,
    ],
    [
      centerX + forwardX * halfAlong - rightX * halfAcross,
      centerY,
      centerZ + forwardZ * halfAlong - rightZ * halfAcross,
    ],
  ];

  // Twin splayed curved lower legs (outside deck width, arching cleanly into the central saddle)
  const LEG_STATIONS = 16;
  const legBaseAcross = deckWidth * 0.5 + 0.62;
  for (const sideSign of [-1, 1]) {
    const legRings: Ring4[] = [];
    for (let stationIndex = 0; stationIndex <= LEG_STATIONS; stationIndex++) {
      const paramU = stationIndex / LEG_STATIONS;
      const elevationY = 0.48 + (6.35 - 0.48) * paramU;
      const gentleOutwardBow = Math.sin(Math.PI * Math.min(1, paramU * 1.15)) * 0.14 * (1 - paramU);
      const acrossOffset = sideSign * (0.14 + (legBaseAcross - 0.14) * Math.pow(1 - paramU, 1.35) + gentleOutwardBow);
      const alongOffset = 1.55 * paramU * paramU;
      const halfAlong = (0.86 - 0.18 * paramU) * 0.5;
      const halfAcross = (0.56 - 0.14 * paramU) * 0.5;
      legRings.push(
        makeHorizontalSectionRing(
          pylonBaseX + forwardX * alongOffset + rightX * acrossOffset,
          elevationY,
          pylonBaseZ + forwardZ * alongOffset + rightZ * acrossOffset,
          halfAlong,
          halfAcross,
        ),
      );
    }
    appendSweptRings(spireBuffers, legRings);
  }

  // Single leaning tapered upper mast / dragon-head crown
  const sampleMastCenter = (paramV: number): { point: Point3D; halfAlong: number; halfAcross: number } => {
    const clampedV = Math.max(0, Math.min(1, paramV));
    const elevationY = 6.15 + (12.1 - 6.15) * clampedV;
    const alongOffset = 1.55 + 2.05 * Math.pow(clampedV, 1.18);
    const halfAlong = (0.92 - 0.46 * clampedV) * 0.5;
    const halfAcross = (0.82 - 0.48 * clampedV) * 0.5;
    return {
      point: [
        pylonBaseX + forwardX * alongOffset,
        elevationY,
        pylonBaseZ + forwardZ * alongOffset,
      ],
      halfAlong,
      halfAcross,
    };
  };

  const MAST_STATIONS = 14;
  const mastRings: Ring4[] = [];
  for (let stationIndex = 0; stationIndex <= MAST_STATIONS; stationIndex++) {
    const paramV = stationIndex / MAST_STATIONS;
    const sample = sampleMastCenter(paramV);
    mastRings.push(
      makeHorizontalSectionRing(
        sample.point[0],
        sample.point[1],
        sample.point[2],
        sample.halfAlong,
        sample.halfAcross,
      ),
    );
  }
  appendSweptRings(spireBuffers, mastRings);

  // Subtle architectural collar flange near upper mast crown (v = 0.88)
  const collarSample = sampleMastCenter(0.88);
  appendLocalOrientedPrism(
    spireBuffers,
    collarSample.point[0],
    collarSample.point[1],
    collarSample.point[2],
    forwardX,
    forwardZ,
    rightX,
    rightZ,
    collarSample.halfAlong * 2.32,
    0.18,
    collarSample.halfAcross * 2.36,
  );

  // 6. Twin asymmetric semi-fan / harp stay-cable planes (10 main-span + 7 back-span pairs = 34 cables)
  const cableBuffers = createSimpleGeometryBuffers();
  const mainSpanAnchors = [0.08, 0.13, 0.18, 0.23, 0.28, 0.33, 0.38, 0.43, 0.48, 0.52];
  const backSpanAnchors = [0.64, 0.69, 0.74, 0.79, 0.84, 0.89, 0.94];
  const cableAnchorLateral = deckWidth * 0.5 - 0.06;

  for (let index = 0; index < mainSpanAnchors.length; index++) {
    const deckFraction = mainSpanAnchors[index];
    const mastV = 0.94 - (index / (mainSpanAnchors.length - 1)) * (0.94 - 0.12);
    const mastSample = sampleMastCenter(mastV);
    for (const sideSign of [-1, 1]) {
      const mastAnchor: Point3D = [
        mastSample.point[0] + rightX * (sideSign * mastSample.halfAcross * 0.55),
        mastSample.point[1],
        mastSample.point[2] + rightZ * (sideSign * mastSample.halfAcross * 0.55),
      ];
      const deckAnchor = deckAtFraction(deckFraction, sideSign * cableAnchorLateral, 0.12);
      appendSlenderCablePrism(cableBuffers, mastAnchor, deckAnchor, 0.024);
    }
  }

  for (let index = 0; index < backSpanAnchors.length; index++) {
    const deckFraction = backSpanAnchors[index];
    const mastV = 0.18 + (index / (backSpanAnchors.length - 1)) * (0.90 - 0.18);
    const mastSample = sampleMastCenter(mastV);
    for (const sideSign of [-1, 1]) {
      const mastAnchor: Point3D = [
        mastSample.point[0] + rightX * (sideSign * mastSample.halfAcross * 0.55),
        mastSample.point[1],
        mastSample.point[2] + rightZ * (sideSign * mastSample.halfAcross * 0.55),
      ];
      const deckAnchor = deckAtFraction(deckFraction, sideSign * cableAnchorLateral, 0.12);
      appendSlenderCablePrism(cableBuffers, mastAnchor, deckAnchor, 0.024);
    }
  }

  return {
    deckSoffit: finishSimpleGeometry(soffitBuffers),
    deckAsphalt: finishSimpleGeometry(asphaltBuffers),
    deckParapets: finishSimpleGeometry(parapetBuffers),
    pylonConcrete: finishSimpleGeometry(concreteBuffers),
    pylonSpire: finishSimpleGeometry(spireBuffers),
    cables: finishSimpleGeometry(cableBuffers),
  };
}

export interface ArchGirderBridgeMeshes {
  deckSoffit: CrucibleGeometry;
  deckAsphalt: CrucibleGeometry;
  deckParapets: CrucibleGeometry;
  piers: CrucibleGeometry;
  lampPosts: CrucibleGeometry;
}

/**
 * Builds a realistic multi-span haunched box-girder arch bridge (soffit, roadway asphalt, parapets,
 * river pile-cap piers, and median street-lamp masts).
 */
export function buildArchGirderBridgeMeshes(
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
  deckWidth: number,
  startElevation: number,
  peakElevation: number,
  endElevation: number,
  pierFractions: readonly number[],
  twinCarriageway = false,
): ArchGirderBridgeMeshes {
  const spanDeltaX = endX - startX;
  const spanDeltaZ = endZ - startZ;
  const spanLength = Math.max(1, Math.hypot(spanDeltaX, spanDeltaZ));
  const forwardX = spanDeltaX / spanLength;
  const forwardZ = spanDeltaZ / spanLength;
  const rightX = -forwardZ;
  const rightZ = forwardX;

  const sampleDeckPoint = (fractionT: number, lateralOffset = 0, verticalOffset = 0): Point3D => [
    startX + spanDeltaX * fractionT + rightX * lateralOffset,
    sampleArchBridgeElevation(fractionT, startElevation, peakElevation, endElevation) + verticalOffset,
    startZ + spanDeltaZ * fractionT + rightZ * lateralOffset,
  ];

  const computeGirderDepth = (fractionT: number): number => {
    const edgeTaper = Math.sin(Math.PI * Math.max(0, Math.min(1, fractionT)));
    let haunchBoost = 0;
    for (const pierFraction of pierFractions) {
      const distanceFromPier = Math.abs(fractionT - pierFraction);
      if (distanceFromPier < 0.14) {
        const weight = 1 - distanceFromPier / 0.14;
        haunchBoost = Math.max(haunchBoost, weight * weight * 0.24);
      }
    }
    return 0.18 + 0.14 * Math.pow(edgeTaper, 0.55) + haunchBoost;
  };

  // 1. Box-girder soffit (single or twin parallel box girders)
  const soffitBuffers = createSimpleGeometryBuffers();
  const STATION_COUNT = 32;
  const boxCenterOffsets = twinCarriageway ? [-deckWidth * 0.25, deckWidth * 0.25] : [0];
  const boxTopHalf = twinCarriageway ? deckWidth * 0.24 : (deckWidth + 0.14) * 0.5;
  const boxBottomHalf = boxTopHalf * 0.62;

  for (const boxCenterOffset of boxCenterOffsets) {
    const girderRings: Ring4[] = [];
    for (let stationIndex = 0; stationIndex <= STATION_COUNT; stationIndex++) {
      const fractionT = stationIndex / STATION_COUNT;
      const depth = computeGirderDepth(fractionT);
      const deckY = sampleArchBridgeElevation(fractionT, startElevation, peakElevation, endElevation);
      const centerX = startX + spanDeltaX * fractionT + rightX * boxCenterOffset;
      const centerZ = startZ + spanDeltaZ * fractionT + rightZ * boxCenterOffset;
      girderRings.push([
        [centerX - rightX * boxBottomHalf, deckY - depth, centerZ - rightZ * boxBottomHalf],
        [centerX + rightX * boxBottomHalf, deckY - depth, centerZ + rightZ * boxBottomHalf],
        [centerX + rightX * boxTopHalf, deckY, centerZ + rightZ * boxTopHalf],
        [centerX - rightX * boxTopHalf, deckY, centerZ - rightZ * boxTopHalf],
      ]);
    }
    appendSweptRings(soffitBuffers, girderRings);
  }

  // 2. Smooth cambered roadway asphalt surface
  const asphaltBuffers = createSimpleGeometryBuffers();
  const asphaltHalfWidth = (deckWidth - 0.24) * 0.5;
  for (let stationIndex = 0; stationIndex < STATION_COUNT; stationIndex++) {
    const t0 = stationIndex / STATION_COUNT;
    const t1 = (stationIndex + 1) / STATION_COUNT;
    appendFlatQuad(
      asphaltBuffers,
      sampleDeckPoint(t0, -asphaltHalfWidth, 0.015),
      sampleDeckPoint(t0, asphaltHalfWidth, 0.015),
      sampleDeckPoint(t1, asphaltHalfWidth, 0.015),
      sampleDeckPoint(t1, -asphaltHalfWidth, 0.015),
    );
  }

  // 3. Outer white concrete parapets & center median curb
  const parapetBuffers = createSimpleGeometryBuffers();
  const outerOffset = deckWidth * 0.5 - 0.04;
  for (const sideSign of [-1, 1]) {
    const parapetRings: Ring4[] = [];
    for (let stationIndex = 0; stationIndex <= STATION_COUNT; stationIndex++) {
      const fractionT = stationIndex / STATION_COUNT;
      const centerOffset = sideSign * outerOffset;
      parapetRings.push([
        sampleDeckPoint(fractionT, centerOffset - 0.07, 0),
        sampleDeckPoint(fractionT, centerOffset + 0.07, 0),
        sampleDeckPoint(fractionT, centerOffset + 0.07, 0.20),
        sampleDeckPoint(fractionT, centerOffset - 0.07, 0.20),
      ]);
    }
    appendSweptRings(parapetBuffers, parapetRings);
  }
  const medianHalf = twinCarriageway ? 0.12 : 0.06;
  const medianRings: Ring4[] = [];
  for (let stationIndex = 0; stationIndex <= STATION_COUNT; stationIndex++) {
    const fractionT = stationIndex / STATION_COUNT;
    medianRings.push([
      sampleDeckPoint(fractionT, -medianHalf, 0.015),
      sampleDeckPoint(fractionT, medianHalf, 0.015),
      sampleDeckPoint(fractionT, medianHalf * 0.85, 0.095),
      sampleDeckPoint(fractionT, -medianHalf * 0.85, 0.095),
    ]);
  }
  appendSweptRings(parapetBuffers, medianRings);

  // 4. Water-level fender pile caps, multi-column piers & hammerhead pier caps
  const pierBuffers = createSimpleGeometryBuffers();
  const columnOffsets = twinCarriageway
    ? [-deckWidth * 0.30, 0, deckWidth * 0.30]
    : [-deckWidth * 0.26, deckWidth * 0.26];

  for (const pierFraction of pierFractions) {
    const pierX = startX + spanDeltaX * pierFraction;
    const pierZ = startZ + spanDeltaZ * pierFraction;
    const girderBottomY = Math.max(
      0.34,
      sampleArchBridgeElevation(pierFraction, startElevation, peakElevation, endElevation) -
        computeGirderDepth(pierFraction) +
        0.04,
    );

    // River-level concrete pile cap / ship-impact fender
    appendLocalOrientedPrism(
      pierBuffers,
      pierX,
      0.19,
      pierZ,
      forwardX,
      forwardZ,
      rightX,
      rightZ,
      1.35,
      0.38,
      deckWidth + 0.55,
    );

    const columnHeight = Math.max(0.22, girderBottomY - 0.18);
    for (const columnOffset of columnOffsets) {
      appendLocalOrientedPrism(
        pierBuffers,
        pierX + rightX * columnOffset,
        columnHeight * 0.5,
        pierZ + rightZ * columnOffset,
        forwardX,
        forwardZ,
        rightX,
        rightZ,
        0.54,
        columnHeight,
        0.44,
      );
    }

    // Flared concrete hammerhead cap supporting the box girders
    appendLocalOrientedPrism(
      pierBuffers,
      pierX,
      girderBottomY - 0.08,
      pierZ,
      forwardX,
      forwardZ,
      rightX,
      rightZ,
      0.84,
      0.24,
      deckWidth * 0.88,
    );
  }

  // 5. Architectural median street-lamp masts & twin luminaire arms
  const lampBuffers = createSimpleGeometryBuffers();
  const usableSpan = spanLength * 0.76;
  const lampCount = Math.max(3, Math.floor(usableSpan / 12) + 1);
  for (let lampIndex = 0; lampIndex < lampCount; lampIndex++) {
    const fractionT =
      lampCount > 1 ? 0.12 + (lampIndex / (lampCount - 1)) * 0.76 : 0.5;
    const basePoint = sampleDeckPoint(fractionT, 0, 0.09);
    const poleHeight = 0.85;
    appendLocalOrientedPrism(
      lampBuffers,
      basePoint[0],
      basePoint[1] + poleHeight * 0.5,
      basePoint[2],
      forwardX,
      forwardZ,
      rightX,
      rightZ,
      0.06,
      poleHeight,
      0.06,
    );
    appendLocalOrientedPrism(
      lampBuffers,
      basePoint[0],
      basePoint[1] + poleHeight + 0.02,
      basePoint[2],
      forwardX,
      forwardZ,
      rightX,
      rightZ,
      0.08,
      0.05,
      Math.min(1.1, deckWidth * 0.36),
    );
  }

  return {
    deckSoffit: finishSimpleGeometry(soffitBuffers),
    deckAsphalt: finishSimpleGeometry(asphaltBuffers),
    deckParapets: finishSimpleGeometry(parapetBuffers),
    piers: finishSimpleGeometry(pierBuffers),
    lampPosts: finishSimpleGeometry(lampBuffers),
  };
}

export interface CityBridgeInput {
  xz: readonly number[];
  width: number;
}

export interface CityBridgesGeometries {
  soffit: CrucibleGeometry;
  asphalt: CrucibleGeometry;
  parapets: CrucibleGeometry;
}

function quantizeBridgeNodeKey(coordX: number, coordZ: number): string {
  return `${Math.round(coordX * 2)},${Math.round(coordZ * 2)}`;
}

/**
 * Builds 3-layer realistic Saigon city bridges (`soffit` with grounded concrete piers, `asphalt` roadway, and raised
 * concrete `parapets`), ramping land abutments smoothly to ground while keeping elevated viaduct junctions flush.
 */
export function buildCityBridgesGeometry(
  bridges: readonly CityBridgeInput[],
  heroEndpoints: ReadonlyArray<{ x: number; z: number; elevated: boolean }>,
  groundElevationY: number,
  deckElevationY: number,
): CityBridgesGeometries {
  const soffitBuffers = createSimpleGeometryBuffers();
  const asphaltBuffers = createSimpleGeometryBuffers();
  const parapetBuffers = createSimpleGeometryBuffers();

  // Count how many bridge polylines meet each endpoint to distinguish elevated viaduct junctions from land abutments
  const endpointDegree = new Map<string, number>();
  for (const bridge of bridges) {
    if (bridge.xz.length < 4) continue;
    const startKey = quantizeBridgeNodeKey(bridge.xz[0], bridge.xz[1]);
    const endKey = quantizeBridgeNodeKey(bridge.xz[bridge.xz.length - 2], bridge.xz[bridge.xz.length - 1]);
    endpointDegree.set(startKey, (endpointDegree.get(startKey) ?? 0) + 1);
    endpointDegree.set(endKey, (endpointDegree.get(endKey) ?? 0) + 1);
  }

  const isEndpointElevated = (coordX: number, coordZ: number): boolean => {
    const key = quantizeBridgeNodeKey(coordX, coordZ);
    if ((endpointDegree.get(key) ?? 0) >= 2) {
      return true;
    }
    return heroEndpoints.some(
      endpoint => endpoint.elevated && Math.hypot(coordX - endpoint.x, coordZ - endpoint.z) <= 2.8,
    );
  };

  for (const bridge of bridges) {
    if (bridge.xz.length < 4) continue;

    // Deduplicate and subdivide long segments (> 3.5 units) so approach ramps arch cleanly
    const rawPoints: Array<{ x: number; z: number }> = [];
    for (let offset = 0; offset + 1 < bridge.xz.length; offset += 2) {
      const pointX = bridge.xz[offset];
      const pointZ = bridge.xz[offset + 1];
      const previousPoint = rawPoints[rawPoints.length - 1];
      if (!previousPoint || Math.hypot(pointX - previousPoint.x, pointZ - previousPoint.z) > 0.05) {
        rawPoints.push({ x: pointX, z: pointZ });
      }
    }
    if (rawPoints.length < 2) continue;

    const points: Array<{ x: number; z: number }> = [rawPoints[0]];
    for (let pointIndex = 0; pointIndex < rawPoints.length - 1; pointIndex++) {
      const startPt = rawPoints[pointIndex];
      const endPt = rawPoints[pointIndex + 1];
      const spanDist = Math.hypot(endPt.x - startPt.x, endPt.z - startPt.z);
      const subdivisions = Math.max(1, Math.ceil(spanDist / 3.5));
      for (let step = 1; step <= subdivisions; step++) {
        const fraction = step / subdivisions;
        points.push({
          x: startPt.x + (endPt.x - startPt.x) * fraction,
          z: startPt.z + (endPt.z - startPt.z) * fraction,
        });
      }
    }

    const arcLengths: number[] = [0];
    for (let pointIndex = 1; pointIndex < points.length; pointIndex++) {
      const stepLength = Math.hypot(
        points[pointIndex].x - points[pointIndex - 1].x,
        points[pointIndex].z - points[pointIndex - 1].z,
      );
      arcLengths.push(arcLengths[pointIndex - 1] + stepLength);
    }
    const totalLength = arcLengths[arcLengths.length - 1];
    if (totalLength < 0.25) continue;

    const startElevated = isEndpointElevated(points[0].x, points[0].z);
    const endElevated = isEndpointElevated(points[points.length - 1].x, points[points.length - 1].z);
    const rampSpan = Math.min(4.0, totalLength * 0.30);

    const elevations: number[] = [];
    for (let pointIndex = 0; pointIndex < points.length; pointIndex++) {
      const arcDistance = arcLengths[pointIndex];
      let elevationY = deckElevationY;
      if (totalLength >= 18) {
        elevationY += 0.10 * Math.sin(Math.PI * (arcDistance / totalLength));
      }
      if (!startElevated && arcDistance < rampSpan) {
        const u = arcDistance / Math.max(0.1, rampSpan);
        const smooth = u * u * (3 - 2 * u);
        elevationY = groundElevationY + (elevationY - groundElevationY) * smooth;
      }
      if (!endElevated && totalLength - arcDistance < rampSpan) {
        const u = (totalLength - arcDistance) / Math.max(0.1, rampSpan);
        const smooth = u * u * (3 - 2 * u);
        elevationY = groundElevationY + (elevationY - groundElevationY) * smooth;
      }
      elevations.push(elevationY);
    }

    // Compute mitered right-hand normal offsets clamped against sharp-corner spikes
    const rightVectors: Array<{ rx: number; rz: number; miterScale: number }> = [];
    for (let pointIndex = 0; pointIndex < points.length; pointIndex++) {
      const prevPoint = points[Math.max(0, pointIndex - 1)];
      const nextPoint = points[Math.min(points.length - 1, pointIndex + 1)];

      let forwardAX = 0;
      let forwardAZ = 0;
      if (pointIndex > 0) {
        const dx = points[pointIndex].x - prevPoint.x;
        const dz = points[pointIndex].z - prevPoint.z;
        const mag = Math.hypot(dx, dz) || 1;
        forwardAX = dx / mag;
        forwardAZ = dz / mag;
      }
      let forwardBX = 0;
      let forwardBZ = 0;
      if (pointIndex < points.length - 1) {
        const dx = nextPoint.x - points[pointIndex].x;
        const dz = nextPoint.z - points[pointIndex].z;
        const mag = Math.hypot(dx, dz) || 1;
        forwardBX = dx / mag;
        forwardBZ = dz / mag;
      }

      if (pointIndex === 0) {
        rightVectors.push({ rx: -forwardBZ, rz: forwardBX, miterScale: 1 });
      } else if (pointIndex === points.length - 1) {
        rightVectors.push({ rx: -forwardAZ, rz: forwardAX, miterScale: 1 });
      } else {
        const rightAX = -forwardAZ;
        const rightAZ = forwardAX;
        const rightBX = -forwardBZ;
        const rightBZ = forwardBX;
        const avgX = rightAX + rightBX;
        const avgZ = rightAZ + rightBZ;
        const avgMag = Math.hypot(avgX, avgZ);
        if (avgMag < 1e-3) {
          rightVectors.push({ rx: rightAX, rz: rightAZ, miterScale: 1 });
        } else {
          const unitRightX = avgX / avgMag;
          const unitRightZ = avgZ / avgMag;
          const dot = unitRightX * rightAX + unitRightZ * rightAZ;
          const miterScale = Math.min(1.55, 1 / Math.max(0.45, dot));
          rightVectors.push({ rx: unitRightX, rz: unitRightZ, miterScale });
        }
      }
    }

    const halfWidth = bridge.width * 0.5;
    const asphaltHalfWidth = Math.max(0.14, halfWidth - 0.08);
    const parapetOffset = Math.max(0.16, halfWidth - 0.03);

    // 1. Trapezoidal girder soffit rings
    const soffitRings: Ring4[] = [];
    const leftParapetRings: Ring4[] = [];
    const rightParapetRings: Ring4[] = [];

    for (let pointIndex = 0; pointIndex < points.length; pointIndex++) {
      const point = points[pointIndex];
      const elevationY = elevations[pointIndex];
      const { rx, rz, miterScale } = rightVectors[pointIndex];
      const scaledHalf = halfWidth * miterScale;
      const bottomHalf = scaledHalf * 0.68;
      const girderDepth = Math.min(0.22, Math.max(0.12, 0.12 + (elevationY - groundElevationY) * 0.25));

      soffitRings.push([
        [point.x - rx * bottomHalf, elevationY - girderDepth, point.z - rz * bottomHalf],
        [point.x + rx * bottomHalf, elevationY - girderDepth, point.z + rz * bottomHalf],
        [point.x + rx * scaledHalf, elevationY, point.z + rz * scaledHalf],
        [point.x - rx * scaledHalf, elevationY, point.z - rz * scaledHalf],
      ]);

      const leftCenter = -parapetOffset * miterScale;
      leftParapetRings.push([
        [point.x + rx * (leftCenter - 0.05), elevationY, point.z + rz * (leftCenter - 0.05)],
        [point.x + rx * (leftCenter + 0.05), elevationY, point.z + rz * (leftCenter + 0.05)],
        [point.x + rx * (leftCenter + 0.05), elevationY + 0.14, point.z + rz * (leftCenter + 0.05)],
        [point.x + rx * (leftCenter - 0.05), elevationY + 0.14, point.z + rz * (leftCenter - 0.05)],
      ]);

      const rightCenter = parapetOffset * miterScale;
      rightParapetRings.push([
        [point.x + rx * (rightCenter - 0.05), elevationY, point.z + rz * (rightCenter - 0.05)],
        [point.x + rx * (rightCenter + 0.05), elevationY, point.z + rz * (rightCenter + 0.05)],
        [point.x + rx * (rightCenter + 0.05), elevationY + 0.14, point.z + rz * (rightCenter + 0.05)],
        [point.x + rx * (rightCenter - 0.05), elevationY + 0.14, point.z + rz * (rightCenter - 0.05)],
      ]);
    }

    appendSweptRings(soffitBuffers, soffitRings);
    appendSweptRings(parapetBuffers, leftParapetRings);
    appendSweptRings(parapetBuffers, rightParapetRings);

    // 2. Smooth upward roadway asphalt strip
    for (let pointIndex = 0; pointIndex < points.length - 1; pointIndex++) {
      const pointA = points[pointIndex];
      const pointB = points[pointIndex + 1];
      const elevA = elevations[pointIndex] + 0.012;
      const elevB = elevations[pointIndex + 1] + 0.012;
      const vecA = rightVectors[pointIndex];
      const vecB = rightVectors[pointIndex + 1];
      const halfA = asphaltHalfWidth * vecA.miterScale;
      const halfB = asphaltHalfWidth * vecB.miterScale;
      appendFlatQuad(
        asphaltBuffers,
        [pointA.x - vecA.rx * halfA, elevA, pointA.z - vecA.rz * halfA],
        [pointA.x + vecA.rx * halfA, elevA, pointA.z + vecA.rz * halfA],
        [pointB.x + vecB.rx * halfB, elevB, pointB.z + vecB.rz * halfB],
        [pointB.x - vecB.rx * halfB, elevB, pointB.z - vecB.rz * halfB],
      );
    }

    // 3. Grounded concrete bridge piers spaced every ~10 units under elevated interior spans
    let nextPierArc = 8.0;
    for (let pointIndex = 1; pointIndex < points.length - 1; pointIndex++) {
      if (arcLengths[pointIndex] < nextPierArc || totalLength - arcLengths[pointIndex] < 4.5) continue;
      const deckY = elevations[pointIndex];
      if (deckY <= groundElevationY + 0.22) continue;

      nextPierArc = arcLengths[pointIndex] + 10.0;
      const point = points[pointIndex];
      const nextPoint = points[pointIndex + 1];
      const prevPoint = points[pointIndex - 1];
      const tangentX = nextPoint.x - prevPoint.x;
      const tangentZ = nextPoint.z - prevPoint.z;
      const tangentMag = Math.hypot(tangentX, tangentZ) || 1;
      const forwardX = tangentX / tangentMag;
      const forwardZ = tangentZ / tangentMag;
      const rightX = -forwardZ;
      const rightZ = forwardX;
      const pierHeight = Math.max(0.18, deckY - 0.14);

      appendLocalOrientedPrism(
        soffitBuffers,
        point.x,
        pierHeight * 0.5,
        point.z,
        forwardX,
        forwardZ,
        rightX,
        rightZ,
        0.38,
        pierHeight,
        Math.max(0.32, bridge.width * 0.62),
      );
    }
  }

  return {
    soffit: finishSimpleGeometry(soffitBuffers),
    asphalt: finishSimpleGeometry(asphaltBuffers),
    parapets: finishSimpleGeometry(parapetBuffers),
  };
}

/**
 * Emits T-shaped concrete viaduct support columns beneath elevated Metro Line 1 tracks.
 */
export function buildViaductPiersGeometry(
  flatXZ: readonly number[],
  deckBottomY: number,
  pierSpacing = 12,
): CrucibleGeometry {
  const pierBuffers = createSimpleGeometryBuffers();
  if (flatXZ.length < 4) return finishSimpleGeometry(pierBuffers);

  let nextPierDistance = pierSpacing * 0.5;
  let traversedDistance = 0;

  for (let offset = 0; offset + 3 < flatXZ.length; offset += 2) {
    const startX = flatXZ[offset];
    const startZ = flatXZ[offset + 1];
    const endX = flatXZ[offset + 2];
    const endZ = flatXZ[offset + 3];
    const deltaX = endX - startX;
    const deltaZ = endZ - startZ;
    const spanLength = Math.hypot(deltaX, deltaZ);
    if (spanLength < 0.2) continue;

    const forwardX = deltaX / spanLength;
    const forwardZ = deltaZ / spanLength;
    const rightX = -forwardZ;
    const rightZ = forwardX;

    while (nextPierDistance <= traversedDistance + spanLength) {
      const localDistance = nextPierDistance - traversedDistance;
      const fraction = localDistance / spanLength;
      const pierX = startX + deltaX * fraction;
      const pierZ = startZ + deltaZ * fraction;

      appendLocalOrientedPrism(
        pierBuffers,
        pierX,
        deckBottomY * 0.5,
        pierZ,
        forwardX,
        forwardZ,
        rightX,
        rightZ,
        0.44,
        deckBottomY,
        0.48,
      );
      appendLocalOrientedPrism(
        pierBuffers,
        pierX,
        deckBottomY - 0.08,
        pierZ,
        forwardX,
        forwardZ,
        rightX,
        rightZ,
        0.52,
        0.18,
        1.12,
      );
      nextPierDistance += pierSpacing;
    }

    traversedDistance += spanLength;
  }

  return finishSimpleGeometry(pierBuffers);
}
