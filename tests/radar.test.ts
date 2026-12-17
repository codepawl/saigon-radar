import { describe, expect, it } from 'vitest';
import { resolveSaigonAtmosphere } from '../src/scene/atmosphere.js';
import { FleetInterpolator } from '../src/scene/fleet-interpolator.js';
import {
  ORIGIN_LAT,
  ORIGIN_LNG,
  buildCumulativeDistances,
  latLngToWorld,
  sampleFlatPolylineAtMeters,
  worldToLatLng,
} from '../src/shared/geo.js';
import { computeMetroTrainsAtTime } from '../src/shared/metro.js';
import { buildShareUrl, parseShareState } from '../src/ui/share-state.js';
import { queryRadarSearch } from '../src/ui/search.js';
import { SaigonCameraRig } from '../src/scene/camera-rig.js';
import {
  buildBaSonBridgeMeshes,
  buildRibbonsGeometry,
  buildRoadNetworkGeometry,
  buildTunnelPortalsGeometry,
  createRadarRingGeometry,
  filterTreePointsAwayFromWater,
  isSegmentOnHeroBridge,
  sampleBaSonDeckElevation,
} from '../src/scene/geometry-builders.js';
import { classifyTrafficSpeed, computeLiveTrafficFlow } from '../src/scene/traffic-flow.js';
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
    expect(sampleBaSonDeckElevation(0)).toBeCloseTo(0.48, 4);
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
});
