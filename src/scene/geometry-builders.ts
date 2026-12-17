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

    const vRepeat = poly.height / 2.88;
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
        palette.wall[0], palette.wall[1], palette.wall[2],
        palette.wall[0], palette.wall[1], palette.wall[2],
        palette.wall[0], palette.wall[1], palette.wall[2],
        palette.wall[0], palette.wall[1], palette.wall[2],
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

/**
 * Builds flat road / river / route ribbons at a fixed Y elevation with continuous UVs.
 */
export function buildRibbonsGeometry(
  polylines: Array<{ xz: number[]; width: number }>,
  yElevation: number,
  thickness = 0,
  uvVScale = 0.55,
): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const tangents: number[] = [];
  const indices: number[] = [];

  for (const line of polylines) {
    const count = Math.floor(line.xz.length / 2);
    if (count < 2) continue;
    const halfW = line.width * 0.5;
    let vCursor = 0;

    for (let i = 0; i < count - 1; i++) {
      const ax = line.xz[i * 2];
      const az = line.xz[i * 2 + 1];
      const bx = line.xz[(i + 1) * 2];
      const bz = line.xz[(i + 1) * 2 + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 1e-4) continue;
      const px = (-dz / len) * halfW;
      const pz = (dx / len) * halfW;
      const vNext = vCursor + len * uvVScale;

      const base = positions.length / 3;
      positions.push(
        ax - px, yElevation, az - pz,
        ax + px, yElevation, az + pz,
        bx + px, yElevation, bz + pz,
        bx - px, yElevation, bz - pz,
      );
      normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      uvs.push(0, vCursor, 1, vCursor, 1, vNext, 0, vNext);
      tangents.push(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      vCursor = vNext;

      if (thickness > 0) {
        const bottomY = yElevation - thickness;
        const sideBase = positions.length / 3;
        const nx1 = -px / halfW;
        const nz1 = -pz / halfW;
        positions.push(
          ax - px, bottomY, az - pz,
          bx - px, bottomY, bz - pz,
          bx - px, yElevation, bz - pz,
          ax - px, yElevation, az - pz,
        );
        normals.push(nx1, 0, nz1, nx1, 0, nz1, nx1, 0, nz1, nx1, 0, nz1);
        uvs.push(0, 0, 0, 0, 0, 0, 0, 0);
        tangents.push(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1);
        indices.push(sideBase, sideBase + 1, sideBase + 2, sideBase, sideBase + 2, sideBase + 3);

        const side2 = positions.length / 3;
        positions.push(
          bx + px, bottomY, bz + pz,
          ax + px, bottomY, az + pz,
          ax + px, yElevation, az + pz,
          bx + px, yElevation, bz + pz,
        );
        normals.push(-nx1, 0, -nz1, -nx1, 0, -nz1, -nx1, 0, -nz1, -nx1, 0, -nz1);
        uvs.push(0, 0, 0, 0, 0, 0, 0, 0);
        tangents.push(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1);
        indices.push(side2, side2 + 1, side2 + 2, side2, side2 + 2, side2 + 3);
      }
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
 * Stylized low-poly tropical street/park tree (trunk + 2-tier emerald canopy) resting on y = 0.
 */
export function createTreeGeometry(): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  const TRUNK: RgbColor = [0.38, 0.28, 0.20];
  const CANOPY_DARK: RgbColor = [0.22, 0.44, 0.24];
  const CANOPY_LIGHT: RgbColor = [0.30, 0.56, 0.30];

  appendColoredBox(positions, normals, colors, indices, 0, 0.22, 0, 0.14, 0.44, 0.14, TRUNK);
  appendColoredBox(positions, normals, colors, indices, 0, 0.58, 0, 0.68, 0.40, 0.68, CANOPY_DARK);
  appendColoredBox(positions, normals, colors, indices, 0.04, 0.86, -0.03, 0.46, 0.28, 0.46, CANOPY_LIGHT);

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
