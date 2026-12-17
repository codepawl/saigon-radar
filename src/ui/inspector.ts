import type { SelectedEntity } from '../scene/radar-scene.js';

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
  const mins = Math.round(seconds / 60);
  return `${mins} phút`;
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
    elements.chip.textContent = bus.routeNo;
    elements.title.textContent = `Biển số ${bus.plate}`;
    elements.subtitle.textContent = routeName || `Tuyến ${bus.routeNo}`;
    elements.metrics.innerHTML = renderMetricCells([
      { label: 'Tốc độ', value: `${Math.round(bus.speedKmh)} km/h` },
      { label: 'Dự kiến tới trạm', value: formatEta(bus.etaSec) },
      { label: 'Trạm kế tiếp', value: bus.nextStopName || 'Đang cập nhật' },
      { label: 'Cập nhật', value: bus.ageSec <= 2 ? 'Vừa xong' : `${bus.ageSec} giây trước` },
    ]);
    elements.source.textContent = 'Nguồn live từ Sở GTVT TP.HCM (apicms.ebms.vn), nội suy theo lộ trình thực.';
    elements.followButton.hidden = false;
    elements.followButton.textContent = isFollowing ? 'Đang theo dõi' : 'Theo dõi xe';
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
    elements.source.textContent = 'Vị trí Metro số 1 ước tính theo lịch chạy tàu (không phải GPS trực tiếp).';
    elements.followButton.hidden = true;
    return;
  }

  const { route } = selection;
  elements.chip.textContent = route.routeNo;
  elements.title.textContent = `Tuyến ${route.routeNo}`;
  elements.subtitle.textContent = route.name;
  const firstVar = route.vars[0];
  elements.metrics.innerHTML = renderMetricCells([
    { label: 'Số chiều', value: `${route.vars.length} chiều` },
    { label: 'Cự ly', value: firstVar ? `${(firstVar.distanceMeters / 1000).toFixed(1)} km` : 'N/A' },
    { label: 'Điểm đầu', value: firstVar?.startStop || 'N/A' },
    { label: 'Điểm cuối', value: firstVar?.endStop || 'N/A' },
  ]);
  elements.source.textContent = 'Đang lọc và tô sáng lộ trình tuyến trên bản đồ.';
  elements.followButton.hidden = true;
}
