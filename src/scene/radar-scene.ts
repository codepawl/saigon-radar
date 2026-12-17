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
  createBusGeometry,
  createMetroTrainGeometry,
  extrudePolygonsToGeometry,
} from './geometry-builders.js';
import { createSaigonLandmarks, type LandmarkTag, type ScenePart } from './landmarks.js';

export interface CityStaticData {
  buildings: Array<{ xz: number[]; h: number }>;
  roads: Array<{ kind: string; name: string; xz: number[] }>;
  waterPolys: number[][];
  waterways: Array<{ kind: string; xz: number[] }>;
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

const Y_WATER = 0.03;
const Y_GROUND = 0.0;
const Y_ROADS = 0.07;
const Y_TRAFFIC = 0.12;
const Y_METRO_VIADUCT = 0.95;
const Y_SELECTED_ROUTE = 0.18;
const Y_BUS = 0.28;
const Y_METRO_TRAIN = 1.22;

const HERO_EXCLUSION_CENTERS = [
  latLngToWorld(10.7949, 106.7219), // Landmark 81
  latLngToWorld(10.7716, 106.7044), // Bitexco
  latLngToWorld(10.7725, 106.6980), // Cho Ben Thanh
  latLngToWorld(10.7798, 106.6990), // Nha tho Duc Ba
];

function hashPlate(plate: string): number {
  let hash = 0;
  for (let i = 0; i < plate.length; i++) {
    hash = (hash * 31 + plate.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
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
  // Electric bus / metro feeder routes or distinct legible HCMC palette
  if (routeNo.startsWith('D') || numeric === 1 || numeric === 152) {
    return [0.16, 0.68, 0.45]; // VinBus / signature Saigon green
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
  private waterPart: ScenePart;
  private buildingsPart: ScenePart;
  private roadsPart: ScenePart;
  private metroViaductPart: ScenePart;
  private selectedRoutePart: ScenePart | null = null;
  private landmarkTags: LandmarkTag[];
  private busPool: ScenePart[] = [];
  private metroPool: ScenePart[] = [];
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

    const groundGeom = buildFlatPolygonsGeometry([[-950, -950, 950, -950, 950, 950, -950, 950]], Y_GROUND);
    this.groundPart = {
      name: 'saigon-ground',
      geometry: groundGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.92, 0.92, 0.93], metallic: 0.0, roughness: 0.95, emission: 0 },
      castShadow: false,
      receiveShadow: true,
    };

    const waterPolys = cityData.waterPolys.slice();
    const waterwayLines = cityData.waterways.map(way => ({
      xz: way.xz,
      width: way.kind === 'river' ? 28 : 4.2,
    }));
    if (cityData.saigonRiverRibbon?.length >= 4) {
      waterwayLines.push({ xz: cityData.saigonRiverRibbon, width: 32 });
    }
    const waterRibbonGeom = buildRibbonsGeometry(waterwayLines, Y_WATER);
    const waterPolyGeom = buildFlatPolygonsGeometry(waterPolys, Y_WATER - 0.01);

    // Merge water polygons + river ribbon into one static mesh
    const mergedWater = mergeGeometries([waterPolyGeom, waterRibbonGeom]);
    this.waterPart = {
      name: 'saigon-water',
      geometry: mergedWater,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.40, 0.60, 0.76], metallic: 0.15, roughness: 0.22, emission: 0 },
      castShadow: false,
      receiveShadow: true,
    };

    const buildingInputs = cityData.buildings
      .filter(building => {
        if (building.xz.length < 2) return false;
        const bx = building.xz[0];
        const bz = building.xz[1];
        return !HERO_EXCLUSION_CENTERS.some(center => Math.hypot(bx - center.x, bz - center.z) < 4.5);
      })
      .map(building => ({
        xz: building.xz,
        height: building.h,
        baseY: 0,
      }));
    const buildingsGeom = extrudePolygonsToGeometry(buildingInputs);
    this.buildingsPart = {
      name: 'saigon-buildings',
      geometry: buildingsGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.95, 0.95, 0.96], metallic: 0.04, roughness: 0.78, emission: 0 },
      castShadow: true,
      receiveShadow: true,
    };

    const roadRibbons = cityData.roads.map(road => ({
      xz: road.xz,
      width: road.kind === 'motorway' || road.kind === 'trunk' ? 1.5 : road.kind === 'primary' ? 1.1 : 0.7,
    }));
    const roadsGeom = buildRibbonsGeometry(roadRibbons, Y_ROADS);
    this.roadsPart = {
      name: 'saigon-roads',
      geometry: roadsGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.66, 0.67, 0.70], metallic: 0.0, roughness: 0.9, emission: 0, emissiveColor: [0.65, 0.46, 0.28] },
      castShadow: false,
      receiveShadow: true,
    };

    const metroTrack = getMetroWorldTrack();
    const viaductGeom = buildRibbonsGeometry([{ xz: metroTrack.flatXZ, width: 1.45 }], Y_METRO_VIADUCT, 0.35);
    this.metroViaductPart = {
      name: 'metro-line-1-viaduct',
      geometry: viaductGeom,
      matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      material: { color: [0.20, 0.56, 0.88], metallic: 0.1, roughness: 0.5, emission: 0.25, emissiveColor: [0.18, 0.56, 0.92] },
      castShadow: true,
      receiveShadow: true,
    };

    const landmarks = createSaigonLandmarks();
    this.landmarkTags = landmarks.tagged;

    const busGeometry = createBusGeometry();
    for (let i = 0; i < MAX_BUS_SLOTS; i++) {
      this.busPool.push({
        name: `bus-slot-${i}`,
        geometry: busGeometry,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [0.16, 0.68, 0.45],
          metallic: 0.18,
          roughness: 0.32,
          emission: 0.15,
          emissiveColor: [0.2, 0.75, 0.5],
        },
        castShadow: false,
        receiveShadow: false,
        hidden: true,
      });
    }

    const metroGeometry = createMetroTrainGeometry();
    for (let i = 0; i < MAX_METRO_SLOTS; i++) {
      this.metroPool.push({
        name: `metro-slot-${i}`,
        geometry: metroGeometry,
        matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        material: {
          color: [0.12, 0.64, 0.96],
          metallic: 0.35,
          roughness: 0.25,
          emission: 0.45,
          emissiveColor: [0.25, 0.74, 1.0],
        },
        castShadow: false,
        receiveShadow: false,
        hidden: true,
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
        hidden: true,
      });
    }

    const allParts: ScenePart[] = [
      this.groundPart,
      this.waterPart,
      this.buildingsPart,
      this.roadsPart,
      this.metroViaductPart,
      ...landmarks.parts,
      ...this.busPool,
      ...this.metroPool,
      ...this.trafficPool,
    ];

    this.renderer = new CrucibleRenderer(canvas, allParts as never[], {
      world: true,
      ground: false,
      depth: true,
      samples: 4,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      memoryBudgetMiB: 256,
      shadowBounds: { min: [-280, 0, -280], max: [280, 60, 280] },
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
    this.metroViaductPart.hidden = !this.layers.metro;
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
      this.setSelectedRoute(found.routeId);
      if (flyTo) {
        this.cameraRig.flyToPoint(found.x, found.z, 36);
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

  setSelectedRoute(routeId: number | null, flyTo = false): void {
    this.selectedRouteId = routeId;
    if (this.selectedRoutePart) {
      this.selectedRoutePart.hidden = true;
    }
    const allStatic = this.baseStaticParts();
    if (routeId === null) {
      this.selectedRoutePart = null;
      this.renderer.replaceParts(allStatic as never[]);
      return;
    }

    const route = this.routeById.get(routeId);
    if (!route || route.vars.length === 0) return;

    const ribbons = route.vars.map(variant => ({ xz: variant.flatXZ, width: 1.55 }));
    const geom = buildRibbonsGeometry(ribbons, Y_SELECTED_ROUTE);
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
    };
    this.renderer.replaceParts([...allStatic, this.selectedRoutePart] as never[]);

    if (flyTo && route.vars[0].flatXZ.length >= 4) {
      const xz = route.vars[0].flatXZ;
      const midIdx = Math.floor(xz.length / 4) * 2;
      this.cameraRig.flyToPoint(xz[midIdx], xz[midIdx + 1], 95);
    }
  }

  private baseStaticParts(): ScenePart[] {
    return [
      this.groundPart,
      this.waterPart,
      this.buildingsPart,
      this.roadsPart,
      this.metroViaductPart,
      ...this.landmarkTags.map(tag => tag.part),
      ...this.busPool,
      ...this.metroPool,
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

    let bestDist = 26; // px hit radius
    let pickedBus: InterpolatedBus | null = null;
    let pickedTrain: MetroTrainState | null = null;

    if (this.layers.buses) {
      for (const bus of this.activeBuses) {
        const projected = projectToScreen(
          cameraFrame,
          [bus.x, Y_BUS + 0.35, bus.z],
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
          [train.x, Y_METRO_TRAIN + 0.4, train.z],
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

    if (!this.lastAtmosphere || this.lastAtmosphere.uiTheme !== atmosphere.uiTheme) {
      this.onThemeChange?.(atmosphere.uiTheme, atmosphere);
    } else {
      this.onThemeChange?.(atmosphere.uiTheme, atmosphere);
    }
    this.lastAtmosphere = atmosphere;

    const dirtyParts: ScenePart[] = [];

    // Update static environment tints smoothly
    this.groundPart.material.color = atmosphere.groundColor;
    this.waterPart.material.color = atmosphere.waterColor;
    this.buildingsPart.material.color = atmosphere.buildingColor;
    this.roadsPart.material.color = atmosphere.roadColor;
    this.roadsPart.material.emission = atmosphere.roadEmission;
    dirtyParts.push(this.groundPart, this.waterPart, this.buildingsPart, this.roadsPart);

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

    // Interpolate live bus fleet
    const routeFilter = this.selectedRouteId !== null && !this.selectedBusPlate
      ? this.routeById.get(this.selectedRouteId)?.routeNo ?? null
      : null;
    this.activeBuses = this.layers.buses ? this.interpolator.sampleAll(nowMs, routeFilter) : [];
    const busCount = Math.min(MAX_BUS_SLOTS, this.activeBuses.length);

    let followBus: InterpolatedBus | null = null;
    for (let i = 0; i < MAX_BUS_SLOTS; i++) {
      const part = this.busPool[i];
      if (i < busCount) {
        const bus = this.activeBuses[i];
        const isSelected = bus.plate === this.selectedBusPlate;
        if (this.followBusPlate && bus.plate === this.followBusPlate) {
          followBus = bus;
        }
        const scale = isSelected ? 1.55 : 1.0;
        const baseColor = routeColorFromNo(bus.routeNo);
        let renderX = bus.x;
        let renderZ = bus.z;
        if (bus.speedKmh < 1) {
          const lateralSlot = (hashPlate(bus.plate) % 5) - 2;
          const lateralOffset = lateralSlot * 1.15;
          renderX += -Math.sin(bus.headingRad) * lateralOffset;
          renderZ += -Math.cos(bus.headingRad) * lateralOffset;
        }
        part.hidden = false;
        writeYawMatrix(part.matrix, renderX, Y_BUS, renderZ, bus.headingRad, scale);
        part.material.color = isSelected ? [1.0, 0.72, 0.25] : baseColor;
        part.material.emissiveColor = isSelected ? [1.0, 0.75, 0.28] : baseColor;
        part.material.emission = isSelected ? 1.4 : 0.16 + nightFactor * 0.72;
        dirtyParts.push(part);
      } else if (!part.hidden) {
        part.hidden = true;
        dirtyParts.push(part);
      }
    }

    if (followBus) {
      this.cameraRig.setFollowTarget(followBus.x, followBus.z);
    }

    // Metro trains
    const trainCount = this.layers.metro ? Math.min(MAX_METRO_SLOTS, this.activeTrains.length) : 0;
    for (let i = 0; i < MAX_METRO_SLOTS; i++) {
      const part = this.metroPool[i];
      if (i < trainCount) {
        const train = this.activeTrains[i];
        const isSelected = train.id === this.selectedMetroId;
        part.hidden = false;
        writeYawMatrix(part.matrix, train.x, Y_METRO_TRAIN, train.z, train.headingRad, isSelected ? 1.25 : 1.0);
        part.material.emission = (isSelected ? 1.5 : 0.45) + nightFactor * 0.6;
        dirtyParts.push(part);
      } else if (!part.hidden) {
        part.hidden = true;
        dirtyParts.push(part);
      }
    }

    // TomTom traffic flow segments (when configured)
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
        part.hidden = false;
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
      if (!part.hidden) {
        part.hidden = true;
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

function mergeGeometries(parts: Array<{ positions: Float32Array; normals: Float32Array; indices: Uint32Array }>) {
  let posLen = 0;
  let idxLen = 0;
  for (const part of parts) {
    posLen += part.positions.length;
    idxLen += part.indices.length;
  }
  const positions = new Float32Array(posLen);
  const normals = new Float32Array(posLen);
  const indices = new Uint32Array(idxLen);
  let posOffset = 0;
  let idxOffset = 0;
  let vertexBase = 0;
  for (const part of parts) {
    positions.set(part.positions, posOffset);
    normals.set(part.normals, posOffset);
    for (let i = 0; i < part.indices.length; i++) {
      indices[idxOffset + i] = part.indices[i] + vertexBase;
    }
    posOffset += part.positions.length;
    idxOffset += part.indices.length;
    vertexBase += part.positions.length / 3;
  }
  return { positions, normals, indices };
}
