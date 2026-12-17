import { describe, expect, it } from 'vitest';
import { resolveSaigonAtmosphere } from '../src/scene/atmosphere.js';
import { FleetInterpolator, stepSmoothVehiclePose } from '../src/scene/fleet-interpolator.js';
import {
  ORIGIN_LAT,
  ORIGIN_LNG,
  buildCumulativeDistances,
  latLngToWorld,
  sampleFlatPolylineAtMeters,
  worldToLatLng,
} from '../src/shared/geo.js';
import { computeMetroTrainsAtTime } from '../src/shared/metro.js';
import { TimelineFleetSimulator, isBusOperatingHour } from '../src/shared/timeline-sim.js';
import { buildShareUrl, parseShareState } from '../src/ui/share-state.js';
import { queryRadarSearch } from '../src/ui/search.js';
import { SaigonCameraRig } from '../src/scene/camera-rig.js';
import {
  buildArchGirderBridgeMeshes,
  buildBaSonBridgeMeshes,
  buildCityBridgesGeometry,
  buildRibbonsGeometry,
  buildRoadNetworkGeometry,
  buildTunnelPortalsGeometry,
  buildViaductPiersGeometry,
  createRadarRingGeometry,
  filterTreePointsAwayFromWater,
  isSegmentOnHeroBridge,
  sampleArchBridgeElevation,
  sampleBaSonDeckElevation,
} from '../src/scene/geometry-builders.js';
import { classifyTrafficSpeed, computeLiveTrafficFlow } from '../src/scene/traffic-flow.js';
import {
  buildRouteStopTimeline,
  classifyBusLivery,
  countRouteStructures,
  formatCompassHeading,
  splitPolylineAtDistance,
} from '../src/shared/route-analytics.js';
import { buildStopRouteIndex, computeStopArrivals, findNearestStops } from '../src/shared/stop-wait.js';
import { parseShardPredictions, type EbmsCoverData } from '../worker/ebms.js';

describe('geo projection & polyline sampling', () => {
  it('round-trips District 1 origin and offsets accurately', () => {
    const origin = latLngToWorld(ORIGIN_LAT, ORIGIN_LNG);
    expect(origin.x).toBeCloseTo(0, 6);
    expect(origin.z).toBeCloseTo(0, 6);

    const landmark = latLngToWorld(10.7949, 106.7219);
    expect(landmark.x).toBeGreaterThan(0); // East of origin
    expect(landmark.z).toBeLessThan(0); // North of origin (-Z)

    const back = worldToLatLng(landmark.x, landmark.z);
    expect(back.lat).toBeCloseTo(10.7949, 4);
    expect(back.lng).toBeCloseTo(106.7219, 4);
  });

  it('samples cumulative distances and heading along a polyline', () => {
    const flatXZ = [0, 0, 10, 0, 10, -10];
    const cum = buildCumulativeDistances(flatXZ);
    expect(cum).toEqual([0, 100, 200]);

    const midFirst = sampleFlatPolylineAtMeters(flatXZ, cum, 50);
    expect(midFirst.x).toBeCloseTo(5, 5);
    expect(midFirst.z).toBeCloseTo(0, 5);
    expect(midFirst.headingRad).toBeCloseTo(0, 5);

    const midSecond = sampleFlatPolylineAtMeters(flatXZ, cum, 150);
    expect(midSecond.x).toBeCloseTo(10, 5);
    expect(midSecond.z).toBeCloseTo(-5, 5);
    expect(midSecond.headingRad).toBeCloseTo(Math.PI / 2, 5);
  });
});

describe('EBMS live prediction projection & deduplication', () => {
  it('projects remaining distance onto route polyline and deduplicates by plate', () => {
    const cover: EbmsCoverData = {
      shardCount: 1,
      coverStopCount: 2,
      shards: [[100, 200]],
      variants: {
        '1:1': {
          routeNo: '01',
          xz: [0, 0, 100, 0],
          len: 1000,
          stops: { '100': 500, '200': 900 },
        },
      },
    };

    const buses = parseShardPredictions(
      [
        {
          stopId: 200,
          data: [
            {
              r: 1,
              rNo: '01',
              v: 1,
              s: 200,
              sN: 'Bến xe Chợ Lớn',
              arrs: [
                { v: '50E61880', d: 600, s: 22, t: 100, dts: '2026-12-17T14:00:00+07:00' },
              ],
            },
          ],
        },
        {
          stopId: 100,
          data: [
            {
              r: 1,
              rNo: '01',
              v: 1,
              s: 100,
              sN: 'Nguyễn Biểu',
              arrs: [
                { v: '50E61880', d: 150, s: 24, t: 25, dts: '2026-12-17T14:00:02+07:00' },
              ],
            },
          ],
        },
      ],
      cover,
    );

    expect(buses).toHaveLength(1);
    expect(buses[0].plate).toBe('50E61880');
    // Stop 100 is at 500m, remaining 150m -> 350m along route -> world x = 35
    expect(buses[0].distAlongRoute).toBe(350);
    expect(buses[0].x).toBeCloseTo(35, 1);
    expect(buses[0].nextStopName).toBe('Nguyễn Biểu');

    // Old telemetry (>10 min) is filtered when nowMs is provided
    const filtered = parseShardPredictions(
      [
        {
          stopId: 100,
          data: [
            {
              r: 1,
              rNo: '01',
              v: 1,
              s: 100,
              sN: 'Nguyễn Biểu',
              arrs: [{ v: '50E61880', d: 150, s: 24, t: 25, dts: '2026-12-17T13:30:00+07:00' }],
            },
          ],
        },
      ],
      cover,
      Date.parse('2026-12-17T14:00:00+07:00'),
    );
    expect(filtered).toHaveLength(0);
  });
});

describe('Metro Line 1 timetable solver', () => {
  it('produces active trains during daytime and zero trains after midnight', () => {
    const noonVnMs = Date.UTC(2026, 11, 17, 5, 0, 0); // 12:00 UTC+7
    const dayState = computeMetroTrainsAtTime(noonVnMs);
    expect(dayState.operating).toBe(true);
    expect(dayState.trains.length).toBeGreaterThan(2);
    expect(dayState.trains[0].source).toBe('timetable');

    const nightVnMs = Date.UTC(2026, 11, 17, 17, 30, 0); // 00:30 UTC+7
    const nightState = computeMetroTrainsAtTime(nightVnMs);
    expect(nightState.operating).toBe(false);
    expect(nightState.trains).toHaveLength(0);
  });
});

describe('Atmosphere and share URL state', () => {
  it('switches UI theme between day and night cleanly', () => {
    const day = resolveSaigonAtmosphere(13.5);
    expect(day.uiTheme).toBe('light');
    expect(day.daylight).toBeGreaterThan(0.8);

    const night = resolveSaigonAtmosphere(21.5);
    expect(night.uiTheme).toBe('dark');
    expect(night.nightFactor).toBeGreaterThan(0.8);
    expect(Array.isArray(night.environment.pointLights)).toBe(true);
  });

  it('round-trips share URL parameters', () => {
    const url = buildShareUrl('https://radar.codepawl.com', '/', {
      busPlate: '50E61880',
      presetId: 'bason',
      hour: 17.6,
    });
    const parsed = parseShareState(new URL(url).search);
    expect(parsed).toEqual({
      busPlate: '50E61880',
      presetId: 'bason',
      hour: 17.6,
    });
  });

  it('interpolates fleet forward along registered route geometry', () => {
    const interpolator = new FleetInterpolator();
    interpolator.registerVariants([
      {
        routeId: 1,
        routeNo: '01',
        vars: [{ varId: 1, flatXZ: [0, 0, 100, 0], distanceMeters: 1000 }],
      },
    ]);
    const t0 = Date.parse('2026-12-17T14:00:00+07:00');
    interpolator.ingestShard(
      [
        {
          plate: '50E00001',
          routeId: 1,
          routeNo: '01',
          varId: 1,
          x: 20,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 36, // 10 m/s
          distAlongRoute: 200,
          routeLength: 1000,
          nextStopName: 'Bến Thành',
          etaSec: 40,
          dts: '2026-12-17T14:00:00+07:00',
        },
      ],
      t0,
    );
    const sampled = interpolator.sampleAll(t0 + 10000);
    expect(sampled[0].x).toBeGreaterThan(20);
    expect(sampled[0].etaSec).toBe(30);
  });

  it('ranks exact bus route ahead of license plates containing route digits', () => {
    const ebms = {
      routes: [
        {
          routeId: 1,
          routeNo: '01',
          name: 'Ga Ba Son - Chợ Lớn',
          vars: [],
        },
        {
          routeId: 152,
          routeNo: '152',
          name: 'Trung Sơn - Sân bay',
          vars: [],
        },
      ],
      stops: {},
    };
    const buses = [
      {
        plate: '50F01764',
        routeId: 152,
        routeNo: '152',
        varId: 1,
        x: 0,
        z: 0,
        lat: ORIGIN_LAT,
        lng: ORIGIN_LNG,
        headingRad: 0,
        speedKmh: 20,
        distAlongRoute: 200,
        nextStopName: 'Bến Thành',
        etaSec: 30,
        dts: '',
        ageSec: 5,
      },
    ];
    const routeSearch = queryRadarSearch('01', ebms, buses, 10);
    expect(routeSearch[0].kind).toBe('route');
    const plateSearch = queryRadarSearch('50F', ebms, buses, 10);
    expect(plateSearch[0].kind).toBe('bus');
  });

  it('queues stopped buses along the curved polyline instead of throwing them off-road', () => {
    const interpolator = new FleetInterpolator();
    interpolator.registerVariants([
      {
        routeId: 2,
        routeNo: '02',
        vars: [{ varId: 1, flatXZ: [0, 0, 100, 0], distanceMeters: 1000 }],
      },
    ]);
    const t0 = Date.parse('2026-12-17T15:00:00+07:00');
    interpolator.ingestShard(
      [
        {
          plate: '50E00010',
          routeId: 2,
          routeNo: '02',
          varId: 1,
          x: 20,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 0,
          distAlongRoute: 200,
          routeLength: 1000,
          nextStopName: 'Chợ Bến Thành',
          etaSec: 120,
          dts: '2026-12-17T15:00:00+07:00',
        },
        {
          plate: '50E00011',
          routeId: 2,
          routeNo: '02',
          varId: 1,
          x: 20,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 0,
          distAlongRoute: 200,
          routeLength: 1000,
          nextStopName: 'Chợ Bến Thành',
          etaSec: 120,
          dts: '2026-12-17T15:00:00+07:00',
        },
      ],
      t0,
    );
    const sampled = interpolator.sampleAll(t0);
    expect(sampled).toHaveLength(2);
    // Separated by ~1.6 world units (16m) along +X road centerline (lane offset is applied road-aware in SaigonRadarScene)
    const gapX = Math.abs(sampled[0].x - sampled[1].x);
    expect(gapX).toBeCloseTo(1.6, 1);
    expect(sampled[0].z).toBeCloseTo(0, 2);
    expect(sampled[1].z).toBeCloseTo(0, 2);
  });

  it('supports zoomBy, toggleTiltMode, and resetNorth on SaigonCameraRig', () => {
    const rig = new SaigonCameraRig('overview');
    const startDist = rig.desired.distance;
    rig.zoomBy(0.5);
    expect(rig.desired.distance).toBeCloseTo(startDist * 0.5, 4);

    expect(rig.getOrientationState().isTopDown).toBe(false);
    rig.toggleTiltMode();
    expect(rig.getOrientationState().isTopDown).toBe(true);
    rig.toggleTiltMode();
    expect(rig.getOrientationState().isTopDown).toBe(false);

    rig.desired.yaw = 1.2;
    rig.resetNorth();
    expect(rig.desired.yaw).toBe(0);
  });

  it('builds seamless road network geometry with T-junction snapping, fillets, and mitered acute turns', () => {
    const network = buildRoadNetworkGeometry(
      [
        // Main east-west primary avenue
        { xz: [-20, 0, 20, 0], width: 1.35, tier: 4 },
        // North-south crossing street forming a 4-way crossing at (0, 0)
        { xz: [0, -15, 0, 15], width: 0.98, tier: 3 },
        // Side street dead-ending 0.6 units south of the main avenue at x=10 -> must snap & split into a T-junction
        { xz: [10, 0.6, 10, 12], width: 0.76, tier: 2 },
        // Acute V-turn street
        { xz: [-18, -12, -10, -12, -16, -8], width: 0.76, tier: 2 },
      ],
      0.075,
    );

    for (const part of [network.curbs, network.asphalt, network.junctions, network.markings]) {
      expect(part.positions.length).toBeGreaterThan(0);
      expect(part.indices.length).toBeGreaterThan(0);
      const vertexCount = part.positions.length / 3;
      for (let i = 0; i < part.positions.length; i++) {
        expect(Number.isFinite(part.positions[i])).toBe(true);
      }
      for (let i = 0; i < part.indices.length; i++) {
        expect(part.indices[i]).toBeLessThan(vertexCount);
      }
    }
    // Both the interior 4-way X-crossing at (0,0) and the snapped T-junction at (10,0) must emit filleted junction pads
    expect(network.junctions.indices.length).toBeGreaterThanOrEqual(60);

    const tunnels = buildTunnelPortalsGeometry([{ xz: [12, 102, 145, 72], width: 1.6, name: 'Hầm Sông Sài Gòn' }], 0.075, 0.025);
    expect(tunnels.portals.positions.length).toBeGreaterThan(0);
    expect(tunnels.paths.positions.length).toBeGreaterThan(0);

    const ribbon = buildRibbonsGeometry([{ xz: [0, 0, 10, 0, 2, 4], width: 0.82 }], 0.16);
    expect(ribbon.positions.length).toBeGreaterThan(0);
    for (let i = 0; i < ribbon.positions.length; i++) {
      expect(Number.isFinite(ribbon.positions[i])).toBe(true);
    }
  });

  it('derives live arterial traffic ribbons and congestion hotspots from EBMS bus speeds', () => {
    expect(classifyTrafficSpeed(7)).toBe('congested');
    expect(classifyTrafficSpeed(17)).toBe('busy');
    expect(classifyTrafficSpeed(28)).toBe('smooth');

    const flatXZ = [0, 0, 40, 0, 80, 0];
    const cumDist = buildCumulativeDistances(flatXZ);
    const lookup = { routeNo: '01', flatXZ, cumDist, totalMeters: 800 };

    const flow = computeLiveTrafficFlow(
      [
        {
          plate: '50E00001',
          routeId: 1,
          routeNo: '01',
          varId: 1,
          x: 15,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 7,
          distAlongRoute: 150,
          nextStopName: 'Ngã tư Hàng Xanh',
          etaSec: 90,
          dts: '2026-12-17T16:40:00+07:00',
          ageSec: 4,
        },
        {
          plate: '50E00002',
          routeId: 1,
          routeNo: '01',
          varId: 1,
          x: 17,
          z: 1,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 9,
          distAlongRoute: 170,
          nextStopName: 'Ngã tư Hàng Xanh',
          etaSec: 70,
          dts: '2026-12-17T16:40:00+07:00',
          ageSec: 3,
        },
        {
          plate: '50E00003',
          routeId: 1,
          routeNo: '01',
          varId: 1,
          x: 62,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 30,
          distAlongRoute: 620,
          nextStopName: 'Cầu Sài Gòn',
          etaSec: 30,
          dts: '2026-12-17T16:40:00+07:00',
          ageSec: 2,
        },
      ],
      () => lookup,
    );

    expect(flow.ribbons.length).toBeGreaterThanOrEqual(4);
    expect(flow.ribbons.some(item => item.severity === 'congested')).toBe(true);
    expect(flow.ribbons.some(item => item.severity === 'smooth')).toBe(true);
    expect(flow.hotspots).toHaveLength(1);
    expect(flow.hotspots[0].label).toBe('Ngã tư Hàng Xanh');
    expect(flow.hotspots[0].avgSpeedKmh).toBe(8);
    expect(flow.hotspots[0].busCount).toBe(2);
    expect(flow.summary.congestedBusCount).toBe(2);
    expect(flow.summary.smoothBusCount).toBe(1);

    const ring = createRadarRingGeometry(0.68, 1.0, 24);
    expect(ring.positions.length).toBe((24 + 1) * 2 * 3);
    expect(ring.indices.length).toBe(24 * 6);
  });

  it('filters out trees inside or within 1.5 world units of water polygons and canals', () => {
    const waterPolygon = [0, 0, 10, 0, 10, 10, 0, 10];
    const canalRibbon = { xz: [25, -5, 25, 15], width: 1.2 };
    const candidateTrees = [
      // Inside water polygon -> drop
      5, 5, 1.0,
      // Outside water polygon edge at distance 0.8 (< 1.5) -> drop
      10.8, 5, 1.1,
      // Too close to canal ribbon centerline (distance 1.9 < 1.5 + 0.6) -> drop
      26.9, 5, 0.9,
      // Safe on land away from both water polygon and canal -> keep
      14, 5, 1.25,
    ];

    const filteredTrees = filterTreePointsAwayFromWater(candidateTrees, [waterPolygon], [canalRibbon], 1.5);
    expect(filteredTrees).toEqual([14, 5, 1.25]);
  });

  it('builds 6-part Cầu Ba Son geometry with cambered deck and suppresses only aligned span segments', () => {
    expect(sampleBaSonDeckElevation(0)).toBeCloseTo(0.42, 4);
    expect(sampleBaSonDeckElevation(0.5)).toBeCloseTo(1.46, 4);
    expect(sampleBaSonDeckElevation(1)).toBeCloseTo(0.085, 4);

    const meshes = buildBaSonBridgeMeshes(83.35, -39.35, 127.55, -14.81, 2.35);
    for (const part of [
      meshes.deckSoffit,
      meshes.deckAsphalt,
      meshes.deckParapets,
      meshes.pylonConcrete,
      meshes.pylonSpire,
      meshes.cables,
    ]) {
      expect(part.positions.length).toBeGreaterThan(0);
      expect(part.indices.length).toBeGreaterThan(0);
      const vertexCount = part.positions.length / 3;
      for (let offset = 0; offset < part.positions.length; offset++) {
        expect(Number.isFinite(part.positions[offset])).toBe(true);
      }
      for (let offset = 0; offset < part.indices.length; offset++) {
        expect(part.indices[offset]).toBeLessThan(vertexCount);
      }
    }

    const deckBounds = { ax: 83.35, az: -39.35, bx: 127.55, bz: -14.81, halfWidth: 2.35 * 1.15 };
    // Aligned segment inside Ba Son river span -> suppressed
    expect(isSegmentOnHeroBridge(92, -34.5, 118, -20.1, deckBounds)).toBe(true);
    // Perpendicular Q1 ramp Nhánh N1 approaching [83.17, -39.02] -> preserved
    expect(isSegmentOnHeroBridge(70.52, -16.24, 83.17, -39.02, deckBounds)).toBe(false);
  });

  it('clamps SaigonCameraRig target coordinates inside populated Saigon bounds', () => {
    const rig = new SaigonCameraRig('overview');
    rig.flyToPoint(-900, 900, 700);
    expect(rig.desired.target[0]).toBe(-460);
    expect(rig.desired.target[2]).toBe(340);
    expect(rig.desired.distance).toBe(450);

    rig.flyToPoint(900, -900, 5);
    expect(rig.desired.target[0]).toBe(440);
    expect(rig.desired.target[2]).toBe(-360);
    expect(rig.desired.distance).toBe(10);
  });

  it('builds multi-span arch bridges, 3-layer ramped city bridges, and Metro viaduct piers', () => {
    expect(sampleArchBridgeElevation(0, 0.42, 1.52, 0.42)).toBeCloseTo(0.42, 4);
    expect(sampleArchBridgeElevation(0.5, 0.42, 1.52, 0.42)).toBeCloseTo(1.52, 4);

    const archMeshes = buildArchGirderBridgeMeshes(
      234, -234.2, 339, -253.6, 4.4, 0.42, 1.52, 0.42, [0.15, 0.32, 0.5, 0.68, 0.85], true,
    );
    for (const part of [
      archMeshes.deckSoffit,
      archMeshes.deckAsphalt,
      archMeshes.deckParapets,
      archMeshes.piers,
      archMeshes.lampPosts,
    ]) {
      expect(part.positions.length).toBeGreaterThan(0);
      expect(part.indices.length).toBeGreaterThan(0);
      const vertexCount = part.positions.length / 3;
      for (let offset = 0; offset < part.positions.length; offset++) {
        expect(Number.isFinite(part.positions[offset])).toBe(true);
      }
      for (let offset = 0; offset < part.indices.length; offset++) {
        expect(part.indices[offset]).toBeLessThan(vertexCount);
      }
    }

    const cityBridges = buildCityBridgesGeometry(
      [
        { xz: [0, 0, 12, 0, 24, 4], width: 1.32 },
        { xz: [24, 4, 36, 4], width: 1.02 },
      ],
      [{ x: 36, z: 4, elevated: true }],
      0.075,
      0.42,
    );
    for (const part of [cityBridges.soffit, cityBridges.asphalt, cityBridges.parapets]) {
      expect(part.positions.length).toBeGreaterThan(0);
      expect(part.indices.length).toBeGreaterThan(0);
    }

    const piers = buildViaductPiersGeometry([0, 0, 30, 0, 60, 10], 0.79, 12);
    expect(piers.positions.length).toBeGreaterThan(0);
    expect(piers.indices.length).toBeGreaterThan(0);
  });

  it('prevents backward GPS jitter jumps and damps visual vehicle poses smoothly', () => {
    const interpolator = new FleetInterpolator();
    interpolator.registerVariants([
      {
        routeId: 1,
        routeNo: '01',
        vars: [{ varId: 1, flatXZ: [0, 0, 100, 0], distanceMeters: 1000 }],
      },
    ]);
    const t0 = Date.parse('2026-12-17T18:00:00+07:00');
    interpolator.ingestShard(
      [
        {
          plate: '50E99901',
          routeId: 1,
          routeNo: '01',
          varId: 1,
          x: 20,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 28,
          distAlongRoute: 200,
          routeLength: 1000,
          nextStopName: 'Bến Thành',
          etaSec: 45,
          dts: '2026-12-17T18:00:00+07:00',
        },
      ],
      t0,
    );
    const firstSample = interpolator.sampleAll(t0 + 2000);
    expect(firstSample[0].distAlongRoute).toBeGreaterThan(200);

    // Out-of-order / slightly backward GPS update within 90m must not pull the bus backward
    interpolator.ingestShard(
      [
        {
          plate: '50E99901',
          routeId: 1,
          routeNo: '01',
          varId: 1,
          x: 18,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 25,
          distAlongRoute: 180,
          routeLength: 1000,
          nextStopName: 'Bến Thành',
          etaSec: 50,
          dts: '2026-12-17T18:00:03+07:00',
        },
      ],
      t0 + 2100,
    );
    const afterJitter = interpolator.sampleAll(t0 + 2200);
    expect(afterJitter[0].distAlongRoute).toBeGreaterThanOrEqual(firstSample[0].distAlongRoute);

    // Small lane-snap offset damps smoothly instead of snapping instantly
    const damped = stepSmoothVehiclePose(
      { x: 10, y: 0.085, z: 0, headingRad: 0 },
      { x: 12, y: 0.5, z: 0.8, headingRad: 0.4 },
      0.016,
    );
    expect(damped.x).toBeGreaterThan(10);
    expect(damped.x).toBeLessThan(12);
    expect(damped.y).toBeGreaterThan(0.085);
    expect(damped.y).toBeLessThan(0.5);

    // Genuine >= 9 unit turnaround resets cleanly
    const teleported = stepSmoothVehiclePose(
      { x: 10, y: 0.085, z: 0, headingRad: 0 },
      { x: 25, y: 0.085, z: 0, headingRad: Math.PI },
      0.016,
    );
    expect(teleported.x).toBe(25);
  });

  it('computes route analytics (livery, stop timeline, two-tone split, bridges/tunnels, Ride 3D rig)', () => {
    expect(classifyBusLivery('01').id).toBe('electric');
    expect(classifyBusLivery('109').id).toBe('express');
    expect(classifyBusLivery('19').id).toBe('trunk');
    expect(classifyBusLivery('150').id).toBe('express');

    const flatXZ = [0, 0, 50, 0, 100, 0];
    const cumulative = buildCumulativeDistances(flatXZ);
    const split = splitPolylineAtDistance(flatXZ, cumulative, 400);
    expect(split.splitX).toBeCloseTo(40, 3);
    expect(split.passedXZ.length).toBeGreaterThanOrEqual(4);
    expect(split.upcomingXZ.length).toBeGreaterThanOrEqual(4);
    expect(split.upcomingXZ[0]).toBeCloseTo(40, 3);

    const timeline = buildRouteStopTimeline(
      {
        varId: 1,
        outbound: true,
        name: 'Test',
        shortName: 'Test',
        startStop: 'A',
        endStop: 'C',
        distanceMeters: 1000,
        flatXZ,
        stopIds: [1, 2, 3],
      },
      {
        '1': { id: 1, code: 'S1', name: 'Trạm A', street: 'Đường 1', zone: 'Q1', x: 10, z: 0, lat: 10.77, lng: 106.7, routes: '01' },
        '2': { id: 2, code: 'S2', name: 'Trạm B', street: 'Đường 2', zone: 'Q1', x: 50, z: 0, lat: 10.77, lng: 106.7, routes: '01' },
        '3': { id: 3, code: 'S3', name: 'Trạm C', street: 'Đường 3', zone: 'Q1', x: 90, z: 0, lat: 10.77, lng: 106.7, routes: '01' },
      },
      350,
      20,
    );
    expect(timeline.map(stop => stop.status)).toEqual(['passed', 'current', 'upcoming']);
    expect(timeline[2].etaMinutes).toBeGreaterThan(0);

    const counts = countRouteStructures(flatXZ, {
      roads: [{ kind: 'primary', name: 'Cầu Test', bridge: 1, xz: [25, -4, 25, 4] }],
      tunnels: [{ kind: 'trunk', name: 'Hầm Test', xz: [75, -3, 75, 3] }],
    });
    expect(counts).toEqual({ bridgeCount: 1, tunnelCount: 1 });
    expect(formatCompassHeading(Math.PI / 2)).toContain('N');

    const rig = new SaigonCameraRig('overview');
    rig.setRideTarget({ x: 50, y: 0.2, z: -20, headingRad: 0 }, 'side');
    const frame = rig.step(0.05);
    expect(Number.isFinite(frame.eye[0])).toBe(true);
    expect(rig.getRideMode()).toBe('side');
  });

  it('rejects far-stop shard contradictions and prevents reverse/warp jumps during fleet sampling', () => {
    const interpolator = new FleetInterpolator();
    interpolator.registerVariants([
      {
        routeId: 18,
        routeNo: '18',
        vars: [{ varId: 1, flatXZ: [0, 0, 200, 0], distanceMeters: 2000 }],
      },
    ]);

    const t0 = Date.parse('2026-12-17T19:00:00+07:00');
    // Close-stop observation (only 250 m away from stop) puts bus at 500 m along route
    interpolator.ingestShard(
      [
        {
          plate: '50E77718',
          routeId: 18,
          routeNo: '18',
          varId: 1,
          x: 50,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 24,
          distAlongRoute: 500,
          routeLength: 2000,
          nextStopName: 'Chợ Cũ',
          etaSec: 38,
          dts: '2026-12-17T19:00:00+07:00',
          sourceStopRemainMeters: 250,
        },
      ],
      t0,
    );

    const sampleA = interpolator.sampleAll(t0 + 250)[0];
    expect(sampleA.distAlongRoute).toBeGreaterThanOrEqual(500);

    // Noisy far-stop shard (> 600 m farther stop, only 3 s newer) tries to pull bus backward 180 m -> must never reverse
    interpolator.ingestShard(
      [
        {
          plate: '50E77718',
          routeId: 18,
          routeNo: '18',
          varId: 1,
          x: 32,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 22,
          distAlongRoute: 320,
          routeLength: 2000,
          nextStopName: 'Ga Thủ Thiêm',
          etaSec: 210,
          dts: '2026-12-17T19:00:03+07:00',
          sourceStopRemainMeters: 1600,
        },
      ],
      t0 + 260,
    );
    const sampleAfterReverseShard = interpolator.sampleAll(t0 + 500)[0];
    expect(sampleAfterReverseShard.distAlongRoute).toBeGreaterThanOrEqual(sampleA.distAlongRoute);

    // Sudden +220 m forward GPS jump must step gradually (<= 15.5 m/s * 0.2 s = 3.1 m per step), never teleport
    interpolator.ingestShard(
      [
        {
          plate: '50E77718',
          routeId: 18,
          routeNo: '18',
          varId: 1,
          x: 73,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 28,
          distAlongRoute: 730,
          routeLength: 2000,
          nextStopName: 'Bến Bạch Đằng',
          etaSec: 20,
          dts: '2026-12-17T19:00:08+07:00',
          sourceStopRemainMeters: 180,
        },
      ],
      t0 + 600,
    );
    const sampleAfterSurge = interpolator.sampleAll(t0 + 800)[0];
    const stepForwardMeters = sampleAfterSurge.distAlongRoute - sampleAfterReverseShard.distAlongRoute;
    expect(stepForwardMeters).toBeGreaterThan(0);
    expect(stepForwardMeters).toBeLessThanOrEqual(15.5 * 0.2 + 0.05);
  });

  it('computes stop arrivals, nearest stops, stop share-state, and 3D curbside wait camera', () => {
    const ebmsData = {
      routes: [
        {
          routeId: 1,
          routeNo: '01',
          name: 'Bến Thành - Chợ Lớn',
          vars: [
            {
              varId: 10,
              outbound: true,
              name: 'Lượt đi',
              shortName: 'Bến Thành -> Chợ Lớn',
              startStop: 'Bến Thành',
              endStop: 'Chợ Lớn',
              distanceMeters: 1000,
              flatXZ: [0, 0, 50, 0, 100, 0],
              stopIds: [101, 102, 103],
            },
          ],
        },
      ],
      stops: {
        '101': { id: 101, code: 'BT', name: 'Trạm Đầu', street: 'Lê Lợi', zone: 'Quận 1', x: 10, z: 0, lat: 10.771, lng: 106.698, routes: '01' },
        '102': { id: 102, code: 'BM', name: 'Trạm Giữa', street: 'Trần Hưng Đạo', zone: 'Quận 1', x: 50, z: 0, lat: 10.766, lng: 106.691, routes: '01' },
        '103': { id: 103, code: 'CL', name: 'Trạm Cuối', street: 'Hải Thượng Lãn Ông', zone: 'Quận 5', x: 90, z: 0, lat: 10.753, lng: 106.663, routes: '01' },
      },
    };

    const stopIndex = buildStopRouteIndex(ebmsData);
    expect(stopIndex.get(103)?.length).toBe(1);

    const activeBuses = [
      {
        plate: '50E10101',
        routeId: 1,
        routeNo: '01',
        varId: 10,
        x: 35,
        z: 0,
        lat: 10.768,
        lng: 106.694,
        headingRad: 0,
        speedKmh: 24,
        distAlongRoute: 350,
        nextStopName: 'Trạm Giữa',
        etaSec: 25,
        dts: '2026-12-17T19:00:00+07:00',
        ageSec: 2,
      },
      {
        plate: '50E10102',
        routeId: 1,
        routeNo: '01',
        varId: 10,
        x: 80,
        z: 0,
        lat: 10.756,
        lng: 106.670,
        headingRad: 0,
        speedKmh: 20,
        distAlongRoute: 800,
        nextStopName: 'Trạm Cuối',
        etaSec: 18,
        dts: '2026-12-17T19:00:00+07:00',
        ageSec: 1,
      },
    ];

    const board = computeStopArrivals(ebmsData.stops['103'], activeBuses, ebmsData, stopIndex, null);
    expect(board.servingRoutes.map(route => route.routeNo)).toEqual(['01']);
    expect(board.arrivals.map(arrival => arrival.bus.plate)).toEqual(['50E10102', '50E10101']);
    expect(board.closestArrival?.status).toBe('arriving');
    expect(board.closestArrival?.stopsAway).toBe(0);
    expect(board.closestArrival?.approachXZ.length).toBeGreaterThanOrEqual(4);
    expect(board.arrivals[1].stopsAway).toBe(1);

    const filteredEmpty = computeStopArrivals(ebmsData.stops['103'], activeBuses, ebmsData, stopIndex, '152');
    expect(filteredEmpty.arrivals).toHaveLength(0);

    const nearest = findNearestStops(10.7662, 106.6911, ebmsData.stops, 2);
    expect(nearest[0].stop.id).toBe(102);
    expect(nearest[0].walkMinutes).toBeGreaterThanOrEqual(1);

    const shareUrl = buildShareUrl('https://radar.codepawl.com', '/', { stopId: 103, hour: 17.8 });
    expect(shareUrl).toBe('https://radar.codepawl.com/?stop=103&hour=17.8');
    expect(parseShareState('?stop=103&hour=17.8')).toEqual({ stopId: 103, hour: 17.8 });

    const rig = new SaigonCameraRig('overview');
    rig.setWaitStopTarget({
      stopX: 90,
      stopY: 0.14,
      stopZ: 0,
      lookAtX: 80,
      lookAtZ: 0,
      mode: 'curb',
    });
    const waitFrame = rig.step(0.05);
    expect(Number.isFinite(waitFrame.eye[0])).toBe(true);
    expect(rig.getWaitStopMode()).toBe('curb');

    // Outer Mega-TP.HCM stops (e.g. Thủ Dầu Một - Bình Dương & Vũng Tàu) must remain discoverable
    const binhDuongWorld = latLngToWorld(10.9804, 106.6519);
    const vungTauWorld = latLngToWorld(10.376, 107.105);
    const megaStops = {
      '9001': {
        id: 9001,
        code: 'BD1',
        name: 'Ngã 6 Bình Dương',
        street: 'Yersin',
        zone: 'Bình Dương',
        x: binhDuongWorld.x,
        z: binhDuongWorld.z,
        lat: 10.9804,
        lng: 106.6519,
        routes: '61-3',
      },
      '9002': {
        id: 9002,
        code: 'VT1',
        name: 'Bến xe Vũng Tàu',
        street: 'Nam Kỳ Khởi Nghĩa',
        zone: 'Bà Rịa - Vũng Tàu',
        x: vungTauWorld.x,
        z: vungTauWorld.z,
        lat: 10.376,
        lng: 107.105,
        routes: '72-1',
      },
    };
    const nearestBD = findNearestStops(10.981, 106.652, megaStops, 2);
    expect(nearestBD[0].stop.id).toBe(9001);
    const nearestVT = findNearestStops(10.377, 107.105, megaStops, 2);
    expect(nearestVT[0].stop.id).toBe(9002);
  });

  it('keeps interpolated bus positions locked directly onto polyline segments around corners', () => {
    const cornerXZ = [0, 0, 20, 0, 20, 20];
    const cornerInterpolator = new FleetInterpolator();
    cornerInterpolator.registerVariants([
      {
        routeId: 157,
        routeNo: '157',
        vars: [{ varId: 1, flatXZ: cornerXZ, distanceMeters: 400 }],
      },
    ]);

    const t0 = Date.parse('2026-12-17T19:45:00+07:00');
    cornerInterpolator.ingestShard(
      [
        {
          plate: '50H15701',
          routeId: 157,
          routeNo: '157',
          varId: 1,
          x: 15,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 28.8, // 8 m/s
          distAlongRoute: 150,
          routeLength: 400,
          nextStopName: 'Góc rẽ 90 độ',
          etaSec: 25,
          dts: '2026-12-17T19:45:00+07:00',
        },
      ],
      t0,
    );

    const pointToPolylineDistance = (px: number, pz: number): number => {
      let minDist = Infinity;
      for (let segmentIndex = 0; segmentIndex + 3 < cornerXZ.length; segmentIndex += 2) {
        const ax = cornerXZ[segmentIndex];
        const az = cornerXZ[segmentIndex + 1];
        const bx = cornerXZ[segmentIndex + 2];
        const bz = cornerXZ[segmentIndex + 3];
        const deltaX = bx - ax;
        const deltaZ = bz - az;
        const lengthSq = deltaX * deltaX + deltaZ * deltaZ;
        const projection = lengthSq > 0 ? Math.max(0, Math.min(1, ((px - ax) * deltaX + (pz - az) * deltaZ) / lengthSq)) : 0;
        const closestX = ax + projection * deltaX;
        const closestZ = az + projection * deltaZ;
        minDist = Math.min(minDist, Math.hypot(px - closestX, pz - closestZ));
      }
      return minDist;
    };

    for (let stepMs = 500; stepMs <= 12000; stepMs += 500) {
      const sample = cornerInterpolator.sampleAll(t0 + stepMs)[0];
      expect(pointToPolylineDistance(sample.x, sample.z)).toBeLessThan(0.001);
    }
  });

  it('maintains continuous Metro-style forward flow past 30s without freezing or reversing', () => {
    const glideInterpolator = new FleetInterpolator();
    glideInterpolator.registerVariants([
      {
        routeId: 45,
        routeNo: '45',
        vars: [{ varId: 1, flatXZ: [0, 0, 500, 0], distanceMeters: 5000 }],
      },
    ]);

    const t0 = Date.parse('2026-12-17T20:00:00+07:00');
    glideInterpolator.ingestShard(
      [
        {
          plate: '50E45001',
          routeId: 45,
          routeNo: '45',
          varId: 1,
          x: 100,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 25.2, // 7 m/s
          distAlongRoute: 1000,
          routeLength: 5000,
          nextStopName: 'Ben Thanh',
          etaSec: 45,
          dts: '2026-12-17T20:00:00+07:00',
        },
      ],
      t0,
    );

    let previousDistMeters = 1000;
    let deltaAfter30s = 0;
    for (let elapsedMs = 200; elapsedMs <= 36000; elapsedMs += 200) {
      const sample = glideInterpolator.sampleAll(t0 + elapsedMs)[0];
      expect(sample.distAlongRoute).toBeGreaterThanOrEqual(previousDistMeters);
      if (elapsedMs === 36000) {
        deltaAfter30s = sample.distAlongRoute - previousDistMeters;
      }
      previousDistMeters = sample.distAlongRoute;
    }
    expect(deltaAfter30s).toBeGreaterThan(0.3);

    // Mild backward GPS jitter must keep gliding gently forward without reversing or halting immediately
    glideInterpolator.ingestShard(
      [
        {
          plate: '50E45001',
          routeId: 45,
          routeNo: '45',
          varId: 1,
          x: 120,
          z: 0,
          lat: ORIGIN_LAT,
          lng: ORIGIN_LNG,
          headingRad: 0,
          speedKmh: 22,
          distAlongRoute: previousDistMeters - 18,
          routeLength: 5000,
          nextStopName: 'Ben Thanh',
          etaSec: 40,
          dts: '2026-12-17T20:00:36+07:00',
        },
      ],
      t0 + 36050,
    );
    const afterMildLead = glideInterpolator.sampleAll(t0 + 36250)[0];
    expect(afterMildLead.distAlongRoute).toBeGreaterThan(previousDistMeters);
  });

  it('simulates zero off-hours buses and smooth polyline-locked rush-hour buses on TimelineFleetSimulator', () => {
    expect(isBusOperatingHour(2.0)).toBe(false);
    expect(isBusOperatingHour(7.5)).toBe(true);
    expect(isBusOperatingHour(22.0)).toBe(false);

    const simulator = new TimelineFleetSimulator(
      [
        {
          routeId: 1,
          routeNo: '01',
          name: 'Ben Thanh - Cho Lon',
          vars: [
            {
              varId: 11,
              outbound: true,
              name: 'Outbound',
              shortName: '01 Out',
              startStop: 'Ben Thanh',
              endStop: 'Cho Lon',
              distanceMeters: 6000,
              flatXZ: [0, 0, 200, 0, 400, 0, 600, 0],
              stopIds: [101, 102],
            },
          ],
        },
      ],
      {
        '101': { id: 101, code: 'BT', name: 'Ben Thanh', street: 'Ham Nghi', zone: 'Q1', x: 50, z: 0, lat: ORIGIN_LAT, lng: ORIGIN_LNG, routes: '01' },
        '102': { id: 102, code: 'CL', name: 'Cho Lon', street: 'Tran Hung Dao', zone: 'Q5', x: 520, z: 0, lat: ORIGIN_LAT, lng: ORIGIN_LNG, routes: '01' },
      },
    );

    const nightEarly = Date.parse('2026-12-17T02:00:00+07:00');
    const nightLate = Date.parse('2026-12-17T22:30:00+07:00');
    expect(simulator.sampleAtEpochMs(nightEarly)).toHaveLength(0);
    expect(simulator.sampleAtEpochMs(nightLate)).toHaveLength(0);

    const rushStart = Date.parse('2026-12-17T07:30:00+07:00');
    const rushStep = Date.parse('2026-12-17T07:31:00+07:00');
    const firstBuses = simulator.sampleAtEpochMs(rushStart);
    const secondBuses = simulator.sampleAtEpochMs(rushStep);

    expect(firstBuses.length).toBeGreaterThan(0);
    expect(firstBuses[0].z).toBeCloseTo(0, 4);
    expect(firstBuses[0].plate.startsWith('SIM-01-')).toBe(true);

    const matchingNext = secondBuses.find(item => item.plate === firstBuses[0].plate);
    expect(matchingNext).toBeDefined();
    expect(matchingNext!.distAlongRoute).toBeGreaterThan(firstBuses[0].distAlongRoute);

    // Continuity across rush-hour transition boundaries (06:29 -> 06:31 and 16:29 -> 16:31 ICT)
    for (const [beforeIso, afterIso] of [
      ['2026-12-17T06:29:00+07:00', '2026-12-17T06:31:00+07:00'],
      ['2026-12-17T16:29:00+07:00', '2026-12-17T16:31:00+07:00'],
    ]) {
      const beforeFleet = simulator.sampleAtEpochMs(Date.parse(beforeIso));
      const afterFleet = simulator.sampleAtEpochMs(Date.parse(afterIso));
      expect(beforeFleet.length).toBe(afterFleet.length);
      for (const beforeBus of beforeFleet) {
        const afterBus = afterFleet.find(item => item.plate === beforeBus.plate);
        expect(afterBus).toBeDefined();
        const deltaDist = (afterBus!.distAlongRoute - beforeBus.distAlongRoute + 6000) % 6000;
        expect(deltaDist).toBeGreaterThan(0);
        expect(deltaDist).toBeLessThan(950);
      }
    }

    // Smooth look-ahead corner heading around a 90-degree bend (does not snap 90 degrees at vertex)
    const bendSimulator = new TimelineFleetSimulator(
      [
        {
          routeId: 2,
          routeNo: '02',
          name: 'Corner Test',
          vars: [
            {
              varId: 22,
              outbound: true,
              name: 'Outbound',
              shortName: '02 Out',
              startStop: 'A',
              endStop: 'C',
              distanceMeters: 4000,
              flatXZ: [0, 0, 200, 0, 200, -200],
              stopIds: [],
            },
          ],
        },
      ],
      {},
    );
    const cornerSamples: number[] = [];
    for (let sec = 0; sec < 1200; sec += 1) {
      const epoch = Date.parse('2026-12-17T10:00:00+07:00') + sec * 1000;
      const sample = bendSimulator.sampleAtEpochMs(epoch)[0];
      if (sample && sample.distAlongRoute >= 1980 && sample.distAlongRoute <= 2020) {
        cornerSamples.push(sample.headingRad);
      }
    }
    expect(cornerSamples.some(heading => heading > 0.15 && heading < Math.PI / 2 - 0.15)).toBe(true);
  });
});
