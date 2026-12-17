// Real-time Vietnam (UTC+7) day/dusk/night atmosphere interpolation for Crucible.

import { latLngToWorld } from '../shared/geo.js';

export interface SaigonAtmosphereSnapshot {
  hour: number;
  uiTheme: 'light' | 'dark';
  daylight: number;
  nightFactor: number;
  environment: Record<string, unknown>;
  effects: Record<string, unknown>;
  groundColor: [number, number, number];
  parkColor: [number, number, number];
  waterColor: [number, number, number];
  buildingColor: [number, number, number];
  roofColor: [number, number, number];
  roadColor: [number, number, number];
  roadEmission: number;
  buildingWindowEmission: number;
  clearColor: [number, number, number];
}

interface SolarKeyframe {
  hour: number;
  elevationDeg: number;
  azimuthRad: number;
  keyColor: [number, number, number];
  keyIntensity: number;
  fillIntensity: number;
  ambientIntensity: number;
  skyTop: [number, number, number];
  skyBottom: [number, number, number];
  fogColor: [number, number, number];
  fogDensity: number;
  groundColor: [number, number, number];
  parkColor: [number, number, number];
  waterColor: [number, number, number];
  buildingColor: [number, number, number];
  roofColor: [number, number, number];
  roadColor: [number, number, number];
  daylight: number;
}

const KEYFRAMES: readonly SolarKeyframe[] = [
  {
    hour: 0.0,
    elevationDeg: 35,
    azimuthRad: -2.2,
    keyColor: [0.65, 0.80, 1.15],
    keyIntensity: 0.78,
    fillIntensity: 0.36,
    ambientIntensity: 0.54,
    skyTop: [0.03, 0.05, 0.12],
    skyBottom: [0.08, 0.11, 0.19],
    fogColor: [0.05, 0.07, 0.12],
    fogDensity: 0.00046,
    groundColor: [0.12, 0.14, 0.18],
    parkColor: [0.09, 0.18, 0.12],
    waterColor: [0.04, 0.12, 0.22],
    buildingColor: [0.24, 0.26, 0.33],
    roofColor: [0.18, 0.20, 0.26],
    roadColor: [0.24, 0.26, 0.32],
    daylight: 0.0,
  },
  {
    hour: 5.5,
    elevationDeg: 9,
    azimuthRad: 1.15,
    keyColor: [2.6, 1.45, 0.92],
    keyIntensity: 1.35,
    fillIntensity: 0.45,
    ambientIntensity: 0.64,
    skyTop: [0.24, 0.42, 0.72],
    skyBottom: [0.86, 0.66, 0.54],
    fogColor: [0.64, 0.58, 0.58],
    fogDensity: 0.00042,
    groundColor: [0.64, 0.61, 0.58],
    parkColor: [0.34, 0.54, 0.34],
    waterColor: [0.18, 0.38, 0.54],
    buildingColor: [0.85, 0.80, 0.77],
    roofColor: [0.78, 0.73, 0.70],
    roadColor: [0.50, 0.50, 0.52],
    daylight: 0.48,
  },
  {
    hour: 9.0,
    elevationDeg: 46,
    azimuthRad: 0.75,
    keyColor: [1.35, 1.28, 1.18],
    keyIntensity: 1.48,
    fillIntensity: 0.36,
    ambientIntensity: 0.56,
    skyTop: [0.38, 0.63, 0.94],
    skyBottom: [0.92, 0.95, 0.98],
    fogColor: [0.88, 0.92, 0.96],
    fogDensity: 0.00032,
    groundColor: [0.68, 0.67, 0.62],
    parkColor: [0.28, 0.50, 0.28],
    waterColor: [0.11, 0.38, 0.54],
    buildingColor: [0.85, 0.84, 0.81],
    roofColor: [0.76, 0.75, 0.73],
    roadColor: [0.46, 0.48, 0.52],
    daylight: 0.96,
  },
  {
    hour: 13.5,
    elevationDeg: 66,
    azimuthRad: 0.18,
    keyColor: [1.35, 1.28, 1.18],
    keyIntensity: 1.55,
    fillIntensity: 0.36,
    ambientIntensity: 0.60,
    skyTop: [0.36, 0.62, 0.94],
    skyBottom: [0.92, 0.95, 0.98],
    fogColor: [0.88, 0.92, 0.96],
    fogDensity: 0.00030,
    groundColor: [0.68, 0.67, 0.62],
    parkColor: [0.28, 0.50, 0.28],
    waterColor: [0.11, 0.38, 0.54],
    buildingColor: [0.85, 0.84, 0.81],
    roofColor: [0.76, 0.75, 0.73],
    roadColor: [0.46, 0.48, 0.52],
    daylight: 1.0,
  },
  {
    hour: 17.6,
    elevationDeg: 13,
    azimuthRad: -0.98,
    keyColor: [2.05, 1.28, 0.76],
    keyIntensity: 1.65,
    fillIntensity: 0.44,
    ambientIntensity: 0.58,
    skyTop: [0.15, 0.27, 0.54],
    skyBottom: [0.86, 0.55, 0.40],
    fogColor: [0.56, 0.44, 0.46],
    fogDensity: 0.00036,
    groundColor: [0.58, 0.54, 0.50],
    parkColor: [0.26, 0.44, 0.30],
    waterColor: [0.10, 0.30, 0.46],
    buildingColor: [0.86, 0.80, 0.76],
    roofColor: [0.74, 0.69, 0.66],
    roadColor: [0.42, 0.42, 0.46],
    daylight: 0.62,
  },
  {
    hour: 18.35,
    elevationDeg: 5,
    azimuthRad: -1.32,
    keyColor: [1.45, 0.92, 0.78],
    keyIntensity: 0.85,
    fillIntensity: 0.40,
    ambientIntensity: 0.56,
    skyTop: [0.09, 0.14, 0.29],
    skyBottom: [0.34, 0.28, 0.38],
    fogColor: [0.18, 0.18, 0.26],
    fogDensity: 0.00044,
    groundColor: [0.22, 0.24, 0.31],
    parkColor: [0.14, 0.26, 0.20],
    waterColor: [0.06, 0.16, 0.28],
    buildingColor: [0.46, 0.48, 0.56],
    roofColor: [0.38, 0.40, 0.48],
    roadColor: [0.28, 0.29, 0.35],
    daylight: 0.22,
  },
  {
    hour: 19.5,
    elevationDeg: 22,
    azimuthRad: -1.60,
    keyColor: [0.65, 0.80, 1.15],
    keyIntensity: 0.78,
    fillIntensity: 0.36,
    ambientIntensity: 0.54,
    skyTop: [0.03, 0.05, 0.12],
    skyBottom: [0.08, 0.11, 0.19],
    fogColor: [0.05, 0.07, 0.12],
    fogDensity: 0.00046,
    groundColor: [0.12, 0.14, 0.18],
    parkColor: [0.09, 0.18, 0.12],
    waterColor: [0.04, 0.12, 0.22],
    buildingColor: [0.24, 0.26, 0.33],
    roofColor: [0.18, 0.20, 0.26],
    roadColor: [0.24, 0.26, 0.32],
    daylight: 0.04,
  },
  {
    hour: 24.0,
    elevationDeg: 35,
    azimuthRad: -2.2,
    keyColor: [0.65, 0.80, 1.15],
    keyIntensity: 0.78,
    fillIntensity: 0.36,
    ambientIntensity: 0.54,
    skyTop: [0.03, 0.05, 0.12],
    skyBottom: [0.08, 0.11, 0.19],
    fogColor: [0.05, 0.07, 0.12],
    fogDensity: 0.00046,
    groundColor: [0.12, 0.14, 0.18],
    parkColor: [0.09, 0.18, 0.12],
    waterColor: [0.04, 0.12, 0.22],
    buildingColor: [0.24, 0.26, 0.33],
    roofColor: [0.18, 0.20, 0.26],
    roadColor: [0.24, 0.26, 0.32],
    daylight: 0.0,
  },
];

function lerp(first: number, second: number, t: number): number {
  return first + (second - first) * t;
}

function lerp3(first: [number, number, number], second: [number, number, number], t: number): [number, number, number] {
  return [lerp(first[0], second[0], t), lerp(first[1], second[1], t), lerp(first[2], second[2], t)];
}

const LANDMARK_81_POS = latLngToWorld(10.7949, 106.7219);
const BITEXCO_POS = latLngToWorld(10.7716, 106.7044);
const BASON_POS = latLngToWorld(10.7815, 106.7094);
const BENTHANH_POS = latLngToWorld(10.7725, 106.6980);

export function resolveSaigonAtmosphere(rawHour: number): SaigonAtmosphereSnapshot {
  const hour = ((rawHour % 24) + 24) % 24;
  let previous = KEYFRAMES[0];
  let next = KEYFRAMES[KEYFRAMES.length - 1];
  for (let i = 0; i < KEYFRAMES.length - 1; i++) {
    if (hour >= KEYFRAMES[i].hour && hour <= KEYFRAMES[i + 1].hour) {
      previous = KEYFRAMES[i];
      next = KEYFRAMES[i + 1];
      break;
    }
  }
  const span = Math.max(1e-4, next.hour - previous.hour);
  const t = Math.max(0, Math.min(1, (hour - previous.hour) / span));

  const elevRad = (lerp(previous.elevationDeg, next.elevationDeg, t) * Math.PI) / 180;
  const azimRad = lerp(previous.azimuthRad, next.azimuthRad, t);
  const cosElev = Math.cos(elevRad);
  const lightDirection: [number, number, number] = [
    Math.sin(azimRad) * cosElev,
    Math.sin(elevRad),
    Math.cos(azimRad) * cosElev,
  ];

  const daylight = lerp(previous.daylight, next.daylight, t);
  const nightFactor = Math.max(0, Math.min(1, 1 - daylight * 1.4));
  const uiTheme: 'light' | 'dark' = daylight >= 0.35 ? 'light' : 'dark';

  const skyTop = lerp3(previous.skyTop, next.skyTop, t);
  const skyBottom = lerp3(previous.skyBottom, next.skyBottom, t);
  const fogColor = lerp3(previous.fogColor, next.fogColor, t);

  const duskGlowStrength = hour >= 17.5 || hour <= 5.5 ? Math.max(nightFactor, 0.45) : nightFactor;
  const pointLights =
    duskGlowStrength > 0.05
      ? [
          {
            position: [LANDMARK_81_POS.x, 38, LANDMARK_81_POS.z],
            color: [0.85, 0.92, 1.0],
            intensity: 80 * duskGlowStrength,
            range: 95,
            radius: 1.5,
          },
          {
            position: [BITEXCO_POS.x, 22, BITEXCO_POS.z],
            color: [1.0, 0.72, 0.35],
            intensity: 55 * duskGlowStrength,
            range: 70,
            radius: 1.2,
          },
          {
            position: [BASON_POS.x, 12, BASON_POS.z],
            color: [1.0, 0.78, 0.45],
            intensity: 48 * duskGlowStrength,
            range: 65,
            radius: 1.0,
          },
          {
            position: [BENTHANH_POS.x, 7, BENTHANH_POS.z],
            color: [1.0, 0.85, 0.55],
            intensity: 40 * duskGlowStrength,
            range: 55,
            radius: 1.0,
          },
        ]
      : [];

  return {
    hour,
    uiTheme,
    daylight,
    nightFactor,
    environment: {
      lightDirection,
      keyColor: lerp3(previous.keyColor, next.keyColor, t),
      keyIntensity: lerp(previous.keyIntensity, next.keyIntensity, t),
      fillColor: [0.92, 0.94, 0.98],
      fillIntensity: lerp(previous.fillIntensity, next.fillIntensity, t),
      ambientColor: {
        sky: skyTop,
        ground: lerp3(previous.groundColor, next.groundColor, t),
      },
      ambientIntensity: lerp(previous.ambientIntensity, next.ambientIntensity, t),
      ambientMix: 0.78,
      skyTop,
      skyBottom,
      fogColor,
      fogDensity: lerp(previous.fogDensity, next.fogDensity, t),
      daylight,
      pointLights,
    },
    effects: {
      bloom: {
        strength: 0.04 + nightFactor * 0.22,
        threshold: 1.05 - nightFactor * 0.08,
        radius: 0.50 + nightFactor * 0.25,
      },
      ambientOcclusion: 0.42 * daylight + 0.14,
      ambientOcclusionRadius: 4.2,
      saturation: 1.08 + nightFactor * 0.06,
    },
    groundColor: lerp3(previous.groundColor, next.groundColor, t),
    parkColor: lerp3(previous.parkColor, next.parkColor, t),
    waterColor: lerp3(previous.waterColor, next.waterColor, t),
    buildingColor: lerp3(previous.buildingColor, next.buildingColor, t),
    roofColor: lerp3(previous.roofColor, next.roofColor, t),
    roadColor: lerp3(previous.roadColor, next.roadColor, t),
    roadEmission: nightFactor * 0.48,
    buildingWindowEmission: nightFactor * 1.15,
    clearColor: fogColor,
  };
}
