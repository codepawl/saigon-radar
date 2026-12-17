import { CrucibleRenderer, box, projectToScreen } from '@codepawlhq/crucible';
import { latLngToWorld } from '../shared/geo.js';
import { getMetroWorldTrack, type MetroTrainState } from '../shared/metro.js';
import type { TrafficSegment } from '../../worker/traffic.js';
import { resolveSaigonAtmosphere, type SaigonAtmosphereSnapshot } from './atmosphere.js';
import { SaigonCameraRig } from './camera-rig.js';
import { FleetInterpolator, type InterpolatedBus } from './fleet-interpolator.js';
import {
  buildFlatPolygonsGeometry,
  buildRibbonsGeometry,
  buildRoadNetworkGeometry,
  buildTexturedQuadGeometry,
  createDetailedBusMeshes,
  createDetailedMetroMeshes,
  createTreeGeometry,
  extrudeBuildingsSplitGeometry,
  type RoadPolylineInput,
} from './geometry-builders.js';
import {
  HERO_LANDMARK_EXCLUSIONS,
  HERO_BRIDGE_SPANS,
  createSaigonLandmarks,
  type LandmarkTag,
  type ScenePart,
} from './landmarks.js';
import {
  createBuildingFacadeTextures,
  createRoadTextures,
  createWaterNormalTexture,
  type CrucibleTextureDescriptor,
} from './textures.js';

export interface CityStaticData {
  buildings: Array<{ xz: number[]; h: number; k?: number; b?: number }>;
  roads: Array<{ kind: string; name: string; bridge?: number; xz: number[] }>;
  waterPolys: number[][];
  waterways: Array<{ kind: string; xz: number[] }>;
  parks?: number[][];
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
  | { kind: 'route'; route: RouteData };

export interface LayerVisibility {
  buses: boolean;
  metro: boolean;
  traffic: boolean;
}

const MAX_BUS_SLOTS = 1200;
const MAX_METRO_SLOTS = 18;
const MAX_TRAFFIC_SLOTS = 32;

const Y_GROUND = 0.0;
const Y_WATER = 0.020;
const Y_PARK = 0.032;
const Y_ROADS = 0.075;
const Y_BRIDGES = 0.48;
const Y_TRAFFIC = 0.125;
const Y_SELECTED_ROUTE = 0.16;
const Y_METRO_VIADUCT = 0.95;
const Y_BUS = 0.085;
const Y_METRO_TRAIN = 0.96;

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

const HERO_BRIDGE_DECKS: ReadonlyArray<{ ax: number; az: number; bx: number; bz: number; yDeck: number; halfWidth: number }> =
  HERO_BRIDGE_SPANS.map(span => ({
    ax: span.start[0],
    az: span.start[1],
    bx: span.end[0],
    bz: span.end[1],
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

  private outerGroundPart: ScenePart;
  private groundPart: ScenePart;
  private hasGroundTexture: boolean;
  private parksPart: ScenePart;
  private waterPart: ScenePart;
  private buildingWallsPart: ScenePart;
  private buildingRoofsPart: ScenePart;
  private roadCurbsPart: ScenePart;
  private roadsPart: ScenePart;
  private roadJunctionsPart: ScenePart;
  private bridgesPart: ScenePart;
  private metroViaductPart: ScenePart;
  private selectedRoutePart: ScenePart | null = null;
  private landmarkTags: LandmarkTag[];
  private waterPolyEntries: WaterPolyEntry[] = [];
  private osmSegmentBoxes: Array<{ ax: number; az: number; bx: number; bz: number }> = [];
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

  private activeBuses: InterpolatedBus[] = [];
  private activeTrains: MetroTrainState[] = [];
  private trafficSegments: TrafficSegment[] = [];
  private layers: LayerVisibility = { buses: true, metro: true, traffic: true };

  private selectedBusPlate: string | null = null;
  private selectedMetroId: string | null = null;
  private selectedRouteId: number | null = null;
  private followBusPlate: string | null = null;
  private routeById = new Map<number, RouteData>();

  private hourOverride: number | null = null;
  private lastAtmosphere: SaigonAtmosphereSnapshot | null = null;
  private rafId: number | null = null;
  private lastTickMs = 0;
  private detachInput: () => void;
  private resizeObserver: ResizeObserver;
  private destroyed = false;

  onSelect?: (selection: SelectedEntity | null) => void;
  onThemeChange?: (theme: 'light' | 'dark', snapshot: SaigonAtmosphereSnapshot) => void;
  onFrameStats?: (visibleBusCount: number) => void;

  constructor(
    private canvas: HTMLCanvasElement,
    cityData: CityStaticData,
    ebmsData: EbmsStaticData,
    initialPreset = 'overview',
    groundTexture: CrucibleTextureDescriptor | null = null,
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

    // Procedural PBR textures (building facades + night windows, road lane markings, water ripples)
    const facadeTextures = createBuildingFacadeTextures();
    const roadTextures = createRoadTextures();
    const waterNormal = createWaterNormalTexture();

    // Outer horizon skirt beneath the georeferenced Saigon aerial satellite ground quad
    this.hasGroundTexture = Boolean(groundTexture);
    const outerGroundGeom = buildFlatPolygonsGeometry([[-960, -960, 960, -960, 960, 960, -960, 960]], Y_GROUND - 0.025);
    this.outerGroundPart = {
      name: 'saigon-ground-horizon',
      geometry: outerGroundGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.84, 0.85, 0.86], metallic: 0.0, roughness: 0.96, emission: 0 },
      castShadow: false,
      receiveShadow: true,
      visible: true,
    };

    const groundGeom = buildTexturedQuadGeometry(640, Y_GROUND);
    this.groundPart = {
      name: 'saigon-ground',
      geometry: groundGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: groundTexture ? [0.98, 0.98, 0.97] : [0.84, 0.85, 0.86],
        metallic: 0.0,
        roughness: 0.95,
        emission: 0,
        ...(groundTexture ? { map: groundTexture } : {}),
      },
      castShadow: false,
      receiveShadow: true,
      visible: true,
    };

    const parkPolys = cityData.parks && cityData.parks.length > 0 ? cityData.parks : [[0, 0, 0.1, 0, 0.1, 0.1]];
    const parksGeom = buildFlatPolygonsGeometry(parkPolys, Y_PARK);
    this.parksPart = {
      name: 'saigon-parks',
      geometry: parksGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.44, 0.70, 0.42], metallic: 0.0, roughness: 0.92, emission: 0 },
      castShadow: false,
      receiveShadow: true,
      visible: true,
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
        metallic: 0.25,
        roughness: 0.16,
        emission: 0,
        normalMap: waterNormal,
        normalScale: [0.65, 0.65],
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
        metallic: 0.12,
        roughness: 0.62,
        emission: 0,
        emissiveColor: [1.0, 0.95, 0.85],
        map: facadeTextures.map,
        emissiveMap: facadeTextures.emissiveMap,
        normalMap: facadeTextures.normalMap,
        normalScale: [0.7, 0.7],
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
    const bridgeRibbons: Array<{ xz: number[]; width: number }> = [];
    for (const road of cityData.roads) {
      const width =
        road.kind === 'motorway' || road.kind === 'trunk'
          ? 1.85
          : road.kind === 'primary'
          ? 1.35
          : road.kind === 'secondary'
          ? 0.98
          : road.kind === 'tertiary'
          ? 0.76
          : 0.54;
      const tier =
        road.kind === 'motorway' || road.kind === 'trunk'
          ? 5
          : road.kind === 'primary'
          ? 4
          : road.kind === 'secondary'
          ? 3
          : road.kind === 'tertiary'
          ? 2
          : 1;
      if (road.bridge) {
        for (let i = 0; i + 3 < road.xz.length; i += 2) {
          const ax = road.xz[i];
          const az = road.xz[i + 1];
          const bx = road.xz[i + 2];
          const bz = road.xz[i + 3];
          const mx = (ax + bx) * 0.5;
          const mz = (az + bz) * 0.5;
          const nearHeroBridge = HERO_BRIDGE_DECKS.some(
            deck => pointToSegmentDistSq(mx, mz, deck.ax, deck.az, deck.bx, deck.bz) <= 4.5 * 4.5,
          );
          if (!nearHeroBridge) {
            bridgeRibbons.push({ xz: [ax, az, bx, bz], width });
          }
        }
      } else {
        groundRoadInputs.push({ xz: road.xz, width, tier });
      }
    }

    // Index rendered OSM road segments into a spatial grid to detect unmapped terminal/outer bus corridors
    const ROAD_CELL_SIZE = 4.0;
    for (const road of cityData.roads) {
      for (let i = 0; i + 3 < road.xz.length; i += 2) {
        const ax = road.xz[i];
        const az = road.xz[i + 1];
        const bx = road.xz[i + 2];
        const bz = road.xz[i + 3];
        const segmentIndex = this.osmSegmentBoxes.length;
        this.osmSegmentBoxes.push({ ax, az, bx, bz });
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
      }
    }

    // Merge unmapped bus terminal driveways & outer bus corridors into the unified seamless road network
    const seenSegments = new Set<string>();
    for (const route of ebmsData.routes) {
      if (/^SWB/i.test(route.routeNo)) continue;
      for (const variant of route.vars) {
        const xz = variant.flatXZ;
        for (let i = 0; i + 3 < xz.length; i += 2) {
          const ax = xz[i];
          const az = xz[i + 1];
          const bx = xz[i + 2];
          const bz = xz[i + 3];
          if (Math.abs(ax) > 900 || Math.abs(az) > 900 || Math.abs(bx) > 900 || Math.abs(bz) > 900) continue;
          const midX = (ax + bx) * 0.5;
          const midZ = (az + bz) * 0.5;
          if (Math.hypot(bx - ax, bz - az) > 35) continue;
          if (this.isPointInWater(midX, midZ) || this.isCoveredByOsmRoad(midX, midZ, 1.8)) continue;
          const segmentKey = `${Math.round(ax)},${Math.round(az)}:${Math.round(bx)},${Math.round(bz)}`;
          if (seenSegments.has(segmentKey)) continue;
          seenSegments.add(segmentKey);
          groundRoadInputs.push({ xz: [ax, az, bx, bz], width: 0.96, tier: 0 });
        }
      }
    }

    const roadNetwork = buildRoadNetworkGeometry(groundRoadInputs, Y_ROADS);
    this.roadCurbsPart = {
      name: 'saigon-road-curbs',
      geometry: roadNetwork.curbs,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.84, 0.85, 0.87],
        metallic: 0.0,
        roughness: 0.92,
        emission: 0,
        emissiveColor: [0.95, 0.80, 0.56],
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
        color: [0.76, 0.77, 0.80],
        metallic: 0.0,
        roughness: 0.88,
        emission: 0,
        emissiveColor: [1.0, 0.86, 0.65],
        map: roadTextures.map,
        emissiveMap: roadTextures.emissiveMap,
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
        color: [0.76, 0.77, 0.80],
        metallic: 0.0,
        roughness: 0.88,
        emission: 0,
        emissiveColor: [1.0, 0.86, 0.65],
        map: roadTextures.map,
        emissiveMap: roadTextures.emissiveMap,
      },
      castShadow: false,
      receiveShadow: true,
      visible: roadNetwork.junctions.indices.length > 0,
    };

    const bridgesGeom = buildRibbonsGeometry(
      bridgeRibbons.length > 0 ? bridgeRibbons : [{ xz: [0, 0, 0.1, 0], width: 0.5 }],
      Y_BRIDGES,
      0.34,
      0.45,
    );
    this.bridgesPart = {
      name: 'saigon-bridges',
      geometry: bridgesGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: {
        color: [0.82, 0.84, 0.86],
        metallic: 0.05,
        roughness: 0.8,
        emission: 0,
        emissiveColor: [1.0, 0.86, 0.65],
        map: roadTextures.map,
        emissiveMap: roadTextures.emissiveMap,
      },
      castShadow: true,
      receiveShadow: true,
      visible: bridgeRibbons.length > 0,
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

    // Instanced urban & park trees (1 draw call for up to 1,700 trees)
    const treeGeometry = createTreeGeometry();
    const treePoints = cityData.treePoints ?? [];
    for (let i = 0; i + 2 < treePoints.length; i += 3) {
      const tx = treePoints[i];
      const tz = treePoints[i + 1];
      const scale = treePoints[i + 2];
      const matrix = new Float32Array(16);
      writeYawMatrix(matrix, tx, Y_PARK, tz, (i * 0.618) % (Math.PI * 2), scale);
      this.treeParts.push({
        name: `tree-${i / 3}`,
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
          color: [0.2, 0.78, 0.45],
          metallic: 0.0,
          roughness: 0.7,
          emission: 0.25,
          emissiveColor: [0.2, 0.78, 0.45],
        },
        castShadow: false,
        receiveShadow: false,
        visible: false,
      });
    }

    const allParts = this.baseStaticParts();
    this.renderer = new CrucibleRenderer(canvas, allParts as never[], {
      world: true,
      ground: false,
      depth: true,
      samples: 4,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      memoryBudgetMiB: 384,
      shadowBounds: { min: [-300, 0, -300], max: [300, 65, 300] },
    });

    this.syncCanvasSize();
    this.resizeObserver = new ResizeObserver(() => this.syncCanvasSize());
    this.resizeObserver.observe(canvas);
    this.detachInput = this.cameraRig.attach(canvas, (clientX, clientY) => this.handleCanvasClick(clientX, clientY));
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

  setHourOverride(hour: number | null): void {
    this.hourOverride = hour;
  }

  setLayers(next: Partial<LayerVisibility>): void {
    this.layers = { ...this.layers, ...next };
    this.metroViaductPart.visible = this.layers.metro;
    this.renderer.updateParts([this.metroViaductPart] as never[], { shadows: false, checks: false });
  }

  setTrafficSegments(segments: TrafficSegment[]): void {
    this.trafficSegments = segments;
  }

  setMetroTrains(trains: MetroTrainState[]): void {
    this.activeTrains = trains;
  }

  selectBusByPlate(plate: string | null, flyTo = false): void {
    this.selectedBusPlate = plate;
    this.selectedMetroId = null;
    if (!plate) {
      this.followBusPlate = null;
      this.setSelectedRoute(null);
      this.onSelect?.(null);
      return;
    }
    const found = this.activeBuses.find(bus => bus.plate === plate);
    if (found) {
      const route = this.routeById.get(found.routeId);
      this.setSelectedRoute(found.routeId, false, found.varId);
      if (flyTo) {
        this.cameraRig.flyToPoint(found.x, found.z, 26, 0.88);
      }
      this.onSelect?.({ kind: 'bus', bus: found, routeName: route?.name || '' });
    }
  }

  setFollowBus(plate: string | null): void {
    this.followBusPlate = plate;
    if (!plate) {
      this.cameraRig.setFollowTarget(null, null);
    }
  }

  private isCoveredByOsmRoad(px: number, pz: number, maxRadius = 1.8): boolean {
    const ROAD_CELL_SIZE = 4.0;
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
        return heroBridge.yDeck;
      }
    }
    if (this.isPointInWater(px, pz)) {
      return Y_BRIDGES + 0.01;
    }
    return Y_BUS;
  }

  private baseStaticParts(): ScenePart[] {
    return [
      this.outerGroundPart,
      this.groundPart,
      this.parksPart,
      this.waterPart,
      this.buildingWallsPart,
      this.buildingRoofsPart,
      this.roadCurbsPart,
      this.roadsPart,
      this.roadJunctionsPart,
      this.bridgesPart,
      this.metroViaductPart,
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
    ];
  }

  private currentVietnamHour(): number {
    if (this.hourOverride !== null) return this.hourOverride;
    const now = new Date(Date.now() + 7 * 3600 * 1000);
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
      this.selectedBusPlate = null;
      this.selectedMetroId = pickedTrain.id;
      this.followBusPlate = null;
      this.setSelectedRoute(null);
      this.onSelect?.({ kind: 'metro', train: pickedTrain });
      return;
    }
    if (this.selectedBusPlate || this.selectedMetroId) {
      this.selectedBusPlate = null;
      this.selectedMetroId = null;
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
    const nowMs = Date.now();
    const hour = this.currentVietnamHour();
    const atmosphere = resolveSaigonAtmosphere(hour);

    this.onThemeChange?.(atmosphere.uiTheme, atmosphere);
    this.lastAtmosphere = atmosphere;

    const dirtyParts: ScenePart[] = [];

    this.outerGroundPart.material.color = atmosphere.groundColor;
    this.groundPart.material.color = this.hasGroundTexture
      ? [
          0.24 + 0.74 * atmosphere.daylight,
          0.27 + 0.71 * atmosphere.daylight,
          0.34 + 0.63 * atmosphere.daylight,
        ]
      : atmosphere.groundColor;
    this.parksPart.material.color = atmosphere.parkColor;
    this.waterPart.material.color = atmosphere.waterColor;
    this.buildingWallsPart.material.color = atmosphere.buildingColor;
    this.buildingWallsPart.material.emission = atmosphere.buildingWindowEmission;
    this.buildingRoofsPart.material.color = atmosphere.roofColor;
    this.roadCurbsPart.material.color = [
      Math.min(1, atmosphere.roadColor[0] * 1.12),
      Math.min(1, atmosphere.roadColor[1] * 1.12),
      Math.min(1, atmosphere.roadColor[2] * 1.12),
    ];
    this.roadCurbsPart.material.emission = atmosphere.roadEmission * 0.25;
    this.roadsPart.material.color = atmosphere.roadColor;
    this.roadsPart.material.emission = atmosphere.roadEmission;
    this.roadJunctionsPart.material.color = atmosphere.roadColor;
    this.roadJunctionsPart.material.emission = atmosphere.roadEmission;
    this.bridgesPart.material.color = atmosphere.roadColor;
    this.bridgesPart.material.emission = atmosphere.roadEmission;
    dirtyParts.push(
      this.outerGroundPart,
      this.groundPart,
      this.parksPart,
      this.waterPart,
      this.buildingWallsPart,
      this.buildingRoofsPart,
      this.roadCurbsPart,
      this.roadsPart,
      this.roadJunctionsPart,
      this.bridgesPart,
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

    const routeFilter = this.selectedRouteId !== null && !this.selectedBusPlate
      ? this.routeById.get(this.selectedRouteId)?.routeNo ?? null
      : null;
    this.activeBuses = this.layers.buses
      ? this.interpolator
          .sampleAll(nowMs, routeFilter)
          .filter(bus => Math.abs(bus.x) <= 880 && Math.abs(bus.z) <= 880)
      : [];
    const busCount = Math.min(MAX_BUS_SLOTS, this.activeBuses.length);

    let followBus: InterpolatedBus | null = null;
    for (let i = 0; i < MAX_BUS_SLOTS; i++) {
      const bodyPart = this.busBodyPool[i];
      const trimPart = this.busTrimPool[i];
      const headPart = this.busHeadlightPool[i];
      const tailPart = this.busTaillightPool[i];

      if (i < busCount) {
        const bus = this.activeBuses[i];
        const isSelected = bus.plate === this.selectedBusPlate;
        if (this.followBusPlate && bus.plate === this.followBusPlate) {
          followBus = bus;
        }
        const scale = isSelected ? 1.16 : 1.0;
        const baseColor = routeColorFromNo(bus.routeNo);
        const busY = this.resolveBusElevationY(bus.x, bus.z);

        bodyPart.visible = true;
        trimPart.visible = true;
        headPart.visible = true;
        tailPart.visible = true;

        writeYawMatrix(bodyPart.matrix, bus.x, busY, bus.z, bus.headingRad, scale);
        trimPart.matrix.set(bodyPart.matrix);
        headPart.matrix.set(bodyPart.matrix);
        tailPart.matrix.set(bodyPart.matrix);

        bodyPart.material.color = baseColor;
        bodyPart.material.emissiveColor = baseColor;
        bodyPart.material.emission = isSelected ? 0.52 : 0.08 + nightFactor * 0.28;
        headPart.material.emission = (isSelected ? 2.4 : 0.5) + nightFactor * 1.9;
        tailPart.material.emission = (isSelected ? 2.0 : 0.45) + nightFactor * 1.5;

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
    for (let i = 0; i < MAX_METRO_SLOTS; i++) {
      const bodyPart = this.metroBodyPool[i];
      const trimPart = this.metroTrimPool[i];
      const headPart = this.metroHeadlightPool[i];
      const tailPart = this.metroTaillightPool[i];

      const train = i < trainCount ? this.activeTrains[i] : null;
      // Hide trains while running inside the underground District 1 tunnel (Ben Thanh -> Rach Thi Nghe portal, progress < 0.175)
      if (train && train.progress >= 0.175) {
        const isSelected = train.id === this.selectedMetroId;
        const scale = isSelected ? 1.18 : 1.0;

        bodyPart.visible = true;
        trimPart.visible = true;
        headPart.visible = true;
        tailPart.visible = true;

        writeYawMatrix(bodyPart.matrix, train.x, Y_METRO_TRAIN, train.z, train.headingRad, scale);
        trimPart.matrix.set(bodyPart.matrix);
        headPart.matrix.set(bodyPart.matrix);
        tailPart.matrix.set(bodyPart.matrix);

        bodyPart.material.emission = (isSelected ? 0.55 : 0.14) + nightFactor * 0.25;
        headPart.material.emission = (isSelected ? 2.4 : 0.85) + nightFactor * 1.8;
        tailPart.material.emission = (isSelected ? 2.0 : 0.65) + nightFactor * 1.5;

        dirtyParts.push(bodyPart, trimPart, headPart, tailPart);
      } else if (bodyPart.visible !== false) {
        bodyPart.visible = false;
        trimPart.visible = false;
        headPart.visible = false;
        tailPart.visible = false;
        dirtyParts.push(bodyPart, trimPart, headPart, tailPart);
      }
    }

    let trafficSlot = 0;
    if (this.layers.traffic && this.trafficSegments.length > 0) {
      for (const seg of this.trafficSegments) {
        if (seg.xz.length < 4) continue;
        const midIdx = Math.floor(seg.xz.length / 4) * 2;
        const ax = seg.xz[0];
        const az = seg.xz[1];
        const bx = seg.xz[Math.min(seg.xz.length - 2, midIdx + 2)];
        const bz = seg.xz[Math.min(seg.xz.length - 1, midIdx + 3)];
        if (trafficSlot >= MAX_TRAFFIC_SLOTS) break;
        const part = this.trafficPool[trafficSlot++];
        part.visible = true;
        writeRibbonSegmentMatrix(part.matrix, ax, az, bx, bz, Y_TRAFFIC, 1.8);
        const color: [number, number, number] =
          seg.ratio >= 0.7 ? [0.18, 0.76, 0.42] : seg.ratio >= 0.42 ? [0.92, 0.62, 0.16] : [0.88, 0.24, 0.22];
        part.material.color = color;
        part.material.emissiveColor = color;
        part.material.emission = 0.25 + nightFactor * 0.55;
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

    this.renderer.updateParts(dirtyParts as never[], { shadows: false, checks: false });
    this.renderer.setBackground(atmosphere.clearColor as never);
    const cameraFrame = this.cameraRig.step(dtSeconds);
    this.renderer.render({
      ...cameraFrame,
      environment: atmosphere.environment,
      effects: atmosphere.effects,
    } as never);

    this.onFrameStats?.(busCount);
  }

  dispose(): void {
    this.destroyed = true;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    document.removeEventListener('visibilitychange', this.onVisibilityResume);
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
