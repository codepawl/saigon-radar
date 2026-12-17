import type { SelectedEntity } from '../scene/radar-scene.js';
import { classifyTrafficSpeed } from '../scene/traffic-flow.js';

export interface InspectorElements {
  panel: HTMLElement;
  chip: HTMLElement;
  title: HTMLElement;
  subtitle: HTMLElement;
  metrics: HTMLElement;
  source: HTMLElement;
  followButton: HTMLButtonElement;
  shareButton: HTMLButtonElement;
  closeButton: HTMLButtonElement;
}

function formatEta(seconds: number): string {
  if (seconds <= 15) return 'Sắp tới trạm';
  if (seconds < 60) return `${seconds} giây`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} phút`;
}

function trafficLabelFromSpeed(speedKmh: number): string {
  const severity = classifyTrafficSpeed(speedKmh);
  if (severity === 'congested') return 'Ùn ứ';
  if (severity === 'busy') return 'Đông xe';
  return 'Thông thoáng';
}

function renderMetricCells(cells: Array<{ label: string; value: string }>): string {
  return cells
    .map(
      cell =>
        `<div class="metric-cell"><dt class="metric-label">${escapeHtml(cell.label)}</dt><dd class="metric-value">${escapeHtml(cell.value)}</dd></div>`,
    )
    .join('');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderInspector(
  elements: InspectorElements,
  selection: SelectedEntity | null,
  isFollowing: boolean,
): void {
  if (!selection) {
    elements.panel.hidden = true;
    return;
  }

  elements.panel.hidden = false;

  if (selection.kind === 'bus') {
    const { bus, routeName } = selection;
    const speedRounded = Math.round(bus.speedKmh);
    elements.chip.textContent = bus.routeNo;
    elements.title.textContent = `Biển số ${bus.plate}`;
    elements.subtitle.textContent = routeName || `Tuyến ${bus.routeNo}`;
    elements.metrics.innerHTML = renderMetricCells([
      { label: 'Tốc độ thực', value: `${speedRounded} km/h` },
      { label: 'Lưu thông', value: trafficLabelFromSpeed(bus.speedKmh) },
      { label: 'Trạm kế tiếp', value: bus.nextStopName || 'Đang cập nhật' },
      { label: 'Dự kiến tới', value: formatEta(bus.etaSec) },
    ]);
    elements.source.textContent = 'GPS trực tiếp Sở GTVT TP.HCM (ebms.vn), cập nhật mượt theo lộ trình thực.';
    elements.followButton.hidden = false;
    elements.followButton.textContent = isFollowing ? 'Đang theo dõi' : 'Theo dõi xe';
    return;
  }

  if (selection.kind === 'hotspot') {
    const { hotspot } = selection;
    elements.chip.textContent = `${hotspot.avgSpeedKmh}`;
    elements.title.textContent = hotspot.label;
    elements.subtitle.textContent = hotspot.severity === 'congested' ? 'Khu vực đang ùn ứ' : 'Khu vực đông phương tiện';
    elements.metrics.innerHTML = renderMetricCells([
      { label: 'Tốc độ TB', value: `${hotspot.avgSpeedKmh} km/h` },
      { label: 'Xe ghi nhận', value: `${hotspot.busCount} xe chậm` },
      { label: 'Mức độ', value: hotspot.severity === 'congested' ? 'Ùn ứ' : 'Đông xe' },
      { label: 'Dữ liệu', value: 'Live GPS' },
    ]);
    elements.source.textContent = 'Phát hiện tự động từ cụm xe buýt di chuyển chậm trên trục đường này.';
    elements.followButton.hidden = true;
    return;
  }

  if (selection.kind === 'metro') {
    const { train } = selection;
    elements.chip.textContent = 'M1';
    elements.title.textContent = `Đoàn tàu ${train.code}`;
    elements.subtitle.textContent = train.directionLabel;
    elements.metrics.innerHTML = renderMetricCells([
      { label: 'Tốc độ ước tính', value: `${Math.round(train.speedKmh)} km/h` },
      { label: 'Dự kiến tới ga', value: formatEta(train.etaSec) },
      { label: 'Ga kế tiếp', value: train.nextStopName },
      { label: 'Hành trình', value: `${Math.round(train.progress * 100)}%` },
    ]);
    elements.source.textContent = 'Vị trí Metro số 1 ước tính theo lịch chạy tàu.';
    elements.followButton.hidden = true;
    return;
  }

  const { route } = selection;
  elements.chip.textContent = route.routeNo;
  elements.title.textContent = `Tuyến ${route.routeNo}`;
  elements.subtitle.textContent = route.name;
  const firstVariant = route.vars[0];
  elements.metrics.innerHTML = renderMetricCells([
    { label: 'Số chiều', value: `${route.vars.length} chiều` },
    { label: 'Cự ly', value: firstVariant ? `${(firstVariant.distanceMeters / 1000).toFixed(1)} km` : 'N/A' },
    { label: 'Điểm đầu', value: firstVariant?.startStop || 'N/A' },
    { label: 'Điểm cuối', value: firstVariant?.endStop || 'N/A' },
  ]);
  elements.source.textContent = 'Đang lọc và tô sáng lộ trình tuyến trên bản đồ.';
  elements.followButton.hidden = true;
}
