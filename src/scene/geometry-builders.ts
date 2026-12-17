export interface CrucibleGeometry {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

export interface ExtrudePolygonInput {
  xz: number[];
  height: number;
  baseY?: number;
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

/**
 * Extrudes many 2D footprint polygons into one merged static flat-shaded Crucible geometry.
 */
export function extrudePolygonsToGeometry(polygons: ExtrudePolygonInput[]): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (const poly of polygons) {
    if (poly.xz.length < 6 || poly.height <= 0) continue;
    const { pointsXZ, triangles } = triangulateXZ(poly.xz);
    const pointCount = Math.floor(pointsXZ.length / 2);
    const baseY = poly.baseY ?? 0;
    const topY = baseY + poly.height;

    // Roof cap (+Y normal)
    for (let i = 0; i < triangles.length; i += 3) {
      const i0 = triangles[i];
      const i1 = triangles[i + 1];
      const i2 = triangles[i + 2];
      pushTriangle(
        positions,
        normals,
        indices,
        pointsXZ[i0 * 2],
        topY,
        pointsXZ[i0 * 2 + 1],
        pointsXZ[i1 * 2],
        topY,
        pointsXZ[i1 * 2 + 1],
        pointsXZ[i2 * 2],
        topY,
        pointsXZ[i2 * 2 + 1],
        0,
        1,
        0,
      );
    }

    // Perimeter walls (outward normals)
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
      // Positive area orientation in (x, z) -> outward normal is (dz, 0, -dx) / len
      const nx = dz / edgeLen;
      const nz = -dx / edgeLen;

      const base = positions.length / 3;
      positions.push(
        ax, baseY, az,
        bx, baseY, bz,
        bx, topY, bz,
        ax, topY, az,
      );
      normals.push(
        nx, 0, nz,
        nx, 0, nz,
        nx, 0, nz,
        nx, 0, nz,
      );
      indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}

/**
 * Triangulates flat water polygons at a fixed Y elevation.
 */
export function buildFlatPolygonsGeometry(polygonsXZ: number[][], yElevation: number): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (const poly of polygonsXZ) {
    if (poly.length < 6) continue;
    const { pointsXZ, triangles } = triangulateXZ(poly);
    for (let i = 0; i < triangles.length; i += 3) {
      const i0 = triangles[i];
      const i1 = triangles[i + 1];
      const i2 = triangles[i + 2];
      pushTriangle(
        positions,
        normals,
        indices,
        pointsXZ[i0 * 2],
        yElevation,
        pointsXZ[i0 * 2 + 1],
        pointsXZ[i1 * 2],
        yElevation,
        pointsXZ[i1 * 2 + 1],
        pointsXZ[i2 * 2],
        yElevation,
        pointsXZ[i2 * 2 + 1],
        0,
        1,
        0,
      );
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}

/**
 * Builds flat road / river / route ribbons at a fixed Y elevation.
 */
export function buildRibbonsGeometry(
  polylines: Array<{ xz: number[]; width: number }>,
  yElevation: number,
  thickness = 0,
): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (const line of polylines) {
    const count = Math.floor(line.xz.length / 2);
    if (count < 2) continue;
    const halfW = line.width * 0.5;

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

      const base = positions.length / 3;
      positions.push(
        ax - px, yElevation, az - pz,
        ax + px, yElevation, az + pz,
        bx + px, yElevation, bz + pz,
        bx - px, yElevation, bz - pz,
      );
      normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);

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
        indices.push(sideBase, sideBase + 1, sideBase + 2, sideBase, sideBase + 2, sideBase + 3);

        const side2 = positions.length / 3;
        positions.push(
          bx + px, bottomY, bz + pz,
          ax + px, bottomY, az + pz,
          ax + px, yElevation, az + pz,
          bx + px, yElevation, bz + pz,
        );
        normals.push(-nx1, 0, -nz1, -nx1, 0, -nz1, -nx1, 0, -nz1, -nx1, 0, -nz1);
        indices.push(side2, side2 + 1, side2 + 2, side2, side2 + 2, side2 + 3);
      }
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}

function appendScaledBox(
  positions: number[],
  normals: number[],
  indices: number[],
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const faces: Array<{ verts: number[][]; normal: [number, number, number] }> = [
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
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

/**
 * Creates a stylized city bus oriented along +X (forward nose at +X).
 * Sized ~2.2 x 0.72 x 0.92 world units so buses stay crisp and legible at city scale.
 */
export function createBusGeometry(): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  // Main lower coach body
  appendScaledBox(positions, normals, indices, 0, 0.34, 0, 2.2, 0.54, 0.92);
  // Roof AC pod / upper deck accent for unmistakable bus silhouette
  appendScaledBox(positions, normals, indices, -0.1, 0.66, 0, 1.35, 0.14, 0.64);
  // Forward nose visor
  appendScaledBox(positions, normals, indices, 0.85, 0.62, 0, 0.35, 0.08, 0.84);
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}

/**
 * Creates a sleek 3-car Metro Line 1 train oriented along +X.
 */
export function createMetroTrainGeometry(): CrucibleGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  appendScaledBox(positions, normals, indices, -2.5, 0.42, 0, 2.1, 0.68, 0.96);
  appendScaledBox(positions, normals, indices, 0, 0.42, 0, 2.1, 0.68, 0.96);
  appendScaledBox(positions, normals, indices, 2.5, 0.42, 0, 2.1, 0.68, 0.96);
  // Roof connectors
  appendScaledBox(positions, normals, indices, 0, 0.78, 0, 6.2, 0.12, 0.56);
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}
