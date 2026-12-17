import { getMetroWorldTrack } from '../shared/metro.js';
import {
  buildMetroStopTimeline,
  buildRouteStopTimeline,
  classifyBusLivery,
  countRouteStructures,
  formatCompassHeading,
  getMetroStationCount,
  type TimelineStopEntry,
} from '../shared/route-analytics.js';
import type { CityStaticData, EbmsStaticData, SelectedEntity } from '../scene/radar-scene.js';
import type { StopArrivalBoard } from '../shared/stop-wait.js';
import { classifyTrafficSpeed } from '../scene/traffic-flow.js';

export type InspectorTabId = 'stops' | 'stats';

export interface InspectorRenderContext {
  stopBoard?: StopArrivalBoard | null;
  activeStopRouteFilter?: string | null;
  isPinnedStop?: boolean;
  userWalkInfo?: { distanceMeters: number; walkMinutes: number } | null;
}

export interface InspectorElements {
  panel: HTMLElement;
  liveryCard: HTMLElement;
  chip: HTMLElement;
  metaTag: HTMLElement;
  title: HTMLElement;
  subtitle: HTMLElement;
  progressSection: HTMLElement;
  originLabel: HTMLElement;
  destLabel: HTMLElement;
  progressFill: HTMLElement;
  progressMeta: HTMLElement;
  kpis: HTMLElement;
  fitRouteButton: HTMLButtonElement;
  followButton: HTMLButtonElement;
  ride3DButton: HTMLButtonElement;
  provenance: HTMLElement;
  tabButtons: HTMLButtonElement[];
  tabBody: HTMLElement;
  backButton: HTMLButtonElement;
  shareButton: HTMLButtonElement;
  closeButton: HTMLButtonElement;
}

const speedHistoryMap = new Map<string, number[]>();

function recordSpeedSample(entityKey: string, speedKmh: number): number[] {
  let samples = speedHistoryMap.get(entityKey);
  if (!samples) {
    samples = [];
    speedHistoryMap.set(entityKey, samples);
  }
  const rounded = Math.max(0, Math.round(speedKmh));
  if (samples.length === 0 || samples[samples.length - 1] !== rounded || samples.length < 6) {
    samples.push(rounded);
    if (samples.length > 24) {
      samples.shift();
    }
  }
  return samples;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatEta(seconds: number): string {
  if (seconds <= 20) return 'Arriving';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} min`;
}

function formatVietnamTime(epochMs: number): string {
  const vnDate = new Date(epochMs + 7 * 3600 * 1000);
  const hours = String(vnDate.getUTCHours()).padStart(2, '0');
  const minutes = String(vnDate.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes} ICT`;
}

function buildLiveryIllustrationSvg(fillHex: string, routeLabel: string, isMetro: boolean): string {
  if (isMetro) {
    return `<svg viewBox="0 0 78 48" width="70" height="44" aria-hidden="true">
      <rect x="6" y="14" width="66" height="20" rx="7" fill="${fillHex}" stroke="var(--fg)" stroke-width="1.6"/>
      <rect x="12" y="18" width="12" height="7" rx="2" fill="var(--surface-solid)"/>
      <rect x="27" y="18" width="12" height="7" rx="2" fill="var(--surface-solid)"/>
      <rect x="42" y="18" width="12" height="7" rx="2" fill="var(--surface-solid)"/>
      <path d="M57 18 h10 l3 7 h-13 z" fill="var(--surface-solid)"/>
      <text x="20" y="31" fill="var(--surface-solid)" font-family="JetBrains Mono, monospace" font-size="6.5" font-weight="700">${escapeHtml(routeLabel)}</text>
    </svg>`;
  }
  return `<svg viewBox="0 0 78 48" width="70" height="44" aria-hidden="true">
    <rect x="8" y="12" width="62" height="22" rx="6" fill="${fillHex}" stroke="var(--fg)" stroke-width="1.5"/>
    <rect x="13" y="16" width="10" height="7" rx="1.5" fill="var(--surface-solid)"/>
    <rect x="25" y="16" width="10" height="7" rx="1.5" fill="var(--surface-solid)"/>
    <rect x="37" y="16" width="10" height="7" rx="1.5" fill="var(--surface-solid)"/>
    <rect x="49" y="16" width="15" height="9" rx="2" fill="var(--surface-solid)"/>
    <circle cx="22" cy="35" r="4" fill="var(--fg)" stroke="var(--surface-solid)" stroke-width="1.4"/>
    <circle cx="56" cy="35" r="4" fill="var(--fg)" stroke="var(--surface-solid)" stroke-width="1.4"/>
  </svg>`;
}

function buildStopShelterSvg(): string {
  return `<svg viewBox="0 0 78 48" width="70" height="44" aria-hidden="true">
    <rect x="12" y="10" width="54" height="6" rx="3" fill="var(--ok)"/>
    <rect x="18" y="16" width="3" height="22" rx="1.5" fill="var(--muted)"/>
    <rect x="57" y="16" width="3" height="22" rx="1.5" fill="var(--muted)"/>
    <rect x="26" y="27" width="26" height="5" rx="2" fill="var(--accent)"/>
    <circle cx="63" cy="13" r="4.5" fill="var(--accent)" stroke="var(--surface-solid)" stroke-width="1.5"/>
  </svg>`;
}

function formatStopEtaShort(seconds: number): string {
  if (seconds <= 25) return 'Arriving';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.max(1, Math.round(seconds / 60))} min`;
}

function formatDistanceShort(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

function renderTimelineHtml(stops: readonly TimelineStopEntry[]): string {
  if (stops.length === 0) {
    return '<div class="stats-card"><p class="stats-footnote">No detailed stop list available for this trip.</p></div>';
  }
  return `<div class="stops-timeline">${stops
    .map(stop => {
      const markerSvg =
        stop.status === 'current'
          ? '<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="6.2" fill="var(--surface-solid)"/><circle cx="7" cy="7" r="4.8" fill="var(--accent)" stroke="var(--fg)" stroke-width="1.6"/></svg>'
          : stop.status === 'passed'
            ? '<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="5.2" fill="var(--surface-solid)"/><circle cx="7" cy="7" r="3.4" fill="var(--subtle)"/></svg>'
            : '<svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="5.2" fill="var(--surface-solid)" stroke="var(--fg)" stroke-width="2"/></svg>';
      const etaText =
        stop.status === 'passed'
          ? 'Passed'
          : stop.etaMinutes !== null
            ? `${stop.etaMinutes} min`
            : `${(stop.distMeters / 1000).toFixed(1)} km`;
      const rowClass =
        stop.status === 'passed' ? 'stop-row is-passed' : stop.status === 'current' ? 'stop-row is-current' : 'stop-row';
      const isBusStopNumeric = /^\d+$/.test(stop.id);
      if (isBusStopNumeric) {
        return `<button type="button" class="${rowClass}" data-wait-stop-id="${escapeHtml(stop.id)}" title="Wait for buses at ${escapeHtml(stop.name)}">
          <span class="stop-rail" aria-hidden="true"></span>
          <span class="stop-marker">${markerSvg}</span>
          <div class="stop-info">
            <div class="stop-name">${escapeHtml(stop.name)}</div>
            <div class="stop-street">${escapeHtml(stop.street)} / ${(stop.distMeters / 1000).toFixed(1)} km</div>
          </div>
          <span class="stop-eta">${escapeHtml(etaText)}</span>
        </button>`;
      }
      return `<div class="${rowClass}">
        <span class="stop-rail" aria-hidden="true"></span>
        <span class="stop-marker">${markerSvg}</span>
        <div class="stop-info">
          <div class="stop-name">${escapeHtml(stop.name)}</div>
          <div class="stop-street">${escapeHtml(stop.street)} / ${(stop.distMeters / 1000).toFixed(1)} km</div>
        </div>
        <span class="stop-eta">${escapeHtml(etaText)}</span>
      </div>`;
    })
    .join('')}</div>`;
}

function renderSpeedSparklineHtml(samples: readonly number[], currentSpeedKmh: number, clockLabel: string): string {
  const padded =
    samples.length >= 3
      ? [...samples]
      : [
          Math.max(0, currentSpeedKmh - 3.5),
          Math.max(0, currentSpeedKmh - 1.5),
          Math.max(0, currentSpeedKmh + 1.5),
          Math.max(0, currentSpeedKmh - 0.5),
          Math.max(0, currentSpeedKmh + 0.8),
          currentSpeedKmh,
        ];
  const width = 316;
  const height = 74;
  const minSpeed = Math.max(0, Math.min(...padded) - 8);
  const maxSpeed = Math.max(minSpeed + 16, Math.max(...padded) + 8);
  const speedSpan = Math.max(1, maxSpeed - minSpeed);
  const stepX = width / Math.max(1, padded.length - 1);

  const coords = padded.map((speed, index) => {
    const x = Number((index * stepX).toFixed(1));
    const ratio = (speed - minSpeed) / speedSpan;
    const y = Number((height - 10 - ratio * (height - 20)).toFixed(1));
    return { x, y };
  });

  const linePath = coords.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' ');
  const lastPoint = coords[coords.length - 1];
  const areaPath = `${linePath} L ${lastPoint.x} ${height} L 0 ${height} Z`;

  return `<div class="stats-card">
    <div class="stats-card-head">
      <span>Live speed chart</span>
      <span class="stats-card-meta">${escapeHtml(clockLabel)} / ≈${Math.round(currentSpeedKmh)} km/h</span>
    </div>
    <svg viewBox="0 0 ${width} ${height}" class="sparkline-svg" aria-hidden="true">
      <defs>
        <linearGradient id="speed-area-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      <path d="${areaPath}" fill="url(#speed-area-grad)"/>
      <path d="${linePath}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <line x1="${lastPoint.x}" y1="4" x2="${lastPoint.x}" y2="${height}" stroke="var(--fg)" stroke-opacity="0.35" stroke-dasharray="3 3"/>
      <circle cx="${lastPoint.x}" cy="${lastPoint.y}" r="3.8" fill="var(--accent)" stroke="var(--surface-solid)" stroke-width="1.5"/>
    </svg>
    <p class="stats-footnote">Updated continuously from interpolated live GPS packets along the route.</p>
  </div>`;
}

function renderStatsTableHtml(rows: Array<{ label: string; value: string }>): string {
  return `<dl class="stats-table">${rows
    .map(
      row =>
        `<div class="stats-row"><dt class="stats-row-label">${escapeHtml(row.label)}</dt><dd class="stats-row-value">${escapeHtml(row.value)}</dd></div>`,
    )
    .join('')}</dl>`;
}

function renderKpiTrioHtml(cells: Array<{ label: string; value: string; tone?: 'ok' | 'warn' | 'bad' }>): string {
  return cells
    .map(cell => {
      const toneClass = cell.tone ? ` is-${cell.tone}` : '';
      return `<div class="kpi-cell"><dt class="kpi-label">${escapeHtml(cell.label)}</dt><dd class="kpi-value${toneClass}">${escapeHtml(cell.value)}</dd></div>`;
    })
    .join('');
}

function renderStopArrivalsTabHtml(board: StopArrivalBoard, activeRouteFilter: string | null): string {
  const filterChips = [
    `<button type="button" class="stop-filter-chip${activeRouteFilter ? '' : ' is-active'}" data-stop-route-filter="all">All (${board.servingRoutes.length})</button>`,
    ...board.servingRoutes.map(route => {
      const active = activeRouteFilter?.toUpperCase() === route.routeNo.toUpperCase();
      return `<button type="button" class="stop-filter-chip${active ? ' is-active' : ''}" data-stop-route-filter="${escapeHtml(route.routeNo)}">${escapeHtml(route.routeNo)}</button>`;
    }),
  ].join('');

  const alertBanner =
    board.closestArrival && board.closestArrival.remainingMeters <= 200
      ? `<div class="arrival-alert-note"><span>Route <strong>${escapeHtml(board.closestArrival.bus.routeNo)}</strong> (${escapeHtml(board.closestArrival.bus.plate)}) arriving soon</span><strong>${Math.round(board.closestArrival.remainingMeters)} m</strong></div>`
      : '';

  if (board.arrivals.length === 0) {
    return `<div class="stop-filter-strip">${filterChips}</div>
      <div class="stats-card">
        <p class="stats-footnote">No incoming buses detected within 12 km. Wait a few seconds for HCMC Transit sync or select All routes.</p>
      </div>`;
  }

  const rowsHtml = board.arrivals
    .slice(0, 14)
    .map(arrival => {
      const arrivingClass = arrival.status === 'arriving' ? ' is-arriving' : '';
      const stopsAwayLabel = arrival.stopsAway === 0 ? 'Next stop' : `${arrival.stopsAway} ${arrival.stopsAway === 1 ? 'stop' : 'stops'} away`;
      const etaLabel = formatStopEtaShort(arrival.etaSeconds);
      return `<button type="button" class="arrival-row${arrivingClass}" data-board-bus-plate="${escapeHtml(arrival.bus.plate)}">
        <span class="arrival-route-pill" style="background:${arrival.liveryColorHex}">${escapeHtml(arrival.bus.routeNo)}</span>
        <div class="arrival-meta">
          <div class="arrival-head">Bus ${escapeHtml(arrival.bus.plate)} / ≈${Math.round(arrival.bus.speedKmh)} km/h</div>
          <div class="arrival-sub">${formatDistanceShort(arrival.remainingMeters)} / ${escapeHtml(stopsAwayLabel)} / ${escapeHtml(arrival.variant.endStop || arrival.route.name)}</div>
        </div>
        <span class="arrival-eta-tag">${escapeHtml(etaLabel)}</span>
      </button>`;
    })
    .join('');

  return `${alertBanner}<div class="stop-filter-strip">${filterChips}</div><div class="arrival-board">${rowsHtml}</div>`;
}

export function renderInspector(
  elements: InspectorElements,
  selection: SelectedEntity | null,
  isFollowing: boolean,
  activeTab: InspectorTabId,
  ebmsData: EbmsStaticData,
  cityData: CityStaticData,
  context: InspectorRenderContext = {},
): void {
  if (!selection) {
    elements.panel.hidden = true;
    return;
  }

  elements.panel.hidden = false;
  const isStopMode = selection.kind === 'stop';
  for (const button of elements.tabButtons) {
    const isActive = button.dataset.tab === activeTab;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-selected', String(isActive));
    if (button.dataset.tab === 'stops') {
      button.textContent = isStopMode ? 'Arrivals' : 'Stops';
    } else if (button.dataset.tab === 'stats') {
      button.textContent = isStopMode ? 'Stop Info' : 'Stats';
    }
  }
  elements.fitRouteButton.classList.remove('is-active');
  elements.fitRouteButton.textContent = 'Fit Route';
  elements.followButton.classList.toggle('is-active', isFollowing);
  elements.followButton.textContent = isFollowing ? 'Following' : 'Follow';
  elements.ride3DButton.textContent = '3D';

  const savedScrollTop = elements.tabBody.scrollTop;
  const nowLabel = formatVietnamTime(Date.now());

  if (selection.kind === 'stop') {
    const { stop } = selection;
    const stopBoard = context.stopBoard ?? { servingRoutes: [], arrivals: [], closestArrival: null };
    const closestArrival = stopBoard.closestArrival;

    elements.liveryCard.innerHTML = buildStopShelterSvg();
    elements.chip.textContent = `${stopBoard.servingRoutes.length} ${stopBoard.servingRoutes.length === 1 ? 'route' : 'routes'}`;
    elements.chip.style.background = '#1F9D55';
    elements.chip.style.color = '#FFFFFF';
    elements.metaTag.textContent = context.userWalkInfo
      ? `${formatDistanceShort(context.userWalkInfo.distanceMeters)} away / ${context.userWalkInfo.walkMinutes} min walk`
      : stop.zone || 'Bus Stop';
    elements.title.textContent = stop.name;
    elements.subtitle.textContent = stop.street ? `${stop.street}${stop.zone ? ` / ${stop.zone}` : ''}` : stop.zone || 'HCMC';

    if (closestArrival) {
      const clampMaxMeters = 3000;
      const fillPct = Math.max(8, Math.min(100, Math.round((1 - Math.min(clampMaxMeters, closestArrival.remainingMeters) / clampMaxMeters) * 100)));
      elements.progressSection.hidden = false;
      elements.originLabel.textContent = `Route ${closestArrival.bus.routeNo} (${closestArrival.bus.plate})`;
      elements.destLabel.textContent = stop.name;
      elements.progressFill.style.width = `${fillPct}%`;
      elements.progressMeta.textContent =
        closestArrival.remainingMeters <= 200
          ? `Arriving soon (${Math.round(closestArrival.remainingMeters)} m)`
          : `${formatDistanceShort(closestArrival.remainingMeters)} away / ETA ${formatStopEtaShort(closestArrival.etaSeconds)}`;
    } else {
      elements.progressSection.hidden = true;
    }

    elements.kpis.innerHTML = renderKpiTrioHtml([
      {
        label: 'Next Bus',
        value: closestArrival ? `${closestArrival.bus.routeNo} / ${formatStopEtaShort(closestArrival.etaSeconds)}` : 'Waiting',
        tone: closestArrival?.status === 'arriving' ? 'ok' : undefined,
      },
      {
        label: 'Distance',
        value: closestArrival ? formatDistanceShort(closestArrival.remainingMeters) : '--',
      },
      {
        label: 'Routes',
        value: `${stopBoard.servingRoutes.length} routes`,
      },
    ]);

    elements.fitRouteButton.hidden = false;
    elements.fitRouteButton.classList.toggle('is-active', Boolean(context.isPinnedStop));
    elements.fitRouteButton.textContent = context.isPinnedStop ? 'Pinned' : 'Pin Stop';
    elements.followButton.hidden = false;
    elements.followButton.classList.remove('is-active');
    elements.followButton.textContent = 'Locate';
    elements.ride3DButton.hidden = false;
    elements.ride3DButton.textContent = 'Wait 3D';
    elements.provenance.textContent = `Live stop arrivals / ${nowLabel}`;

    if (activeTab === 'stops') {
      elements.tabBody.innerHTML = renderStopArrivalsTabHtml(stopBoard, context.activeStopRouteFilter ?? null);
    } else {
      const servingButtonsHtml = stopBoard.servingRoutes
        .map(
          route =>
            `<button type="button" class="serving-route-chip" data-open-route-id="${route.routeId}">Route ${escapeHtml(route.routeNo)}</button>`,
        )
        .join('');
      const infoRows: Array<{ label: string; value: string }> = [
        { label: 'EBMS Stop ID', value: stop.code || String(stop.id) },
        { label: 'Street', value: stop.street || 'Updating' },
        { label: 'District', value: stop.zone || 'HCMC' },
        { label: 'GPS Coordinates', value: `${stop.lat.toFixed(4)}° N, ${stop.lng.toFixed(4)}° E` },
        { label: 'Serving routes', value: `${stopBoard.servingRoutes.length} routes` },
      ];
      if (context.userWalkInfo) {
        infoRows.push({
          label: 'Walk from you',
          value: `${formatDistanceShort(context.userWalkInfo.distanceMeters)} (≈${context.userWalkInfo.walkMinutes} min)`,
        });
      }
      elements.tabBody.innerHTML =
        renderStatsTableHtml(infoRows) +
        (servingButtonsHtml
          ? `<div class="stats-card"><div class="stats-card-head"><span>Routes serving this stop</span></div><div class="serving-routes-grid">${servingButtonsHtml}</div></div>`
          : '');
    }
    elements.tabBody.scrollTop = savedScrollTop;
    return;
  }

  if (selection.kind === 'bus') {
    const { bus, routeName } = selection;
    const livery = classifyBusLivery(bus.routeNo);
    const route = ebmsData.routes.find(item => item.routeId === bus.routeId);
    const variant = route?.vars.find(item => item.varId === bus.varId) ?? route?.vars[0];
    const totalMeters = variant?.distanceMeters || 1000;
    const progressRatio = Math.max(0, Math.min(1, bus.distAlongRoute / totalMeters));
    const severity = classifyTrafficSpeed(bus.speedKmh);
    const severityLabel = severity === 'congested' ? 'Congested' : severity === 'busy' ? 'Busy' : 'Free flow';
    const severityTone = severity === 'congested' ? 'bad' : severity === 'busy' ? 'warn' : 'ok';

    elements.liveryCard.innerHTML = buildLiveryIllustrationSvg(livery.fillHex, bus.routeNo, false);
    elements.chip.textContent = bus.routeNo;
    elements.chip.style.background = livery.badgeBg;
    elements.chip.style.color = livery.badgeFg;
    elements.metaTag.textContent = livery.label;
    elements.title.textContent = `Plate ${bus.plate}`;
    elements.subtitle.textContent = routeName || `Route ${bus.routeNo}`;

    elements.progressSection.hidden = false;
    elements.originLabel.textContent = variant?.startStop || 'Start';
    elements.destLabel.textContent = variant?.endStop || 'End';
    elements.progressFill.style.width = `${Math.round(progressRatio * 100)}%`;
    elements.progressMeta.textContent = `${(bus.distAlongRoute / 1000).toFixed(1)} / ${(totalMeters / 1000).toFixed(1)} km (${Math.round(progressRatio * 100)}%)`;

    elements.kpis.innerHTML = renderKpiTrioHtml([
      { label: 'Live Speed', value: `≈${Math.round(bus.speedKmh)} km/h` },
      { label: 'Next Stop', value: bus.nextStopName || 'Updating' },
      { label: 'Traffic', value: `${severityLabel} / ${formatEta(bus.etaSec)}`, tone: severityTone },
    ]);

    elements.fitRouteButton.hidden = false;
    elements.followButton.hidden = false;
    elements.followButton.classList.toggle('is-active', isFollowing);
    elements.followButton.textContent = isFollowing ? 'Following' : 'Follow';
    elements.ride3DButton.hidden = false;
    elements.provenance.textContent = `Updated / ${bus.nextStopName || 'HCMC'} / ${nowLabel}`;

    const samples = recordSpeedSample(`bus:${bus.plate}`, bus.speedKmh);
    if (activeTab === 'stops') {
      const timeline = variant
        ? buildRouteStopTimeline(variant, ebmsData.stops, bus.distAlongRoute, bus.speedKmh)
        : [];
      elements.tabBody.innerHTML = renderTimelineHtml(timeline);
    } else {
      const structures = variant
        ? countRouteStructures(variant.flatXZ, cityData, `${bus.routeId}:${variant.varId}`)
        : { bridgeCount: 0, tunnelCount: 0 };
      elements.tabBody.innerHTML =
        renderSpeedSparklineHtml(samples, bus.speedKmh, nowLabel) +
        renderStatsTableHtml([
          { label: 'Heading', value: formatCompassHeading(bus.headingRad) },
          { label: 'GPS Coordinates', value: `${bus.lat.toFixed(4)}° N, ${bus.lng.toFixed(4)}° E` },
          { label: 'Route length', value: `${(totalMeters / 1000).toFixed(1)} km` },
          { label: 'Total stops', value: `${variant?.stopIds.length ?? 0} stops` },
          { label: 'Bridges crossed', value: `${structures.bridgeCount}` },
          { label: 'Tunnels crossed', value: `${structures.tunnelCount}` },
          { label: 'Telemetry source', value: 'HCMC Dept. of Transport (EBMS)' },
        ]);
    }
    elements.tabBody.scrollTop = savedScrollTop;
    return;
  }

  if (selection.kind === 'metro') {
    const { train } = selection;
    const livery = classifyBusLivery('M1');
    const track = getMetroWorldTrack();
    const totalKm = 19.7;
    const traveledKm = (train.progress * totalKm).toFixed(1);

    elements.liveryCard.innerHTML = buildLiveryIllustrationSvg(livery.fillHex, 'M1', true);
    elements.chip.textContent = 'M1';
    elements.chip.style.background = livery.badgeBg;
    elements.chip.style.color = livery.badgeFg;
    elements.metaTag.textContent = 'Urban Metro';
    elements.title.textContent = `Train ${train.code}`;
    elements.subtitle.textContent = train.directionLabel;

    elements.progressSection.hidden = false;
    elements.originLabel.textContent = train.direction === 'outbound' ? 'Ben Thanh Station' : 'Suoi Tien Terminal';
    elements.destLabel.textContent = train.direction === 'outbound' ? 'Suoi Tien Terminal' : 'Ben Thanh Station';
    elements.progressFill.style.width = `${Math.round(train.progress * 100)}%`;
    elements.progressMeta.textContent = `${traveledKm} / ${totalKm.toFixed(1)} km (${Math.round(train.progress * 100)}%)`;

    elements.kpis.innerHTML = renderKpiTrioHtml([
      { label: 'Est. Speed', value: `≈${Math.round(train.speedKmh)} km/h` },
      { label: 'Next Station', value: train.nextStopName },
      { label: 'Arrival', value: formatEta(train.etaSec), tone: 'ok' },
    ]);

    elements.fitRouteButton.hidden = false;
    elements.followButton.hidden = true;
    elements.ride3DButton.hidden = false;
    elements.provenance.textContent = `Metro Line 1 timetable / ${nowLabel}`;

    const samples = recordSpeedSample(`metro:${train.id}`, train.speedKmh);
    if (activeTab === 'stops') {
      elements.tabBody.innerHTML = renderTimelineHtml(buildMetroStopTimeline(train));
    } else {
      const structures = countRouteStructures(track.flatXZ, cityData, 'metro:line1');
      elements.tabBody.innerHTML =
        renderSpeedSparklineHtml(samples, train.speedKmh, nowLabel) +
        renderStatsTableHtml([
          { label: 'Heading', value: formatCompassHeading(train.headingRad) },
          { label: 'Est. Coordinates', value: `${train.lat.toFixed(4)}° N, ${train.lng.toFixed(4)}° E` },
          { label: 'Total length', value: '19.7 km' },
          { label: 'Stations', value: `${getMetroStationCount()} stations` },
          { label: 'Bridges / viaducts', value: `${structures.bridgeCount} segments` },
          { label: 'Position source', value: 'Official timetable' },
        ]);
    }
    elements.tabBody.scrollTop = savedScrollTop;
    return;
  }

  if (selection.kind === 'hotspot') {
    const { hotspot } = selection;
    const isCongested = hotspot.severity === 'congested';
    elements.liveryCard.innerHTML = buildLiveryIllustrationSvg(isCongested ? '#E6392E' : '#F29F2E', `${hotspot.avgSpeedKmh}`, false);
    elements.chip.textContent = `${hotspot.avgSpeedKmh} km/h`;
    elements.chip.style.background = isCongested ? '#E6392E' : '#F29F2E';
    elements.chip.style.color = isCongested ? '#FFFFFF' : '#2B2626';
    elements.metaTag.textContent = hotspot.severity === 'congested' ? 'Congestion Hotspot' : 'Heavy Traffic';
    elements.title.textContent = hotspot.label;
    elements.subtitle.textContent = 'Detected from slow-moving bus telemetry cluster';

    elements.progressSection.hidden = true;
    elements.kpis.innerHTML = renderKpiTrioHtml([
      { label: 'Avg Speed', value: `${hotspot.avgSpeedKmh} km/h`, tone: hotspot.severity === 'congested' ? 'bad' : 'warn' },
      { label: 'Probes', value: `${hotspot.busCount} buses` },
      { label: 'Status', value: hotspot.severity === 'congested' ? 'Congested' : 'Busy', tone: hotspot.severity === 'congested' ? 'bad' : 'warn' },
    ]);

    elements.fitRouteButton.hidden = true;
    elements.followButton.hidden = true;
    elements.ride3DButton.hidden = false;
    elements.provenance.textContent = `Live bus GPS probes / ${nowLabel}`;
    elements.tabBody.innerHTML = renderStatsTableHtml([
      { label: 'Corridor', value: hotspot.label },
      { label: 'Average speed', value: `${hotspot.avgSpeedKmh} km/h` },
      { label: 'Slow vehicles', value: `${hotspot.busCount} buses` },
      { label: 'Condition', value: hotspot.severity === 'congested' ? 'Congested (< 12 km/h)' : 'Busy (< 22 km/h)' },
    ]);
    elements.tabBody.scrollTop = savedScrollTop;
    return;
  }

  // Route selection
  const { route } = selection;
  const firstVariant = route.vars[0];
  const livery = classifyBusLivery(route.routeNo);
  elements.liveryCard.innerHTML = buildLiveryIllustrationSvg(livery.fillHex, route.routeNo, false);
  elements.chip.textContent = route.routeNo;
  elements.chip.style.background = livery.badgeBg;
  elements.chip.style.color = livery.badgeFg;
  elements.metaTag.textContent = livery.label;
  elements.title.textContent = `Route ${route.routeNo}`;
  elements.subtitle.textContent = route.name;

  elements.progressSection.hidden = false;
  elements.originLabel.textContent = firstVariant?.startStop || 'Start';
  elements.destLabel.textContent = firstVariant?.endStop || 'End';
  elements.progressFill.style.width = '100%';
  elements.progressMeta.textContent = firstVariant ? `${(firstVariant.distanceMeters / 1000).toFixed(1)} km / ${firstVariant.stopIds.length} stops` : 'Updating';

  elements.kpis.innerHTML = renderKpiTrioHtml([
    { label: 'Variants', value: `${route.vars.length} ${route.vars.length === 1 ? 'dir' : 'dirs'}` },
    { label: 'Length', value: firstVariant ? `${(firstVariant.distanceMeters / 1000).toFixed(1)} km` : 'N/A' },
    { label: 'Stops', value: `${firstVariant?.stopIds.length ?? 0} stops` },
  ]);

  elements.fitRouteButton.hidden = false;
  elements.followButton.hidden = true;
  elements.ride3DButton.hidden = false;
  elements.provenance.textContent = `Showing full Route ${route.routeNo} / ${nowLabel}`;

  if (activeTab === 'stops') {
    const timeline = firstVariant ? buildRouteStopTimeline(firstVariant, ebmsData.stops, -1, 20) : [];
    elements.tabBody.innerHTML = renderTimelineHtml(timeline);
  } else {
    const structures = firstVariant
      ? countRouteStructures(firstVariant.flatXZ, cityData, `${route.routeId}:${firstVariant.varId}`)
      : { bridgeCount: 0, tunnelCount: 0 };
    const stopCount = firstVariant?.stopIds.length ?? 0;
    const distanceKm = firstVariant ? firstVariant.distanceMeters / 1000 : 0;
    const avgStopGapM = stopCount > 1 ? Math.round((distanceKm * 1000) / (stopCount - 1)) : 0;
    elements.tabBody.innerHTML =
      renderSpeedSparklineHtml([16, 20, 24, 22, 18, 25, 22, 19], 22, nowLabel) +
      renderStatsTableHtml([
        { label: 'Origin', value: firstVariant?.startStop || 'N/A' },
        { label: 'Destination', value: firstVariant?.endStop || 'N/A' },
        { label: 'Trip length', value: firstVariant ? `${distanceKm.toFixed(1)} km` : 'N/A' },
        { label: 'Avg stop spacing', value: avgStopGapM > 0 ? `${avgStopGapM} m` : 'N/A' },
        { label: 'Bridges crossed', value: `${structures.bridgeCount}` },
        { label: 'Tunnels crossed', value: `${structures.tunnelCount}` },
      ]);
  }
  elements.tabBody.scrollTop = savedScrollTop;
}
