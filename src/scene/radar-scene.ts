import { CrucibleRenderer, box, projectToScreen } from '@codepawlhq/crucible';
import { latLngToWorld } from '../shared/geo.js';
import { getMetroWorldTrack, type MetroTrainState } from '../shared/metro.js';
import { TimelineFleetSimulator } from '../shared/timeline-sim.js';
import type { TrafficSegment } from '../../worker/traffic.js';
import { resolveSaigonAtmosphere, type SaigonAtmosphereSnapshot } from './atmosphere.js';
import { SaigonCameraRig } from './camera-rig.js';
import {
  FleetInterpolator,
  lerpAngleRadians,
  stepSmoothVehiclePose,
  type InterpolatedBus,
  type VehiclePose3D,
} from './fleet-interpolator.js';
import {
  buildCityBridgesGeometry,
  buildFlatPolygonsGeometry,
  buildLandZonesGeometry,
  buildRibbonsGeometry,
  buildRoadNetworkGeometry,
  buildTunnelPortalsGeometry,
  buildViaductPiersGeometry,
  createDetailedBusMeshes,
  createDetailedMetroMeshes,
  createRadarRingGeometry,
  createTreeGeometry,
  extrudeBuildingsSplitGeometry,
  filterTreePointsAwayFromWater,
  isSegmentOnHeroBridge,
  sampleArchBridgeElevation,
  type CityBridgeInput,
  type RoadPolylineInput,
  type TunnelPolylineInput,
} from './geometry-builders.js';
import {
  classifyTrafficSpeed,
  computeLiveTrafficFlow,
  trafficSeverityColor,
  type CityTrafficSummary,
  type LiveTrafficRibbon,
  type TrafficHotspot,
  type TrafficSeverity,
} from './traffic-flow.js';
import {
  HERO_LANDMARK_EXCLUSIONS,
  HERO_BRIDGE_SPANS,
  createSaigonLandmarks,
  type LandmarkTag,
  type ScenePart,
} from './landmarks.js';
import {
  createBuildingFacadeTextures,
  createClayGroundTexture,
  createWaterNormalTexture,
} from './textures.js';

export interface CityStaticData {
  buildings: Array<{ xz: number[]; h: number; k?: number; b?: number }>;
  roads: Array<{ kind: string; name: string; bridge?: number; oneway?: number; link?: number; xz: number[] }>;
  tunnels?: Array<{ kind: string; name: string; oneway?: number; xz: number[] }>;
  waterPolys: number[][];
  waterways: Array<{ kind: string; xz: number[] }>;
  parks?: number[][];
  landZones?: Array<{ xz: number[]; k: number }>;
  treePoints?: number[];
  saigonRiverRibbon: number[];
}

export interface RouteVariantData {
  varId: number;
  outbound: boolean;
  name: string;
  shortName: string;
  startStop: string;
  endStop: string;
  distanceMeters: number;
  flatXZ: number[];
  stopIds: number[];
}

export interface RouteData {
  routeId: number;
  routeNo: string;
  name: string;
  vars: RouteVariantData[];
}

export interface StopData {
  id: number;
  code: string;
  name: string;
  street: string;
  zone: string;
  x: number;
  z: number;
  lat: number;
  lng: number;
  routes: string;
}

export interface EbmsStaticData {
  routes: RouteData[];
  stops: Record<string, StopData>;
}

export type SelectedEntity =
  | { kind: 'bus'; bus: InterpolatedBus; routeName: string }
  | { kind: 'metro'; train: MetroTrainState }
  | { kind: 'route'; route: RouteData }
  | { kind: 'stop'; stop: StopData }
  | { kind: 'hotspot'; hotspot: TrafficHotspot };

export type RadarOverlayIndicator =
  | {
      id: string;
      kind: 'bus';
      plate: string;
      routeNo: string;
      speedKmh: number;
      severity: TrafficSeverity;
      x: number;
      y: number;
      selected: boolean;
      showSpeed: boolean;
    }
  | {
      id: string;
      kind: 'metro';
      trainId: string;
      code: string;
      speedKmh: number;
      x: number;
      y: number;
      selected: boolean;
    }
  | {
      id: string;
      kind: 'hotspot';
      hotspot: TrafficHotspot;
      x: number;
      y: number;
      selected: boolean;
    };

export interface LayerVisibility {
  buses: boolean;
  metro: boolean;
  traffic: boolean;
  stops: boolean;
}

const MAX_BUS_SLOTS = 1200;
const MAX_METRO_SLOTS = 18;
const MAX_TRAFFIC_SLOTS = 320;
const MAX_HOTSPOT_RINGS = 8;

const Y_GROUND = 0.0;
const Y_PARK = 0.020;
const Y_WATER = 0.025;
const Y_ROADS = 0.075;
const Y_BRIDGES = 0.42;
const Y_TRAFFIC = 0.112;
const Y_HALO = 0.132;
const Y_SELECTED_ROUTE = 0.16;
const Y_METRO_VIADUCT = 0.95;
const Y_BUS = 0.085;
const Y_METRO_TRAIN = 0.96;
const TREE_WATER_CLEARANCE = 1.5;

interface WaterPolyEntry {
  xz: number[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function pointInPolygonXZ(px: number, pz: number, flatXZ: number[]): boolean {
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

function computePolygonBox(xz: number[]): WaterPolyEntry {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 1 < xz.length; i += 2) {
    if (xz[i] < minX) minX = xz[i];
    if (xz[i] > maxX) maxX = xz[i];
    if (xz[i + 1] < minZ) minZ = xz[i + 1];
    if (xz[i + 1] > maxZ) maxZ = xz[i + 1];
  }
  return { xz, minX, maxX, minZ, maxZ };
}

const HERO_BRIDGE_DECKS: ReadonlyArray<{
  id: string;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  startElevation: number;
  peakElevation: number;
  endElevation: number;
  yDeck: number;
  halfWidth: number;
}> = HERO_BRIDGE_SPANS.map(span => ({
  id: span.id,
  ax: span.start[0],
  az: span.start[1],
  bx: span.end[0],
  bz: span.end[1],
  startElevation: span.startElevation,
  peakElevation: span.deckHeight,
  endElevation: span.endElevation,
  yDeck: span.yDeck,
  halfWidth: span.width * 1.15,
}));

function pointToSegmentDistSq(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq)) : 0;
  const cx = ax + t * dx;
  const cz = az + t * dz;
  return (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
}

function writeYawMatrix(target: Float32Array, tx: number, ty: number, tz: number, yawRad: number, scale = 1): void {
  const cos = Math.cos(yawRad) * scale;
  const sin = Math.sin(yawRad) * scale;
  target[0] = cos;
  target[1] = 0;
  target[2] = -sin;
  target[3] = 0;
  target[4] = 0;
  target[5] = scale;
  target[6] = 0;
  target[7] = 0;
  target[8] = sin;
  target[9] = 0;
  target[10] = cos;
  target[11] = 0;
  target[12] = tx;
  target[13] = ty;
  target[14] = tz;
  target[15] = 1;
}

function writeRibbonSegmentMatrix(target: Float32Array, ax: number, az: number, bx: number, bz: number, y: number, width: number): void {
  const dx = bx - ax;
  const dz = bz - az;
  const len = Math.max(0.2, Math.hypot(dx, dz));
  const yaw = Math.atan2(-dz, dx);
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  target[0] = cos * len;
  target[1] = 0;
  target[2] = -sin * len;
  target[3] = 0;
  target[4] = 0;
  target[5] = 0.08;
  target[6] = 0;
  target[7] = 0;
  target[8] = sin * width;
  target[9] = 0;
  target[10] = cos * width;
  target[11] = 0;
  target[12] = (ax + bx) * 0.5;
  target[13] = y;
  target[14] = (az + bz) * 0.5;
  target[15] = 1;
}

function routeColorFromNo(routeNo: string): [number, number, number] {
  const numeric = Number.parseInt(routeNo.replace(/\D/g, ''), 10) || 1;
  if (routeNo.startsWith('D') || numeric === 1 || numeric === 152) {
    return [0.16, 0.68, 0.45];
  }
  const palette: Array<[number, number, number]> = [
    [0.14, 0.56, 0.92],
    [0.12, 0.66, 0.52],
    [0.86, 0.56, 0.14],
    [0.24, 0.48, 0.88],
    [0.82, 0.32, 0.24],
    [0.16, 0.64, 0.72],
  ];
  return palette[numeric % palette.length];
}

export class SaigonRadarScene {
  private renderer: CrucibleRenderer;
  readonly cameraRig: SaigonCameraRig;
  readonly interpolator = new FleetInterpolator();

  private groundPart: ScenePart;
  private landZonesPart: ScenePart;
  private parksPart: ScenePart;
  private waterPart: ScenePart;
  private buildingWallsPart: ScenePart;
  private buildingRoofsPart: ScenePart;
  private roadCurbsPart: ScenePart;
  private roadsPart: ScenePart;
  private roadJunctionsPart: ScenePart;
  private roadMarkingsPart: ScenePart;
  private tunnelPortalsPart: ScenePart;
  private tunnelPathsPart: ScenePart;
  private bridgesSoffitPart: ScenePart;
  private bridgesAsphaltPart: ScenePart;
  private bridgesParapetsPart: ScenePart;
  private metroViaductPart: ScenePart;
  private metroViaductPiersPart: ScenePart;
  private selectedRoutePart: ScenePart | null = null;
  private landmarkTags: LandmarkTag[];
  private waterPolyEntries: WaterPolyEntry[] = [];
  private osmSegmentBoxes: Array<{
    ax: number;
    az: number;
    bx: number;
    bz: number;
    unitX: number;
    unitZ: number;
    halfWidth: number;
    oneway: boolean;
    bridge: boolean;
    tunnel: boolean;
    name: string;
  }> = [];
  private osmSegmentGrid = new Map<string, number[]>();
  private treeParts: ScenePart[] = [];
  private busBodyPool: ScenePart[] = [];
  private busTrimPool: ScenePart[] = [];
  private busHeadlightPool: ScenePart[] = [];
  private busTaillightPool: ScenePart[] = [];
  private metroBodyPool: ScenePart[] = [];
  private metroTrimPool: ScenePart[] = [];
  private metroHeadlightPool: ScenePart[] = [];
  private metroTaillightPool: ScenePart[] = [];
  private trafficPool: ScenePart[] = [];
  private hotspotRingPool: ScenePart[] = [];
  private selectedHaloPart: ScenePart;
  private stopTotemPart: ScenePart;

  private activeBuses: InterpolatedBus[] = [];
  private activeTrains: MetroTrainState[] = [];
  private trafficSegments: TrafficSegment[] = [];
  private computedTrafficRibbons: LiveTrafficRibbon[] = [];
  private computedHotspots: TrafficHotspot[] = [];
  private trafficSummary: CityTrafficSummary = {
    activeProbeCount: 0,
    averageSpeedKmh: 0,
    congestedBusCount: 0,
    busyBusCount: 0,
    smoothBusCount: 0,
    corridorCount: 0,
    hotspotCount: 0,
    source: 'ebms-probes',
  };
  private lastTrafficComputeMs = 0;
  private trafficDirty = true;
  private layers: LayerVisibility = { buses: true, metro: true, traffic: true, stops: true };

  private selectedBusPlate: string | null = null;
  private selectedMetroId: string | null = null;
  private hoveredBusPlate: string | null = null;
  private hoveredMetroId: string | null = null;
  private lastHoverProbeMs = 0;
  private selectedHotspotId: string | null = null;
  private selectedHotspotSnapshot: TrafficHotspot | null = null;
  private selectedStopId: number | null = null;
  private selectedStopSnapshot: StopData | null = null;
  private selectedRouteId: number | null = null;
  private followBusPlate: string | null = null;
  private routeById = new Map<number, RouteData>();
  private previousIndicatorIds = new Set<string>();
  private busVisualStates = new Map<string, VehiclePose3D & { lastSeenMs: number }>();
  private metroHeadingStates = new Map<string, number>();

  private hourOverride: number | null = null;
  private simulatedEpochMs: number | null = null;
  private timelineSimulator: TimelineFleetSimulator;
  private render3DEnabled = false;
  private lastAtmosphere: SaigonAtmosphereSnapshot | null = null;
  private rafId: number | null = null;
  private lastTickMs = 0;
  private detachInput: () => void;
  private detachHoverInput: () => void;
  private resizeObserver: ResizeObserver;
  private destroyed = false;

  onSelect?: (selection: SelectedEntity | null) => void;
  onThemeChange?: (theme: 'light' | 'dark', snapshot: SaigonAtmosphereSnapshot) => void;
  onFrameStats?: (visibleBusCount: number) => void;
  onTrafficUpdate?: (summary: CityTrafficSummary, hotspots: readonly TrafficHotspot[]) => void;
  onRadarIndicators?: (indicators: readonly RadarOverlayIndicator[]) => void;
  onBeforeFrame: ((deltaSeconds: number) => void) | null = null;
  onLiveFrame?: (snapshot: {
    buses: readonly InterpolatedBus[];
    trains: readonly MetroTrainState[];
    trafficRibbons: readonly LiveTrafficRibbon[];
    hotspots: readonly TrafficHotspot[];
    layers: LayerVisibility;
    deltaSeconds: number;
  }) => void;

  constructor(
    private canvas: HTMLCanvasElement,
    cityData: CityStaticData,
    private ebmsData: EbmsStaticData,
    initialPreset = 'overview',
  ) {
    this.cameraRig = new SaigonCameraRig(initialPreset);
    this.cameraRig.onUserInteraction = () => {
      if (this.followBusPlate) {
        this.followBusPlate = null;
      }
    };

    for (const route of ebmsData.routes) {
      this.routeById.set(route.routeId, route);
    }
    this.interpolator.registerVariants(ebmsData.routes);
    this.timelineSimulator = new TimelineFleetSimulator(ebmsData.routes, ebmsData.stops);

    // Procedural PBR textures (architectural clay ground, building facades + night windows, water ripples)
    const clayGroundTexture = createClayGroundTexture();
    const facadeTextures = createBuildingFacadeTextures();
    const waterNormal = createWaterNormalTexture();

    const groundGeom = buildFlatPolygonsGeometry([[-1450, -1450, 1450, -1450, 1450, 1450, -1450, 1450]], Y_GROUND, 0.14);
    this.groundPart = {
      name: 'saigon-ground',
      geometry: groundGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.89, 0.90, 0.91],
        metallic: 0.0,
        roughness: 0.94,
        emission: 0,
        map: clayGroundTexture,
      },
      castShadow: false,
      receiveShadow: true,
      visible: true,
    };

    const landZoneInputs = (cityData.landZones ?? []).map(zone => ({ xz: zone.xz, kind: zone.k }));
    const landZonesGeom = buildLandZonesGeometry(landZoneInputs, Y_GROUND);
    this.landZonesPart = {
      name: 'saigon-land-zones',
      geometry: landZonesGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [1.0, 1.0, 1.0], metallic: 0.0, roughness: 0.93, emission: 0 },
      castShadow: false,
      receiveShadow: true,
      visible: landZonesGeom.indices.length > 0,
    };

    const parkPolys = cityData.parks && cityData.parks.length > 0 ? cityData.parks : [[0, 0, 0.1, 0, 0.1, 0.1]];
    const parksGeom = buildFlatPolygonsGeometry(parkPolys, Y_PARK);
    this.parksPart = {
      name: 'saigon-parks',
      geometry: parksGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.56, 0.76, 0.54], metallic: 0.0, roughness: 0.92, emission: 0 },
      castShadow: false,
      receiveShadow: true,
      visible: landZonesGeom.indices.length === 0,
    };

    const waterPolys = cityData.waterPolys.slice();
    this.waterPolyEntries = waterPolys.map(computePolygonBox);
    const waterwayLines = cityData.waterways
      .filter(way => way.kind === 'canal')
      .map(way => ({
        xz: way.xz,
        width: 1.15,
      }));
    const waterRibbonGeom = buildRibbonsGeometry(waterwayLines, Y_WATER, 0, 0.08);
    const waterPolyGeom = buildFlatPolygonsGeometry(waterPolys, Y_WATER - 0.005, 0.06);
    const mergedWater = mergeGeometries([waterPolyGeom, waterRibbonGeom]);
    this.waterPart = {
      name: 'saigon-water',
      geometry: mergedWater,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.22, 0.48, 0.68],
        metallic: 0.40,
        roughness: 0.08,
        emission: 0,
        normalMap: waterNormal,
        normalScale: [0.85, 0.85],
      },
      castShadow: false,
      receiveShadow: true,
      visible: true,
    };

    const buildingInputs = cityData.buildings
      .filter(building => {
        if (building.xz.length < 2) return false;
        const bx = building.xz[0];
        const bz = building.xz[1];
        return !HERO_LANDMARK_EXCLUSIONS.some(
          center => Math.hypot(bx - center.x, bz - center.z) < center.radius,
        );
      })
      .map(building => ({
        xz: building.xz,
        height: building.h,
        baseY: building.b ?? 0,
        kind: building.k ?? 0,
      }));
    const splitBuildings = extrudeBuildingsSplitGeometry(buildingInputs);
    this.buildingWallsPart = {
      name: 'saigon-building-walls',
      geometry: splitBuildings.walls,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.97, 0.97, 0.98],
        metallic: 0.20,
        roughness: 0.46,
        emission: 0,
        emissiveColor: [1.0, 0.95, 0.85],
        map: facadeTextures.map,
        emissiveMap: facadeTextures.emissiveMap,
        normalMap: facadeTextures.normalMap,
        normalScale: [0.85, 0.85],
      },
      castShadow: true,
      receiveShadow: true,
      visible: true,
    };

    this.buildingRoofsPart = {
      name: 'saigon-building-roofs',
      geometry: splitBuildings.roofs,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.93, 0.93, 0.94],
        metallic: 0.04,
        roughness: 0.86,
        emission: 0,
      },
      castShadow: true,
      receiveShadow: true,
      visible: true,
    };

    const groundRoadInputs: RoadPolylineInput[] = [];
    const cityBridges: CityBridgeInput[] = [];
    const ROAD_CELL_SIZE = 4.5;

    const indexRoadSegment = (
      ax: number,
      az: number,
      bx: number,
      bz: number,
      width: number,
      oneway: boolean,
      bridge: boolean,
      tunnel: boolean,
      name: string,
    ) => {
      const deltaX = bx - ax;
      const deltaZ = bz - az;
      const segmentLength = Math.hypot(deltaX, deltaZ);
      if (segmentLength < 0.05) return;
      const segmentIndex = this.osmSegmentBoxes.length;
      this.osmSegmentBoxes.push({
        ax,
        az,
        bx,
        bz,
        unitX: deltaX / segmentLength,
        unitZ: deltaZ / segmentLength,
        halfWidth: width * 0.5,
        oneway,
        bridge,
        tunnel,
        name,
      });
      const minCellX = Math.floor(Math.min(ax, bx) / ROAD_CELL_SIZE);
      const maxCellX = Math.floor(Math.max(ax, bx) / ROAD_CELL_SIZE);
      const minCellZ = Math.floor(Math.min(az, bz) / ROAD_CELL_SIZE);
      const maxCellZ = Math.floor(Math.max(az, bz) / ROAD_CELL_SIZE);
      for (let cx = minCellX; cx <= maxCellX; cx++) {
        for (let cz = minCellZ; cz <= maxCellZ; cz++) {
          const key = `${cx},${cz}`;
          let bucket = this.osmSegmentGrid.get(key);
          if (!bucket) {
            bucket = [];
            this.osmSegmentGrid.set(key, bucket);
          }
          bucket.push(segmentIndex);
        }
      }
    };

    const resolveRoadWidth = (kind: string, isLink: boolean): number => {
      if (kind === 'motorway' || kind === 'trunk') return isLink ? 1.02 : 1.62;
      if (kind === 'primary') return isLink ? 0.86 : 1.32;
      if (kind === 'secondary') return isLink ? 0.72 : 0.98;
      if (kind === 'busway') return 0.86;
      if (kind === 'tertiary') return isLink ? 0.62 : 0.76;
      if (kind === 'pedestrian') return 0.56;
      if (kind === 'living_street') return 0.46;
      if (kind === 'service') return 0.42;
      return 0.50;
    };

    for (const road of cityData.roads) {
      const isLink = Boolean(road.link);
      const isOneway = Boolean(road.oneway);
      const isBridge = Boolean(road.bridge);
      const width = resolveRoadWidth(road.kind, isLink);
      const tier =
        road.kind === 'motorway' || road.kind === 'trunk'
          ? isLink ? 3 : 5
          : road.kind === 'primary'
          ? isLink ? 2 : 4
          : road.kind === 'secondary' || road.kind === 'busway'
          ? 3
          : road.kind === 'tertiary'
          ? 2
          : 1;

      for (let i = 0; i + 3 < road.xz.length; i += 2) {
        indexRoadSegment(
          road.xz[i],
          road.xz[i + 1],
          road.xz[i + 2],
          road.xz[i + 3],
          width,
          isOneway,
          isBridge,
          false,
          road.name || '',
        );
      }

      if (isBridge) {
        let activeBridgeRun: number[] = [];
        for (let offset = 0; offset + 3 < road.xz.length; offset += 2) {
          const startX = road.xz[offset];
          const startZ = road.xz[offset + 1];
          const endX = road.xz[offset + 2];
          const endZ = road.xz[offset + 3];
          const onHeroBridge = HERO_BRIDGE_DECKS.some(deck =>
            isSegmentOnHeroBridge(startX, startZ, endX, endZ, deck),
          );
          if (!onHeroBridge) {
            if (activeBridgeRun.length === 0) {
              activeBridgeRun.push(startX, startZ, endX, endZ);
            } else {
              activeBridgeRun.push(endX, endZ);
            }
          } else if (activeBridgeRun.length >= 4) {
            cityBridges.push({ xz: activeBridgeRun, width });
            activeBridgeRun = [];
          }
        }
        if (activeBridgeRun.length >= 4) {
          cityBridges.push({ xz: activeBridgeRun, width });
        }
      } else {
        groundRoadInputs.push({ xz: road.xz, width, tier, oneway: isOneway });
      }
    }

    const tunnelInputs: TunnelPolylineInput[] = [];
    for (const tunnel of cityData.tunnels ?? []) {
      const width = resolveRoadWidth(tunnel.kind, false);
      const isOneway = Boolean(tunnel.oneway);
      tunnelInputs.push({ xz: tunnel.xz, width, name: tunnel.name });
      for (let i = 0; i + 3 < tunnel.xz.length; i += 2) {
        indexRoadSegment(
          tunnel.xz[i],
          tunnel.xz[i + 1],
          tunnel.xz[i + 2],
          tunnel.xz[i + 3],
          width,
          isOneway,
          false,
          true,
          tunnel.name || '',
        );
      }
    }

    const roadNetwork = buildRoadNetworkGeometry(groundRoadInputs, Y_ROADS);
    const tunnelGeoms = buildTunnelPortalsGeometry(tunnelInputs, Y_ROADS, Y_WATER);
    this.roadCurbsPart = {
      name: 'saigon-road-curbs',
      geometry: roadNetwork.curbs,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.80, 0.81, 0.83],
        metallic: 0.0,
        roughness: 0.92,
        emission: 0,
      },
      castShadow: false,
      receiveShadow: true,
      visible: roadNetwork.curbs.indices.length > 0,
    };
    this.roadsPart = {
      name: 'saigon-roads',
      geometry: roadNetwork.asphalt,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.30, 0.31, 0.34],
        metallic: 0.0,
        roughness: 0.90,
        emission: 0,
      },
      castShadow: false,
      receiveShadow: true,
      visible: roadNetwork.asphalt.indices.length > 0,
    };
    this.roadJunctionsPart = {
      name: 'saigon-road-junctions',
      geometry: roadNetwork.junctions,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.30, 0.31, 0.34],
        metallic: 0.0,
        roughness: 0.90,
        emission: 0,
      },
      castShadow: false,
      receiveShadow: true,
      visible: roadNetwork.junctions.indices.length > 0,
    };
    this.roadMarkingsPart = {
      name: 'saigon-road-markings',
      geometry: roadNetwork.markings,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.86, 0.87, 0.89],
        metallic: 0.0,
        roughness: 0.72,
        emission: 0.05,
        emissiveColor: [1.0, 0.92, 0.74],
      },
      castShadow: false,
      receiveShadow: false,
      visible: roadNetwork.markings.indices.length > 0,
    };
    this.tunnelPortalsPart = {
      name: 'saigon-tunnel-portals',
      geometry: tunnelGeoms.portals,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [1.0, 1.0, 1.0],
        metallic: 0.05,
        roughness: 0.82,
        emission: 0,
      },
      castShadow: true,
      receiveShadow: true,
      visible: tunnelGeoms.portals.indices.length > 0,
    };
    this.tunnelPathsPart = {
      name: 'saigon-tunnel-paths',
      geometry: tunnelGeoms.paths,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.20, 0.34, 0.48],
        metallic: 0.0,
        roughness: 0.72,
        emission: 0.06,
        emissiveColor: [0.24, 0.44, 0.64],
      },
      castShadow: false,
      receiveShadow: false,
      visible: tunnelGeoms.paths.indices.length > 0,
    };

    const heroBridgeEndpoints = HERO_BRIDGE_SPANS.flatMap(span => [
      { x: span.start[0], z: span.start[1], elevated: span.startElevation > Y_ROADS + 0.1 },
      { x: span.end[0], z: span.end[1], elevated: span.endElevation > Y_ROADS + 0.1 },
    ]);
    const cityBridgesGeom = buildCityBridgesGeometry(cityBridges, heroBridgeEndpoints, Y_ROADS, Y_BRIDGES);
    this.bridgesSoffitPart = {
      name: 'saigon-bridges-soffit',
      geometry: cityBridgesGeom.soffit,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.78, 0.80, 0.83],
        metallic: 0.05,
        roughness: 0.78,
        emission: 0,
      },
      castShadow: true,
      receiveShadow: true,
      visible: cityBridgesGeom.soffit.indices.length > 0,
    };
    this.bridgesAsphaltPart = {
      name: 'saigon-bridges-asphalt',
      geometry: cityBridgesGeom.asphalt,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.30, 0.31, 0.34],
        metallic: 0.0,
        roughness: 0.90,
        emission: 0,
      },
      castShadow: false,
      receiveShadow: true,
      visible: cityBridgesGeom.asphalt.indices.length > 0,
    };
    this.bridgesParapetsPart = {
      name: 'saigon-bridges-parapets',
      geometry: cityBridgesGeom.parapets,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.90, 0.91, 0.93],
        metallic: 0.06,
        roughness: 0.56,
        emission: 0,
      },
      castShadow: true,
      receiveShadow: true,
      visible: cityBridgesGeom.parapets.indices.length > 0,
    };

    const metroTrack = getMetroWorldTrack();
    const baSonStation = metroTrack.stations.find(station => station.id === 'L1-03');
    const vanThanhStation = metroTrack.stations.find(station => station.id === 'L1-04');
    const elevatedFlatXZ: number[] = [];
    if (baSonStation && vanThanhStation) {
      const portalX = baSonStation.x + (vanThanhStation.x - baSonStation.x) * 0.52;
      const portalZ = baSonStation.z + (vanThanhStation.z - baSonStation.z) * 0.52;
      elevatedFlatXZ.push(portalX, portalZ);
    }
    for (const station of metroTrack.stations) {
      if (station.elevated) elevatedFlatXZ.push(station.x, station.z);
    }
    const viaductGeom = buildRibbonsGeometry([{ xz: elevatedFlatXZ, width: 1.15 }], Y_METRO_VIADUCT, 0.35);
    this.metroViaductPart = {
      name: 'metro-line-1-viaduct',
      geometry: viaductGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.20, 0.56, 0.88],
        metallic: 0.1,
        roughness: 0.5,
        emission: 0.25,
        emissiveColor: [0.18, 0.56, 0.92],
      },
      castShadow: true,
      receiveShadow: true,
      visible: true,
    };
    const viaductPiersGeom = buildViaductPiersGeometry(elevatedFlatXZ, Y_METRO_VIADUCT - 0.16, 12);
    this.metroViaductPiersPart = {
      name: 'metro-line-1-viaduct-piers',
      geometry: viaductPiersGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.76, 0.78, 0.82],
        metallic: 0.04,
        roughness: 0.82,
        emission: 0,
      },
      castShadow: true,
      receiveShadow: true,
      visible: viaductPiersGeom.indices.length > 0,
    };

    // Instanced urban & park trees (1 draw call for up to 1,700 trees)
    const treeGeometry = createTreeGeometry();
    const treePoints = filterTreePointsAwayFromWater(
      cityData.treePoints ?? [],
      waterPolys,
      waterwayLines,
      TREE_WATER_CLEARANCE,
    );
    for (let offset = 0; offset + 2 < treePoints.length; offset += 3) {
      const treeX = treePoints[offset];
      const treeZ = treePoints[offset + 1];
      const scale = treePoints[offset + 2];
      const matrix = new Float32Array(16);
      writeYawMatrix(matrix, treeX, Y_PARK, treeZ, (offset * 0.618) % (Math.PI * 2), scale);
      this.treeParts.push({
        name: `tree-${offset / 3}`,
        geometry: treeGeometry,
        matrix,
        material: {
          color: [0.92, 0.96, 0.90],
          metallic: 0.0,
          roughness: 0.88,
          emission: 0,
        },
        castShadow: false,
        receiveShadow: true,
        visible: true,
      });
    }

    const landmarks = createSaigonLandmarks(facadeTextures);
    this.landmarkTags = landmarks.tagged;

    const busMeshes = createDetailedBusMeshes();
    for (let i = 0; i < MAX_BUS_SLOTS; i++) {
      this.busBodyPool.push({
        name: `bus-body-${i}`,
        geometry: busMeshes.body,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [0.16, 0.68, 0.45],
          metallic: 0.22,
          roughness: 0.34,
          emission: 0.12,
          emissiveColor: [0.2, 0.75, 0.5],
        },
        castShadow: false,
        receiveShadow: true,
        visible: false,
      });
      this.busTrimPool.push({
        name: `bus-trim-${i}`,
        geometry: busMeshes.trim,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [1, 1, 1],
          metallic: 0.48,
          roughness: 0.22,
          emission: 0,
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
      this.busHeadlightPool.push({
        name: `bus-head-${i}`,
        geometry: busMeshes.headlights,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [1, 1, 1],
          metallic: 0.05,
          roughness: 0.2,
          emission: 0.55,
          emissiveColor: [1.0, 0.94, 0.78],
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
      this.busTaillightPool.push({
        name: `bus-tail-${i}`,
        geometry: busMeshes.taillights,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [1, 1, 1],
          metallic: 0.05,
          roughness: 0.2,
          emission: 0.45,
          emissiveColor: [1.0, 0.16, 0.12],
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
    }

    const metroMeshes = createDetailedMetroMeshes();
    for (let i = 0; i < MAX_METRO_SLOTS; i++) {
      this.metroBodyPool.push({
        name: `metro-body-${i}`,
        geometry: metroMeshes.body,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [1, 1, 1],
          metallic: 0.42,
          roughness: 0.26,
          emission: 0.14,
          emissiveColor: [0.3, 0.72, 1.0],
        },
        castShadow: false,
        receiveShadow: true,
        visible: false,
      });
      this.metroTrimPool.push({
        name: `metro-trim-${i}`,
        geometry: metroMeshes.trim,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [1, 1, 1],
          metallic: 0.52,
          roughness: 0.2,
          emission: 0,
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
      this.metroHeadlightPool.push({
        name: `metro-head-${i}`,
        geometry: metroMeshes.headlights,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [1, 1, 1],
          metallic: 0.05,
          roughness: 0.2,
          emission: 0.9,
          emissiveColor: [1.0, 0.95, 0.82],
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
      this.metroTaillightPool.push({
        name: `metro-tail-${i}`,
        geometry: metroMeshes.taillights,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [1, 1, 1],
          metallic: 0.05,
          roughness: 0.2,
          emission: 0.65,
          emissiveColor: [1.0, 0.18, 0.14],
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
    }

    const unitBox = box();
    for (let i = 0; i < MAX_TRAFFIC_SLOTS; i++) {
      this.trafficPool.push({
        name: `traffic-slot-${i}`,
        geometry: unitBox,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [0.10, 0.78, 0.48],
          metallic: 0.0,
          roughness: 0.55,
          emission: 0.42,
          emissiveColor: [0.10, 0.78, 0.48],
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
    }

    const hotspotRingGeom = createRadarRingGeometry(0.68, 1.0, 28);
    for (let i = 0; i < MAX_HOTSPOT_RINGS; i++) {
      this.hotspotRingPool.push({
        name: `hotspot-ring-${i}`,
        geometry: hotspotRingGeom,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [0.94, 0.24, 0.24],
          metallic: 0.0,
          roughness: 0.4,
          emission: 0.85,
          emissiveColor: [0.94, 0.24, 0.24],
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
    }

    const selectedHaloGeom = createRadarRingGeometry(0.64, 1.0, 32);
    this.selectedHaloPart = {
      name: 'selected-radar-halo',
      geometry: selectedHaloGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.12, 0.72, 0.96],
        metallic: 0.0,
        roughness: 0.35,
        emission: 1.15,
        emissiveColor: [0.12, 0.72, 0.96],
      },
      castShadow: false,
      receiveShadow: false,
      visible: false,
    };

    this.stopTotemPart = {
      name: 'selected-stop-totem',
      geometry: unitBox,
      matrix: new Float32Array([0.06, 0, 0, 0, 0, 0.34, 0, 0, 0, 0, 0.06, 0, 0, 0, 0, 1]),
      material: {
        color: [0.20, 0.85, 0.62],
        metallic: 0.25,
        roughness: 0.28,
        emission: 1.05,
        emissiveColor: [0.20, 0.85, 0.62],
      },
      castShadow: false,
      receiveShadow: false,
      visible: false,
    };

    const allParts = this.baseStaticParts();
    this.renderer = new CrucibleRenderer(canvas, allParts as never[], {
      world: true,
      ground: false,
      depth: true,
      samples: 4,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      memoryBudgetMiB: 1024,
      shadowBounds: { min: [-300, 0, -300], max: [300, 65, 300] },
    });

    this.syncCanvasSize();
    this.resizeObserver = new ResizeObserver(() => this.syncCanvasSize());
    this.resizeObserver.observe(canvas);
    this.detachInput = this.cameraRig.attach(canvas, (clientX, clientY) => this.handleCanvasClick(clientX, clientY));
    const onHoverMove = (event: PointerEvent) => {
      if (!this.render3DEnabled || event.buttons !== 0) {
        this.hoveredBusPlate = null;
        this.hoveredMetroId = null;
        return;
      }
      const nowMs = performance.now();
      if (nowMs - this.lastHoverProbeMs < 48) return;
      this.lastHoverProbeMs = nowMs;

      const bounds = canvas.getBoundingClientRect();
      const pointerX = event.clientX - bounds.left;
      const pointerY = event.clientY - bounds.top;
      const cameraFrame = this.cameraRig.step(0);

      let nearestDistance = 24;
      let nextBusPlate: string | null = null;
      let nextMetroId: string | null = null;

      if (this.layers.buses) {
        for (const bus of this.activeBuses) {
          const elevation = this.resolveBusElevationY(bus.x, bus.z) + 0.22;
          const projected = projectToScreen(
            cameraFrame,
            [bus.x, elevation, bus.z],
            bounds.width,
            bounds.height,
            { world: true },
          );
          if (!projected.inFront) continue;
          const screenDistance = Math.hypot(projected.x - pointerX, projected.y - pointerY);
          if (screenDistance < nearestDistance) {
            nearestDistance = screenDistance;
            nextBusPlate = bus.plate;
            nextMetroId = null;
          }
        }
      }

      if (this.layers.metro) {
        for (const train of this.activeTrains) {
          if (train.progress < 0.175) continue;
          const projected = projectToScreen(
            cameraFrame,
            [train.x, Y_METRO_TRAIN + 0.30, train.z],
            bounds.width,
            bounds.height,
            { world: true },
          );
          if (!projected.inFront) continue;
          const screenDistance = Math.hypot(projected.x - pointerX, projected.y - pointerY);
          if (screenDistance < nearestDistance) {
            nearestDistance = screenDistance;
            nextMetroId = train.id;
            nextBusPlate = null;
          }
        }
      }

      this.hoveredBusPlate = nextBusPlate;
      this.hoveredMetroId = nextMetroId;
      canvas.style.cursor = nextBusPlate || nextMetroId ? 'pointer' : 'grab';
    };
    const onHoverLeave = () => {
      this.hoveredBusPlate = null;
      this.hoveredMetroId = null;
      canvas.style.cursor = 'grab';
    };
    canvas.addEventListener('pointermove', onHoverMove);
    canvas.addEventListener('pointerleave', onHoverLeave);
    this.detachHoverInput = () => {
      canvas.removeEventListener('pointermove', onHoverMove);
      canvas.removeEventListener('pointerleave', onHoverLeave);
    };
  }

  private syncCanvasSize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(320, Math.round(rect.width * dpr));
    const height = Math.max(240, Math.round(rect.height * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.renderer.resize();
    }
  }

  setRender3DEnabled(enabled: boolean): void {
    this.render3DEnabled = enabled;
    if (enabled) {
      this.syncCanvasSize();
    } else {
      this.hoveredBusPlate = null;
      this.hoveredMetroId = null;
    }
  }

  isRender3DEnabled(): boolean {
    return this.render3DEnabled;
  }

  getActiveBuses(): readonly InterpolatedBus[] {
    return this.activeBuses;
  }

  getActiveBusByPlate(plate: string): InterpolatedBus | undefined {
    return this.activeBuses.find(bus => bus.plate === plate);
  }

  getActiveTrainById(trainId: string): MetroTrainState | undefined {
    return this.activeTrains.find(train => train.id === trainId);
  }

  getLayers(): LayerVisibility {
    return { ...this.layers };
  }

  setHourOverride(hour: number | null): void {
    this.hourOverride = hour;
  }

  setSimulatedEpochMs(epochMs: number | null, forceTrafficRefresh = false): void {
    const wasSimulating = this.simulatedEpochMs !== null;
    const isSimulating = epochMs !== null;
    if (wasSimulating !== isSimulating) {
      this.busVisualStates.clear();
      this.trafficDirty = true;
    } else if (forceTrafficRefresh) {
      this.trafficDirty = true;
    }
    this.simulatedEpochMs = epochMs;
  }

  setLayers(next: Partial<LayerVisibility>): void {
    this.layers = { ...this.layers, ...next };
    this.metroViaductPart.visible = this.layers.metro;
    this.renderer.updateParts([this.metroViaductPart] as never[], { shadows: false, checks: false });
  }

  setTrafficSegments(segments: TrafficSegment[]): void {
    this.trafficSegments = segments;
    this.trafficDirty = true;
  }

  markTrafficDirty(): void {
    this.trafficDirty = true;
  }

  getTrafficSummary(): CityTrafficSummary {
    return this.trafficSummary;
  }

  getTrafficHotspots(): readonly TrafficHotspot[] {
    return this.computedHotspots;
  }

  setMetroTrains(trains: MetroTrainState[]): void {
    this.activeTrains = trains;
  }

  selectBusByPlate(plate: string | null, flyTo = false): void {
    this.selectedBusPlate = plate;
    this.selectedMetroId = null;
    this.selectedHotspotId = null;
    this.selectedHotspotSnapshot = null;
    this.selectedStopId = null;
    this.selectedStopSnapshot = null;
    if (!plate) {
      this.followBusPlate = null;
      this.setSelectedRoute(null);
      this.onSelect?.(null);
      return;
    }
    const found =
      this.activeBuses.find(bus => bus.plate === plate) ??
      this.interpolator.sampleAll(Date.now(), null).find(bus => bus.plate === plate);
    if (found) {
      const route = this.routeById.get(found.routeId);
      this.setSelectedRoute(found.routeId, false, found.varId);
      if (flyTo) {
        this.cameraRig.flyToPoint(found.x, found.z, 26, 0.88);
      }
      this.onSelect?.({ kind: 'bus', bus: found, routeName: route?.name || '' });
    }
  }

  selectMetroById(trainId: string | null, flyTo = false): void {
    this.selectedBusPlate = null;
    this.selectedHotspotId = null;
    this.selectedHotspotSnapshot = null;
    this.selectedStopId = null;
    this.selectedStopSnapshot = null;
    this.selectedMetroId = trainId;
    this.followBusPlate = null;
    this.setSelectedRoute(null);
    if (!trainId) {
      this.onSelect?.(null);
      return;
    }
    const train = this.activeTrains.find(item => item.id === trainId);
    if (train) {
      if (flyTo) {
        this.cameraRig.flyToPoint(train.x, train.z, 34, 0.82);
      }
      this.onSelect?.({ kind: 'metro', train });
    }
  }

  selectHotspotById(hotspotId: string | null, flyTo = true): void {
    this.selectedBusPlate = null;
    this.selectedMetroId = null;
    this.selectedStopId = null;
    this.selectedStopSnapshot = null;
    this.selectedHotspotId = hotspotId;
    this.followBusPlate = null;
    this.setSelectedRoute(null);
    if (!hotspotId) {
      this.selectedHotspotSnapshot = null;
      this.onSelect?.(null);
      return;
    }
    const hotspot = this.computedHotspots.find(item => item.id === hotspotId);
    if (hotspot) {
      this.selectedHotspotSnapshot = hotspot;
      if (flyTo) {
        this.cameraRig.flyToPoint(hotspot.x, hotspot.z, 38, 0.86);
      }
      this.onSelect?.({ kind: 'hotspot', hotspot });
    }
  }

  selectStopById(stopId: number | null, flyTo = false): void {
    this.selectedBusPlate = null;
    this.selectedMetroId = null;
    this.selectedHotspotId = null;
    this.selectedHotspotSnapshot = null;
    this.followBusPlate = null;
    this.setSelectedRoute(null);
    if (stopId === null) {
      this.selectedStopId = null;
      this.selectedStopSnapshot = null;
      this.onSelect?.(null);
      return;
    }
    const stop = this.ebmsData.stops[String(stopId)];
    if (!stop) return;
    this.selectedStopId = stop.id;
    this.selectedStopSnapshot = stop;
    if (flyTo) {
      this.cameraRig.flyToPoint(stop.x, stop.z, 24, 0.72);
    }
    this.onSelect?.({ kind: 'stop', stop });
  }

  setFollowBus(plate: string | null): void {
    this.followBusPlate = plate;
    if (!plate) {
      this.cameraRig.setFollowTarget(null, null);
    }
  }

  private resolveStreetLabelAt(positionX: number, positionZ: number): string | null {
    const ROAD_CELL_SIZE = 4.5;
    const centerX = Math.floor(positionX / ROAD_CELL_SIZE);
    const centerZ = Math.floor(positionZ / ROAD_CELL_SIZE);
    let bestName: string | null = null;
    let bestScore = Infinity;

    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        const bucket = this.osmSegmentGrid.get(`${centerX + dx},${centerZ + dz}`);
        if (!bucket) continue;
        for (const segmentIndex of bucket) {
          const segment = this.osmSegmentBoxes[segmentIndex];
          const cleanName = segment.name.trim();
          if (!cleanName) continue;
          const distSq = pointToSegmentDistSq(
            positionX,
            positionZ,
            segment.ax,
            segment.az,
            segment.bx,
            segment.bz,
          );
          if (distSq > 7.5 * 7.5) continue;
          // Prefer named major arterials over narrow alleys ("Hẻm ...")
          const alleyPenalty = /^hẻm\b/i.test(cleanName) ? 4.5 : 0;
          const widthBonus = segment.halfWidth >= 0.48 ? -0.9 : 0;
          const score = Math.sqrt(distSq) + alleyPenalty + widthBonus;
          if (score < bestScore) {
            bestScore = score;
            bestName = cleanName;
          }
        }
      }
    }
    return bestName;
  }

  private resolveRoadHalfWidthAt(positionX: number, positionZ: number): number | null {
    const ROAD_CELL_SIZE = 4.5;
    const centerX = Math.floor(positionX / ROAD_CELL_SIZE);
    const centerZ = Math.floor(positionZ / ROAD_CELL_SIZE);
    let bestDistSq = 2.2 * 2.2;
    let bestHalfWidth: number | null = null;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = this.osmSegmentGrid.get(`${centerX + dx},${centerZ + dz}`);
        if (!bucket) continue;
        for (const segmentIndex of bucket) {
          const segment = this.osmSegmentBoxes[segmentIndex];
          if (segment.tunnel) continue;
          const distSq = pointToSegmentDistSq(
            positionX,
            positionZ,
            segment.ax,
            segment.az,
            segment.bx,
            segment.bz,
          );
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestHalfWidth = segment.halfWidth;
          }
        }
      }
    }
    return bestHalfWidth;
  }

  private isCoveredByOsmRoad(px: number, pz: number, maxRadius = 1.8): boolean {
    const ROAD_CELL_SIZE = 4.5;
    const centerX = Math.floor(px / ROAD_CELL_SIZE);
    const centerZ = Math.floor(pz / ROAD_CELL_SIZE);
    const maxRadiusSq = maxRadius * maxRadius;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = this.osmSegmentGrid.get(`${centerX + dx},${centerZ + dz}`);
        if (!bucket) continue;
        for (const segmentIndex of bucket) {
          const roadSegment = this.osmSegmentBoxes[segmentIndex];
          if (pointToSegmentDistSq(px, pz, roadSegment.ax, roadSegment.az, roadSegment.bx, roadSegment.bz) <= maxRadiusSq) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Snaps a bus strictly onto the nearest direction-compatible rendered road carriageway,
   * offsets into the legal right-hand lane (clamped safely inside road curbs), and aligns heading to the lane tangent.
   */
  private snapBusToRoadLane(
    rawX: number,
    rawZ: number,
    rawHeadingRad: number,
  ): { x: number; z: number; headingRad: number; hiddenUnderground: boolean; onRoad: boolean } {
    const ROAD_CELL_SIZE = 4.5;
    const MAX_SNAP_RADIUS = 0.65;
    const BUS_HALF_WIDTH = 0.215;

    const busDirX = Math.cos(rawHeadingRad);
    const busDirZ = -Math.sin(rawHeadingRad);
    const centerCellX = Math.floor(rawX / ROAD_CELL_SIZE);
    const centerCellZ = Math.floor(rawZ / ROAD_CELL_SIZE);

    let bestScore = Infinity;
    let bestProjX = rawX;
    let bestProjZ = rawZ;
    let bestSegment: (typeof this.osmSegmentBoxes)[number] | null = null;
    let bestForwardSign = 1;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = this.osmSegmentGrid.get(`${centerCellX + dx},${centerCellZ + dz}`);
        if (!bucket) continue;
        for (const segmentIndex of bucket) {
          const segment = this.osmSegmentBoxes[segmentIndex];
          const segDx = segment.bx - segment.ax;
          const segDz = segment.bz - segment.az;
          const segLenSq = segDx * segDx + segDz * segDz;
          const param =
            segLenSq > 1e-6
              ? Math.max(0, Math.min(1, ((rawX - segment.ax) * segDx + (rawZ - segment.az) * segDz) / segLenSq))
              : 0;
          const projX = segment.ax + param * segDx;
          const projZ = segment.az + param * segDz;
          const snapDistance = Math.hypot(rawX - projX, rawZ - projZ);
          if (snapDistance > MAX_SNAP_RADIUS) continue;

          const dot = busDirX * segment.unitX + busDirZ * segment.unitZ;
          const absDot = Math.abs(dot);
          if (absDot < 0.45) continue;

          // Gently prefer legal one-way travel direction without yanking across wide divided carriageways
          const wrongWayPenalty = segment.oneway && dot < 0.20 ? 0.5 : 0;
          const headingPenalty = (1 - absDot) * 1.4;
          const score = snapDistance + wrongWayPenalty + headingPenalty;

          if (score < bestScore) {
            bestScore = score;
            bestProjX = projX;
            bestProjZ = projZ;
            bestSegment = segment;
            bestForwardSign = segment.oneway ? 1 : dot >= 0 ? 1 : -1;
          }
        }
      }
    }

    if (!bestSegment) {
      return {
        x: rawX,
        z: rawZ,
        headingRad: rawHeadingRad,
        hiddenUnderground: this.isPointInWater(rawX, rawZ),
        onRoad: false,
      };
    }

    if (bestSegment.tunnel) {
      return {
        x: bestProjX,
        z: bestProjZ,
        headingRad: Math.atan2(-(bestSegment.unitZ * bestForwardSign), bestSegment.unitX * bestForwardSign),
        hiddenUnderground: true,
        onRoad: true,
      };
    }

    const travelX = bestSegment.unitX * bestForwardSign;
    const travelZ = bestSegment.unitZ * bestForwardSign;
    // Right-hand lane normal in XZ (+X East, +Z South): right = (-travelZ, travelX)
    const rightX = -travelZ;
    const rightZ = travelX;
    const maxSafeLateral = Math.max(0, bestSegment.halfWidth - BUS_HALF_WIDTH - 0.03);
    const laneOffset = bestSegment.oneway
      ? Math.min(0.08, maxSafeLateral * 0.4)
      : Math.min(0.24, maxSafeLateral);

    return {
      x: bestProjX + rightX * laneOffset,
      z: bestProjZ + rightZ * laneOffset,
      headingRad: Math.atan2(-travelZ, travelX),
      hiddenUnderground: false,
      onRoad: true,
    };
  }

  setSelectedRoute(routeId: number | null, flyTo = false, activeVarId?: number): void {
    this.selectedRouteId = routeId;
    if (this.selectedRoutePart) {
      this.selectedRoutePart.visible = false;
    }
    const allStatic = this.baseStaticParts();
    if (routeId === null) {
      this.selectedRoutePart = null;
      this.renderer.replaceParts(allStatic as never[]);
      return;
    }

    const route = this.routeById.get(routeId);
    if (!route || route.vars.length === 0) return;

    const matchingVariants =
      typeof activeVarId === 'number'
        ? route.vars.filter(variant => variant.varId === activeVarId)
        : [];
    const displayVariants = matchingVariants.length > 0 ? matchingVariants : route.vars;

    const ribbons: Array<{ xz: number[]; width: number }> = [];
    for (const variant of displayVariants) {
      const xz = variant.flatXZ;
      let currentRun: number[] = [];
      for (let i = 0; i + 3 < xz.length; i += 2) {
        const ax = xz[i];
        const az = xz[i + 1];
        const bx = xz[i + 2];
        const bz = xz[i + 3];
        const segmentLength = Math.hypot(bx - ax, bz - az);
        const midX = (ax + bx) * 0.5;
        const midZ = (az + bz) * 0.5;
        const isOffRoadShortcut = segmentLength > 16 && !this.isCoveredByOsmRoad(midX, midZ, 3.0);
        if (isOffRoadShortcut) {
          if (currentRun.length >= 4) {
            ribbons.push({ xz: currentRun, width: 0.82 });
          }
          currentRun = [];
          continue;
        }
        if (currentRun.length === 0) {
          currentRun.push(ax, az, bx, bz);
        } else {
          currentRun.push(bx, bz);
        }
      }
      if (currentRun.length >= 4) {
        ribbons.push({ xz: currentRun, width: 0.82 });
      }
    }

    const geom = buildRibbonsGeometry(ribbons.length > 0 ? ribbons : [{ xz: [0, 0, 0.1, 0], width: 0.5 }], Y_SELECTED_ROUTE);
    const color = routeColorFromNo(route.routeNo);
    this.selectedRoutePart = {
      name: `selected-route-${routeId}`,
      geometry: geom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color,
        metallic: 0.05,
        roughness: 0.3,
        emission: 0.65,
        emissiveColor: color,
      },
      castShadow: false,
      receiveShadow: false,
      visible: true,
    };
    this.renderer.replaceParts([...allStatic, this.selectedRoutePart] as never[]);

    if (flyTo && route.vars[0].flatXZ.length >= 4) {
      const xz = route.vars[0].flatXZ;
      const midIdx = Math.floor(xz.length / 4) * 2;
      this.cameraRig.flyToPoint(xz[midIdx], xz[midIdx + 1], 95);
    }
  }

  private isPointInWater(px: number, pz: number): boolean {
    for (const entry of this.waterPolyEntries) {
      if (px < entry.minX || px > entry.maxX || pz < entry.minZ || pz > entry.maxZ) continue;
      if (pointInPolygonXZ(px, pz, entry.xz)) return true;
    }
    return false;
  }

  private resolveBusElevationY(px: number, pz: number): number {
    for (const heroBridge of HERO_BRIDGE_DECKS) {
      if (pointToSegmentDistSq(px, pz, heroBridge.ax, heroBridge.az, heroBridge.bx, heroBridge.bz) <= heroBridge.halfWidth * heroBridge.halfWidth) {
        const deltaX = heroBridge.bx - heroBridge.ax;
        const deltaZ = heroBridge.bz - heroBridge.az;
        const spanSquared = deltaX * deltaX + deltaZ * deltaZ;
        const fractionT =
          spanSquared > 1e-6 ? ((px - heroBridge.ax) * deltaX + (pz - heroBridge.az) * deltaZ) / spanSquared : 0;
        return (
          sampleArchBridgeElevation(
            fractionT,
            heroBridge.startElevation,
            heroBridge.peakElevation,
            heroBridge.endElevation,
          ) + 0.04
        );
      }
    }
    if (this.isPointInWater(px, pz)) {
      return Y_BRIDGES + 0.02;
    }
    return Y_BUS;
  }

  private baseStaticParts(): ScenePart[] {
    return [
      this.groundPart,
      this.landZonesPart,
      this.parksPart,
      this.waterPart,
      this.buildingWallsPart,
      this.buildingRoofsPart,
      this.roadCurbsPart,
      this.roadsPart,
      this.roadJunctionsPart,
      this.roadMarkingsPart,
      this.tunnelPortalsPart,
      this.tunnelPathsPart,
      this.bridgesSoffitPart,
      this.bridgesAsphaltPart,
      this.bridgesParapetsPart,
      this.metroViaductPart,
      this.metroViaductPiersPart,
      ...this.treeParts,
      ...this.landmarkTags.map(tag => tag.part),
      ...this.busBodyPool,
      ...this.busTrimPool,
      ...this.busHeadlightPool,
      ...this.busTaillightPool,
      ...this.metroBodyPool,
      ...this.metroTrimPool,
      ...this.metroHeadlightPool,
      ...this.metroTaillightPool,
      ...this.trafficPool,
      ...this.hotspotRingPool,
      this.selectedHaloPart,
      this.stopTotemPart,
    ];
  }

  private currentVietnamHour(): number {
    if (this.hourOverride !== null) return this.hourOverride;
    const clockEpochMs = this.simulatedEpochMs ?? Date.now();
    const now = new Date(clockEpochMs + 7 * 3600 * 1000);
    return now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
  }

  private handleCanvasClick(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const clickX = clientX - rect.left;
    const clickY = clientY - rect.top;
    const cameraFrame = this.cameraRig.step(0);

    let bestDist = 26;
    let pickedBus: InterpolatedBus | null = null;
    let pickedTrain: MetroTrainState | null = null;

    if (this.layers.buses) {
      for (const bus of this.activeBuses) {
        const projected = projectToScreen(
          cameraFrame,
          [bus.x, Y_BUS + 0.22, bus.z],
          rect.width,
          rect.height,
          { world: true },
        );
        if (!projected.inFront) continue;
        const dist = Math.hypot(projected.x - clickX, projected.y - clickY);
        if (dist < bestDist) {
          bestDist = dist;
          pickedBus = bus;
          pickedTrain = null;
        }
      }
    }

    if (this.layers.metro) {
      for (const train of this.activeTrains) {
        const projected = projectToScreen(
          cameraFrame,
          [train.x, Y_METRO_TRAIN + 0.30, train.z],
          rect.width,
          rect.height,
          { world: true },
        );
        if (!projected.inFront) continue;
        const dist = Math.hypot(projected.x - clickX, projected.y - clickY);
        if (dist < bestDist) {
          bestDist = dist;
          pickedTrain = train;
          pickedBus = null;
        }
      }
    }

    if (pickedBus) {
      this.selectBusByPlate(pickedBus.plate, false);
      return;
    }
    if (pickedTrain) {
      this.selectMetroById(pickedTrain.id, false);
      return;
    }
    if (this.selectedBusPlate || this.selectedMetroId || this.selectedHotspotId || this.selectedStopId !== null) {
      this.selectedBusPlate = null;
      this.selectedMetroId = null;
      this.selectedHotspotId = null;
      this.selectedHotspotSnapshot = null;
      this.selectedStopId = null;
      this.selectedStopSnapshot = null;
      this.followBusPlate = null;
      this.setSelectedRoute(null);
      this.onSelect?.(null);
    }
  }

  start(): void {
    if (this.rafId !== null) return;
    this.lastTickMs = performance.now();
    const tick = (frameNow: number) => {
      if (this.destroyed) return;
      if (document.hidden) {
        this.rafId = null;
        return;
      }
      const dt = Math.min(0.1, Math.max(0.001, (frameNow - this.lastTickMs) / 1000));
      this.lastTickMs = frameNow;
      this.renderOneFrame(dt);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private onVisibilityResume = (): void => {
    if (!document.hidden && !this.destroyed && this.rafId === null) {
      this.start();
    }
  };

  attachVisibilityPause(): void {
    document.addEventListener('visibilitychange', this.onVisibilityResume);
  }

  private renderOneFrame(dtSeconds: number): void {
    this.onBeforeFrame?.(dtSeconds);
    const nowMs = Date.now();
    const hour = this.currentVietnamHour();
    const atmosphere = resolveSaigonAtmosphere(hour);

    this.onThemeChange?.(atmosphere.uiTheme, atmosphere);
    this.lastAtmosphere = atmosphere;

    const routeFilter = this.selectedRouteId !== null && !this.selectedBusPlate
      ? this.routeById.get(this.selectedRouteId)?.routeNo ?? null
      : null;
    const rawLiveProbes =
      this.simulatedEpochMs !== null
        ? this.timelineSimulator.sampleAtEpochMs(this.simulatedEpochMs)
        : this.interpolator.sampleAll(nowMs, null);
    const allLiveProbes = rawLiveProbes.filter(
      bus => bus.x >= -4900 && bus.x <= 9600 && bus.z >= -8400 && bus.z <= 5800,
    );

    const filteredLiveBuses = this.layers.buses
      ? routeFilter
        ? allLiveProbes.filter(bus => bus.routeNo.toLowerCase() === routeFilter.toLowerCase())
        : allLiveProbes
      : [];

    // Lock 2D Tactical Radar buses directly onto exact route polylines (zero lateral Overture snap or chord-cutting).
    // Only snap and elevate 3D meshes onto Overture decks when Dedicated Crucible 3D view is active.
    const activeElevations: number[] = [];
    if (!this.render3DEnabled) {
      this.activeBuses = filteredLiveBuses;
      this.busVisualStates.clear();
    } else {
      const snappedActiveBuses: InterpolatedBus[] = [];
      const isSimulatedReplay = this.simulatedEpochMs !== null;
      const elevationAlpha = 1 - Math.exp(-Math.min(0.15, dtSeconds) * 10);
      for (const bus of filteredLiveBuses) {
        const inDetailedCore = bus.x >= -770 && bus.x <= 820 && bus.z >= -650 && bus.z <= 620;
        let targetX = bus.x;
        let targetZ = bus.z;
        let targetHeading = bus.headingRad;
        let targetElevationY = Y_BUS;
        if (inDetailedCore) {
          const snapped = this.snapBusToRoadLane(bus.x, bus.z, bus.headingRad);
          if (snapped.hiddenUnderground) continue;
          targetX = snapped.x;
          targetZ = snapped.z;
          targetHeading = snapped.headingRad;
          targetElevationY = this.resolveBusElevationY(targetX, targetZ);
        }
        const previousState = this.busVisualStates.get(bus.plate) ?? null;
        const smoothedPose = isSimulatedReplay
          ? {
              x: targetX,
              y: previousState
                ? previousState.y + (targetElevationY - previousState.y) * elevationAlpha
                : targetElevationY,
              z: targetZ,
              headingRad: targetHeading,
            }
          : stepSmoothVehiclePose(
              previousState,
              { x: targetX, y: targetElevationY, z: targetZ, headingRad: targetHeading },
              dtSeconds,
            );
        this.busVisualStates.set(bus.plate, { ...smoothedPose, lastSeenMs: nowMs });
        snappedActiveBuses.push({
          ...bus,
          x: smoothedPose.x,
          z: smoothedPose.z,
          headingRad: smoothedPose.headingRad,
        });
        activeElevations.push(smoothedPose.y);
      }
      for (const [plate, visualState] of this.busVisualStates.entries()) {
        if (nowMs - visualState.lastSeenMs > 15000) {
          this.busVisualStates.delete(plate);
        }
      }
      this.activeBuses = snappedActiveBuses;
    }
    const busCount = Math.min(MAX_BUS_SLOTS, this.activeBuses.length);

    // Refresh probe-derived live traffic flow corridors & congestion hotspots smoothly (~850ms cadence)
    if (this.trafficDirty || nowMs - this.lastTrafficComputeMs >= 850) {
      const flowResult = computeLiveTrafficFlow(
        allLiveProbes,
        (routeId, varId) => this.interpolator.getVariantLookup(routeId, varId),
        this.simulatedEpochMs !== null ? [] : this.trafficSegments,
        MAX_TRAFFIC_SLOTS,
        MAX_HOTSPOT_RINGS,
        (positionX, positionZ) => this.resolveStreetLabelAt(positionX, positionZ),
      );
      this.computedTrafficRibbons = flowResult.ribbons;
      this.computedHotspots = flowResult.hotspots;
      this.trafficSummary = flowResult.summary;
      this.lastTrafficComputeMs = nowMs;
      this.trafficDirty = false;
      if (this.selectedHotspotSnapshot) {
        const refreshed = flowResult.hotspots.find(
          item =>
            item.id === this.selectedHotspotId ||
            Math.hypot(item.x - this.selectedHotspotSnapshot!.x, item.z - this.selectedHotspotSnapshot!.z) < 14,
        );
        if (refreshed) {
          this.selectedHotspotId = refreshed.id;
          this.selectedHotspotSnapshot = refreshed;
          this.onSelect?.({ kind: 'hotspot', hotspot: refreshed });
        }
      }
      this.onTrafficUpdate?.(this.trafficSummary, this.computedHotspots);
    }

    this.onLiveFrame?.({
      buses: this.activeBuses,
      trains: this.activeTrains,
      trafficRibbons: this.computedTrafficRibbons,
      hotspots: this.computedHotspots,
      layers: { ...this.layers },
      deltaSeconds: dtSeconds,
    });

    if (!this.render3DEnabled) {
      this.onFrameStats?.(busCount);
      return;
    }

    const dirtyParts: ScenePart[] = [];
    this.groundPart.material.color = atmosphere.groundColor;
    this.landZonesPart.material.color = [
      0.16 + 0.84 * atmosphere.daylight,
      0.19 + 0.81 * atmosphere.daylight,
      0.24 + 0.76 * atmosphere.daylight,
    ];
    this.parksPart.material.color = atmosphere.parkColor;
    this.waterPart.material.color = atmosphere.waterColor;
    this.buildingWallsPart.material.color = atmosphere.buildingColor;
    this.buildingWallsPart.material.emission = atmosphere.buildingWindowEmission;
    this.buildingRoofsPart.material.color = atmosphere.roofColor;
    const asphaltShade = 0.29 + 0.14 * atmosphere.daylight;
    const asphaltColor: [number, number, number] = [
      atmosphere.roadColor[0] * asphaltShade,
      atmosphere.roadColor[1] * asphaltShade,
      atmosphere.roadColor[2] * (asphaltShade + 0.02),
    ];
    this.roadCurbsPart.material.color = [
      0.16 + 0.64 * atmosphere.daylight,
      0.17 + 0.64 * atmosphere.daylight,
      0.20 + 0.63 * atmosphere.daylight,
    ];
    this.roadsPart.material.color = asphaltColor;
    this.roadJunctionsPart.material.color = asphaltColor;
    this.roadMarkingsPart.material.color = [
      0.42 + 0.44 * atmosphere.daylight,
      0.44 + 0.43 * atmosphere.daylight,
      0.48 + 0.41 * atmosphere.daylight,
    ];
    this.roadMarkingsPart.material.emission = 0.05 + atmosphere.nightFactor * 0.45;
    this.tunnelPortalsPart.material.color = [
      0.24 + 0.76 * atmosphere.daylight,
      0.25 + 0.75 * atmosphere.daylight,
      0.28 + 0.72 * atmosphere.daylight,
    ];
    this.tunnelPathsPart.material.emission = 0.05 + atmosphere.nightFactor * 0.14;
    this.bridgesSoffitPart.material.color = [
      0.22 + 0.56 * atmosphere.daylight,
      0.24 + 0.56 * atmosphere.daylight,
      0.28 + 0.55 * atmosphere.daylight,
    ];
    this.bridgesAsphaltPart.material.color = asphaltColor;
    this.bridgesParapetsPart.material.color = [
      0.42 + 0.48 * atmosphere.daylight,
      0.44 + 0.47 * atmosphere.daylight,
      0.48 + 0.45 * atmosphere.daylight,
    ];
    this.metroViaductPiersPart.material.color = [
      0.22 + 0.54 * atmosphere.daylight,
      0.24 + 0.54 * atmosphere.daylight,
      0.28 + 0.54 * atmosphere.daylight,
    ];
    dirtyParts.push(
      this.groundPart,
      this.landZonesPart,
      this.parksPart,
      this.waterPart,
      this.buildingWallsPart,
      this.buildingRoofsPart,
      this.roadCurbsPart,
      this.roadsPart,
      this.roadJunctionsPart,
      this.roadMarkingsPart,
      this.tunnelPortalsPart,
      this.tunnelPathsPart,
      this.bridgesSoffitPart,
      this.bridgesAsphaltPart,
      this.bridgesParapetsPart,
      this.metroViaductPiersPart,
    );

    const nightFactor = atmosphere.nightFactor;
    for (const tag of this.landmarkTags) {
      tag.part.material.color = [
        tag.dayColor[0] + (tag.nightColor[0] - tag.dayColor[0]) * nightFactor,
        tag.dayColor[1] + (tag.nightColor[1] - tag.dayColor[1]) * nightFactor,
        tag.dayColor[2] + (tag.nightColor[2] - tag.dayColor[2]) * nightFactor,
      ];
      tag.part.material.emission = tag.nightEmission * nightFactor;
      tag.part.material.emissiveColor = tag.nightEmissiveColor;
      dirtyParts.push(tag.part);
    }

    let followBus: InterpolatedBus | null = null;
    let selectedBusRef: InterpolatedBus | null = null;
    for (let i = 0; i < MAX_BUS_SLOTS; i++) {
      const bodyPart = this.busBodyPool[i];
      const trimPart = this.busTrimPool[i];
      const headPart = this.busHeadlightPool[i];
      const tailPart = this.busTaillightPool[i];

      if (i < busCount) {
        const bus = this.activeBuses[i];
        const isSelected = bus.plate === this.selectedBusPlate;
        const isHovered = bus.plate === this.hoveredBusPlate;
        if (isSelected) selectedBusRef = bus;
        if (this.followBusPlate && bus.plate === this.followBusPlate) {
          followBus = bus;
        }
        const scale = isSelected ? 1.24 : isHovered ? 1.16 : 1.04;
        const speedSeverity = classifyTrafficSpeed(bus.speedKmh);
        const liveryColor = routeColorFromNo(bus.routeNo);
        const trafficTint = trafficSeverityColor(speedSeverity);
        // Keep crisp route identity while blending subtle speed-signal luminance so buses pop cleanly
        const highlightedColor: [number, number, number] = this.layers.traffic
          ? [
              liveryColor[0] * 0.58 + trafficTint[0] * 0.42,
              liveryColor[1] * 0.58 + trafficTint[1] * 0.42,
              liveryColor[2] * 0.58 + trafficTint[2] * 0.42,
            ]
          : liveryColor;
        const busY = activeElevations[i] ?? this.resolveBusElevationY(bus.x, bus.z);

        bodyPart.visible = true;
        trimPart.visible = true;
        headPart.visible = true;
        tailPart.visible = true;

        writeYawMatrix(bodyPart.matrix, bus.x, busY, bus.z, bus.headingRad, scale);
        trimPart.matrix.set(bodyPart.matrix);
        headPart.matrix.set(bodyPart.matrix);
        tailPart.matrix.set(bodyPart.matrix);

        bodyPart.material.color = highlightedColor;
        bodyPart.material.emissiveColor = trafficTint;
        bodyPart.material.emission = isSelected
          ? 0.85
          : (speedSeverity === 'congested' ? 0.34 : 0.22) + nightFactor * 0.44;
        headPart.material.emission = (isSelected ? 2.6 : 0.85) + nightFactor * 2.1;
        tailPart.material.emission =
          (isSelected ? 2.4 : speedSeverity === 'congested' ? 1.4 : 0.65) + nightFactor * 1.7;

        dirtyParts.push(bodyPart, trimPart, headPart, tailPart);
      } else if (bodyPart.visible !== false) {
        bodyPart.visible = false;
        trimPart.visible = false;
        headPart.visible = false;
        tailPart.visible = false;
        dirtyParts.push(bodyPart, trimPart, headPart, tailPart);
      }
    }

    if (followBus) {
      this.cameraRig.setFollowTarget(followBus.x, followBus.z);
    }

    const trainCount = this.layers.metro ? Math.min(MAX_METRO_SLOTS, this.activeTrains.length) : 0;
    let selectedTrainRef: MetroTrainState | null = null;
    for (let i = 0; i < MAX_METRO_SLOTS; i++) {
      const bodyPart = this.metroBodyPool[i];
      const trimPart = this.metroTrimPool[i];
      const headPart = this.metroHeadlightPool[i];
      const tailPart = this.metroTaillightPool[i];

      const train = i < trainCount ? this.activeTrains[i] : null;
      // Hide trains while running inside the underground District 1 tunnel (Ben Thanh -> Rach Thi Nghe portal, progress < 0.175)
      if (train && train.progress >= 0.175) {
        const isSelected = train.id === this.selectedMetroId;
        const isHovered = train.id === this.hoveredMetroId;
        if (isSelected) selectedTrainRef = train;
        const scale = isSelected ? 1.22 : isHovered ? 1.16 : 1.02;
        const previousHeading = this.metroHeadingStates.get(train.id);
        const headingAlpha = 1 - Math.exp(-Math.max(0, Math.min(0.15, dtSeconds)) * 5.5);
        const smoothedTrainHeading =
          previousHeading === undefined
            ? train.headingRad
            : lerpAngleRadians(previousHeading, train.headingRad, headingAlpha);
        this.metroHeadingStates.set(train.id, smoothedTrainHeading);

        bodyPart.visible = true;
        trimPart.visible = true;
        headPart.visible = true;
        tailPart.visible = true;

        writeYawMatrix(bodyPart.matrix, train.x, Y_METRO_TRAIN, train.z, smoothedTrainHeading, scale);
        trimPart.matrix.set(bodyPart.matrix);
        headPart.matrix.set(bodyPart.matrix);
        tailPart.matrix.set(bodyPart.matrix);

        bodyPart.material.emission = (isSelected ? 0.65 : 0.22) + nightFactor * 0.32;
        headPart.material.emission = (isSelected ? 2.6 : 1.0) + nightFactor * 1.9;
        tailPart.material.emission = (isSelected ? 2.2 : 0.8) + nightFactor * 1.6;

        dirtyParts.push(bodyPart, trimPart, headPart, tailPart);
      } else if (bodyPart.visible !== false) {
        bodyPart.visible = false;
        trimPart.visible = false;
        headPart.visible = false;
        tailPart.visible = false;
        dirtyParts.push(bodyPart, trimPart, headPart, tailPart);
      }
    }

    // Render sleek low-profile congestion indicators strictly on slow/congested arterial corridors
    let trafficSlot = 0;
    if (this.layers.traffic && this.computedTrafficRibbons.length > 0) {
      for (const ribbon of this.computedTrafficRibbons) {
        if (trafficSlot >= MAX_TRAFFIC_SLOTS) break;
        if (ribbon.severity === 'smooth' || ribbon.speedKmh >= 16) continue;
        const midX = (ribbon.ax + ribbon.bx) * 0.5;
        const midZ = (ribbon.az + ribbon.bz) * 0.5;
        const roadHalfWidth = this.resolveRoadHalfWidthAt(midX, midZ);
        if (roadHalfWidth === null) continue;
        const part = this.trafficPool[trafficSlot++];
        part.visible = true;
        const deckElevation = this.resolveBusElevationY(midX, midZ);
        const ribbonY = deckElevation > Y_BUS + 0.05 ? deckElevation + 0.015 : Y_TRAFFIC;
        const desiredWidth = ribbon.severity === 'congested' ? 0.24 : 0.16;
        const ribbonWidth = Math.max(0.14, Math.min(desiredWidth, roadHalfWidth * 0.45));
        writeRibbonSegmentMatrix(part.matrix, ribbon.ax, ribbon.az, ribbon.bx, ribbon.bz, ribbonY, ribbonWidth);
        const color = trafficSeverityColor(ribbon.severity);
        part.material.color = color;
        part.material.emissiveColor = color;
        part.material.emission =
          (ribbon.severity === 'congested' ? 0.24 : 0.14) + nightFactor * 0.24;
        dirtyParts.push(part);
      }
    }
    for (let i = trafficSlot; i < MAX_TRAFFIC_SLOTS; i++) {
      const part = this.trafficPool[i];
      if (part.visible !== false) {
        part.visible = false;
        dirtyParts.push(part);
      }
    }

    // Subtle compact 3D beacon rings strictly around congested or selected hotspots
    const pulseTimeSec = nowMs * 0.001;
    const activeHotspots = this.layers.traffic
      ? this.computedHotspots.filter(
          hotspot => hotspot.severity === 'congested' || hotspot.id === this.selectedHotspotId,
        )
      : [];
    for (let i = 0; i < MAX_HOTSPOT_RINGS; i++) {
      const ringPart = this.hotspotRingPool[i];
      if (i < activeHotspots.length) {
        const hotspot = activeHotspots[i];
        const isSelectedHotspot = hotspot.id === this.selectedHotspotId;
        const phase = (pulseTimeSec * 0.72 + i * 0.27) % 1;
        const ringScale = isSelectedHotspot ? 1.1 + phase * 1.2 : 0.65 + phase * 0.75;
        const hotspotY = Math.max(Y_HALO, this.resolveBusElevationY(hotspot.x, hotspot.z) + 0.03);
        const color = trafficSeverityColor(hotspot.severity);
        ringPart.visible = true;
        writeYawMatrix(ringPart.matrix, hotspot.x, hotspotY, hotspot.z, 0, ringScale);
        ringPart.material.color = color;
        ringPart.material.emissiveColor = color;
        ringPart.material.emission = (1 - phase * 0.65) * (0.42 + nightFactor * 0.35);
        dirtyParts.push(ringPart);
      } else if (ringPart.visible !== false) {
        ringPart.visible = false;
        dirtyParts.push(ringPart);
      }
    }

    // Selected target 3D lock-on radar halo (always elevated above selected route ribbon so it stays crisp)
    const selectedHotspotRef = this.selectedHotspotSnapshot;
    const selectedStopRef = this.selectedStopSnapshot;
    if (selectedBusRef) {
      const haloScale = 1.25 + Math.sin(pulseTimeSec * 4.5) * 0.24;
      const haloY = Math.max(Y_SELECTED_ROUTE + 0.035, this.resolveBusElevationY(selectedBusRef.x, selectedBusRef.z) + 0.08);
      const haloColor = trafficSeverityColor(classifyTrafficSpeed(selectedBusRef.speedKmh));
      this.selectedHaloPart.visible = true;
      writeYawMatrix(this.selectedHaloPart.matrix, selectedBusRef.x, haloY, selectedBusRef.z, 0, haloScale);
      this.selectedHaloPart.material.color = haloColor;
      this.selectedHaloPart.material.emissiveColor = haloColor;
      this.selectedHaloPart.material.emission = 1.35 + nightFactor * 0.65;
      dirtyParts.push(this.selectedHaloPart);
    } else if (selectedTrainRef && selectedTrainRef.progress >= 0.175) {
      const haloScale = 2.1 + Math.sin(pulseTimeSec * 4.2) * 0.28;
      this.selectedHaloPart.visible = true;
      writeYawMatrix(this.selectedHaloPart.matrix, selectedTrainRef.x, Y_METRO_TRAIN + 0.05, selectedTrainRef.z, 0, haloScale);
      this.selectedHaloPart.material.color = [0.16, 0.68, 0.98];
      this.selectedHaloPart.material.emissiveColor = [0.16, 0.68, 0.98];
      this.selectedHaloPart.material.emission = 1.25 + nightFactor * 0.65;
      dirtyParts.push(this.selectedHaloPart);
    } else if (selectedHotspotRef) {
      const haloScale = 2.6 + Math.sin(pulseTimeSec * 4.0) * 0.45;
      const haloY = Math.max(Y_SELECTED_ROUTE + 0.035, this.resolveBusElevationY(selectedHotspotRef.x, selectedHotspotRef.z) + 0.06);
      const haloColor = trafficSeverityColor(selectedHotspotRef.severity);
      this.selectedHaloPart.visible = true;
      writeYawMatrix(this.selectedHaloPart.matrix, selectedHotspotRef.x, haloY, selectedHotspotRef.z, 0, haloScale);
      this.selectedHaloPart.material.color = haloColor;
      this.selectedHaloPart.material.emissiveColor = haloColor;
      this.selectedHaloPart.material.emission = 1.35 + nightFactor * 0.65;
      dirtyParts.push(this.selectedHaloPart);
    } else if (selectedStopRef) {
      const haloScale = 0.52 + Math.sin(pulseTimeSec * 3.8) * 0.08;
      const haloY = Math.max(Y_SELECTED_ROUTE + 0.035, this.resolveBusElevationY(selectedStopRef.x, selectedStopRef.z) + 0.06);
      const emeraldColor: [number, number, number] = [0.20, 0.85, 0.62];
      this.selectedHaloPart.visible = true;
      writeYawMatrix(this.selectedHaloPart.matrix, selectedStopRef.x, haloY, selectedStopRef.z, 0, haloScale);
      this.selectedHaloPart.material.color = emeraldColor;
      this.selectedHaloPart.material.emissiveColor = emeraldColor;
      this.selectedHaloPart.material.emission = 1.25 + nightFactor * 0.65;
      dirtyParts.push(this.selectedHaloPart);
    } else if (this.selectedHaloPart.visible !== false) {
      this.selectedHaloPart.visible = false;
      dirtyParts.push(this.selectedHaloPart);
    }

    if (selectedStopRef) {
      const totemBaseY = Math.max(Y_ROADS, this.resolveBusElevationY(selectedStopRef.x, selectedStopRef.z) - 0.14);
      this.stopTotemPart.visible = true;
      this.stopTotemPart.matrix[0] = 0.06;
      this.stopTotemPart.matrix[5] = 0.34;
      this.stopTotemPart.matrix[10] = 0.06;
      this.stopTotemPart.matrix[12] = selectedStopRef.x;
      this.stopTotemPart.matrix[13] = totemBaseY + 0.17;
      this.stopTotemPart.matrix[14] = selectedStopRef.z;
      dirtyParts.push(this.stopTotemPart);
    } else if (this.stopTotemPart.visible !== false) {
      this.stopTotemPart.visible = false;
      dirtyParts.push(this.stopTotemPart);
    }

    this.renderer.updateParts(dirtyParts as never[], { shadows: false, checks: false });
    this.renderer.setBackground(atmosphere.clearColor as never);
    const cameraFrame = this.cameraRig.step(dtSeconds);
    this.renderer.render({
      ...cameraFrame,
      environment: atmosphere.environment,
      effects: atmosphere.effects,
    } as never);

    if (this.onRadarIndicators) {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const indicators = this.projectRadarIndicators(
          cameraFrame,
          rect.width,
          rect.height,
          selectedBusRef,
          selectedTrainRef,
        );
        this.onRadarIndicators(indicators);
      }
    }

    this.onFrameStats?.(busCount);
  }

  private projectRadarIndicators(
    cameraFrame: { eye: [number, number, number]; target: [number, number, number]; near: number; far: number; fov: number },
    viewportWidth: number,
    viewportHeight: number,
    selectedBusRef: InterpolatedBus | null,
    selectedTrainRef: MetroTrainState | null,
  ): RadarOverlayIndicator[] {
    const isMobile = viewportWidth <= 960;
    const hudHeaderBottom =
      typeof document !== 'undefined'
        ? (document.querySelector('.hud-top')?.getBoundingClientRect().bottom ?? 0)
        : 0;
    const marginTop = Math.max(isMobile ? 76 : 92, Math.ceil(hudHeaderBottom) + 12);
    const marginBottom = isMobile ? 78 : 76;
    const marginLeft = 16;
    const marginRight = isMobile ? 56 : 72;
    const maxTotalPins = isMobile ? 9 : 18;
    const showBusSpeed = this.cameraRig.current.distance < 115;

    const placedBoxes: Array<{ x: number; y: number; halfWidth: number; halfHeight: number }> = [];
    const results: RadarOverlayIndicator[] = [];
    const nextVisibleIds = new Set<string>();

    const fitsInViewport = (screenX: number, screenY: number, halfWidth: number, topHeight: number): boolean =>
      Number.isFinite(screenX) &&
      Number.isFinite(screenY) &&
      screenX >= marginLeft + halfWidth &&
      screenX <= viewportWidth - marginRight - halfWidth &&
      screenY >= marginTop + topHeight &&
      screenY <= viewportHeight - marginBottom;

    const tryReserveSlot = (screenX: number, screenY: number, halfWidth: number, halfHeight: number): boolean => {
      for (const occupied of placedBoxes) {
        if (
          Math.abs(screenX - occupied.x) < halfWidth + occupied.halfWidth &&
          Math.abs(screenY - occupied.y) < halfHeight + occupied.halfHeight
        ) {
          return false;
        }
      }
      placedBoxes.push({ x: screenX, y: screenY, halfWidth, halfHeight });
      return true;
    };

    // 1. Selected bus always gets top priority on radar
    if (selectedBusRef && this.layers.buses) {
      const busY = this.resolveBusElevationY(selectedBusRef.x, selectedBusRef.z) + 0.52;
      const projected = projectToScreen(cameraFrame, [selectedBusRef.x, busY, selectedBusRef.z], viewportWidth, viewportHeight, { world: true });
      if (projected.inFront && fitsInViewport(projected.x, projected.y, 48, 36)) {
        const indicatorId = `bus:${selectedBusRef.plate}`;
        tryReserveSlot(projected.x, projected.y, 46, 20);
        nextVisibleIds.add(indicatorId);
        results.push({
          id: indicatorId,
          kind: 'bus',
          plate: selectedBusRef.plate,
          routeNo: selectedBusRef.routeNo,
          speedKmh: Math.round(selectedBusRef.speedKmh),
          severity: classifyTrafficSpeed(selectedBusRef.speedKmh),
          x: projected.x,
          y: projected.y,
          selected: true,
          showSpeed: true,
        });
      }
    }

    // 2. Active Metro Line 1 trains above ground
    if (this.layers.metro) {
      for (const train of this.activeTrains) {
        if (train.progress < 0.175) continue;
        const projected = projectToScreen(cameraFrame, [train.x, Y_METRO_TRAIN + 0.72, train.z], viewportWidth, viewportHeight, { world: true });
        if (!projected.inFront || !fitsInViewport(projected.x, projected.y, 46, 36)) continue;
        const isSelected = train.id === selectedTrainRef?.id;
        if (!isSelected && !tryReserveSlot(projected.x, projected.y, 44, 18)) continue;
        if (isSelected) tryReserveSlot(projected.x, projected.y, 46, 20);
        const indicatorId = `metro:${train.id}`;
        nextVisibleIds.add(indicatorId);
        results.push({
          id: indicatorId,
          kind: 'metro',
          trainId: train.id,
          code: 'M1',
          speedKmh: Math.round(train.speedKmh),
          x: projected.x,
          y: projected.y,
          selected: isSelected,
        });
      }
    }

    // 3. Live congestion hotspots (traffic-first focal points)
    if (this.layers.traffic) {
      const maxHotspotPins = isMobile ? 3 : 5;
      let shownHotspots = 0;
      for (const hotspot of this.computedHotspots) {
        if (shownHotspots >= maxHotspotPins) break;
        const hotspotY = Math.max(Y_HALO, this.resolveBusElevationY(hotspot.x, hotspot.z)) + 0.75;
        const projected = projectToScreen(cameraFrame, [hotspot.x, hotspotY, hotspot.z], viewportWidth, viewportHeight, { world: true });
        if (!projected.inFront || !fitsInViewport(projected.x, projected.y, 88, 38)) continue;
        const isSelected = hotspot.id === this.selectedHotspotId;
        if (!tryReserveSlot(projected.x, projected.y, 68, 22)) continue;
        nextVisibleIds.add(hotspot.id);
        shownHotspots += 1;
        results.push({
          id: hotspot.id,
          kind: 'hotspot',
          hotspot,
          x: projected.x,
          y: projected.y,
          selected: isSelected,
        });
      }
    }

    // 4. Highlighted live buses (ranked by camera proximity + hysteresis stability + route variety)
    if (this.layers.buses && results.length < maxTotalPins) {
      const eyeX = cameraFrame.eye[0];
      const eyeZ = cameraFrame.eye[2];
      const centerX = viewportWidth * 0.5;
      const centerY = viewportHeight * 0.5;

      const candidates: Array<{
        bus: InterpolatedBus;
        screenX: number;
        screenY: number;
        score: number;
      }> = [];

      const busHalfWidth = showBusSpeed ? 46 : 32;

      for (const bus of this.activeBuses) {
        if (bus.plate === this.selectedBusPlate) continue;
        const busY = this.resolveBusElevationY(bus.x, bus.z) + 0.50;
        const projected = projectToScreen(cameraFrame, [bus.x, busY, bus.z], viewportWidth, viewportHeight, { world: true });
        if (!projected.inFront || !fitsInViewport(projected.x, projected.y, busHalfWidth, 36)) continue;

        const worldDistance = Math.hypot(bus.x - eyeX, bus.z - eyeZ);
        const centerOffset = Math.hypot(projected.x - centerX, projected.y - centerY) / Math.max(1, viewportWidth);
        const indicatorId = `bus:${bus.plate}`;
        const stickyBonus = this.previousIndicatorIds.has(indicatorId) ? 140 : 0;
        const severityBonus = bus.speedKmh < 12 ? 45 : bus.speedKmh >= 24 ? 15 : 20;
        const score = stickyBonus + severityBonus - worldDistance * 0.42 - centerOffset * 130;

        candidates.push({ bus, screenX: projected.x, screenY: projected.y, score });
      }

      candidates.sort((first, second) => second.score - first.score);

      const usedRoutes = new Map<string, number>();
      const halfWidth = showBusSpeed ? 44 : 30;
      const halfHeight = 18;

      for (const candidate of candidates) {
        if (results.length >= maxTotalPins) break;
        const routeCount = usedRoutes.get(candidate.bus.routeNo) ?? 0;
        if (routeCount >= 2 && this.selectedRouteId === null) continue;
        if (!tryReserveSlot(candidate.screenX, candidate.screenY, halfWidth, halfHeight)) continue;
        const indicatorId = `bus:${candidate.bus.plate}`;
        nextVisibleIds.add(indicatorId);
        usedRoutes.set(candidate.bus.routeNo, routeCount + 1);
        results.push({
          id: indicatorId,
          kind: 'bus',
          plate: candidate.bus.plate,
          routeNo: candidate.bus.routeNo,
          speedKmh: Math.round(candidate.bus.speedKmh),
          severity: classifyTrafficSpeed(candidate.bus.speedKmh),
          x: candidate.screenX,
          y: candidate.screenY,
          selected: false,
          showSpeed: showBusSpeed,
        });
      }
    }

    this.previousIndicatorIds = nextVisibleIds;
    return results;
  }

  dispose(): void {
    this.destroyed = true;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    document.removeEventListener('visibilitychange', this.onVisibilityResume);
    this.detachHoverInput();
    this.detachInput();
    this.resizeObserver.disconnect();
    this.renderer.dispose();
  }
}

function mergeGeometries(
  parts: Array<{
    positions: Float32Array;
    normals: Float32Array;
    uvs?: Float32Array;
    tangents?: Float32Array;
    indices: Uint32Array;
  }>,
) {
  let posLen = 0;
  let idxLen = 0;
  let uvLen = 0;
  let tangentLen = 0;
  for (const part of parts) {
    posLen += part.positions.length;
    idxLen += part.indices.length;
    uvLen += part.uvs?.length ?? (part.positions.length / 3) * 2;
    tangentLen += part.tangents?.length ?? (part.positions.length / 3) * 4;
  }
  const positions = new Float32Array(posLen);
  const normals = new Float32Array(posLen);
  const uvs = new Float32Array(uvLen);
  const tangents = new Float32Array(tangentLen);
  const indices = new Uint32Array(idxLen);
  let posOffset = 0;
  let uvOffset = 0;
  let tangentOffset = 0;
  let idxOffset = 0;
  let vertexBase = 0;
  for (const part of parts) {
    positions.set(part.positions, posOffset);
    normals.set(part.normals, posOffset);
    if (part.uvs) uvs.set(part.uvs, uvOffset);
    if (part.tangents) tangents.set(part.tangents, tangentOffset);
    for (let i = 0; i < part.indices.length; i++) {
      indices[idxOffset + i] = part.indices[i] + vertexBase;
    }
    const vertCount = part.positions.length / 3;
    posOffset += part.positions.length;
    uvOffset += vertCount * 2;
    tangentOffset += vertCount * 4;
    idxOffset += part.indices.length;
    vertexBase += vertCount;
  }
  return { positions, normals, uvs, tangents, indices };
}
