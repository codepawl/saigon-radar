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
import { buildRibbonsGeometry, buildRoadNetworkGeometry } from '../src/scene/geometry-builders.js';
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
    // Separated by ~1.6 world units (16m) along +X road axis while staying on the 1.6m right lane (z ~ 0.16)
    const gapX = Math.abs(sampled[0].x - sampled[1].x);
    expect(gapX).toBeCloseTo(1.6, 1);
    expect(sampled[0].z).toBeCloseTo(0.16, 2);
    expect(sampled[1].z).toBeCloseTo(0.16, 2);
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

    for (const part of [network.curbs, network.asphalt, network.junctions]) {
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

    const ribbon = buildRibbonsGeometry([{ xz: [0, 0, 10, 0, 2, 4], width: 0.82 }], 0.16);
    expect(ribbon.positions.length).toBeGreaterThan(0);
    for (let i = 0; i < ribbon.positions.length; i++) {
      expect(Number.isFinite(ribbon.positions[i])).toBe(true);
    }
  });
});
