import { buildCumulativeDistances, latLngToWorld } from '../shared/geo.js';
import { getMetroWorldTrack, type MetroTrainState } from '../shared/metro.js';
import { classifyBusLivery, splitPolylineAtDistance } from '../shared/route-analytics.js';
import type { IncomingBusArrival } from '../shared/stop-wait.js';
import type { InterpolatedBus } from '../scene/fleet-interpolator.js';
import type { CityStaticData, EbmsStaticData, LayerVisibility, SelectedEntity, StopData } from '../scene/radar-scene.js';
import { trafficSeverityColor, type LiveTrafficRibbon, type TrafficHotspot } from '../scene/traffic-flow.js';

interface MappedStopEntry {
  stop: StopData;
  routeCount: number;
}

interface BoundedShape {
  xz: readonly number[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  kind?: number;
}

export interface TacticalRadarFrameInput {
  buses: readonly InterpolatedBus[];
  trains: readonly MetroTrainState[];
  trafficRibbons: readonly LiveTrafficRibbon[];
  hotspots: readonly TrafficHotspot[];
  selection: SelectedEntity | null;
  layers: LayerVisibility;
  selectedRouteId: number | null;
  selectedRouteVariantId: number | null;
  followPlate: string | null;
  stopArrivals?: readonly IncomingBusArrival[];
  pinnedStopIds?: ReadonlySet<number>;
  userLocation?: { x: number; z: number } | null;
}

export type TacticalPickResult =
  | { kind: 'bus'; plate: string }
  | { kind: 'metro'; trainId: string }
  | { kind: 'hotspot'; hotspotId: string }
  | { kind: 'stop'; stopId: number }
  | null;

interface HitTarget {
  kind: 'bus' | 'metro' | 'hotspot' | 'stop';
  id: string;
  screenX: number;
  screenY: number;
  radius: number;
}

export interface RegionStaticData {
  waterPolys: number[][];
  waterways: number[][];
  landZones: number[][];
  roads: Array<{ k: number; xz: number[] }>;
}

interface DistrictLabel {
  label: string;
  x: number;
  z: number;
  minZoom: number;
  maxZoom?: number;
  kind: 'district' | 'water' | 'landmark';
}

interface CongestionRoadSegment {
  roadShapeIndex: number;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  directionX: number;
  directionZ: number;
}

interface SnappedCongestionRoad {
  shape: BoundedShape;
  severity: 'busy' | 'congested';
}

export type RadarThemeMode = 'light' | 'dark';

interface RadarThemePalette {
  landBg: string;
  gridStroke: string;
  regionPark: string;
  coreZones: Record<number, string>;
  waterFill: string;
  waterEdge: string;
  waterwayStroke: string;
  roadHighway: string;
  roadHighwayCasing: string;
  roadPrimary: string;
  roadSecondary: string;
  roadTertiary: string;
  coreArterial: string;
  coreArterialOutline: string;
  coreBusway: string;
  coreSecondary: string;
  coreSecondaryCasing: string;
  coreResidential: string;
  coreResidentialFill: string;
  coreLocal: string;
  buildingFill: string;
  bridgeDeck: string;
  bridgeRail: string;
  tunnelStroke: string;
  corridorBackdrop: string;
  metroLine: string;
  metroLineDim: string;
  metroTick: string;
  stationFill: string;
  stationStroke: string;
  selectedPassed: string;
  selectedHaloFill: string;
  selectedHaloStroke: string;
  labelDistrict: string;
  labelDistrictHalo: string;
  labelWater: string;
  labelLandmark: string;
  labelLandmarkHalo: string;
  pillBg: string;
  pillFg: string;
  pillBorder: string;
  vehicleShadow: string;
  windshield: string;
  nightHeadlight: string | null;
  congested: string;
  busy: string;
  stopWait: string;
  stopDefaultFill: string;
  stopDefaultStroke: string;
  pinnedStopFill: string;
  pinnedStopStroke: string;
}

const THEME_PALETTES: Record<RadarThemeMode, RadarThemePalette> = {
  light: {
    landBg: '#F4F0E4',
    gridStroke: 'rgba(122, 162, 196, 0.14)',
    regionPark: '#CFE3C1',
    coreZones: {
      0: '#CFE3C1',
      1: '#EAE4D5',
      2: '#EEE9DB',
      3: '#EFEBE0',
      4: '#ECE7D9',
    },
    waterFill: '#9CD0E6',
    waterEdge: '#77B0CA',
    waterwayStroke: '#9CD0E6',
    roadHighway: '#FFFFFF',
    roadHighwayCasing: '#BFB59E',
    roadPrimary: '#CFC6B0',
    roadSecondary: '#DBD3BE',
    roadTertiary: '#DFD8C4',
    coreArterial: '#FFFFFF',
    coreArterialOutline: '#B9AF97',
    coreBusway: '#FAF6E8',
    coreSecondary: '#FCFBF7',
    coreSecondaryCasing: '#C8BFA8',
    coreResidential: '#D5CCB6',
    coreResidentialFill: '#FAF8F1',
    coreLocal: '#CFC6B2',
    buildingFill: '#E6DFCE',
    bridgeDeck: '#FFFFFF',
    bridgeRail: '#59544D',
    tunnelStroke: '#B8AE97',
    corridorBackdrop: 'rgba(43, 38, 38, 0.08)',
    metroLine: '#1E63C6',
    metroLineDim: 'rgba(30, 99, 198, 0.24)',
    metroTick: 'rgba(255, 255, 255, 0.58)',
    stationFill: '#FFFFFF',
    stationStroke: '#2B2626',
    selectedPassed: 'rgba(43, 38, 38, 0.24)',
    selectedHaloFill: 'rgba(244, 240, 228, 0.88)',
    selectedHaloStroke: '#2B2626',
    labelDistrict: '#5C564C',
    labelDistrictHalo: 'rgba(244, 240, 228, 0.90)',
    labelWater: '#4F82A4',
    labelLandmark: '#2B2626',
    labelLandmarkHalo: 'rgba(244, 240, 228, 0.92)',
    pillBg: '#2B2626',
    pillFg: '#FAF8F2',
    pillBorder: 'rgba(43, 38, 38, 0.24)',
    vehicleShadow: 'rgba(43, 38, 38, 0.22)',
    windshield: '#2B2626',
    nightHeadlight: null,
    congested: '#D84840',
    busy: '#DF8F2A',
    stopWait: '#1F9D55',
    stopDefaultFill: '#FFFFFF',
    stopDefaultStroke: '#2B2626',
    pinnedStopFill: '#F29F2E',
    pinnedStopStroke: '#2B2626',
  },
  dark: {
    landBg: '#1E232B',
    gridStroke: 'rgba(255, 255, 255, 0.045)',
    regionPark: '#172027',
    coreZones: {
      0: '#1A2B28',
      1: '#232A35',
      2: '#212732',
      3: '#1F252F',
      4: '#202630',
    },
    waterFill: '#324B64',
    waterEdge: '#476888',
    waterwayStroke: '#324B64',
    roadHighway: '#4F5C72',
    roadHighwayCasing: '#2A313E',
    roadPrimary: '#3D485C',
    roadSecondary: '#313A4B',
    roadTertiary: '#2B3343',
    coreArterial: '#4F5C73',
    coreArterialOutline: '#262D3A',
    coreBusway: '#47556B',
    coreSecondary: '#3E495D',
    coreSecondaryCasing: '#282F3C',
    coreResidential: '#313A4C',
    coreResidentialFill: '#353F52',
    coreLocal: '#323C4E',
    buildingFill: '#272E3D',
    bridgeDeck: '#4B576B',
    bridgeRail: '#8E99AA',
    tunnelStroke: '#4D5B72',
    corridorBackdrop: 'rgba(243, 240, 232, 0.08)',
    metroLine: '#3A86E8',
    metroLineDim: 'rgba(58, 134, 232, 0.26)',
    metroTick: 'rgba(243, 240, 232, 0.44)',
    stationFill: '#1C212A',
    stationStroke: '#F3F0E8',
    selectedPassed: 'rgba(243, 240, 232, 0.28)',
    selectedHaloFill: 'rgba(30, 35, 43, 0.84)',
    selectedHaloStroke: '#F3F0E8',
    labelDistrict: '#A7B1C2',
    labelDistrictHalo: 'rgba(30, 35, 43, 0.88)',
    labelWater: '#7FA3C4',
    labelLandmark: '#F3F0E8',
    labelLandmarkHalo: 'rgba(30, 35, 43, 0.90)',
    pillBg: '#F3F0E8',
    pillFg: '#1E232B',
    pillBorder: 'rgba(243, 240, 232, 0.25)',
    vehicleShadow: 'rgba(0, 0, 0, 0.34)',
    windshield: '#141922',
    nightHeadlight: 'rgba(255, 238, 190, 0.24)',
    congested: '#EF5B52',
    busy: '#F2A33A',
    stopWait: '#2EBD6B',
    stopDefaultFill: '#1C212A',
    stopDefaultStroke: '#F3F0E8',
    pinnedStopFill: '#F29F2E',
    pinnedStopStroke: '#F3F0E8',
  },
};

const MAP_MIN_X = -4600;
const MAP_MAX_X = 9200;
const MAP_MIN_Z = -8000;
const MAP_MAX_Z = 5400;
const CORE_MIN_X = -800;
const CORE_MAX_X = 850;
const CORE_MIN_Z = -680;
const CORE_MAX_Z = 650;
const CONGESTION_GRID_SIZE = 32;

const DISTRICT_LABELS: readonly DistrictLabel[] = [
  // Macro Greater HCMC regions (visible when zoomed out across metropolitan area)
  { label: 'Binh Duong', ...latLngToWorld(11.060, 106.680), minZoom: 0.08, maxZoom: 0.95, kind: 'district' },
  { label: 'Thu Dau Mot', ...latLngToWorld(10.9804, 106.6519), minZoom: 0.16, maxZoom: 2.8, kind: 'district' },
  { label: 'Ben Cat', ...latLngToWorld(11.158, 106.597), minZoom: 0.15, maxZoom: 2.2, kind: 'district' },
  { label: 'Tan Uyen', ...latLngToWorld(11.069, 106.798), minZoom: 0.16, maxZoom: 2.2, kind: 'district' },
  { label: 'Di An', ...latLngToWorld(10.9069, 106.7695), minZoom: 0.24, maxZoom: 2.8, kind: 'district' },
  { label: 'Thuan An', ...latLngToWorld(10.9044, 106.7042), minZoom: 0.26, maxZoom: 2.8, kind: 'district' },
  { label: 'Cu Chi', ...latLngToWorld(10.973, 106.493), minZoom: 0.11, maxZoom: 2.4, kind: 'district' },
  { label: 'Hoc Mon', ...latLngToWorld(10.884, 106.594), minZoom: 0.24, maxZoom: 2.6, kind: 'district' },
  { label: 'Thu Duc City', ...latLngToWorld(10.849, 106.767), minZoom: 0.18, maxZoom: 1.9, kind: 'district' },
  { label: 'District 12', ...latLngToWorld(10.867, 106.641), minZoom: 0.28, maxZoom: 2.6, kind: 'district' },
  { label: 'Binh Tan', ...latLngToWorld(10.765, 106.603), minZoom: 0.32, maxZoom: 2.6, kind: 'district' },
  { label: 'Nha Be', ...latLngToWorld(10.676, 106.737), minZoom: 0.24, maxZoom: 2.6, kind: 'district' },
  { label: 'Can Gio', ...latLngToWorld(10.485, 106.905), minZoom: 0.08, maxZoom: 2.4, kind: 'district' },
  { label: 'Phu My', ...latLngToWorld(10.594, 107.053), minZoom: 0.16, maxZoom: 2.4, kind: 'district' },
  { label: 'Ba Ria', ...latLngToWorld(10.496, 107.169), minZoom: 0.13, maxZoom: 2.6, kind: 'district' },
  { label: 'Vung Tau', ...latLngToWorld(10.376, 107.105), minZoom: 0.08, maxZoom: 3.0, kind: 'district' },
  { label: 'Long Hai', ...latLngToWorld(10.398, 107.239), minZoom: 0.22, maxZoom: 2.6, kind: 'district' },
  { label: 'Dau Tieng Lake', ...latLngToWorld(11.335, 106.365), minZoom: 0.09, maxZoom: 1.6, kind: 'water' },
  { label: 'Dong Nai River', ...latLngToWorld(10.820, 106.845), minZoom: 0.18, maxZoom: 2.4, kind: 'water' },
  { label: 'Soai Rap River', ...latLngToWorld(10.565, 106.785), minZoom: 0.15, maxZoom: 2.2, kind: 'water' },
  { label: 'Thi Vai River', ...latLngToWorld(10.565, 107.005), minZoom: 0.18, maxZoom: 2.2, kind: 'water' },
  { label: 'Ganh Rai Bay', ...latLngToWorld(10.435, 106.985), minZoom: 0.11, maxZoom: 1.8, kind: 'water' },
  { label: 'East Sea', ...latLngToWorld(10.290, 107.340), minZoom: 0.08, maxZoom: 1.8, kind: 'water' },

  // Detailed urban core neighborhoods & waterways
  { label: 'District 1', x: -8, z: -12, minZoom: 0.7, kind: 'district' },
  { label: 'Thu Thiem', x: 168, z: 16, minZoom: 0.7, kind: 'district' },
  { label: 'Binh Thanh', x: 108, z: -195, minZoom: 0.7, kind: 'district' },
  { label: 'Cholon', x: -372, z: 248, minZoom: 0.7, kind: 'district' },
  { label: 'District 3', x: -165, z: -48, minZoom: 1.2, kind: 'district' },
  { label: 'District 4', x: 35, z: 180, minZoom: 1.2, kind: 'district' },
  { label: 'District 7', x: 110, z: 335, minZoom: 0.9, kind: 'district' },
  { label: 'District 8', x: -315, z: 365, minZoom: 1.45, kind: 'district' },
  { label: 'Phu Nhuan', x: -245, z: -225, minZoom: 1.0, kind: 'district' },
  { label: 'Tan Binh', x: -420, z: -230, minZoom: 0.9, kind: 'district' },
  { label: 'Tan Phu', x: -545, z: -135, minZoom: 1.45, kind: 'district' },
  { label: 'Go Vap', x: -180, z: -385, minZoom: 1.45, kind: 'district' },
  { label: 'Binh Chanh', ...latLngToWorld(10.715, 106.585), minZoom: 0.25, kind: 'district' },
  { label: 'Thao Dien', x: 345, z: -265, minZoom: 0.9, kind: 'district' },
  { label: 'Saigon River', x: 96, z: 36, minZoom: 0.7, kind: 'water' },
  { label: 'Saigon River', x: 245, z: -182, minZoom: 1.1, kind: 'water' },
  { label: 'Ben Nghe Canal', x: -42, z: 128, minZoom: 1.5, kind: 'water' },
  { label: 'Te Canal', x: -55, z: 278, minZoom: 1.5, kind: 'water' },
  { label: 'Ben Thanh Market', ...latLngToWorld(10.7725, 106.6980), minZoom: 2.9, kind: 'landmark' },
  { label: 'Ba Son Bridge', x: 105, z: -27, minZoom: 2.4, kind: 'landmark' },
  { label: 'Landmark 81', ...latLngToWorld(10.7949, 106.7219), minZoom: 2.4, kind: 'landmark' },
  { label: 'Thu Thiem Tunnel', x: 34, z: 95, minZoom: 2.8, kind: 'landmark' },
  { label: 'Saigon Bridge', x: 288, z: -244, minZoom: 2.4, kind: 'landmark' },
];

function computeBoundedShape(xz: readonly number[], kind?: number): BoundedShape {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let offset = 0; offset + 1 < xz.length; offset += 2) {
    const coordX = xz[offset];
    const coordZ = xz[offset + 1];
    if (coordX < minX) minX = coordX;
    if (coordX > maxX) maxX = coordX;
    if (coordZ < minZ) minZ = coordZ;
    if (coordZ > maxZ) maxZ = coordZ;
  }
  return { xz, minX, maxX, minZ, maxZ, kind };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function drawRoundedRectPath(
  context: CanvasRenderingContext2D,
  centerX: number,
  centerY: number,
  width: number,
  height: number,
  radius: number,
): void {
  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const clampedR = Math.min(radius, halfW, halfH);
  context.beginPath();
  context.moveTo(centerX - halfW + clampedR, centerY - halfH);
  context.lineTo(centerX + halfW - clampedR, centerY - halfH);
  context.quadraticCurveTo(centerX + halfW, centerY - halfH, centerX + halfW, centerY - halfH + clampedR);
  context.lineTo(centerX + halfW, centerY + halfH - clampedR);
  context.quadraticCurveTo(centerX + halfW, centerY + halfH, centerX + halfW - clampedR, centerY + halfH);
  context.lineTo(centerX - halfW + clampedR, centerY + halfH);
  context.quadraticCurveTo(centerX - halfW, centerY + halfH, centerX - halfW, centerY + halfH - clampedR);
  context.lineTo(centerX - halfW, centerY - halfH + clampedR);
  context.quadraticCurveTo(centerX - halfW, centerY - halfH, centerX - halfW + clampedR, centerY - halfH);
  context.closePath();
}

function drawTerminalCap(
  context: CanvasRenderingContext2D,
  screenX: number,
  screenY: number,
  directionX: number,
  directionY: number,
  halfLength: number,
  strokeStyle: string,
  lineWidth: number,
): void {
  const normalX = -directionY;
  const normalY = directionX;
  context.save();
  context.beginPath();
  context.moveTo(screenX - normalX * halfLength, screenY - normalY * halfLength);
  context.lineTo(screenX + normalX * halfLength, screenY + normalY * halfLength);
  context.lineCap = 'round';
  context.lineWidth = lineWidth;
  context.strokeStyle = strokeStyle;
  context.stroke();
  context.restore();
}

/**
 * Mini Metro / Mini Motorways inspired 2D transit radar canvas with dual Day Paper & Night Ink themes,
 * crisp geometric station nodes, flat print-ink vehicle capsules, and Swiss cartographic hierarchy.
 */
export class TacticalRadar2D {
  private context: CanvasRenderingContext2D;
  private themeMode: RadarThemeMode = 'light';
  private widthCss = 1280;
  private heightCss = 720;
  private devicePixelRatio = 1;

  private centerX = 32;
  private centerZ = 6;
  private pixelsPerUnit = 2.05;
  private targetCenterX = 32;
  private targetCenterZ = 6;
  private targetPixelsPerUnit = 2.05;

  private waterShapes: BoundedShape[] = [];
  private canalShapes: BoundedShape[] = [];
  private landZoneShapes: BoundedShape[] = [];
  private arterialRoads: BoundedShape[] = [];
  private buswayRoads: BoundedShape[] = [];
  private secondaryRoads: BoundedShape[] = [];
  private residentialRoads: BoundedShape[] = [];
  private localRoads: BoundedShape[] = [];
  private bridgeRoads: BoundedShape[] = [];
  private tunnelRoads: BoundedShape[] = [];
  private regionWaterShapes: BoundedShape[] = [];
  private regionWaterways: BoundedShape[] = [];
  private regionLandZones: BoundedShape[] = [];
  private regionHighways: BoundedShape[] = [];
  private regionPrimaryRoads: BoundedShape[] = [];
  private regionSecondaryRoads: BoundedShape[] = [];
  private regionTertiaryRoads: BoundedShape[] = [];
  private corridorBackdropShapes: BoundedShape[] = [];
  private congestionRoadShapes: BoundedShape[] = [];
  private congestionRoadGrid = new Map<string, CongestionRoadSegment[]>();
  private lastTrafficRibbonsRef: readonly LiveTrafficRibbon[] | null = null;
  private cachedCongestionRoads: SnappedCongestionRoad[] = [];
  private buildingShapes: BoundedShape[] = [];
  private metroTrack = getMetroWorldTrack();
  private routeById = new Map<number, EbmsStaticData['routes'][number]>();
  private routeCumCache = new Map<string, number[]>();
  private stopsMap: EbmsStaticData['stops'];
  private mappedStops: MappedStopEntry[] = [];

  private basemapCanvas: HTMLCanvasElement;
  private basemapContext: CanvasRenderingContext2D;
  private basemapCache: {
    centerX: number;
    centerZ: number;
    pixelsPerUnit: number;
    widthCss: number;
    heightCss: number;
    viewportWidthCss: number;
    viewportHeightCss: number;
    pixelRatio: number;
    builtAtMs: number;
  } | null = null;

  private hitTargets: HitTarget[] = [];
  private selectedStopPillBounds: { minX: number; maxX: number; minY: number; maxY: number } | null = null;
  private hoveredTarget: TacticalPickResult | null = null;
  private hoverPointerScreen: { x: number; y: number } | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private dragMoved = false;
  private pointerDownMs = 0;
  private pointerDownX = 0;
  private pointerDownY = 0;
  private prevPinchDistance = 0;
  private previousPinchCenterX = 0;
  private previousPinchCenterY = 0;
  private onPick: (picked: TacticalPickResult) => void;
  private onZoomOrPan?: () => void;
  private detachListeners: () => void;
  private resizeObserver: ResizeObserver;

  constructor(
    private canvas: HTMLCanvasElement,
    cityData: CityStaticData,
    ebmsData: EbmsStaticData,
    onPick: (picked: TacticalPickResult) => void,
    onZoomOrPan?: () => void,
    regionData?: RegionStaticData | null,
  ) {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      throw new Error('2D canvas context unavailable.');
    }
    this.context = context;
    this.basemapCanvas = document.createElement('canvas');
    const basemapContext = this.basemapCanvas.getContext('2d', { alpha: false });
    if (!basemapContext) {
      throw new Error('2D offscreen basemap context unavailable.');
    }
    this.basemapContext = basemapContext;
    this.onPick = onPick;
    this.onZoomOrPan = onZoomOrPan;
    this.stopsMap = ebmsData.stops;

    for (const route of ebmsData.routes) {
      this.routeById.set(route.routeId, route);
    }

    for (const stop of Object.values(ebmsData.stops)) {
      if (stop.x < MAP_MIN_X || stop.x > MAP_MAX_X || stop.z < MAP_MIN_Z || stop.z > MAP_MAX_Z) continue;
      const routeCount = stop.routes
        ? stop.routes
            .split(',')
            .map(token => token.trim())
            .filter(Boolean).length
        : 1;
      this.mappedStops.push({ stop, routeCount });
    }
    this.mappedStops.sort((left, right) => right.routeCount - left.routeCount);

    this.waterShapes = cityData.waterPolys.filter(poly => poly.length >= 6).map(poly => computeBoundedShape(poly));
    this.canalShapes = cityData.waterways
      .filter(way => way.kind === 'canal' && way.xz.length >= 4)
      .map(way => computeBoundedShape(way.xz));
    this.landZoneShapes = (cityData.landZones ?? [])
      .filter(zone => zone.xz.length >= 6)
      .map(zone => computeBoundedShape(zone.xz, zone.k));

    for (const road of cityData.roads) {
      if (road.xz.length < 4) continue;
      const shape = computeBoundedShape(road.xz);
      if (road.bridge) {
        this.bridgeRoads.push(shape);
      } else if (road.kind === 'motorway' || road.kind === 'trunk' || road.kind === 'primary') {
        this.arterialRoads.push(shape);
      } else if (road.kind === 'busway') {
        this.buswayRoads.push(shape);
      } else if (road.kind === 'secondary' || road.kind === 'tertiary') {
        this.secondaryRoads.push(shape);
      } else if (
        road.kind === 'residential' ||
        road.kind === 'unclassified' ||
        road.kind === 'living_street' ||
        road.kind === 'pedestrian'
      ) {
        this.residentialRoads.push(shape);
      } else {
        this.localRoads.push(shape);
      }
    }

    for (const tunnel of cityData.tunnels ?? []) {
      if (tunnel.xz.length < 4) continue;
      this.tunnelRoads.push(computeBoundedShape(tunnel.xz));
    }

    this.buildingShapes = cityData.buildings
      .filter(building => building.xz.length >= 6)
      .map(building => computeBoundedShape(building.xz));

    for (const route of ebmsData.routes) {
      const firstVariant = route.vars[0];
      if (firstVariant && firstVariant.flatXZ.length >= 4) {
        this.corridorBackdropShapes.push(computeBoundedShape(firstVariant.flatXZ));
      }
    }

    if (regionData) {
      this.regionWaterShapes = regionData.waterPolys
        .filter(poly => poly.length >= 6)
        .map(poly => computeBoundedShape(poly));
      this.regionWaterways = regionData.waterways
        .filter(way => way.length >= 4)
        .map(way => computeBoundedShape(way));
      this.regionLandZones = regionData.landZones
        .filter(zone => zone.length >= 6)
        .map(zone => computeBoundedShape(zone));
      for (const road of regionData.roads) {
        if (road.xz.length < 4) continue;
        const shape = computeBoundedShape(road.xz);
        if (road.k === 0) this.regionHighways.push(shape);
        else if (road.k === 1) this.regionPrimaryRoads.push(shape);
        else if (road.k === 2) this.regionSecondaryRoads.push(shape);
        else this.regionTertiaryRoads.push(shape);
      }
    }

    this.congestionRoadShapes = [
      ...this.bridgeRoads,
      ...this.arterialRoads,
      ...this.buswayRoads,
      ...this.secondaryRoads,
    ];
    this.buildCongestionSpatialIndex();

    this.updateCanvasSize();
    this.resetView();
    this.centerX = this.targetCenterX;
    this.centerZ = this.targetCenterZ;
    this.pixelsPerUnit = this.targetPixelsPerUnit;
    this.resizeObserver = new ResizeObserver(() => this.updateCanvasSize());
    this.resizeObserver.observe(this.canvas);
    this.detachListeners = this.attachInput();
  }

  private getMinZoom(): number {
    return Math.max(0.085, this.widthCss / (MAP_MAX_X - MAP_MIN_X), this.heightCss / (MAP_MAX_Z - MAP_MIN_Z));
  }

  private clampCameraTarget(): void {
    const minZoom = this.getMinZoom();
    this.targetPixelsPerUnit = clamp(this.targetPixelsPerUnit, minZoom, 16.0);
    const halfViewX = (this.widthCss * 0.5) / this.targetPixelsPerUnit;
    const halfViewZ = (this.heightCss * 0.5) / this.targetPixelsPerUnit;
    const minCenterX = MAP_MIN_X + halfViewX;
    const maxCenterX = MAP_MAX_X - halfViewX;
    this.targetCenterX =
      minCenterX > maxCenterX
        ? (MAP_MIN_X + MAP_MAX_X) * 0.5
        : clamp(this.targetCenterX, minCenterX, maxCenterX);
    const minCenterZ = MAP_MIN_Z + halfViewZ;
    const maxCenterZ = MAP_MAX_Z - halfViewZ;
    this.targetCenterZ =
      minCenterZ > maxCenterZ
        ? (MAP_MIN_Z + MAP_MAX_Z) * 0.5
        : clamp(this.targetCenterZ, minCenterZ, maxCenterZ);
  }

  private buildCongestionSpatialIndex(): void {
    for (let roadShapeIndex = 0; roadShapeIndex < this.congestionRoadShapes.length; roadShapeIndex++) {
      const roadShape = this.congestionRoadShapes[roadShapeIndex].xz;
      for (let offset = 0; offset + 3 < roadShape.length; offset += 2) {
        const ax = roadShape[offset];
        const az = roadShape[offset + 1];
        const bx = roadShape[offset + 2];
        const bz = roadShape[offset + 3];
        const deltaX = bx - ax;
        const deltaZ = bz - az;
        const length = Math.hypot(deltaX, deltaZ);
        if (length < 0.5) continue;
        const midX = (ax + bx) * 0.5;
        const midZ = (az + bz) * 0.5;
        const segment: CongestionRoadSegment = {
          roadShapeIndex,
          ax,
          az,
          bx,
          bz,
          directionX: deltaX / length,
          directionZ: deltaZ / length,
        };
        const minCellX = Math.floor(Math.min(ax, bx) / CONGESTION_GRID_SIZE);
        const maxCellX = Math.floor(Math.max(ax, bx) / CONGESTION_GRID_SIZE);
        const minCellZ = Math.floor(Math.min(az, bz) / CONGESTION_GRID_SIZE);
        const maxCellZ = Math.floor(Math.max(az, bz) / CONGESTION_GRID_SIZE);
        for (let cellX = minCellX; cellX <= maxCellX; cellX++) {
          for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ++) {
            const cellKey = `${cellX},${cellZ}`;
            let bucket = this.congestionRoadGrid.get(cellKey);
            if (!bucket) {
              bucket = [];
              this.congestionRoadGrid.set(cellKey, bucket);
            }
            bucket.push(segment);
          }
        }
        // Keep mid coordinates only to avoid unused variable warning
        if (!Number.isFinite(midX + midZ)) continue;
      }
    }
  }

  private getSnappedCongestionRoads(state: TacticalRadarFrameInput): readonly SnappedCongestionRoad[] {
    if (this.lastTrafficRibbonsRef === state.trafficRibbons) {
      return this.cachedCongestionRoads;
    }
    this.lastTrafficRibbonsRef = state.trafficRibbons;

    const aggregates = new Map<number, { speedSum: number; probeCount: number }>();
    const maxDistanceSq = 4.8 * 4.8;

    for (const bus of state.buses) {
      if (!Number.isFinite(bus.speedKmh) || bus.speedKmh < 0 || bus.speedKmh >= 18) continue;
      const cellX = Math.floor(bus.x / CONGESTION_GRID_SIZE);
      const cellZ = Math.floor(bus.z / CONGESTION_GRID_SIZE);
      const cosHeading = Math.cos(bus.headingRad);
      const sinHeading = Math.sin(bus.headingRad);

      let bestRoadShapeIndex = -1;
      let bestDistanceSq = maxDistanceSq;

      for (let offsetX = -1; offsetX <= 1; offsetX++) {
        for (let offsetZ = -1; offsetZ <= 1; offsetZ++) {
          const candidates = this.congestionRoadGrid.get(`${cellX + offsetX},${cellZ + offsetZ}`);
          if (!candidates) continue;
          for (const candidate of candidates) {
            const alignment = Math.abs(cosHeading * candidate.directionX - sinHeading * candidate.directionZ);
            if (alignment < 0.65) continue;

            const segX = candidate.bx - candidate.ax;
            const segZ = candidate.bz - candidate.az;
            const segLenSq = segX * segX + segZ * segZ;
            const proj =
              segLenSq > 1e-6
                ? clamp(((bus.x - candidate.ax) * segX + (bus.z - candidate.az) * segZ) / segLenSq, 0, 1)
                : 0;
            const nearX = candidate.ax + segX * proj;
            const nearZ = candidate.az + segZ * proj;
            const distanceSq = (bus.x - nearX) ** 2 + (bus.z - nearZ) ** 2;
            if (distanceSq < bestDistanceSq) {
              bestDistanceSq = distanceSq;
              bestRoadShapeIndex = candidate.roadShapeIndex;
            }
          }
        }
      }

      if (bestRoadShapeIndex >= 0) {
        const currentAggregate = aggregates.get(bestRoadShapeIndex);
        if (currentAggregate) {
          currentAggregate.speedSum += bus.speedKmh;
          currentAggregate.probeCount += 1;
        } else {
          aggregates.set(bestRoadShapeIndex, { speedSum: bus.speedKmh, probeCount: 1 });
        }
      }
    }

    const snapped: SnappedCongestionRoad[] = [];
    for (const [roadShapeIndex, stats] of aggregates.entries()) {
      if (stats.probeCount < 2) continue;
      const averageSpeed = stats.speedSum / stats.probeCount;
      if (averageSpeed >= 16) continue;
      snapped.push({
        shape: this.congestionRoadShapes[roadShapeIndex],
        severity: averageSpeed < 11 ? 'congested' : 'busy',
      });
    }
    this.cachedCongestionRoads = snapped;
    return snapped;
  }

  private updateCanvasSize(): void {
    const rect = this.canvas.getBoundingClientRect();
    this.widthCss = Math.max(1, rect.width || window.innerWidth);
    this.heightCss = Math.max(1, rect.height || window.innerHeight);
    this.devicePixelRatio = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.widthCss * this.devicePixelRatio);
    this.canvas.height = Math.round(this.heightCss * this.devicePixelRatio);
    this.clampCameraTarget();
    this.pixelsPerUnit = clamp(this.pixelsPerUnit, this.getMinZoom(), 16.0);
    const halfViewX = (this.widthCss * 0.5) / this.pixelsPerUnit;
    const halfViewZ = (this.heightCss * 0.5) / this.pixelsPerUnit;
    const minCenterX = MAP_MIN_X + halfViewX;
    const maxCenterX = MAP_MAX_X - halfViewX;
    this.centerX = minCenterX > maxCenterX ? (MAP_MIN_X + MAP_MAX_X) * 0.5 : clamp(this.centerX, minCenterX, maxCenterX);
    const minCenterZ = MAP_MIN_Z + halfViewZ;
    const maxCenterZ = MAP_MAX_Z - halfViewZ;
    this.centerZ = minCenterZ > maxCenterZ ? (MAP_MIN_Z + MAP_MAX_Z) * 0.5 : clamp(this.centerZ, minCenterZ, maxCenterZ);
  }

  private worldToScreen(worldX: number, worldZ: number): [number, number] {
    return [
      this.widthCss * 0.5 + (worldX - this.centerX) * this.pixelsPerUnit,
      this.heightCss * 0.5 + (worldZ - this.centerZ) * this.pixelsPerUnit,
    ];
  }

  private screenToWorld(screenX: number, screenY: number): [number, number] {
    return [
      this.centerX + (screenX - this.widthCss * 0.5) / this.pixelsPerUnit,
      this.centerZ + (screenY - this.heightCss * 0.5) / this.pixelsPerUnit,
    ];
  }

  private attachInput(): () => void {
    const onPointerDown = (event: PointerEvent) => {
      this.hoveredTarget = null;
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.canvas.setPointerCapture) {
        try {
          this.canvas.setPointerCapture(event.pointerId);
        } catch {
          // Ignore synthetic pointer events
        }
      }
      if (this.pointers.size === 1) {
        this.dragMoved = false;
        this.pointerDownMs = performance.now();
        this.pointerDownX = event.clientX;
        this.pointerDownY = event.clientY;
      } else if (this.pointers.size === 2) {
        const pair = Array.from(this.pointers.values());
        this.prevPinchDistance = Math.max(10, Math.hypot(pair[1].x - pair[0].x, pair[1].y - pair[0].y));
        this.previousPinchCenterX = (pair[0].x + pair[1].x) * 0.5;
        this.previousPinchCenterY = (pair[0].y + pair[1].y) * 0.5;
        this.dragMoved = true;
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const previous = this.pointers.get(event.pointerId);
      if (!previous) {
        const bounds = this.canvas.getBoundingClientRect();
        const canvasX = event.clientX - bounds.left;
        const canvasY = event.clientY - bounds.top;
        const hoverHit = this.hitTest(canvasX, canvasY);
        this.hoveredTarget = hoverHit;
        this.hoverPointerScreen = { x: canvasX, y: canvasY };
        this.canvas.style.cursor = hoverHit ? 'pointer' : 'grab';
        return;
      }

      const deltaX = event.clientX - previous.x;
      const deltaY = event.clientY - previous.y;
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (this.pointers.size === 2) {
        const pair = Array.from(this.pointers.values());
        const currentPinch = Math.max(10, Math.hypot(pair[1].x - pair[0].x, pair[1].y - pair[0].y));
        const currentCenterX = (pair[0].x + pair[1].x) * 0.5;
        const currentCenterY = (pair[0].y + pair[1].y) * 0.5;
        if (this.prevPinchDistance > 0) {
          const rect = this.canvas.getBoundingClientRect();
          const previousCanvasX = this.previousPinchCenterX - rect.left;
          const previousCanvasY = this.previousPinchCenterY - rect.top;
          const currentCanvasX = currentCenterX - rect.left;
          const currentCanvasY = currentCenterY - rect.top;
          const [anchorWorldX, anchorWorldZ] = this.screenToWorld(previousCanvasX, previousCanvasY);
          const zoomFactor = currentPinch / this.prevPinchDistance;
          const nextZoom = clamp(this.targetPixelsPerUnit * zoomFactor, this.getMinZoom(), 16.0);
          this.targetPixelsPerUnit = nextZoom;
          this.targetCenterX = anchorWorldX - (currentCanvasX - this.widthCss * 0.5) / nextZoom;
          this.targetCenterZ = anchorWorldZ - (currentCanvasY - this.heightCss * 0.5) / nextZoom;
          this.onZoomOrPan?.();
          this.clampCameraTarget();
        }
        this.prevPinchDistance = currentPinch;
        this.previousPinchCenterX = currentCenterX;
        this.previousPinchCenterY = currentCenterY;
        return;
      }

      if (this.pointers.size === 1) {
        const tapJitterThreshold = event.pointerType === 'touch' ? 10 : 4;
        if (Math.hypot(event.clientX - this.pointerDownX, event.clientY - this.pointerDownY) > tapJitterThreshold) {
          this.dragMoved = true;
        }
        this.onZoomOrPan?.();
        this.targetCenterX -= deltaX / this.pixelsPerUnit;
        this.targetCenterZ -= deltaY / this.pixelsPerUnit;
        this.clampCameraTarget();
      }
    };

    const onPointerUp = (event: PointerEvent) => {
      const wasClick =
        event.type === 'pointerup' &&
        this.pointers.size === 1 &&
        !this.dragMoved &&
        event.button === 0 &&
        performance.now() - this.pointerDownMs < 350;
      this.pointers.delete(event.pointerId);
      if (this.pointers.size === 1) {
        const remainingPointer = Array.from(this.pointers.values())[0];
        this.pointerDownX = remainingPointer.x;
        this.pointerDownY = remainingPointer.y;
      }

      if (wasClick) {
        const rect = this.canvas.getBoundingClientRect();
        const touchPadding = event.pointerType === 'touch' ? 9 : 0;
        const picked = this.hitTest(event.clientX - rect.left, event.clientY - rect.top, touchPadding);
        this.onPick(picked);
      }
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const pointerX = event.clientX - rect.left;
      const pointerY = event.clientY - rect.top;
      const [anchorWorldX, anchorWorldZ] = this.screenToWorld(pointerX, pointerY);

      const scaleFactor = Math.exp(-event.deltaY * 0.0015);
      const nextZoom = clamp(this.targetPixelsPerUnit * scaleFactor, this.getMinZoom(), 16.0);
      this.targetPixelsPerUnit = nextZoom;
      this.targetCenterX = anchorWorldX - (pointerX - this.widthCss * 0.5) / nextZoom;
      this.targetCenterZ = anchorWorldZ - (pointerY - this.heightCss * 0.5) / nextZoom;
      this.clampCameraTarget();
    };

    const onDoubleClick = (event: MouseEvent) => {
      event.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const [worldX, worldZ] = this.screenToWorld(event.clientX - rect.left, event.clientY - rect.top);
      this.flyToPoint(worldX, worldZ, clamp(this.targetPixelsPerUnit * 1.65, 0.85, 16.0));
    };

    const onPointerLeave = () => {
      this.hoveredTarget = null;
      this.hoverPointerScreen = null;
      this.canvas.style.cursor = 'grab';
    };

    this.canvas.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    this.canvas.addEventListener('pointerleave', onPointerLeave);
    this.canvas.addEventListener('wheel', onWheel, { passive: false });
    this.canvas.addEventListener('dblclick', onDoubleClick);

    return () => {
      this.canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      this.canvas.removeEventListener('pointerleave', onPointerLeave);
      this.canvas.removeEventListener('wheel', onWheel);
      this.canvas.removeEventListener('dblclick', onDoubleClick);
    };
  }

  private hitTest(screenX: number, screenY: number, extraRadius = 0): TacticalPickResult {
    let bestTarget: HitTarget | null = null;
    let bestScore = Infinity;
    for (let index = this.hitTargets.length - 1; index >= 0; index--) {
      const target = this.hitTargets[index];
      const pointerDistance = Math.hypot(screenX - target.screenX, screenY - target.screenY);
      if (pointerDistance <= target.radius + extraRadius) {
        // Favor higher-z targets (later in hitTargets) slightly when overlaps tie
        const drawPriorityBonus = (index / Math.max(1, this.hitTargets.length)) * 2.5;
        const score = pointerDistance - drawPriorityBonus;
        if (score < bestScore) {
          bestScore = score;
          bestTarget = target;
        }
      }
    }
    if (!bestTarget) return null;
    if (bestTarget.kind === 'bus') return { kind: 'bus', plate: bestTarget.id };
    if (bestTarget.kind === 'metro') return { kind: 'metro', trainId: bestTarget.id };
    if (bestTarget.kind === 'stop') return { kind: 'stop', stopId: Number(bestTarget.id) };
    return { kind: 'hotspot', hotspotId: bestTarget.id };
  }

  zoomBy(factor: number): void {
    this.targetPixelsPerUnit *= factor;
    this.clampCameraTarget();
  }

  flyToPoint(worldX: number, worldZ: number, targetZoom?: number): void {
    const sidebarInset = window.innerWidth > 960 ? 185 : 0;
    const adjustedZoom = targetZoom !== undefined ? clamp(targetZoom, this.getMinZoom(), 16.0) : this.targetPixelsPerUnit;
    const mobileSheetOffsetZ = window.innerWidth <= 960 ? (this.heightCss * 0.28) / adjustedZoom : 0;
    this.targetPixelsPerUnit = adjustedZoom;
    this.targetCenterX = worldX - sidebarInset / adjustedZoom;
    this.targetCenterZ = worldZ + mobileSheetOffsetZ;
    this.clampCameraTarget();
  }

  fitPolylineBounds(flatXZ: readonly number[]): void {
    if (flatXZ.length < 4) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let offset = 0; offset + 1 < flatXZ.length; offset += 2) {
      if (flatXZ[offset] < minX) minX = flatXZ[offset];
      if (flatXZ[offset] > maxX) maxX = flatXZ[offset];
      if (flatXZ[offset + 1] < minZ) minZ = flatXZ[offset + 1];
      if (flatXZ[offset + 1] > maxZ) maxZ = flatXZ[offset + 1];
    }
    const isMobile = window.innerWidth <= 960;
    const leftPadding = isMobile ? 24 : 410;
    const usableWidth = isMobile ? Math.max(220, this.widthCss - 48) : Math.max(240, this.widthCss - leftPadding - 64);
    const usableHeight = isMobile ? Math.max(140, this.heightCss * 0.34) : Math.max(240, this.heightCss - 160);
    const spanX = Math.max(20, maxX - minX);
    const spanZ = Math.max(20, maxZ - minZ);
    const nextZoom = clamp(Math.min(usableWidth / spanX, usableHeight / spanZ) * 0.84, this.getMinZoom(), 9.5);
    const centerWorldX = (minX + maxX) * 0.5;
    const centerWorldZ = (minZ + maxZ) * 0.5;
    const mobileSheetOffsetZ = isMobile ? (this.heightCss * 0.26) / nextZoom : 0;
    this.targetPixelsPerUnit = nextZoom;
    this.targetCenterX = isMobile ? centerWorldX : centerWorldX - leftPadding / (2 * nextZoom);
    this.targetCenterZ = centerWorldZ + mobileSheetOffsetZ;
    this.clampCameraTarget();
  }

  resetView(): void {
    this.targetCenterX = 32;
    this.targetCenterZ = 6;
    this.targetPixelsPerUnit = 2.05;
    this.clampCameraTarget();
  }

  flyToRegion(regionId: string): void {
    const regionTargets: Record<string, { lat: number; lng: number; zoom: number }> = {
      'toan-tphcm': { lat: 10.79, lng: 106.82, zoom: 0.11 },
      'trung-tam': { lat: 10.776, lng: 106.704, zoom: 2.05 },
      'thu-duc': { lat: 10.845, lng: 106.768, zoom: 1.05 },
      'binh-duong': { lat: 10.995, lng: 106.678, zoom: 0.45 },
      'vung-tau': { lat: 10.435, lng: 107.125, zoom: 0.48 },
      'cu-chi': { lat: 10.975, lng: 106.505, zoom: 0.55 },
      'can-gio': { lat: 10.505, lng: 106.885, zoom: 0.45 },
    };
    const preset = regionTargets[regionId] ?? regionTargets['trung-tam'];
    const point = latLngToWorld(preset.lat, preset.lng);
    const sidebarInset = window.innerWidth > 960 ? 120 : 0;
    this.targetPixelsPerUnit = clamp(preset.zoom, this.getMinZoom(), 16.0);
    this.targetCenterX = point.x - sidebarInset / this.targetPixelsPerUnit;
    this.targetCenterZ = point.z;
    this.clampCameraTarget();
  }

  private getCumulativeMeters(routeId: number, varId: number, flatXZ: number[]): number[] {
    const cacheKey = `${routeId}:${varId}`;
    let cached = this.routeCumCache.get(cacheKey);
    if (!cached) {
      cached = buildCumulativeDistances(flatXZ);
      this.routeCumCache.set(cacheKey, cached);
    }
    return cached;
  }

  private getThemePalette(): RadarThemePalette {
    return THEME_PALETTES[this.themeMode];
  }

  setTheme(mode: RadarThemeMode): void {
    if (this.themeMode === mode) return;
    this.themeMode = mode;
    this.basemapCache = null;
  }

  private drawVehicleSticker(
    context: CanvasRenderingContext2D,
    screenX: number,
    screenY: number,
    headingRad: number,
    fillHex: string,
    isMetro: boolean,
    scale: number,
  ): void {
    const palette = this.getThemePalette();
    const bodyLength = (isMetro ? 30 : 19) * scale;
    const bodyWidth = (isMetro ? 10.5 : 9.5) * scale;
    context.save();
    context.translate(screenX, screenY);
    // In canvas (+X right, +Y down), headingRad is CCW from +X East, so canvas angle = -headingRad
    context.rotate(-headingRad);

    // Subtle Mini Motorways 45-degree ground shadow under moving vehicle capsule
    drawRoundedRectPath(context, 1.3 * scale, 1.6 * scale, bodyLength, bodyWidth, 3.6 * scale);
    context.fillStyle = palette.vehicleShadow;
    context.fill();

    // Subtle forward headlight glow in Night Ink mode
    if (palette.nightHeadlight) {
      context.beginPath();
      context.moveTo(bodyLength * 0.45, -bodyWidth * 0.34);
      context.lineTo(bodyLength * 0.95, -bodyWidth * 0.72);
      context.lineTo(bodyLength * 0.95, bodyWidth * 0.72);
      context.lineTo(bodyLength * 0.45, bodyWidth * 0.34);
      context.closePath();
      context.fillStyle = palette.nightHeadlight;
      context.fill();
    }

    // Crisp flat print-ink vehicle capsule
    drawRoundedRectPath(context, 0, 0, bodyLength, bodyWidth, 3.6 * scale);
    context.fillStyle = fillHex;
    context.fill();

    // Minimalist front windshield strip
    context.fillStyle = palette.windshield;
    drawRoundedRectPath(context, bodyLength * 0.28, 0, bodyLength * 0.21, bodyWidth * 0.70, 1.8 * scale);
    context.fill();

    // Clean cabin roof pips (twin pips on articulated Metro trains)
    context.fillStyle = 'rgba(255, 255, 255, 0.34)';
    context.fillRect(-bodyLength * 0.26, -bodyWidth * 0.24, bodyLength * 0.14, bodyWidth * 0.48);
    if (isMetro) {
      context.fillRect(-bodyLength * 0.02, -bodyWidth * 0.24, bodyLength * 0.14, bodyWidth * 0.48);
    }

    context.restore();
  }

  private getBasemapPixelRatio(): number {
    return this.widthCss <= 960 ? Math.min(1.5, this.devicePixelRatio) : this.devicePixelRatio;
  }

  private renderBasemapToCache(nowMs: number): void {
    const palette = this.getThemePalette();
    const overscan = 1.35;
    const cacheWidthCss = Math.ceil(this.widthCss * overscan);
    const cacheHeightCss = Math.ceil(this.heightCss * overscan);
    const basemapPixelRatio = this.getBasemapPixelRatio();
    const backingWidth = Math.max(1, Math.round(cacheWidthCss * basemapPixelRatio));
    const backingHeight = Math.max(1, Math.round(cacheHeightCss * basemapPixelRatio));
    if (this.basemapCanvas.width !== backingWidth || this.basemapCanvas.height !== backingHeight) {
      this.basemapCanvas.width = backingWidth;
      this.basemapCanvas.height = backingHeight;
    }

    const cacheContext = this.basemapContext;
    const cacheCenterX = this.centerX;
    const cacheCenterZ = this.centerZ;
    const cacheZoom = this.pixelsPerUnit;
    cacheContext.setTransform(basemapPixelRatio, 0, 0, basemapPixelRatio, 0, 0);

    // 1. Mini Metro archival paper (Day) or matte charcoal ink (Night) base
    cacheContext.fillStyle = palette.landBg;
    cacheContext.fillRect(0, 0, cacheWidthCss, cacheHeightCss);

    if (cacheZoom >= 0.45) {
      const gridStepPx = 72;
      cacheContext.beginPath();
      for (let gridX = 0; gridX <= cacheWidthCss; gridX += gridStepPx) {
        cacheContext.moveTo(gridX, 0);
        cacheContext.lineTo(gridX, cacheHeightCss);
      }
      for (let gridY = 0; gridY <= cacheHeightCss; gridY += gridStepPx) {
        cacheContext.moveTo(0, gridY);
        cacheContext.lineTo(cacheWidthCss, gridY);
      }
      cacheContext.lineWidth = 1;
      cacheContext.strokeStyle = palette.gridStroke;
      cacheContext.stroke();
    }

    const halfViewWorldX = (cacheWidthCss * 0.5) / cacheZoom + 20;
    const halfViewWorldZ = (cacheHeightCss * 0.5) / cacheZoom + 20;
    const viewMinX = cacheCenterX - halfViewWorldX;
    const viewMaxX = cacheCenterX + halfViewWorldX;
    const viewMinZ = cacheCenterZ - halfViewWorldZ;
    const viewMaxZ = cacheCenterZ + halfViewWorldZ;
    const minWorldSpan = cacheZoom < 0.45 ? 1.3 / cacheZoom : 0;

    const isVisible = (shape: BoundedShape): boolean =>
      shape.maxX >= viewMinX && shape.minX <= viewMaxX && shape.maxZ >= viewMinZ && shape.minZ <= viewMaxZ;

    const isRegionalVisible = (shape: BoundedShape): boolean => {
      if (!isVisible(shape)) return false;
      if (minWorldSpan <= 0) return true;
      return Math.max(shape.maxX - shape.minX, shape.maxZ - shape.minZ) >= minWorldSpan;
    };

    const traceCachePolygon = (xz: readonly number[]) => {
      if (xz.length < 6) return;
      cacheContext.moveTo(
        cacheWidthCss * 0.5 + (xz[0] - cacheCenterX) * cacheZoom,
        cacheHeightCss * 0.5 + (xz[1] - cacheCenterZ) * cacheZoom,
      );
      for (let offset = 2; offset + 1 < xz.length; offset += 2) {
        cacheContext.lineTo(
          cacheWidthCss * 0.5 + (xz[offset] - cacheCenterX) * cacheZoom,
          cacheHeightCss * 0.5 + (xz[offset + 1] - cacheCenterZ) * cacheZoom,
        );
      }
      cacheContext.closePath();
    };

    const traceCachePolyline = (xz: readonly number[]) => {
      if (xz.length < 4) return;
      cacheContext.moveTo(
        cacheWidthCss * 0.5 + (xz[0] - cacheCenterX) * cacheZoom,
        cacheHeightCss * 0.5 + (xz[1] - cacheCenterZ) * cacheZoom,
      );
      for (let offset = 2; offset + 1 < xz.length; offset += 2) {
        cacheContext.lineTo(
          cacheWidthCss * 0.5 + (xz[offset] - cacheCenterX) * cacheZoom,
          cacheHeightCss * 0.5 + (xz[offset + 1] - cacheCenterZ) * cacheZoom,
        );
      }
    };

    // 2. Greater HCMC regional parks, flat coastal water, rivers & highways
    if (this.regionLandZones.length > 0) {
      cacheContext.beginPath();
      for (const zone of this.regionLandZones) {
        if (!isRegionalVisible(zone)) continue;
        traceCachePolygon(zone.xz);
      }
      cacheContext.fillStyle = palette.regionPark;
      cacheContext.fill();
    }

    if (this.regionWaterShapes.length > 0) {
      cacheContext.beginPath();
      for (const water of this.regionWaterShapes) {
        if (!isRegionalVisible(water)) continue;
        traceCachePolygon(water.xz);
      }
      cacheContext.fillStyle = palette.waterFill;
      cacheContext.fill();
    }

    if (this.regionWaterways.length > 0) {
      cacheContext.beginPath();
      for (const river of this.regionWaterways) {
        if (!isRegionalVisible(river)) continue;
        traceCachePolyline(river.xz);
      }
      cacheContext.lineCap = 'round';
      cacheContext.lineJoin = 'round';
      cacheContext.lineWidth = clamp(1.4 + cacheZoom * 1.6, 1.4, 3.6);
      cacheContext.strokeStyle = palette.waterwayStroke;
      cacheContext.stroke();
    }

    const coreVisible =
      cacheZoom >= 0.72 &&
      viewMaxX >= CORE_MIN_X &&
      viewMinX <= CORE_MAX_X &&
      viewMaxZ >= CORE_MIN_Z &&
      viewMinZ <= CORE_MAX_Z;

    // 2b. Core Saigon parks & quiet land zones
    if (coreVisible) {
      for (const kindCode of [3, 4, 2, 1, 0]) {
        cacheContext.beginPath();
        for (const zone of this.landZoneShapes) {
          if ((zone.kind ?? 3) !== kindCode || !isVisible(zone)) continue;
          traceCachePolygon(zone.xz);
        }
        cacheContext.fillStyle = palette.coreZones[kindCode] ?? palette.landBg;
        cacheContext.fill();
      }

      // 3. Flat sky-turquoise (Day) or steel-blue (Night) rivers & canals
      cacheContext.beginPath();
      for (const water of this.waterShapes) {
        if (!isVisible(water)) continue;
        traceCachePolygon(water.xz);
      }
      cacheContext.fillStyle = palette.waterFill;
      cacheContext.fill();
      cacheContext.lineWidth = 1.2;
      cacheContext.strokeStyle = palette.waterEdge;
      cacheContext.stroke();

      cacheContext.beginPath();
      for (const canal of this.canalShapes) {
        if (!isVisible(canal)) continue;
        traceCachePolyline(canal.xz);
      }
      cacheContext.lineCap = 'round';
      cacheContext.lineJoin = 'round';
      cacheContext.lineWidth = Math.max(1.8, 1.15 * cacheZoom);
      cacheContext.strokeStyle = palette.waterwayStroke;
      cacheContext.stroke();
    }

    // 4. Unified low-chroma schematic road network + Mini Motorways bridge brackets
    cacheContext.lineCap = 'round';
    cacheContext.lineJoin = 'round';

    if (this.regionTertiaryRoads.length > 0 && cacheZoom >= 0.85) {
      cacheContext.beginPath();
      for (const road of this.regionTertiaryRoads) {
        if (!isRegionalVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      if (cacheZoom >= 3.0) {
        const tertiaryWidth = clamp(0.8 + cacheZoom * 0.36, 1.8, 5.5);
        cacheContext.lineWidth = tertiaryWidth + 1.1;
        cacheContext.strokeStyle = palette.coreSecondaryCasing;
        cacheContext.stroke();
        cacheContext.lineWidth = tertiaryWidth;
        cacheContext.strokeStyle = palette.coreResidentialFill;
        cacheContext.stroke();
      } else {
        cacheContext.lineWidth = clamp(0.65 + cacheZoom * 0.25, 0.7, 1.6);
        cacheContext.strokeStyle = palette.roadTertiary;
        cacheContext.stroke();
      }
    }

    if (this.regionSecondaryRoads.length > 0 && cacheZoom >= 0.50) {
      cacheContext.beginPath();
      for (const road of this.regionSecondaryRoads) {
        if (!isRegionalVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      if (cacheZoom >= 2.2) {
        const secondaryWidth = clamp(0.9 + cacheZoom * 0.48, 1.8, 7.5);
        cacheContext.lineWidth = secondaryWidth + 1.2;
        cacheContext.strokeStyle = palette.coreSecondaryCasing;
        cacheContext.stroke();
        cacheContext.lineWidth = secondaryWidth;
        cacheContext.strokeStyle = palette.coreSecondary;
        cacheContext.stroke();
      } else {
        cacheContext.lineWidth = clamp(0.75 + cacheZoom * 0.35, 0.75, 1.8);
        cacheContext.strokeStyle = palette.roadSecondary;
        cacheContext.stroke();
      }
    }

    if (this.regionPrimaryRoads.length > 0 && cacheZoom >= 0.22) {
      cacheContext.beginPath();
      for (const road of this.regionPrimaryRoads) {
        if (!isRegionalVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      if (cacheZoom >= 1.6) {
        const primaryWidth = clamp(1.0 + cacheZoom * 0.62, 1.8, 10.0);
        cacheContext.lineWidth = primaryWidth + 1.4;
        cacheContext.strokeStyle = palette.coreArterialOutline;
        cacheContext.stroke();
        cacheContext.lineWidth = primaryWidth;
        cacheContext.strokeStyle = palette.coreArterial;
        cacheContext.stroke();
      } else {
        cacheContext.lineWidth = clamp(0.9 + cacheZoom * 0.5, 0.9, 2.4);
        cacheContext.strokeStyle = palette.roadPrimary;
        cacheContext.stroke();
      }
    }

    if (this.regionHighways.length > 0) {
      const highwayWidth = clamp(1.35 + cacheZoom * 0.72, 1.35, 12.0);
      cacheContext.beginPath();
      for (const road of this.regionHighways) {
        if (!isRegionalVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      if (cacheZoom >= 0.40) {
        cacheContext.lineWidth = highwayWidth + 1.4;
        cacheContext.strokeStyle = palette.roadHighwayCasing;
        cacheContext.stroke();
        cacheContext.lineWidth = highwayWidth;
        cacheContext.strokeStyle = palette.roadHighway;
        cacheContext.stroke();
      } else {
        cacheContext.lineWidth = highwayWidth;
        cacheContext.strokeStyle = palette.roadHighwayCasing;
        cacheContext.stroke();
      }
    }

    if (cacheZoom >= 0.32) {
      cacheContext.beginPath();
      for (const corridor of this.corridorBackdropShapes) {
        if (!isRegionalVisible(corridor)) continue;
        traceCachePolyline(corridor.xz);
      }
      cacheContext.lineWidth = 1.0;
      cacheContext.strokeStyle = palette.corridorBackdrop;
      cacheContext.stroke();
    }

    if (coreVisible && cacheZoom >= 4.2) {
      cacheContext.beginPath();
      for (const building of this.buildingShapes) {
        if (!isVisible(building)) continue;
        traceCachePolygon(building.xz);
      }
      cacheContext.fillStyle = palette.buildingFill;
      cacheContext.fill();
    }

    if (coreVisible && cacheZoom >= 3.2) {
      cacheContext.beginPath();
      for (const road of this.localRoads) {
        if (!isVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      cacheContext.lineWidth =
        cacheZoom >= 4.2
          ? clamp(0.65 + cacheZoom * 0.26, 1.1, 4.2)
          : clamp(0.6 + cacheZoom * 0.22, 0.9, 1.6);
      cacheContext.strokeStyle = palette.coreLocal;
      cacheContext.stroke();
    }

    if (coreVisible && cacheZoom >= 2.0) {
      cacheContext.beginPath();
      for (const road of this.residentialRoads) {
        if (!isVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      if (cacheZoom >= 4.2) {
        const residentialWidth = clamp(0.75 + cacheZoom * 0.42, 2.2, 6.8);
        cacheContext.lineWidth = residentialWidth + 1.3;
        cacheContext.strokeStyle = palette.coreSecondaryCasing;
        cacheContext.stroke();
        cacheContext.lineWidth = residentialWidth;
        cacheContext.strokeStyle = palette.coreResidentialFill;
        cacheContext.stroke();
      } else {
        cacheContext.lineWidth = clamp(0.75 + cacheZoom * 0.24, 0.85, 1.85);
        cacheContext.strokeStyle = palette.coreResidential;
        cacheContext.stroke();
      }
    }

    if (coreVisible && cacheZoom >= 1.05) {
      cacheContext.beginPath();
      for (const road of this.secondaryRoads) {
        if (!isVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      if (cacheZoom >= 1.6) {
        const secondaryWidth = clamp(1.0 + cacheZoom * 0.62, 1.2, 10.5);
        cacheContext.lineWidth = secondaryWidth + 1.4;
        cacheContext.strokeStyle = palette.coreSecondaryCasing;
        cacheContext.stroke();
        cacheContext.lineWidth = secondaryWidth;
        cacheContext.strokeStyle = palette.coreSecondary;
        cacheContext.stroke();
      } else {
        cacheContext.lineWidth = clamp(0.9 + cacheZoom * 0.45, 1.0, 1.7);
        cacheContext.strokeStyle = palette.coreSecondaryCasing;
        cacheContext.stroke();
      }
    }

    if (coreVisible && cacheZoom >= 1.2 && this.buswayRoads.length > 0) {
      const buswayWidth = clamp(1.1 + cacheZoom * 0.68, 1.3, 9.5);
      cacheContext.beginPath();
      for (const road of this.buswayRoads) {
        if (!isVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      if (cacheZoom >= 1.6) {
        cacheContext.lineWidth = buswayWidth + 1.4;
        cacheContext.strokeStyle = palette.coreArterialOutline;
        cacheContext.stroke();
        cacheContext.lineWidth = buswayWidth;
        cacheContext.strokeStyle = palette.coreBusway;
        cacheContext.stroke();
      } else {
        cacheContext.lineWidth = buswayWidth;
        cacheContext.strokeStyle = palette.coreArterialOutline;
        cacheContext.stroke();
      }
    }

    if (coreVisible) {
      const arterialWidth = clamp(Math.max(1.8, 0.92 * cacheZoom), 1.8, 15.0);
      cacheContext.beginPath();
      for (const road of this.arterialRoads) {
        if (!isVisible(road)) continue;
        traceCachePolyline(road.xz);
      }
      cacheContext.lineWidth = arterialWidth + 1.6;
      cacheContext.strokeStyle = palette.coreArterialOutline;
      cacheContext.stroke();
      cacheContext.lineWidth = arterialWidth;
      cacheContext.strokeStyle = palette.coreArterial;
      cacheContext.stroke();

      if (cacheZoom >= 1.4 && this.tunnelRoads.length > 0) {
        cacheContext.save();
        cacheContext.lineCap = 'butt';
        cacheContext.setLineDash([5, 4]);
        cacheContext.beginPath();
        for (const tunnel of this.tunnelRoads) {
          if (!isVisible(tunnel)) continue;
          traceCachePolyline(tunnel.xz);
        }
        cacheContext.lineWidth = clamp(1.2 + cacheZoom * 0.45, 1.4, 5.2);
        cacheContext.strokeStyle = palette.tunnelStroke;
        cacheContext.stroke();
        cacheContext.restore();
      }

      // Mini Motorways style open parallel rail brackets framing major spans (no closed endcaps)
      const bridgeWidth = Math.max(1.8, 1.05 * cacheZoom);
      cacheContext.save();
      cacheContext.lineCap = 'butt';
      cacheContext.beginPath();
      for (const bridge of this.bridgeRoads) {
        if (!isVisible(bridge)) continue;
        if (Math.hypot(bridge.maxX - bridge.minX, bridge.maxZ - bridge.minZ) < 10.0) continue;
        traceCachePolyline(bridge.xz);
      }
      cacheContext.lineWidth = bridgeWidth + 2.2;
      cacheContext.strokeStyle = palette.bridgeRail;
      cacheContext.stroke();
      cacheContext.restore();

      cacheContext.beginPath();
      for (const bridge of this.bridgeRoads) {
        if (!isVisible(bridge)) continue;
        traceCachePolyline(bridge.xz);
      }
      cacheContext.lineWidth = bridgeWidth;
      cacheContext.strokeStyle = palette.bridgeDeck;
      cacheContext.stroke();
    }

    this.basemapCache = {
      centerX: cacheCenterX,
      centerZ: cacheCenterZ,
      pixelsPerUnit: cacheZoom,
      widthCss: cacheWidthCss,
      heightCss: cacheHeightCss,
      viewportWidthCss: this.widthCss,
      viewportHeightCss: this.heightCss,
      pixelRatio: basemapPixelRatio,
      builtAtMs: nowMs,
    };
  }

  renderFrame(state: TacticalRadarFrameInput, deltaSeconds: number): void {
    const palette = this.getThemePalette();
    const damping = 1 - Math.exp(-Math.min(0.1, deltaSeconds) * 11);
    this.centerX += (this.targetCenterX - this.centerX) * damping;
    this.centerZ += (this.targetCenterZ - this.centerZ) * damping;
    this.pixelsPerUnit += (this.targetPixelsPerUnit - this.pixelsPerUnit) * damping;

    if (state.followPlate) {
      const followedBus = state.buses.find(bus => bus.plate === state.followPlate);
      if (followedBus) {
        const sidebarInset = window.innerWidth > 960 ? 185 : 0;
        this.targetCenterX = followedBus.x - sidebarInset / this.pixelsPerUnit;
        this.targetCenterZ = followedBus.z;
        this.clampCameraTarget();
      }
    }

    const context = this.context;
    const width = this.widthCss;
    const height = this.heightCss;
    const nowMs = performance.now();
    context.setTransform(this.devicePixelRatio, 0, 0, this.devicePixelRatio, 0, 0);

    // 1. Mini Metro paper / ink base + cached static geography layers
    context.fillStyle = palette.landBg;
    context.fillRect(0, 0, width, height);

    const isCameraSettled =
      Math.abs(this.targetCenterX - this.centerX) * this.pixelsPerUnit < 0.35 &&
      Math.abs(this.targetCenterZ - this.centerZ) * this.pixelsPerUnit < 0.35 &&
      Math.abs(this.targetPixelsPerUnit - this.pixelsPerUnit) < this.pixelsPerUnit * 0.004;

    const expectedBasemapPixelRatio = this.getBasemapPixelRatio();
    let cache = this.basemapCache;
    let shouldRebuildBasemap =
      !cache ||
      cache.viewportWidthCss !== width ||
      cache.viewportHeightCss !== height ||
      cache.pixelRatio !== expectedBasemapPixelRatio;

    if (!shouldRebuildBasemap && cache) {
      if (isCameraSettled) {
        shouldRebuildBasemap =
          Math.abs(cache.centerX - this.centerX) * this.pixelsPerUnit > 0.5 ||
          Math.abs(cache.centerZ - this.centerZ) * this.pixelsPerUnit > 0.5 ||
          Math.abs(cache.pixelsPerUnit - this.pixelsPerUnit) > this.pixelsPerUnit * 0.005;
      } else {
        const scaleRatio = this.pixelsPerUnit / cache.pixelsPerUnit;
        const destWidth = cache.widthCss * scaleRatio;
        const destHeight = cache.heightCss * scaleRatio;
        const destX = width * 0.5 + (cache.centerX - this.centerX) * this.pixelsPerUnit - destWidth * 0.5;
        const destY = height * 0.5 + (cache.centerZ - this.centerZ) * this.pixelsPerUnit - destHeight * 0.5;
        const edgeExposed = destX > 2 || destY > 2 || destX + destWidth < width - 2 || destY + destHeight < height - 2;
        const zoomDrifted = scaleRatio < 0.72 || scaleRatio > 1.42;
        if ((edgeExposed || zoomDrifted) && nowMs - cache.builtAtMs >= 160) {
          shouldRebuildBasemap = true;
        }
      }
    }

    if (shouldRebuildBasemap) {
      this.renderBasemapToCache(nowMs);
      cache = this.basemapCache;
    }

    if (cache) {
      const scaleRatio = this.pixelsPerUnit / cache.pixelsPerUnit;
      const destWidth = cache.widthCss * scaleRatio;
      const destHeight = cache.heightCss * scaleRatio;
      const destX = width * 0.5 + (cache.centerX - this.centerX) * this.pixelsPerUnit - destWidth * 0.5;
      const destY = height * 0.5 + (cache.centerZ - this.centerZ) * this.pixelsPerUnit - destHeight * 0.5;
      context.drawImage(
        this.basemapCanvas,
        0,
        0,
        this.basemapCanvas.width,
        this.basemapCanvas.height,
        destX,
        destY,
        destWidth,
        destHeight,
      );
    }

    const halfViewWorldX = (width * 0.5) / this.pixelsPerUnit + 20;
    const halfViewWorldZ = (height * 0.5) / this.pixelsPerUnit + 20;
    const viewMinX = this.centerX - halfViewWorldX;
    const viewMaxX = this.centerX + halfViewWorldX;
    const viewMinZ = this.centerZ - halfViewWorldZ;
    const viewMaxZ = this.centerZ + halfViewWorldZ;

    const isVisible = (shape: BoundedShape): boolean =>
      shape.maxX >= viewMinX && shape.minX <= viewMaxX && shape.maxZ >= viewMinZ && shape.minZ <= viewMaxZ;

    const tracePolyline = (xz: readonly number[]) => {
      if (xz.length < 4) return;
      context.moveTo(width * 0.5 + (xz[0] - this.centerX) * this.pixelsPerUnit, height * 0.5 + (xz[1] - this.centerZ) * this.pixelsPerUnit);
      for (let offset = 2; offset + 1 < xz.length; offset += 2) {
        context.lineTo(
          width * 0.5 + (xz[offset] - this.centerX) * this.pixelsPerUnit,
          height * 0.5 + (xz[offset + 1] - this.centerZ) * this.pixelsPerUnit,
        );
      }
    };

    // 5. Iconic Mini Metro Line 1 cobalt ribbon with crossties, T-bar endcaps & geometric stations
    if (state.layers.metro) {
      const metroFlatXZ = this.metroTrack.flatXZ;
      context.save();
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.beginPath();
      tracePolyline(metroFlatXZ);
      context.lineWidth = state.selection ? 3.4 : 4.8;
      context.strokeStyle = state.selection ? palette.metroLineDim : palette.metroLine;
      context.stroke();

      if (!state.selection) {
        context.beginPath();
        tracePolyline(metroFlatXZ);
        context.setLineDash([2, 8]);
        context.lineWidth = 1.6;
        context.strokeStyle = palette.metroTick;
        context.stroke();
        context.setLineDash([]);
      }

      if (metroFlatXZ.length >= 4) {
        const [startScreenX, startScreenY] = this.worldToScreen(metroFlatXZ[0], metroFlatXZ[1]);
        const [secondScreenX, secondScreenY] = this.worldToScreen(metroFlatXZ[2], metroFlatXZ[3]);
        const startLength = Math.hypot(secondScreenX - startScreenX, secondScreenY - startScreenY);
        if (startLength > 0.01) {
          drawTerminalCap(
            context,
            startScreenX,
            startScreenY,
            (secondScreenX - startScreenX) / startLength,
            (secondScreenY - startScreenY) / startLength,
            7,
            state.selection ? palette.metroLineDim : palette.metroLine,
            3.2,
          );
        }

        const tailOffset = metroFlatXZ.length - 4;
        const [prevEndScreenX, prevEndScreenY] = this.worldToScreen(metroFlatXZ[tailOffset], metroFlatXZ[tailOffset + 1]);
        const [endScreenX, endScreenY] = this.worldToScreen(metroFlatXZ[tailOffset + 2], metroFlatXZ[tailOffset + 3]);
        const endLength = Math.hypot(endScreenX - prevEndScreenX, endScreenY - prevEndScreenY);
        if (endLength > 0.01) {
          drawTerminalCap(
            context,
            endScreenX,
            endScreenY,
            (endScreenX - prevEndScreenX) / endLength,
            (endScreenY - prevEndScreenY) / endLength,
            7,
            state.selection ? palette.metroLineDim : palette.metroLine,
            3.2,
          );
        }
      }
      context.restore();

      if (this.pixelsPerUnit >= 0.85) {
        context.save();
        context.globalAlpha = state.selection ? 0.38 : 1.0;
        for (const station of this.metroTrack.stations) {
          const [sx, sy] = this.worldToScreen(station.x, station.z);
          if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) continue;
          context.fillStyle = palette.stationFill;
          context.strokeStyle = palette.stationStroke;
          context.lineWidth = 2.2;

          if (station.id === 'L1-01') {
            // Double-ring interchange circle for Ben Thanh hub
            context.beginPath();
            context.arc(sx, sy, 5.6, 0, Math.PI * 2);
            context.fill();
            context.stroke();
            context.beginPath();
            context.arc(sx, sy, 2.4, 0, Math.PI * 2);
            context.stroke();
          } else if (station.id === 'L1-14') {
            // Terminal Square for Suoi Tien Terminal
            drawRoundedRectPath(context, sx, sy, 9.6, 9.6, 1.5);
            context.fill();
            context.stroke();
          } else if (station.id === 'L1-03' || station.id === 'L1-06') {
            // Mini Metro Triangle stations for Ba Son & Thao Dien
            const radius = 5.4;
            context.beginPath();
            context.moveTo(sx, sy - radius);
            context.lineTo(sx + radius * 0.9, sy + radius * 0.72);
            context.lineTo(sx - radius * 0.9, sy + radius * 0.72);
            context.closePath();
            context.fill();
            context.stroke();
          } else {
            context.beginPath();
            context.arc(sx, sy, 4.1, 0, Math.PI * 2);
            context.fill();
            context.stroke();
          }
        }
        context.restore();
      }
    }

    // 6. Refined translucent road-snapped congestion hairlines (busy & congested only)
    if (state.layers.traffic && this.pixelsPerUnit >= 0.72) {
      const snappedCongestion = this.getSnappedCongestionRoads(state);
      const tomTomRibbons = state.trafficRibbons.filter(
        ribbon => ribbon.source === 'tomtom' && ribbon.severity !== 'smooth',
      );
      if (snappedCongestion.length > 0 || tomTomRibbons.length > 0) {
        const isTrafficFocus = state.selection?.kind === 'hotspot' || this.hoveredTarget?.kind === 'hotspot';
        const congestedAlpha = isTrafficFocus ? 0.76 : state.selection ? 0.15 : 0.42;
        const busyAlpha = isTrafficFocus ? 0.46 : state.selection ? 0.10 : 0.22;
        const hairlineBase = clamp(1.5 + this.pixelsPerUnit * 0.14, 1.5, 2.5);

        context.save();
        context.lineCap = 'round';
        context.lineJoin = 'round';
        for (const severityPass of ['busy', 'congested'] as const) {
          context.globalAlpha = severityPass === 'congested' ? congestedAlpha : busyAlpha;
          context.lineWidth = severityPass === 'congested' ? hairlineBase : hairlineBase * 0.80;
          context.strokeStyle = severityPass === 'congested' ? palette.congested : palette.busy;
          context.beginPath();
          for (const item of snappedCongestion) {
            if (item.severity !== severityPass || !isVisible(item.shape)) continue;
            tracePolyline(item.shape.xz);
          }
          for (const ribbon of tomTomRibbons) {
            if (ribbon.severity !== severityPass) continue;
            const [ax, ay] = this.worldToScreen(ribbon.ax, ribbon.az);
            const [bx, by] = this.worldToScreen(ribbon.bx, ribbon.bz);
            context.moveTo(ax, ay);
            context.lineTo(bx, by);
          }
          context.stroke();
        }
        context.restore();
      }
    }

    // 7. Hover route preview + Selected route two-tone polyline OR Stop approach paths & walking trail
    this.drawHoverRoutePreview(context, state, tracePolyline);
    this.drawSelectedRouteOverlay(context, state, tracePolyline);
    this.drawStopApproachOverlay(context, state, tracePolyline);

    // 8. Calm geographic labels (waterways in italic steel-blue, districts in medium-white with dark halo)
    this.drawMapLabels(context, width, height);

    // 9. Collision-decluttered bus stops + illustrated vehicle stickers + hotspot diamonds + hover tooltip
    this.hitTargets = [];
    this.selectedStopPillBounds = null;
    this.drawBusStopsLayer(context, state, width, height);
    this.drawUserLocationLayer(context, state);
    this.drawVehicleLayer(context, state, width, height);
    this.drawHotspotMarkers(context, state);
    this.drawSelectedStopPill(context, state);
    this.drawHoverTooltip(context, state, width, height);
  }

  private drawStopApproachOverlay(
    context: CanvasRenderingContext2D,
    state: TacticalRadarFrameInput,
    tracePolyline: (xz: readonly number[]) => void,
  ): void {
    if (state.selection?.kind !== 'stop') return;
    const arrivals = state.stopArrivals ?? [];
    if (arrivals.length === 0) return;

    const palette = this.getThemePalette();
    const highlightedArrivals = arrivals.slice(0, 3);
    context.save();
    context.lineCap = 'round';
    context.lineJoin = 'round';

    for (let rankIndex = highlightedArrivals.length - 1; rankIndex >= 0; rankIndex--) {
      const arrival = highlightedArrivals[rankIndex];
      if (arrival.approachXZ.length < 4) continue;
      context.beginPath();
      tracePolyline(arrival.approachXZ);
      context.lineWidth = rankIndex === 0 ? 7.5 : 5.5;
      context.strokeStyle = rankIndex === 0 ? 'rgba(31, 157, 85, 0.20)' : 'rgba(30, 99, 198, 0.14)';
      context.stroke();

      context.beginPath();
      tracePolyline(arrival.approachXZ);
      context.lineWidth = rankIndex === 0 ? 3.4 : 2.4;
      context.strokeStyle = rankIndex === 0 ? palette.stopWait : arrival.liveryColorHex;
      context.stroke();
    }

    if (state.userLocation) {
      const [userScreenX, userScreenY] = this.worldToScreen(state.userLocation.x, state.userLocation.z);
      const [stopScreenX, stopScreenY] = this.worldToScreen(state.selection.stop.x, state.selection.stop.z);
      context.beginPath();
      context.setLineDash([5, 5]);
      context.moveTo(userScreenX, userScreenY);
      context.lineTo(stopScreenX, stopScreenY);
      context.lineWidth = 2;
      context.strokeStyle = palette.metroLine;
      context.stroke();
      context.setLineDash([]);
    }
    context.restore();
  }

  private drawBusStopsLayer(
    context: CanvasRenderingContext2D,
    state: TacticalRadarFrameInput,
    width: number,
    height: number,
  ): void {
    const selectedStop = state.selection?.kind === 'stop' ? state.selection.stop : null;
    const pinnedSet = state.pinnedStopIds ?? new Set<number>();
    if (!state.layers.stops && !selectedStop) return;

    const placedStopCoords: Array<{ x: number; y: number }> = [];
    const minStopSpacingPx = this.pixelsPerUnit >= 4.2 ? 22 : 30;
    const minStopSpacingSq = minStopSpacingPx * minStopSpacingPx;

    const canPlaceStopPin = (screenX: number, screenY: number): boolean => {
      for (const existing of placedStopCoords) {
        const deltaX = screenX - existing.x;
        const deltaY = screenY - existing.y;
        if (deltaX * deltaX + deltaY * deltaY < minStopSpacingSq) return false;
      }
      placedStopCoords.push({ x: screenX, y: screenY });
      return true;
    };

    if (selectedStop) {
      const [sx, sy] = this.worldToScreen(selectedStop.x, selectedStop.z);
      placedStopCoords.push({ x: sx, y: sy });
    }

    if (state.layers.stops) {
      const palette = this.getThemePalette();
      const hoveredStopId = this.hoveredTarget?.kind === 'stop' ? this.hoveredTarget.stopId : null;
      context.save();
      if (this.pixelsPerUnit < 2.5) {
        for (const pinnedId of pinnedSet) {
          const stop = this.stopsMap[String(pinnedId)];
          if (!stop || (selectedStop && stop.id === selectedStop.id)) continue;
          const [sx, sy] = this.worldToScreen(stop.x, stop.z);
          if (sx < 16 || sx > width - 16 || sy < 68 || sy > height - 68) continue;

          const isHovered = stop.id === hoveredStopId;
          context.globalAlpha = isHovered ? 1.0 : state.selection ? 0.45 : 0.95;
          if (isHovered) {
            context.beginPath();
            context.arc(sx, sy, 9.5, 0, Math.PI * 2);
            context.lineWidth = 1.8;
            context.strokeStyle = palette.metroLine;
            context.stroke();
          }
          drawRoundedRectPath(context, sx, sy, isHovered ? 12 : 10, isHovered ? 12 : 10, 2.5);
          context.fillStyle = palette.pinnedStopFill;
          context.fill();
          context.lineWidth = 2;
          context.strokeStyle = palette.pinnedStopStroke;
          context.stroke();

          this.hitTargets.push({ kind: 'stop', id: String(stop.id), screenX: sx, screenY: sy, radius: 11 });
        }
      } else {
        for (const entry of this.mappedStops) {
          const stop = entry.stop;
          if (selectedStop && stop.id === selectedStop.id) continue;
          const isPinned = pinnedSet.has(stop.id);
          const isHovered = stop.id === hoveredStopId;
          if (!isPinned && !isHovered && this.pixelsPerUnit < 4.2 && entry.routeCount < 5) continue;
          const [sx, sy] = this.worldToScreen(stop.x, stop.z);
          if (sx < 16 || sx > width - 16 || sy < 68 || sy > height - 68) continue;
          if (!isPinned && !isHovered && !canPlaceStopPin(sx, sy)) continue;

          context.globalAlpha = isHovered ? 1.0 : state.selection ? 0.45 : 0.95;
          if (isHovered) {
            context.beginPath();
            context.arc(sx, sy, 9.5, 0, Math.PI * 2);
            context.lineWidth = 1.8;
            context.strokeStyle = palette.metroLine;
            context.stroke();
          }
          const markerSize = (isPinned ? 10 : 8) + (isHovered ? 2.2 : 0);
          drawRoundedRectPath(context, sx, sy, markerSize, markerSize, 2.5);
          context.fillStyle = isPinned ? palette.pinnedStopFill : palette.stopDefaultFill;
          context.fill();
          context.lineWidth = isPinned ? 2.0 : 1.7;
          context.strokeStyle = isPinned ? palette.pinnedStopStroke : palette.stopDefaultStroke;
          context.stroke();

          this.hitTargets.push({ kind: 'stop', id: String(stop.id), screenX: sx, screenY: sy, radius: 11 });
        }
      }
      context.restore();
    }

    if (selectedStop) {
      const palette = this.getThemePalette();
      const [sx, sy] = this.worldToScreen(selectedStop.x, selectedStop.z);
      context.save();
      context.beginPath();
      context.arc(sx, sy, 18, 0, Math.PI * 2);
      context.fillStyle = this.themeMode === 'dark' ? 'rgba(46, 189, 107, 0.22)' : 'rgba(31, 157, 85, 0.16)';
      context.fill();
      context.lineWidth = 2.2;
      context.strokeStyle = palette.stopWait;
      context.stroke();

      drawRoundedRectPath(context, sx, sy, 13, 13, 3);
      context.fillStyle = palette.stopWait;
      context.fill();
      context.lineWidth = 2.2;
      context.strokeStyle = palette.stationFill;
      context.stroke();

      const badgeText = `Waiting / ${selectedStop.name}`;
      context.font = '600 11.5px Inter, system-ui, sans-serif';
      const pillWidth = Math.min(240, context.measureText(badgeText).width + 16);
      const pillY = sy - 38;
      this.selectedStopPillBounds = {
        minX: sx - pillWidth * 0.5 - 8,
        maxX: sx + pillWidth * 0.5 + 8,
        minY: pillY - 14,
        maxY: pillY + 14,
      };
      context.restore();

      this.hitTargets.push({ kind: 'stop', id: String(selectedStop.id), screenX: sx, screenY: sy, radius: 18 });
    }
  }

  private drawSelectedStopPill(context: CanvasRenderingContext2D, state: TacticalRadarFrameInput): void {
    const selectedStop = state.selection?.kind === 'stop' ? state.selection.stop : null;
    if (!selectedStop) return;
    const palette = this.getThemePalette();
    const [sx, sy] = this.worldToScreen(selectedStop.x, selectedStop.z);
    const badgeText = `Waiting / ${selectedStop.name}`;
    context.save();
    context.font = '600 11.5px Inter, system-ui, sans-serif';
    const pillWidth = Math.min(240, context.measureText(badgeText).width + 16);
    const pillY = sy - 38;
    drawRoundedRectPath(context, sx, pillY, pillWidth, 22, 11);
    context.fillStyle = palette.stopWait;
    context.fill();
    context.lineWidth = 1.6;
    context.strokeStyle = palette.stationStroke;
    context.stroke();
    context.fillStyle = '#FFFFFF';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(badgeText, sx, pillY + 0.5, pillWidth - 12);
    context.restore();
  }

  private drawUserLocationLayer(context: CanvasRenderingContext2D, state: TacticalRadarFrameInput): void {
    if (!state.userLocation) return;
    const palette = this.getThemePalette();
    const [sx, sy] = this.worldToScreen(state.userLocation.x, state.userLocation.z);
    context.save();
    context.beginPath();
    context.arc(sx, sy, 16, 0, Math.PI * 2);
    context.fillStyle = this.themeMode === 'dark' ? 'rgba(58, 134, 232, 0.24)' : 'rgba(30, 99, 198, 0.18)';
    context.fill();

    context.beginPath();
    context.arc(sx, sy, 6.5, 0, Math.PI * 2);
    context.fillStyle = palette.metroLine;
    context.fill();
    context.lineWidth = 2.2;
    context.strokeStyle = palette.stationFill;
    context.stroke();
    context.restore();
  }

  private drawSelectedRouteOverlay(
    context: CanvasRenderingContext2D,
    state: TacticalRadarFrameInput,
    tracePolyline: (xz: readonly number[]) => void,
  ): void {
    const selection = state.selection;
    if (!selection || selection.kind === 'hotspot') return;

    const palette = this.getThemePalette();
    let passedXZ: number[] = [];
    let upcomingXZ: number[] = [];
    let startLabel = '';
    let endLabel = '';
    let startPos: [number, number] | null = null;
    let endPos: [number, number] | null = null;
    let startDirectionPos: [number, number] | null = null;
    let endDirectionPos: [number, number] | null = null;
    let routeStrokeColor = palette.metroLine;

    if (selection.kind === 'bus') {
      const liveBus = state.buses.find(item => item.plate === selection.bus.plate) ?? selection.bus;
      const route = this.routeById.get(liveBus.routeId);
      const variant = route?.vars.find(item => item.varId === liveBus.varId) ?? route?.vars[0];
      if (!variant || variant.flatXZ.length < 4) return;
      routeStrokeColor = classifyBusLivery(liveBus.routeNo).fillHex;
      const cumulative = this.getCumulativeMeters(liveBus.routeId, variant.varId, variant.flatXZ);
      const split = splitPolylineAtDistance(variant.flatXZ, cumulative, liveBus.distAlongRoute);
      passedXZ = split.passedXZ;
      upcomingXZ = split.upcomingXZ;
      startLabel = variant.startStop;
      endLabel = variant.endStop;
      startPos = [variant.flatXZ[0], variant.flatXZ[1]];
      startDirectionPos = [variant.flatXZ[2], variant.flatXZ[3]];
      endPos = [variant.flatXZ[variant.flatXZ.length - 2], variant.flatXZ[variant.flatXZ.length - 1]];
      endDirectionPos = [variant.flatXZ[variant.flatXZ.length - 4], variant.flatXZ[variant.flatXZ.length - 3]];

      if (this.pixelsPerUnit >= 2.2) {
        for (const stopId of variant.stopIds) {
          const stop = this.stopsMap[String(stopId)];
          if (!stop) continue;
          const [sx, sy] = this.worldToScreen(stop.x, stop.z);
          context.beginPath();
          context.arc(sx, sy, 3.0, 0, Math.PI * 2);
          context.fillStyle = palette.stationFill;
          context.fill();
          context.lineWidth = 1.6;
          context.strokeStyle = palette.stationStroke;
          context.stroke();
        }
      }
    } else if (selection.kind === 'metro') {
      const liveTrain = state.trains.find(item => item.id === selection.train.id) ?? selection.train;
      routeStrokeColor = palette.metroLine;
      const forwardXZ = this.metroTrack.flatXZ;
      const flatXZ =
        liveTrain.direction === 'outbound'
          ? forwardXZ
          : (() => {
              const reversed: number[] = [];
              for (let offset = forwardXZ.length - 2; offset >= 0; offset -= 2) {
                reversed.push(forwardXZ[offset], forwardXZ[offset + 1]);
              }
              return reversed;
            })();
      const cumulative = buildCumulativeDistances(flatXZ);
      const totalMeters = cumulative[cumulative.length - 1] ?? 19700;
      const split = splitPolylineAtDistance(flatXZ, cumulative, liveTrain.progress * totalMeters);
      passedXZ = split.passedXZ;
      upcomingXZ = split.upcomingXZ;
      startLabel = liveTrain.direction === 'outbound' ? 'Ben Thanh Station' : 'Suoi Tien';
      endLabel = liveTrain.direction === 'outbound' ? 'Suoi Tien' : 'Ben Thanh Station';
      startPos = [flatXZ[0], flatXZ[1]];
      startDirectionPos = [flatXZ[2], flatXZ[3]];
      endPos = [flatXZ[flatXZ.length - 2], flatXZ[flatXZ.length - 1]];
      endDirectionPos = [flatXZ[flatXZ.length - 4], flatXZ[flatXZ.length - 3]];
    } else if (selection.kind === 'route') {
      const variant =
        selection.route.vars.find(item => item.varId === state.selectedRouteVariantId) ?? selection.route.vars[0];
      if (!variant || variant.flatXZ.length < 4) return;
      routeStrokeColor = classifyBusLivery(selection.route.routeNo).fillHex;
      upcomingXZ = variant.flatXZ;
      startLabel = variant.startStop;
      endLabel = variant.endStop;
      startPos = [variant.flatXZ[0], variant.flatXZ[1]];
      startDirectionPos = [variant.flatXZ[2], variant.flatXZ[3]];
      endPos = [variant.flatXZ[variant.flatXZ.length - 2], variant.flatXZ[variant.flatXZ.length - 1]];
      endDirectionPos = [variant.flatXZ[variant.flatXZ.length - 4], variant.flatXZ[variant.flatXZ.length - 3]];
    }

    context.save();
    context.lineCap = 'round';
    context.lineJoin = 'round';

    if (passedXZ.length >= 4) {
      context.beginPath();
      tracePolyline(passedXZ);
      context.lineWidth = 4.2;
      context.strokeStyle = palette.selectedPassed;
      context.stroke();
    }

    if (upcomingXZ.length >= 4) {
      context.beginPath();
      tracePolyline(upcomingXZ);
      context.lineWidth = 4.8;
      context.strokeStyle = routeStrokeColor;
      context.stroke();
    }

    const drawTerminalNode = (
      pos: [number, number] | null,
      neighborPos: [number, number] | null,
      label: string,
      capColor: string,
    ) => {
      if (!pos) return;
      const [sx, sy] = this.worldToScreen(pos[0], pos[1]);
      if (neighborPos) {
        const [nx, ny] = this.worldToScreen(neighborPos[0], neighborPos[1]);
        const deltaX = nx - sx;
        const deltaY = ny - sy;
        const axisLength = Math.hypot(deltaX, deltaY);
        if (axisLength > 0.01) {
          drawTerminalCap(context, sx, sy, deltaX / axisLength, deltaY / axisLength, 7, capColor, 3.2);
        }
      }
      context.beginPath();
      context.arc(sx, sy, 5.2, 0, Math.PI * 2);
      context.fillStyle = palette.stationFill;
      context.fill();
      context.lineWidth = 2.4;
      context.strokeStyle = palette.stationStroke;
      context.stroke();

      if (label) {
        context.font = '600 11.5px Inter, system-ui, sans-serif';
        context.textAlign = 'left';
        context.textBaseline = 'middle';
        context.lineWidth = 3.2;
        context.strokeStyle = palette.labelDistrictHalo;
        context.strokeText(label, sx + 10, sy);
        context.fillStyle = palette.labelLandmark;
        context.fillText(label, sx + 10, sy);
      }
    };

    drawTerminalNode(startPos, startDirectionPos, startLabel, palette.selectedPassed);
    drawTerminalNode(endPos, endDirectionPos, endLabel, routeStrokeColor);
    context.restore();
  }

  private drawMapLabels(context: CanvasRenderingContext2D, width: number, height: number): void {
    const palette = this.getThemePalette();
    context.save();
    context.textAlign = 'center';
    context.textBaseline = 'middle';

    for (const item of DISTRICT_LABELS) {
      if (this.pixelsPerUnit < item.minZoom) continue;
      if (item.maxZoom !== undefined && this.pixelsPerUnit > item.maxZoom) continue;
      const [sx, sy] = this.worldToScreen(item.x, item.z);
      if (sx < 56 || sx > width - 56 || sy < 68 || sy > height - 88) continue;

      if (item.kind === 'water') {
        const spacedWater = item.label.toUpperCase().split('').join(' ');
        context.font = '600 10.5px Inter, system-ui, sans-serif';
        context.fillStyle = palette.labelWater;
        context.fillText(spacedWater, sx, sy);
        continue;
      }

      if (item.kind === 'landmark') {
        context.font = '600 11px Inter, system-ui, sans-serif';
        context.lineWidth = 3;
        context.strokeStyle = palette.labelLandmarkHalo;
        context.strokeText(item.label, sx, sy);
        context.fillStyle = palette.labelLandmark;
        context.fillText(item.label, sx, sy);
        continue;
      }

      context.font = '600 12px Inter, system-ui, sans-serif';
      context.lineWidth = 3.5;
      context.strokeStyle = palette.labelDistrictHalo;
      context.strokeText(item.label, sx, sy);
      context.fillStyle = palette.labelDistrict;
      context.fillText(item.label, sx, sy);
    }
    context.restore();
  }

  private drawHotspotMarkers(context: CanvasRenderingContext2D, state: TacticalRadarFrameInput): void {
    if (!state.layers.traffic || state.hotspots.length === 0) return;
    if (state.selection && state.selection.kind !== 'hotspot') return;

    const palette = this.getThemePalette();
    const selectedHotspotId = state.selection?.kind === 'hotspot' ? state.selection.hotspot.id : null;
    const hoveredHotspotId = this.hoveredTarget?.kind === 'hotspot' ? this.hoveredTarget.hotspotId : null;
    const minHotspotGapSq = this.pixelsPerUnit < 0.85 ? 48 * 48 : 32 * 32;
    const placedHotspotCoords: Array<{ x: number; y: number }> = [];
    for (const hotspot of state.hotspots) {
      const [sx, sy] = this.worldToScreen(hotspot.x, hotspot.z);
      if (sx < 24 || sx > this.widthCss - 24 || sy < 72 || sy > this.heightCss - 72) continue;
      const isSelected = hotspot.id === selectedHotspotId;
      const isHovered = hotspot.id === hoveredHotspotId;
      if (!isSelected && !isHovered) {
        if (placedHotspotCoords.length >= 6) continue;
        if (placedHotspotCoords.some(existing => (sx - existing.x) ** 2 + (sy - existing.y) ** 2 < minHotspotGapSq)) {
          continue;
        }
      }
      placedHotspotCoords.push({ x: sx, y: sy });
      const color = hotspot.severity === 'congested' ? palette.congested : palette.busy;
      const diamondRadius = isSelected ? 8.5 : isHovered ? 7.5 : 5.5;

      context.save();
      if (isSelected || isHovered) {
        context.beginPath();
        context.arc(sx, sy, diamondRadius + 5.5, 0, Math.PI * 2);
        context.fillStyle =
          hotspot.severity === 'congested'
            ? this.themeMode === 'dark'
              ? 'rgba(239, 91, 82, 0.22)'
              : 'rgba(216, 72, 64, 0.16)'
            : this.themeMode === 'dark'
              ? 'rgba(242, 163, 58, 0.20)'
              : 'rgba(223, 143, 42, 0.16)';
        context.fill();
      }

      context.beginPath();
      context.moveTo(sx, sy - diamondRadius);
      context.lineTo(sx + diamondRadius, sy);
      context.lineTo(sx, sy + diamondRadius);
      context.lineTo(sx - diamondRadius, sy);
      context.closePath();
      context.fillStyle = color;
      context.fill();
      context.lineWidth = 1.5;
      context.strokeStyle = palette.stationFill;
      context.stroke();

      context.beginPath();
      context.arc(sx, sy, 1.8, 0, Math.PI * 2);
      context.fillStyle = palette.stationFill;
      context.fill();
      context.restore();

      this.hitTargets.push({ kind: 'hotspot', id: hotspot.id, screenX: sx, screenY: sy, radius: 14 });
    }
  }

  private drawVehicleLayer(
    context: CanvasRenderingContext2D,
    state: TacticalRadarFrameInput,
    width: number,
    height: number,
  ): void {
    const selectedBusPlate = state.selection?.kind === 'bus' ? state.selection.bus.plate : null;
    const selectedMetroId = state.selection?.kind === 'metro' ? state.selection.train.id : null;
    const selectedRouteId = state.selection?.kind === 'route' ? state.selection.route.routeId : null;
    const isStopWaitFocus = state.selection?.kind === 'stop';
    const hasActiveFocus =
      selectedBusPlate !== null || selectedMetroId !== null || selectedRouteId !== null || isStopWaitFocus;

    const incomingRankByPlate = new Map<string, number>();
    const incomingArrivalByPlate = new Map<string, IncomingBusArrival>();
    if (isStopWaitFocus && state.stopArrivals) {
      for (let rankIndex = 0; rankIndex < state.stopArrivals.length; rankIndex++) {
        const arrival = state.stopArrivals[rankIndex];
        incomingRankByPlate.set(arrival.bus.plate, rankIndex);
        incomingArrivalByPlate.set(arrival.bus.plate, arrival);
      }
    }

    const stickerScale = clamp(0.60 + (this.pixelsPerUnit - 0.12) * 0.24, 0.60, 1.18);
    const stickerFootprintPx = Math.ceil(30 * stickerScale);
    const minSpacingPx =
      this.pixelsPerUnit < 0.7
        ? Math.max(28, stickerFootprintPx + 4)
        : this.pixelsPerUnit < 2.2
          ? Math.max(40, stickerFootprintPx + 8)
          : this.pixelsPerUnit < 3.0
            ? 22
            : 14;
    const minSpacingSq = minSpacingPx * minSpacingPx;
    const placedCoords: Array<{ x: number; y: number }> = [];

    let selectedBusRef = selectedBusPlate ? state.buses.find(bus => bus.plate === selectedBusPlate) ?? null : null;
    let selectedTrainRef = selectedMetroId ? state.trains.find(train => train.id === selectedMetroId) ?? null : null;
    const hoveredBusPlate =
      this.hoveredTarget?.kind === 'bus' && this.hoveredTarget.plate !== selectedBusPlate
        ? this.hoveredTarget.plate
        : null;
    const hoveredMetroId =
      this.hoveredTarget?.kind === 'metro' && this.hoveredTarget.trainId !== selectedMetroId
        ? this.hoveredTarget.trainId
        : null;
    let hoveredBusRef: InterpolatedBus | null = null;
    let hoveredTrainRef: MetroTrainState | null = null;

    if (selectedBusRef) {
      const [selX, selY] = this.worldToScreen(selectedBusRef.x, selectedBusRef.z);
      placedCoords.push({ x: selX, y: selY });
    } else if (selectedTrainRef) {
      const [selX, selY] = this.worldToScreen(selectedTrainRef.x, selectedTrainRef.z);
      placedCoords.push({ x: selX, y: selY });
    }

    const visibleLabelBoxes = DISTRICT_LABELS.filter(
      item =>
        this.pixelsPerUnit >= item.minZoom &&
        (item.maxZoom === undefined || this.pixelsPerUnit <= item.maxZoom),
    ).map(item => {
      const [sx, sy] = this.worldToScreen(item.x, item.z);
      return { sx, sy };
    });

    const isMobileViewport = width <= 960;
    const isInsideHudExclusion = (screenX: number, screenY: number): boolean => {
      if (hasActiveFocus && !isMobileViewport && screenX < 400) return true;
      if (hasActiveFocus && isMobileViewport && screenY > height * 0.42) return true;
      if (screenX > width - (isMobileViewport ? 215 : 365) && screenY < (isMobileViewport ? 56 : 74)) return true;
      if (!hasActiveFocus && isMobileViewport && screenY > height - 74) return true;
      if (!hasActiveFocus && !isMobileViewport && Math.abs(screenX - width * 0.5) < 285 && screenY > height - 88) {
        return true;
      }
      for (const labelBox of visibleLabelBoxes) {
        if (Math.abs(screenX - labelBox.sx) < 58 && Math.abs(screenY - labelBox.sy) < 18) return true;
      }
      return false;
    };

    const canPlaceUnselected = (screenX: number, screenY: number): boolean => {
      for (const existing of placedCoords) {
        const dx = screenX - existing.x;
        const dy = screenY - existing.y;
        if (dx * dx + dy * dy < minSpacingSq) return false;
      }
      placedCoords.push({ x: screenX, y: screenY });
      return true;
    };

    // Pass 1: Unselected background stickers (ghosted to 20% opacity when focusing a vehicle/route)
    context.save();
    if (state.layers.buses) {
      for (const movingPass of [true, false]) {
        for (const bus of state.buses) {
          if ((bus.speedKmh > 2) !== movingPass) continue;
          if (bus.plate === selectedBusPlate) {
            selectedBusRef = bus;
            continue;
          }
          if (bus.plate === hoveredBusPlate) {
            hoveredBusRef = bus;
            continue;
          }
          if (isStopWaitFocus && incomingRankByPlate.has(bus.plate)) {
            continue;
          }
          const [sx, sy] = this.worldToScreen(bus.x, bus.z);
          if (sx < 16 || sx > width - 16 || sy < 68 || sy > height - 68) continue;
          if (isInsideHudExclusion(sx, sy)) continue;

          const belongsToSelectedRoute = selectedRouteId !== null && bus.routeId === selectedRouteId;
          if (!canPlaceUnselected(sx, sy)) continue;

          context.globalAlpha = hasActiveFocus && !belongsToSelectedRoute ? 0.2 : 1.0;
          const livery = classifyBusLivery(bus.routeNo);
          this.drawVehicleSticker(context, sx, sy, bus.headingRad, livery.fillHex, false, stickerScale);
          this.hitTargets.push({ kind: 'bus', id: bus.plate, screenX: sx, screenY: sy, radius: 15 });
        }
      }
    }

    if (state.layers.metro) {
      for (const train of state.trains) {
        if (train.id === selectedMetroId) {
          selectedTrainRef = train;
          continue;
        }
        if (train.id === hoveredMetroId) {
          hoveredTrainRef = train;
          continue;
        }
        const [sx, sy] = this.worldToScreen(train.x, train.z);
        if (sx < 16 || sx > width - 16 || sy < 68 || sy > height - 68) continue;

        context.globalAlpha = hasActiveFocus ? 0.25 : 1.0;
        this.drawVehicleSticker(context, sx, sy, train.headingRad, this.getThemePalette().metroLine, true, stickerScale * 1.05);
        this.hitTargets.push({ kind: 'metro', id: train.id, screenX: sx, screenY: sy, radius: 18 });
      }
    }
    context.restore();

    if (hoveredBusRef) {
      const [sx, sy] = this.worldToScreen(hoveredBusRef.x, hoveredBusRef.z);
      const livery = classifyBusLivery(hoveredBusRef.routeNo);
      const palette = this.getThemePalette();
      context.save();
      context.beginPath();
      context.arc(sx, sy, 18, 0, Math.PI * 2);
      context.lineWidth = 1.8;
      context.strokeStyle = palette.selectedHaloStroke;
      context.stroke();
      this.drawVehicleSticker(context, sx, sy, hoveredBusRef.headingRad, livery.fillHex, false, stickerScale * 1.22);
      context.restore();
      this.hitTargets.push({ kind: 'bus', id: hoveredBusRef.plate, screenX: sx, screenY: sy, radius: 18 });
    } else if (hoveredTrainRef) {
      const [sx, sy] = this.worldToScreen(hoveredTrainRef.x, hoveredTrainRef.z);
      const palette = this.getThemePalette();
      context.save();
      context.beginPath();
      context.arc(sx, sy, 22, 0, Math.PI * 2);
      context.lineWidth = 1.8;
      context.strokeStyle = palette.selectedHaloStroke;
      context.stroke();
      this.drawVehicleSticker(
        context,
        sx,
        sy,
        hoveredTrainRef.headingRad,
        palette.metroLine,
        true,
        stickerScale * 1.22,
      );
      context.restore();
      this.hitTargets.push({ kind: 'metro', id: hoveredTrainRef.id, screenX: sx, screenY: sy, radius: 22 });
    }

    // Pass 2: Selected vehicle halo ring + Stop-wait approaching buses with collision-free live ETA tags
    if (isStopWaitFocus && state.layers.buses && state.stopArrivals) {
      const displayArrivals = state.stopArrivals.slice(0, 6);
      const placedPillBounds: Array<{ minX: number; maxX: number; minY: number; maxY: number }> = [];
      if (state.selection?.kind === 'stop') {
        const [stopX, stopY] = this.worldToScreen(state.selection.stop.x, state.selection.stop.z);
        placedPillBounds.push({ minX: stopX - 24, maxX: stopX + 24, minY: stopY - 24, maxY: stopY + 24 });
      }
      if (this.selectedStopPillBounds) {
        placedPillBounds.push(this.selectedStopPillBounds);
      }

      for (const arrival of displayArrivals) {
        const [busScreenX, busScreenY] = this.worldToScreen(arrival.bus.x, arrival.bus.z);
        placedPillBounds.push({
          minX: busScreenX - 18,
          maxX: busScreenX + 18,
          minY: busScreenY - 14,
          maxY: busScreenY + 14,
        });
      }

      for (let rankIndex = displayArrivals.length - 1; rankIndex >= 0; rankIndex--) {
        const arrival = displayArrivals[rankIndex];
        const [sx, sy] = this.worldToScreen(arrival.bus.x, arrival.bus.z);
        if (sx < 380 && window.innerWidth > 960) continue;
        this.drawVehicleSticker(
          context,
          sx,
          sy,
          arrival.bus.headingRad,
          arrival.liveryColorHex,
          false,
          rankIndex === 0 ? stickerScale * 1.18 : stickerScale * 1.05,
        );
        this.hitTargets.push({ kind: 'bus', id: arrival.bus.plate, screenX: sx, screenY: sy, radius: 18 });

        if (rankIndex < 3) {
          const etaMinutes = Math.max(1, Math.round(arrival.etaSeconds / 60));
          const etaLabel = arrival.remainingMeters <= 200 ? 'Arriving' : `${etaMinutes}m`;
          const badgeText = `${arrival.bus.routeNo} / ${etaLabel}`;
          context.save();
          context.font = '600 11px "JetBrains Mono", Inter, monospace';
          const pillWidth = context.measureText(badgeText).width + 14;
          const candidateOffsets = [-28, 28, -50, 50];
          let chosenPillY: number | null = null;
          for (const offsetY of candidateOffsets) {
            const testY = sy + offsetY;
            const testBounds = {
              minX: sx - pillWidth * 0.5 - 4,
              maxX: sx + pillWidth * 0.5 + 4,
              minY: testY - 11,
              maxY: testY + 11,
            };
            const overlaps = placedPillBounds.some(
              existing =>
                testBounds.minX < existing.maxX &&
                testBounds.maxX > existing.minX &&
                testBounds.minY < existing.maxY &&
                testBounds.maxY > existing.minY,
            );
            if (!overlaps) {
              chosenPillY = testY;
              placedPillBounds.push(testBounds);
              break;
            }
          }
          if (chosenPillY !== null) {
            const palette = this.getThemePalette();
            drawRoundedRectPath(context, sx, chosenPillY, pillWidth, 20, 10);
            context.fillStyle = rankIndex === 0 ? palette.stopWait : palette.pillBg;
            context.fill();
            context.lineWidth = 1;
            context.strokeStyle = palette.pillBorder;
            context.stroke();
            context.fillStyle = rankIndex === 0 ? '#FFFFFF' : palette.pillFg;
            context.textAlign = 'center';
            context.textBaseline = 'middle';
            context.fillText(badgeText, sx, chosenPillY + 0.5);
          }
          context.restore();
        }
      }
    }

    if (selectedBusRef) {
      const [sx, sy] = this.worldToScreen(selectedBusRef.x, selectedBusRef.z);
      const livery = classifyBusLivery(selectedBusRef.routeNo);
      this.drawSelectedHighlight(
        context,
        sx,
        sy,
        selectedBusRef.headingRad,
        livery.fillHex,
        false,
        stickerScale * 1.24,
        `${selectedBusRef.routeNo} / ≈${Math.round(selectedBusRef.speedKmh)} km/h`,
      );
      this.hitTargets.push({ kind: 'bus', id: selectedBusRef.plate, screenX: sx, screenY: sy, radius: 22 });
    } else if (selectedTrainRef) {
      const [sx, sy] = this.worldToScreen(selectedTrainRef.x, selectedTrainRef.z);
      this.drawSelectedHighlight(
        context,
        sx,
        sy,
        selectedTrainRef.headingRad,
        this.getThemePalette().metroLine,
        true,
        stickerScale * 1.24,
        `M1 / ≈${Math.round(selectedTrainRef.speedKmh)} km/h`,
      );
      this.hitTargets.push({ kind: 'metro', id: selectedTrainRef.id, screenX: sx, screenY: sy, radius: 24 });
    }
  }

  private drawHoverRoutePreview(
    context: CanvasRenderingContext2D,
    state: TacticalRadarFrameInput,
    tracePolyline: (xz: readonly number[]) => void,
  ): void {
    if (state.selection || this.hoveredTarget?.kind !== 'bus') return;
    const hoveredPlate = this.hoveredTarget.plate;
    const hoveredBus = state.buses.find(bus => bus.plate === hoveredPlate);
    if (!hoveredBus) return;
    const route = this.routeById.get(hoveredBus.routeId);
    const variant = route?.vars.find(item => item.varId === hoveredBus.varId) ?? route?.vars[0];
    if (!variant || variant.flatXZ.length < 4) return;

    const livery = classifyBusLivery(hoveredBus.routeNo);
    context.save();
    context.globalAlpha = 0.34;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.setLineDash([7, 5]);
    context.beginPath();
    tracePolyline(variant.flatXZ);
    context.lineWidth = clamp(2.2 + this.pixelsPerUnit * 0.18, 2.2, 3.6);
    context.strokeStyle = livery.fillHex;
    context.stroke();
    context.restore();
  }

  private drawHoverTooltip(
    context: CanvasRenderingContext2D,
    state: TacticalRadarFrameInput,
    width: number,
    height: number,
  ): void {
    const hovered = this.hoveredTarget;
    if (!hovered) return;
    const palette = this.getThemePalette();

    let anchorX: number | null = null;
    let anchorY: number | null = null;
    let swatchColor = palette.metroLine;
    let labelText = '';

    if (hovered.kind === 'bus') {
      if (state.selection?.kind === 'bus' && state.selection.bus.plate === hovered.plate) return;
      const hoveredBus = state.buses.find(bus => bus.plate === hovered.plate);
      if (!hoveredBus) return;
      [anchorX, anchorY] = this.worldToScreen(hoveredBus.x, hoveredBus.z);
      swatchColor = classifyBusLivery(hoveredBus.routeNo).fillHex;
      const speedLabel = hoveredBus.speedKmh < 2 ? 'Stopped' : `${Math.round(hoveredBus.speedKmh)} km/h`;
      labelText = `Route ${hoveredBus.routeNo}  ${speedLabel}`;
    } else if (hovered.kind === 'metro') {
      if (state.selection?.kind === 'metro' && state.selection.train.id === hovered.trainId) return;
      const hoveredTrain = state.trains.find(train => train.id === hovered.trainId);
      if (!hoveredTrain) return;
      [anchorX, anchorY] = this.worldToScreen(hoveredTrain.x, hoveredTrain.z);
      swatchColor = palette.metroLine;
      labelText = `Metro ${hoveredTrain.code}  ${Math.round(hoveredTrain.speedKmh)} km/h`;
    } else if (hovered.kind === 'stop') {
      if (state.selection?.kind === 'stop' && state.selection.stop.id === hovered.stopId) return;
      const hoveredStop = this.stopsMap[String(hovered.stopId)];
      if (!hoveredStop) return;
      [anchorX, anchorY] = this.worldToScreen(hoveredStop.x, hoveredStop.z);
      swatchColor = palette.metroLine;
      const shortName =
        hoveredStop.name.length > 28 ? `${hoveredStop.name.slice(0, 27).trim()}...` : hoveredStop.name;
      const routeCount = hoveredStop.routes
        ? hoveredStop.routes
            .split(',')
            .map(token => token.trim())
            .filter(Boolean).length
        : 0;
      labelText = routeCount > 0 ? `${shortName} (${routeCount} routes)` : shortName;
    } else if (hovered.kind === 'hotspot') {
      if (state.selection?.kind === 'hotspot' && state.selection.hotspot.id === hovered.hotspotId) return;
      const hoveredHotspot = state.hotspots.find(hotspot => hotspot.id === hovered.hotspotId);
      if (!hoveredHotspot) return;
      [anchorX, anchorY] = this.worldToScreen(hoveredHotspot.x, hoveredHotspot.z);
      swatchColor = hoveredHotspot.severity === 'congested' ? palette.congested : palette.busy;
      labelText = `${hoveredHotspot.label}  ${Math.round(hoveredHotspot.avgSpeedKmh)} km/h`;
    }

    if (anchorX === null || anchorY === null || !labelText) return;

    context.save();
    context.font = '600 11px "JetBrains Mono", Inter, monospace';
    const textWidth = context.measureText(labelText).width;
    const pillWidth = Math.ceil(textWidth + 28);
    const pillHeight = 24;
    const halfPillWidth = pillWidth * 0.5;
    const minLeftMargin = state.selection && width > 960 ? 392 : 12;
    const badgeCenterX = clamp(
      anchorX,
      minLeftMargin + halfPillWidth,
      Math.max(minLeftMargin + halfPillWidth, width - halfPillWidth - 12),
    );
    const rawAboveY = anchorY - 26;
    const badgeCenterY = rawAboveY < 74 ? Math.min(height - 24, anchorY + 26) : rawAboveY;

    context.shadowColor = 'rgba(0, 0, 0, 0.16)';
    context.shadowBlur = 10;
    context.shadowOffsetY = 3;
    drawRoundedRectPath(context, badgeCenterX, badgeCenterY, pillWidth, pillHeight, 6);
    context.fillStyle = palette.pillBg;
    context.fill();

    context.shadowColor = 'transparent';
    context.lineWidth = 1;
    context.strokeStyle = palette.pillBorder;
    context.stroke();

    const swatchCenterX = badgeCenterX - halfPillWidth + 11;
    context.beginPath();
    context.arc(swatchCenterX, badgeCenterY, 3.6, 0, Math.PI * 2);
    context.fillStyle = swatchColor;
    context.fill();

    context.fillStyle = palette.pillFg;
    context.textAlign = 'left';
    context.textBaseline = 'middle';
    context.fillText(labelText, badgeCenterX - halfPillWidth + 20, badgeCenterY + 0.5);
    context.restore();
  }

  private drawSelectedHighlight(
    context: CanvasRenderingContext2D,
    screenX: number,
    screenY: number,
    headingRad: number,
    fillHex: string,
    isMetro: boolean,
    scale: number,
    badgeText: string,
  ): void {
    const palette = this.getThemePalette();
    context.save();
    // Swiss circular selection halo in paper/ink contrast
    context.beginPath();
    context.arc(screenX, screenY, isMetro ? 25 : 21, 0, Math.PI * 2);
    context.fillStyle = palette.selectedHaloFill;
    context.fill();
    context.lineWidth = 2.2;
    context.strokeStyle = fillHex;
    context.stroke();

    this.drawVehicleSticker(context, screenX, screenY, headingRad, fillHex, isMetro, scale);

    // Floating Mini Metro print-ink badge directly above halo
    context.font = '600 11.5px "JetBrains Mono", Inter, monospace';
    const textWidth = context.measureText(badgeText).width;
    const pillWidth = textWidth + 16;
    const pillHeight = 22;
    const pillCenterY = screenY - (isMetro ? 39 : 35);

    drawRoundedRectPath(context, screenX, pillCenterY, pillWidth, pillHeight, 11);
    context.fillStyle = palette.pillBg;
    context.fill();
    context.lineWidth = 1;
    context.strokeStyle = palette.pillBorder;
    context.stroke();

    context.fillStyle = palette.pillFg;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(badgeText, screenX, pillCenterY + 0.5);
    context.restore();
  }

  dispose(): void {
    this.detachListeners();
    this.resizeObserver.disconnect();
    this.basemapCanvas.width = 0;
    this.basemapCanvas.height = 0;
    this.basemapCache = null;
  }
}
