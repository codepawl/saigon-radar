// Zero-network procedural RGBA texture maps for Crucible PBR materials.

export interface CrucibleTextureDescriptor {
  image: HTMLCanvasElement;
  colorSpace: 'srgb' | 'linear';
  wrapS?: number;
  wrapT?: number;
}

const CLAMP_TO_EDGE = 33071;

export function loadImageTexture(url: string): Promise<CrucibleTextureDescriptor | null> {
  return new Promise(resolveLoad => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const maxEdge = 2048;
      const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const width = Math.max(1, Math.round((img.naturalWidth || 512) * scale));
      const height = Math.max(1, Math.round((img.naturalHeight || 512) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) {
        resolveLoad(null);
        return;
      }
      context.drawImage(img, 0, 0, width, height);
      resolveLoad({
        image: canvas,
        colorSpace: 'srgb',
        wrapS: CLAMP_TO_EDGE,
        wrapT: CLAMP_TO_EDGE,
      });
    };
    img.onerror = () => resolveLoad(null);
    img.src = url;
  });
}

function toCanvasImage(data: Uint8Array, size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const imageData = context.createImageData(size, size);
    imageData.data.set(data);
    context.putImageData(imageData, 0, 0);
  }
  return canvas;
}

export interface BuildingTextureSet {
  map: CrucibleTextureDescriptor;
  emissiveMap: CrucibleTextureDescriptor;
  normalMap: CrucibleTextureDescriptor;
}

function hash2D(x: number, y: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * Generates a tileable 512x512 multi-story architectural facade texture set:
 * 8 stories vertically x 12 window bays horizontally.
 */
export function createBuildingFacadeTextures(): BuildingTextureSet {
  const size = 512;
  const baseData = new Uint8Array(size * size * 4);
  const emissiveData = new Uint8Array(size * size * 4);
  const heightField = new Float32Array(size * size);

  const stories = 8;
  const bays = 12;
  const storyPx = size / stories; // 64
  const bayPx = size / bays; // 42.67

  for (let y = 0; y < size; y++) {
    const storyIdx = Math.floor(y / storyPx);
    const localY = (y % storyPx) / storyPx; // 0..1 within one floor
    const isWindowBandY = localY >= 0.22 && localY <= 0.78;
    const isSlabShadow = localY < 0.08 || localY > 0.94;

    for (let x = 0; x < size; x++) {
      const bayIdx = Math.floor(x / bayPx);
      const localX = (x % bayPx) / bayPx; // 0..1 within one bay
      const isWindowSpanX = localX >= 0.18 && localX <= 0.82;
      const isWindow = isWindowBandY && isWindowSpanX;

      const pixelOffset = (y * size + x) * 4;
      const pixelSeed = hash2D(x * 0.35, y * 0.35);
      const cellSeed = hash2D(bayIdx + storyIdx * 31, storyIdx * 17 + bayIdx * 7);

      if (isWindow) {
        // Reflective urban glass window with subtle interior tint variation
        const skyShade = 0.78 + 0.22 * (1 - localY);
        const glassBase = 115 + cellSeed * 35;
        baseData[pixelOffset] = clampByte(glassBase * 0.88 * skyShade);
        baseData[pixelOffset + 1] = clampByte(glassBase * 0.96 * skyShade);
        baseData[pixelOffset + 2] = clampByte(glassBase * 1.08 * skyShade);
        baseData[pixelOffset + 3] = 255;

        // Recessed window depth for normal map
        heightField[y * size + x] = 0.22;

        // ~46% of windows glow warmly or crisply at night
        if (cellSeed > 0.54) {
          const glowStrength = 0.55 + (cellSeed - 0.54) * 0.95;
          if (cellSeed > 0.84) {
            // Cool daylight office LED
            emissiveData[pixelOffset] = clampByte(190 * glowStrength);
            emissiveData[pixelOffset + 1] = clampByte(220 * glowStrength);
            emissiveData[pixelOffset + 2] = clampByte(255 * glowStrength);
          } else if (cellSeed > 0.68) {
            // Warm residential amber
            emissiveData[pixelOffset] = clampByte(255 * glowStrength);
            emissiveData[pixelOffset + 1] = clampByte(214 * glowStrength);
            emissiveData[pixelOffset + 2] = clampByte(142 * glowStrength);
          } else {
            // Soft warm white
            emissiveData[pixelOffset] = clampByte(242 * glowStrength);
            emissiveData[pixelOffset + 1] = clampByte(236 * glowStrength);
            emissiveData[pixelOffset + 2] = clampByte(218 * glowStrength);
          }
        } else {
          emissiveData[pixelOffset] = 8;
          emissiveData[pixelOffset + 1] = 10;
          emissiveData[pixelOffset + 2] = 14;
        }
        emissiveData[pixelOffset + 3] = 255;
      } else {
        // Concrete/plaster spandrel & mullions (tinted cleanly by geometry vertexColors)
        const noise = (pixelSeed - 0.5) * 14;
        const slabFactor = isSlabShadow ? 0.84 : 1.0;
        const wallValue = clampByte((224 + noise) * slabFactor);
        baseData[pixelOffset] = wallValue;
        baseData[pixelOffset + 1] = wallValue;
        baseData[pixelOffset + 2] = clampByte(wallValue * 0.99);
        baseData[pixelOffset + 3] = 255;

        heightField[y * size + x] = isSlabShadow ? 0.88 : 0.96;

        emissiveData[pixelOffset] = 0;
        emissiveData[pixelOffset + 1] = 0;
        emissiveData[pixelOffset + 2] = 0;
        emissiveData[pixelOffset + 3] = 255;
      }
    }
  }

  const normalData = buildNormalBytesFromHeight(heightField, size, 2.8);

  return {
    map: { image: toCanvasImage(baseData, size), colorSpace: 'srgb' },
    emissiveMap: { image: toCanvasImage(emissiveData, size), colorSpace: 'srgb' },
    normalMap: { image: toCanvasImage(normalData, size), colorSpace: 'linear' },
  };
}

/**
 * Generates a 256x256 tileable Saigon asphalt street map:
 * u across road width (pale curb sidewalks at edges, dashed center lane line), v along length.
 */
export function createRoadTextures(): { map: CrucibleTextureDescriptor; emissiveMap: CrucibleTextureDescriptor } {
  const size = 256;
  const baseData = new Uint8Array(size * size * 4);
  const emissiveData = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    const vNorm = y / size;
    const isDash = vNorm < 0.45;
    for (let x = 0; x < size; x++) {
      const uNorm = x / size;
      const pixelOffset = (y * size + x) * 4;
      const grain = (hash2D(x * 0.8, y * 0.8) - 0.5) * 18;

      const isCurb = uNorm < 0.10 || uNorm > 0.90;
      const isCenterLine = isDash && Math.abs(uNorm - 0.5) < 0.022;
      const isEdgeLine = Math.abs(uNorm - 0.13) < 0.015 || Math.abs(uNorm - 0.87) < 0.015;

      if (isCurb) {
        const curbVal = clampByte(192 + grain * 0.6);
        baseData[pixelOffset] = curbVal;
        baseData[pixelOffset + 1] = curbVal;
        baseData[pixelOffset + 2] = clampByte(curbVal * 0.98);
        baseData[pixelOffset + 3] = 255;

        emissiveData[pixelOffset] = 65;
        emissiveData[pixelOffset + 1] = 50;
        emissiveData[pixelOffset + 2] = 32;
        emissiveData[pixelOffset + 3] = 255;
      } else if (isCenterLine || isEdgeLine) {
        baseData[pixelOffset] = 236;
        baseData[pixelOffset + 1] = 234;
        baseData[pixelOffset + 2] = 224;
        baseData[pixelOffset + 3] = 255;

        emissiveData[pixelOffset] = 140;
        emissiveData[pixelOffset + 1] = 112;
        emissiveData[pixelOffset + 2] = 68;
        emissiveData[pixelOffset + 3] = 255;
      } else {
        const asphalt = clampByte(126 + grain);
        baseData[pixelOffset] = asphalt;
        baseData[pixelOffset + 1] = clampByte(asphalt * 1.01);
        baseData[pixelOffset + 2] = clampByte(asphalt * 1.04);
        baseData[pixelOffset + 3] = 255;

        emissiveData[pixelOffset] = 44;
        emissiveData[pixelOffset + 1] = 34;
        emissiveData[pixelOffset + 2] = 24;
        emissiveData[pixelOffset + 3] = 255;
      }
    }
  }

  return {
    map: { image: toCanvasImage(baseData, size), colorSpace: 'srgb' },
    emissiveMap: { image: toCanvasImage(emissiveData, size), colorSpace: 'srgb' },
  };
}

/**
 * Generates an isotropic organic micro-ripple normal map for the Saigon River (zero stripe bands).
 */
export function createWaterNormalTexture(): CrucibleTextureDescriptor {
  const size = 256;
  const heightField = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const ny = (y / size) * Math.PI * 2;
    for (let x = 0; x < size; x++) {
      const nx = (x / size) * Math.PI * 2;
      // Superpose multi-angle isotropic sinusoids so wavelets never look corrugated
      const wave =
        Math.sin(nx * 3 + ny * 2) * 0.25 +
        Math.cos(nx * 5 - ny * 4 + 1.1) * 0.22 +
        Math.sin(nx * 7 + ny * 9 + 2.4) * 0.16 +
        Math.cos(nx * 11 - ny * 7 + 0.5) * 0.12 +
        (hash2D(x * 0.5, y * 0.5) - 0.5) * 0.08;
      heightField[y * size + x] = 0.5 + wave * 0.35;
    }
  }

  const normalData = buildNormalBytesFromHeight(heightField, size, 1.9);
  return {
    image: toCanvasImage(normalData, size),
    colorSpace: 'linear',
  };
}

function buildNormalBytesFromHeight(heightField: Float32Array, size: number, strength: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const yPrev = (y - 1 + size) % size;
    const yNext = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xPrev = (x - 1 + size) % size;
      const xNext = (x + 1) % size;

      const dX = (heightField[y * size + xNext] - heightField[y * size + xPrev]) * strength;
      const dY = (heightField[yNext * size + x] - heightField[yPrev * size + x]) * strength;

      const nx = -dX;
      const ny = -dY;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);

      const pixelOffset = (y * size + x) * 4;
      out[pixelOffset] = clampByte((nx * invLen * 0.5 + 0.5) * 255);
      out[pixelOffset + 1] = clampByte((ny * invLen * 0.5 + 0.5) * 255);
      out[pixelOffset + 2] = clampByte((nz * invLen * 0.5 + 0.5) * 255);
      out[pixelOffset + 3] = 255;
    }
  }
  return out;
}
