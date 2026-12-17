// Shared Metro Line 1 (Ben Thanh - Suoi Tien) coordinates & deterministic timetable solver.

import { buildCumulativeDistances, latLngToWorld, sampleFlatPolylineAtMeters } from './geo.js';

export interface MetroStation {
  id: string;
  name: string;
  lat: number;
  lng: number;
  elevated: boolean;
}

export interface MetroTrainState {
  id: string;
  code: string;
  direction: 'outbound' | 'inbound';
  directionLabel: string;
  x: number;
  z: number;
  lat: number;
  lng: number;
  headingRad: number;
  speedKmh: number;
  nextStopName: string;
  etaSec: number;
  progress: number;
  source: 'timetable';
}

export const METRO_LINE_1_STATIONS: readonly MetroStation[] = [
  { id: 'L1-01', name: 'Bến Thành', lat: 10.7709, lng: 106.6981, elevated: false },
  { id: 'L1-02', name: 'Nhà hát Thành phố', lat: 10.7764, lng: 106.7031, elevated: false },
  { id: 'L1-03', name: 'Ba Son', lat: 10.7819, lng: 106.7076, elevated: false },
  { id: 'L1-04', name: 'Công viên Văn Thánh', lat: 10.7931, lng: 106.7163, elevated: true },
  { id: 'L1-05', name: 'Tân Cảng', lat: 10.7988, lng: 106.7224, elevated: true },
  { id: 'L1-06', name: 'Thảo Điền', lat: 10.8027, lng: 106.7336, elevated: true },
  { id: 'L1-07', name: 'An Phú', lat: 10.8029, lng: 106.7429, elevated: true },
  { id: 'L1-08', name: 'Rạch Chiếc', lat: 10.8065, lng: 106.7556, elevated: true },
  { id: 'L1-09', name: 'Phước Long', lat: 10.8208, lng: 106.7623, elevated: true },
  { id: 'L1-10', name: 'Bình Thái', lat: 10.8318, lng: 106.7654, elevated: true },
  { id: 'L1-11', name: 'Thủ Đức', lat: 10.8449, lng: 106.7717, elevated: true },
  { id: 'L1-12', name: 'Khu Công nghệ cao', lat: 10.8588, lng: 106.7889, elevated: true },
  { id: 'L1-13', name: 'Đại học Quốc gia', lat: 10.8673, lng: 106.8031, elevated: true },
  { id: 'L1-14', name: 'Bến xe Suối Tiên', lat: 10.8794, lng: 106.8141, elevated: true },
];

const TRIP_DURATION_SEC = 29 * 60; // 29 minutes end-to-end
const DWELL_SEC_PER_STATION = 25;
const SERVICE_START_MIN = 5 * 60; // 05:00
const SERVICE_END_MIN = 22 * 60; // 22:00

function getLineGeometry() {
  const forwardXZ: number[] = [];
  for (const st of METRO_LINE_1_STATIONS) {
    const w = latLngToWorld(st.lat, st.lng);
    forwardXZ.push(w.x, w.z);
  }
  const reverseXZ: number[] = [];
  for (let i = METRO_LINE_1_STATIONS.length - 1; i >= 0; i--) {
    const w = latLngToWorld(METRO_LINE_1_STATIONS[i].lat, METRO_LINE_1_STATIONS[i].lng);
    reverseXZ.push(w.x, w.z);
  }
  const forwardCum = buildCumulativeDistances(forwardXZ);
  const reverseCum = buildCumulativeDistances(reverseXZ);
  return { forwardXZ, reverseXZ, forwardCum, reverseCum };
}

const LINE_GEO = getLineGeometry();

export function getMetroWorldTrack(): { flatXZ: number[]; stations: Array<MetroStation & { x: number; z: number; distMeters: number }> } {
  const stations = METRO_LINE_1_STATIONS.map((station, index) => {
    const worldPoint = latLngToWorld(station.lat, station.lng);
    return { ...station, x: worldPoint.x, z: worldPoint.z, distMeters: LINE_GEO.forwardCum[index] };
  });
  return { flatXZ: LINE_GEO.forwardXZ, stations };
}

/**
 * Returns deterministic Vietnam UTC+7 hour/minute/second of day from epoch ms.
 */
export function getVietnamTimeParts(nowMs: number): { hour: number; minute: number; second: number; totalSeconds: number; decimalHour: number } {
  const vnMs = nowMs + 7 * 3600 * 1000;
  const date = new Date(vnMs);
  const hour = date.getUTCHours();
  const minute = date.getUTCMinutes();
  const second = date.getUTCSeconds() + date.getUTCMilliseconds() / 1000;
  const totalSeconds = hour * 3600 + minute * 60 + second;
  return {
    hour,
    minute,
    second,
    totalSeconds,
    decimalHour: totalSeconds / 3600,
  };
}

function headwayMinutesForHour(decimalHour: number): number {
  const isMorningPeak = decimalHour >= 6.5 && decimalHour <= 9.0;
  const isEveningPeak = decimalHour >= 16.5 && decimalHour <= 19.5;
  return isMorningPeak || isEveningPeak ? 8 : 10;
}

export function computeMetroTrainsAtTime(nowMs: number): { operating: boolean; headwayMin: number; trains: MetroTrainState[] } {
  const vn = getVietnamTimeParts(nowMs);
  const nowMin = vn.totalSeconds / 60;
  const headwayMin = headwayMinutesForHour(vn.decimalHour);

  if (nowMin < SERVICE_START_MIN || nowMin > SERVICE_END_MIN) {
    return { operating: false, headwayMin, trains: [] };
  }

  const trains: MetroTrainState[] = [];
  const headwaySec = headwayMin * 60;
  const firstDepSec = SERVICE_START_MIN * 60;
  const lastDepSec = SERVICE_END_MIN * 60;

  let slot = 0;
  for (let depSec = firstDepSec; depSec <= lastDepSec; depSec += headwaySec) {
    slot++;
    const elapsedOut = vn.totalSeconds - depSec;
    if (elapsedOut >= 0 && elapsedOut <= TRIP_DURATION_SEC) {
      trains.push(buildTrainState('outbound', slot, elapsedOut));
    }
    const elapsedIn = vn.totalSeconds - (depSec + headwaySec * 0.5);
    if (elapsedIn >= 0 && elapsedIn <= TRIP_DURATION_SEC) {
      trains.push(buildTrainState('inbound', slot, elapsedIn));
    }
  }

  return { operating: true, headwayMin, trains };
}

function buildTrainState(direction: 'outbound' | 'inbound', slot: number, elapsedSec: number): MetroTrainState {
  const isOut = direction === 'outbound';
  const stations = isOut ? METRO_LINE_1_STATIONS : [...METRO_LINE_1_STATIONS].reverse();
  const flatXZ = isOut ? LINE_GEO.forwardXZ : LINE_GEO.reverseXZ;
  const cum = isOut ? LINE_GEO.forwardCum : LINE_GEO.reverseCum;
  const totalLen = cum[cum.length - 1];

  const legCount = stations.length - 1;
  const totalDwell = (legCount - 1) * DWELL_SEC_PER_STATION;
  const movingBudget = TRIP_DURATION_SEC - totalDwell;

  // Allocate moving time proportionally to segment length
  let timeCursor = 0;
  let distMeters = totalLen;
  let nextStopName = stations[stations.length - 1].name;
  let etaSec = 0;
  let speedKmh = 0;

  for (let i = 0; i < legCount; i++) {
    const segDist = cum[i + 1] - cum[i];
    const segTime = (segDist / totalLen) * movingBudget;
    if (elapsedSec <= timeCursor + segTime) {
      const localT = Math.max(0, Math.min(1, (elapsedSec - timeCursor) / segTime));
      // Smooth ease-in-out per leg so trains brake cleanly at stations
      const eased = localT < 0.5 ? 2 * localT * localT : 1 - Math.pow(-2 * localT + 2, 2) / 2;
      distMeters = cum[i] + eased * segDist;
      const deriv = localT < 0.5 ? 4 * localT : 4 * (1 - localT);
      speedKmh = Math.round(((segDist / segTime) * deriv * 3.6) * 10) / 10;
      nextStopName = stations[i + 1].name;
      etaSec = Math.max(0, Math.round(timeCursor + segTime - elapsedSec));
      break;
    }
    timeCursor += segTime;
    if (i < legCount - 1 && elapsedSec <= timeCursor + DWELL_SEC_PER_STATION) {
      distMeters = cum[i + 1];
      speedKmh = 0;
      nextStopName = stations[i + 1].name;
      etaSec = 0;
      break;
    }
    timeCursor += DWELL_SEC_PER_STATION;
  }

  const sample = sampleFlatPolylineAtMeters(flatXZ, cum, distMeters);
  const codePrefix = isOut ? 'M1-ST' : 'M1-BT';
  const code = `${codePrefix}-${String(((slot - 1) % 12) + 1).padStart(2, '0')}`;

  return {
    id: `metro-${direction}-${slot}`,
    code,
    direction,
    directionLabel: isOut ? 'Bến Thành -> Suối Tiên' : 'Suối Tiên -> Bến Thành',
    x: sample.x,
    z: sample.z,
    lat: sample.lat,
    lng: sample.lng,
    headingRad: sample.headingRad,
    speedKmh,
    nextStopName,
    etaSec,
    progress: Math.max(0, Math.min(1, distMeters / totalLen)),
    source: 'timetable',
  };
}
