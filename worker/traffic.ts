import { latLngToWorld } from '../src/shared/geo.js';

export interface TrafficCorridor {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

export interface TrafficSegment {
  id: string;
  name: string;
  currentSpeed: number;
  freeFlowSpeed: number;
  ratio: number;
  confidence: number;
  roadClosure: boolean;
  xz: number[];
}

// 22 major Ho Chi Minh City arterial corridors sampled for live TomTom traffic flow.
export const HCMC_TRAFFIC_CORRIDORS: readonly TrafficCorridor[] = [
  { id: 'vvk-q1', name: 'Võ Văn Kiệt (Q1)', lat: 10.7685, lng: 106.7018 },
  { id: 'vvk-q5', name: 'Võ Văn Kiệt (Q5)', lat: 10.7506, lng: 106.6697 },
  { id: 'dbp-q3', name: 'Điện Biên Phủ (Q3)', lat: 10.7798, lng: 106.6884 },
  { id: 'dbp-bt', name: 'Điện Biên Phủ (Hàng Xanh)', lat: 10.8007, lng: 106.7117 },
  { id: 'cmt8-q3', name: 'Cách Mạng Tháng 8 (Q3)', lat: 10.7782, lng: 106.6836 },
  { id: 'ntmk-q1', name: 'Nguyễn Thị Minh Khai', lat: 10.7764, lng: 106.6929 },
  { id: 'ld-q1', name: 'Lê Duẩn', lat: 10.7817, lng: 106.7011 },
  { id: 'nvh-q1', name: 'Nguyễn Huệ', lat: 10.7743, lng: 106.7037 },
  { id: 'tdt-q1', name: 'Tôn Đức Thắng', lat: 10.7768, lng: 106.7069 },
  { id: 'nhc-bt', name: 'Nguyễn Hữu Cảnh', lat: 10.7908, lng: 106.7166 },
  { id: 'mct-tt', name: 'Mai Chí Thọ (Thủ Thiêm)', lat: 10.7797, lng: 106.7347 },
  { id: 'xlhn-td', name: 'Võ Nguyên Giáp (Thảo Điền)', lat: 10.8022, lng: 106.7405 },
  { id: 'nvk-pn', name: 'Nguyễn Văn Trỗi (Phú Nhuận)', lat: 10.7966, lng: 106.6757 },
  { id: 'hvt-tb', name: 'Hoàng Văn Thụ (Lăng Cha Cả)', lat: 10.7998, lng: 106.6626 },
  { id: 'ch-tb', name: 'Cộng Hòa (Tân Bình)', lat: 10.8017, lng: 106.6484 },
  { id: 'hqv-q5', name: 'Hùng Vương (Q5)', lat: 10.7582, lng: 106.6686 },
  { id: 'nt-q5', name: 'Nguyễn Trãi (Q5)', lat: 10.7544, lng: 106.6673 },
  { id: 'btx-q1', name: 'Hai Bà Trưng', lat: 10.7848, lng: 106.6974 },
  { id: 'pvd-bt', name: 'Phạm Văn Đồng (Bình Lợi)', lat: 10.8245, lng: 106.7094 },
  { id: 'kh-q4', name: 'Khánh Hội (Q4)', lat: 10.7611, lng: 106.7014 },
  { id: 'nvl-q7', name: 'Nguyễn Văn Linh (Q7)', lat: 10.7294, lng: 106.7105 },
  { id: 'dinh-bo-linh', name: 'Đinh Bộ Lĩnh (Bến xe Miền Đông)', lat: 10.8127, lng: 106.7101 },
];

interface TomTomFlowResponse {
  flowSegmentData?: {
    currentSpeed?: number;
    freeFlowSpeed?: number;
    confidence?: number;
    roadClosure?: boolean;
    coordinates?: {
      coordinate?: Array<{ latitude: number; longitude: number }>;
    };
  };
}

export async function fetchTomTomTrafficSegments(apiKey: string): Promise<TrafficSegment[]> {
  const results = await Promise.allSettled(
    HCMC_TRAFFIC_CORRIDORS.map(async corridor => {
      const url = `https://api.tomtom.com/traffic/services/4/flowSegmentData/relative0/10/json?point=${corridor.lat},${corridor.lng}&unit=KMPH&key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return null;
      const payload = (await response.json()) as TomTomFlowResponse;
      const flow = payload.flowSegmentData;
      const coords = flow?.coordinates?.coordinate;
      if (!flow || !Array.isArray(coords) || coords.length < 2) return null;

      const currentSpeed = Number(flow.currentSpeed ?? 0);
      const freeFlowSpeed = Math.max(1, Number(flow.freeFlowSpeed ?? 40));
      const xz: number[] = [];
      for (const point of coords) {
        const world = latLngToWorld(point.latitude, point.longitude);
        xz.push(Math.round(world.x * 10) / 10, Math.round(world.z * 10) / 10);
      }

      return {
        id: corridor.id,
        name: corridor.name,
        currentSpeed: Math.round(currentSpeed),
        freeFlowSpeed: Math.round(freeFlowSpeed),
        ratio: Math.max(0, Math.min(1, currentSpeed / freeFlowSpeed)),
        confidence: Number(flow.confidence ?? 0),
        roadClosure: Boolean(flow.roadClosure),
        xz,
      } satisfies TrafficSegment;
    }),
  );

  const segments: TrafficSegment[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      segments.push(result.value);
    }
  }
  return segments;
}
