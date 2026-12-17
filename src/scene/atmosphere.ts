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
    keyColor: [0.42, 0.56, 0.92],
    keyIntensity: 0.52,
    fillIntensity: 0.28,
    ambientIntensity: 0.42,
    skyTop: [0.05, 0.06, 0.11],
    skyBottom: [0.08, 0.09, 0.14],
    fogColor: [0.07, 0.075, 0.105],
    fogDensity: 0.00052,
    groundColor: [0.08, 0.085, 0.105],
    parkColor: [0.06, 0.12, 0.08],
    waterColor: [0.03, 0.08, 0.16],
    buildingColor: [0.17, 0.18, 0.24],
    roofColor: [0.14, 0.15, 0.20],
    roadColor: [0.18, 0.19, 0.23],
    daylight: 0.0,
  },
  {
    hour: 5.5,
    elevationDeg: 9,
    azimuthRad: 1.15,
    keyColor: [2.4, 1.35, 0.88],
    keyIntensity: 1.15,
    fillIntensity: 0.42,
    ambientIntensity: 0.62,
    skyTop: [0.32, 0.44, 0.68],
    skyBottom: [0.82, 0.66, 0.58],
    fogColor: [0.64, 0.58, 0.58],
    fogDensity: 0.00034,
    groundColor: [0.62, 0.60, 0.58],
    parkColor: [0.36, 0.54, 0.34],
    waterColor: [0.22, 0.38, 0.54],
    buildingColor: [0.82, 0.78, 0.76],
    roofColor: [0.76, 0.72, 0.70],
    roadColor: [0.48, 0.48, 0.50],
    daylight: 0.45,
  },
  {
    hour: 9.0,
    elevationDeg: 46,
    azimuthRad: 0.75,
    keyColor: [2.5, 2.45, 2.38],
    keyIntensity: 2.05,
    fillIntensity: 0.68,
    ambientIntensity: 0.96,
    skyTop: [0.74, 0.84, 0.96],
    skyBottom: [0.95, 0.96, 0.97],
    fogColor: [0.91, 0.93, 0.95],
    fogDensity: 0.00016,
    groundColor: [0.83, 0.84, 0.85],
    parkColor: [0.44, 0.68, 0.42],
    waterColor: [0.24, 0.48, 0.66],
    buildingColor: [0.96, 0.96, 0.97],
    roofColor: [0.92, 0.92, 0.93],
    roadColor: [0.74, 0.76, 0.78],
    daylight: 0.95,
  },
  {
    hour: 13.5,
    elevationDeg: 66,
    azimuthRad: 0.18,
    keyColor: [2.6, 2.58, 2.52],
    keyIntensity: 2.2,
    fillIntensity: 0.74,
    ambientIntensity: 1.02,
    skyTop: [0.72, 0.83, 0.96],
    skyBottom: [0.96, 0.96, 0.97],
    fogColor: [0.92, 0.94, 0.96],
    fogDensity: 0.00015,
    groundColor: [0.84, 0.85, 0.86],
    parkColor: [0.44, 0.70, 0.42],
    waterColor: [0.22, 0.48, 0.68],
    buildingColor: [0.97, 0.97, 0.98],
    roofColor: [0.93, 0.93, 0.94],
    roadColor: [0.76, 0.77, 0.80],
    daylight: 1.0,
  },
  {
    hour: 17.6,
    elevationDeg: 13,
    azimuthRad: -0.88,
    keyColor: [3.2, 1.72, 0.86],
    keyIntensity: 1.65,
    fillIntensity: 0.52,
    ambientIntensity: 0.76,
    skyTop: [0.24, 0.34, 0.58],
    skyBottom: [0.86, 0.62, 0.48],
    fogColor: [0.58, 0.48, 0.52],
    fogDensity: 0.00024,
    groundColor: [0.64, 0.60, 0.58],
    parkColor: [0.34, 0.52, 0.32],
    waterColor: [0.18, 0.34, 0.52],
    buildingColor: [0.88, 0.82, 0.78],
    roofColor: [0.82, 0.76, 0.72],
    roadColor: [0.52, 0.50, 0.52],
    daylight: 0.58,
  },
  {
    hour: 19.0,
    elevationDeg: 22,
    azimuthRad: -1.45,
    keyColor: [0.55, 0.68, 1.05],
    keyIntensity: 0.65,
    fillIntensity: 0.34,
    ambientIntensity: 0.48,
    skyTop: [0.06, 0.07, 0.13],
    skyBottom: [0.11, 0.12, 0.18],
    fogColor: [0.08, 0.085, 0.12],
    fogDensity: 0.00046,
    groundColor: [0.085, 0.09, 0.115],
    parkColor: [0.07, 0.14, 0.09],
    waterColor: [0.03, 0.08, 0.16],
    buildingColor: [0.18, 0.19, 0.24],
    roofColor: [0.15, 0.16, 0.21],
    roadColor: [0.18, 0.19, 0.23],
    daylight: 0.05,
  },
  {
    hour: 24.0,
    elevationDeg: 35,
    azimuthRad: -2.2,
    keyColor: [0.42, 0.56, 0.92],
    keyIntensity: 0.52,
    fillIntensity: 0.28,
    ambientIntensity: 0.42,
    skyTop: [0.05, 0.06, 0.11],
    skyBottom: [0.08, 0.09, 0.14],
    fogColor: [0.07, 0.075, 0.105],
    fogDensity: 0.00052,
    groundColor: [0.08, 0.085, 0.105],
    parkColor: [0.06, 0.12, 0.08],
    waterColor: [0.03, 0.08, 0.16],
    buildingColor: [0.17, 0.18, 0.24],
    roofColor: [0.14, 0.15, 0.20],
    roadColor: [0.18, 0.19, 0.23],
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

  const pointLights =
    nightFactor > 0.08
      ? [
          {
            position: [LANDMARK_81_POS.x, 38, LANDMARK_81_POS.z],
            color: [0.85, 0.92, 1.0],
            intensity: 80 * nightFactor,
            range: 95,
            radius: 1.5,
          },
          {
            position: [BITEXCO_POS.x, 22, BITEXCO_POS.z],
            color: [1.0, 0.72, 0.35],
            intensity: 55 * nightFactor,
            range: 70,
            radius: 1.2,
          },
          {
            position: [BASON_POS.x, 12, BASON_POS.z],
            color: [1.0, 0.78, 0.45],
            intensity: 45 * nightFactor,
            range: 65,
            radius: 1.0,
          },
          {
            position: [BENTHANH_POS.x, 7, BENTHANH_POS.z],
            color: [1.0, 0.85, 0.55],
            intensity: 38 * nightFactor,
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
        strength: 0.08 + nightFactor * 0.45,
        threshold: 0.94 - nightFactor * 0.24,
        radius: 0.65 + nightFactor * 0.45,
      },
      ambientOcclusion: 0.28 * daylight + 0.08,
      ambientOcclusionRadius: 3.5,
      saturation: 1.02 + nightFactor * 0.08,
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
