import './styles/app.css';
import { computeMetroTrainsAtTime } from './shared/metro.js';
import type { LiveBusRecord } from '../worker/ebms.js';
import type { TrafficSegment } from '../worker/traffic.js';
import {
  SaigonRadarScene,
  type CityStaticData,
  type EbmsStaticData,
  type SelectedEntity,
} from './scene/radar-scene.js';
import type { CityTrafficSummary, TrafficHotspot } from './scene/traffic-flow.js';
import { renderInspector, type InspectorElements } from './ui/inspector.js';
import { RadarIndicatorOverlay } from './ui/radar-indicators.js';
import { queryRadarSearch, type SearchMatch } from './ui/search.js';
import { buildShareUrl, parseShareState } from './ui/share-state.js';

interface BusesApiResponse {
  shard: number;
  shardCount: number;
  fetchedAt: string;
  busCount: number;
  buses: LiveBusRecord[];
}

interface TrafficApiResponse {
  configured: boolean;
  segments: TrafficSegment[];
}

interface LightingModeOption {
  label: string;
  hour: number | null;
}

const LIGHTING_MODES: readonly LightingModeOption[] = [
  { label: 'Live', hour: null },
  { label: 'Ngày', hour: 13.5 },
  { label: 'Chiều', hour: 17.6 },
  { label: 'Đêm', hour: 21.0 },
];

async function bootstrap(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#radar-canvas');
  const indicatorLayer = document.querySelector<HTMLElement>('#radar-indicators');
  const telemetryLine = document.querySelector<HTMLElement>('#telemetry-line');
  const searchInput = document.querySelector<HTMLInputElement>('#radar-search');
  const searchResults = document.querySelector<HTMLElement>('#search-results');
  const themeCycleButton = document.querySelector<HTMLButtonElement>('#theme-cycle-btn');
  const hotspotJumpButton = document.querySelector<HTMLButtonElement>('#hotspot-jump-btn');
  const drawerToggleButton = document.querySelector<HTMLButtonElement>('#drawer-toggle-btn');
  const controlsDrawer = document.querySelector<HTMLElement>('#controls-drawer');
  const mobileTelemetryCopy = document.querySelector<HTMLElement>('#mobile-telemetry-copy');
  const mapControls = document.querySelector<HTMLElement>('#map-controls');
  const mapZoomInButton = document.querySelector<HTMLButtonElement>('#map-zoom-in');
  const mapZoomOutButton = document.querySelector<HTMLButtonElement>('#map-zoom-out');
  const mapTiltButton = document.querySelector<HTMLButtonElement>('#map-tilt-btn');
  const mapNorthButton = document.querySelector<HTMLButtonElement>('#map-north-btn');
  const compassArrow = document.querySelector<SVGElement>('#compass-arrow');

  const inspector: InspectorElements = {
    panel: document.querySelector<HTMLElement>('#inspector-panel')!,
    chip: document.querySelector<HTMLElement>('#inspector-chip')!,
    title: document.querySelector<HTMLElement>('#inspector-title')!,
    subtitle: document.querySelector<HTMLElement>('#inspector-subtitle')!,
    metrics: document.querySelector<HTMLElement>('#inspector-metrics')!,
    source: document.querySelector<HTMLElement>('#inspector-source')!,
    followButton: document.querySelector<HTMLButtonElement>('#inspector-follow')!,
    shareButton: document.querySelector<HTMLButtonElement>('#inspector-share')!,
    closeButton: document.querySelector<HTMLButtonElement>('#inspector-close')!,
  };

  if (!canvas || !telemetryLine) return;

  const initialState = parseShareState(window.location.search);

  const [cityRes, ebmsRes] = await Promise.all([
    fetch('/data/saigon-city.json'),
    fetch('/data/ebms-routes.json'),
  ]);
  const cityData = (await cityRes.json()) as CityStaticData;
  const ebmsData = (await ebmsRes.json()) as EbmsStaticData;

  const scene = new SaigonRadarScene(canvas, cityData, ebmsData, initialState.presetId ?? 'overview');
  scene.attachVisibilityPause();

  let currentSelection: SelectedEntity | null = null;
  let isFollowingBus = false;
  let activePresetId = initialState.presetId ?? 'overview';
  let manualHour: number | null = typeof initialState.hour === 'number' ? initialState.hour : null;
  let lightingModeIndex = 0;
  let shardCount = 5;
  let latestTrafficSummary: CityTrafficSummary = scene.getTrafficSummary();
  let latestHotspots: readonly TrafficHotspot[] = [];
  let nextHotspotCursor = 0;

  if (manualHour !== null) {
    scene.setHourOverride(manualHour);
    const matchedIndex = LIGHTING_MODES.findIndex(
      option => option.hour !== null && Math.abs(option.hour - manualHour!) < 0.35,
    );
    lightingModeIndex = matchedIndex >= 0 ? matchedIndex : 1;
    if (themeCycleButton) {
      themeCycleButton.textContent = matchedIndex >= 0 ? LIGHTING_MODES[matchedIndex].label : `${Math.round(manualHour)}h`;
    }
  }

  // Camera presets
  const presetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-preset]'));
  const syncPresetButtons = (activeId: string | null) => {
    presetButtons.forEach(button => button.classList.toggle('is-active', button.dataset.preset === activeId));
  };
  syncPresetButtons(activePresetId);

  // On-radar clickable floating indicators
  const indicatorOverlay = indicatorLayer
    ? new RadarIndicatorOverlay(indicatorLayer, picked => {
        syncPresetButtons(null);
        if (picked.kind === 'bus') {
          scene.selectBusByPlate(picked.plate, true);
        } else if (picked.kind === 'metro') {
          scene.selectMetroById(picked.trainId, true);
        } else {
          scene.selectHotspotById(picked.hotspot.id, true);
        }
      })
    : null;

  scene.onRadarIndicators = indicators => {
    indicatorOverlay?.update(indicators);
  };

  scene.onThemeChange = theme => {
    document.documentElement.dataset.theme = theme;
    const orientation = scene.cameraRig.getOrientationState();
    if (compassArrow) {
      const degrees = Math.round((-orientation.yaw * 180) / Math.PI);
      compassArrow.style.transform = `rotate(${degrees}deg)`;
    }
    if (mapTiltButton) {
      mapTiltButton.textContent = orientation.isTopDown ? '2D' : '3D';
    }
  };

  scene.onSelect = selection => {
    currentSelection = selection;
    if (!selection || selection.kind !== 'bus') {
      isFollowingBus = false;
    }
    renderInspector(inspector, selection, isFollowingBus);
    if (mapControls && window.innerWidth <= 960) {
      mapControls.hidden = Boolean(selection);
    }
  };

  const updateTelemetryText = () => {
    const trackedTotal = scene.interpolator.count();
    const avgSpeed = latestTrafficSummary.averageSpeedKmh;
    const hotspotCount = latestHotspots.length;
    if (trackedTotal === 0) {
      telemetryLine.textContent = 'Đang đồng bộ giao thông...';
      if (mobileTelemetryCopy) mobileTelemetryCopy.textContent = 'Đang đồng bộ...';
      return;
    }

    const speedPart = avgSpeed > 0 ? `TB ${avgSpeed} km/h` : 'Đang đo tốc độ';
    const hotspotPart = hotspotCount > 0 ? ` / ${hotspotCount} điểm ùn` : '';
    telemetryLine.textContent = `${trackedTotal} xe live / ${speedPart}${hotspotPart}`;
    if (mobileTelemetryCopy) {
      mobileTelemetryCopy.textContent = `${trackedTotal} xe / ${speedPart}`;
    }

    if (hotspotJumpButton) {
      hotspotJumpButton.hidden = hotspotCount === 0;
      hotspotJumpButton.textContent = `Điểm ùn (${hotspotCount})`;
    }
  };

  scene.onTrafficUpdate = (summary, hotspots) => {
    latestTrafficSummary = summary;
    latestHotspots = hotspots;
    updateTelemetryText();
  };

  // Start rendering city & landmarks immediately while shards stream in
  scene.start();

  // Apply URL route filter if provided
  if (initialState.routeNo) {
    const foundRoute = ebmsData.routes.find(
      route => route.routeNo.toLowerCase() === initialState.routeNo?.toLowerCase(),
    );
    if (foundRoute) {
      scene.setSelectedRoute(foundRoute.routeId, !initialState.presetId);
      currentSelection = { kind: 'route', route: foundRoute };
      renderInspector(inspector, currentSelection, false);
    }
  }

  // Metro 1 client-side timetable refresh every 1s
  const refreshMetro = () => {
    const state = computeMetroTrainsAtTime(Date.now());
    scene.setMetroTrains(state.trains);
  };
  refreshMetro();
  window.setInterval(refreshMetro, 1000);

  // Fetch metadata + all shards once on boot, then round-robin one shard every 3.5s
  let nextShard = 0;
  let pendingInitialBusSelect = initialState.busPlate ?? null;

  async function pollShard(shardIndex: number): Promise<void> {
    try {
      const response = await fetch(`/api/buses?shard=${shardIndex}`);
      if (!response.ok) return;
      const payload = (await response.json()) as BusesApiResponse;
      shardCount = payload.shardCount || shardCount;
      scene.interpolator.ingestShard(payload.buses, Date.now());
      scene.markTrafficDirty();
      updateTelemetryText();

      if (pendingInitialBusSelect) {
        const hit = scene.interpolator
          .sampleAll(Date.now())
          .find(bus => bus.plate.toLowerCase() === pendingInitialBusSelect?.toLowerCase());
        if (hit) {
          scene.selectBusByPlate(hit.plate, true);
          pendingInitialBusSelect = null;
        }
      }
    } catch {
      // Silent retry on next poll interval
    }
  }

  async function pollTraffic(): Promise<void> {
    try {
      const response = await fetch('/api/traffic');
      if (!response.ok) return;
      const payload = (await response.json()) as TrafficApiResponse;
      scene.setTrafficSegments(payload.segments ?? []);
    } catch {
      // Ignore transient traffic polling errors
    }
  }

  try {
    const metaRes = await fetch('/api/meta');
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as { shardCount: number };
      shardCount = meta.shardCount || shardCount;
    }
  } catch {
    // Fallback to default shard count
  }

  Promise.all(Array.from({ length: shardCount }, (_, index) => pollShard(index))).then(() => {
    scene.markTrafficDirty();
    updateTelemetryText();
  });
  void pollTraffic();

  window.setInterval(() => {
    if (document.hidden) return;
    void pollShard(nextShard);
    nextShard = (nextShard + 1) % shardCount;
  }, 3500);

  window.setInterval(() => {
    if (document.hidden) return;
    void pollTraffic();
  }, 60000);

  // Mobile drawer & map navigation buttons
  drawerToggleButton?.addEventListener('click', () => {
    const nextOpen = drawerToggleButton.getAttribute('aria-expanded') !== 'true';
    drawerToggleButton.setAttribute('aria-expanded', String(nextOpen));
    controlsDrawer?.classList.toggle('is-open', nextOpen);
  });

  mapZoomInButton?.addEventListener('click', () => scene.cameraRig.zoomBy(0.72));
  mapZoomOutButton?.addEventListener('click', () => scene.cameraRig.zoomBy(1.38));
  mapTiltButton?.addEventListener('click', () => scene.cameraRig.toggleTiltMode());
  mapNorthButton?.addEventListener('click', () => scene.cameraRig.resetNorth());

  // Layer toggles
  document.querySelectorAll<HTMLButtonElement>('[data-layer]').forEach(button => {
    button.addEventListener('click', () => {
      const layer = button.dataset.layer as 'buses' | 'metro' | 'traffic';
      const active = !button.classList.contains('is-active');
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      scene.setLayers({ [layer]: active });
    });
  });

  // Compact 1-click lighting mode cycle (Live -> Day -> Dusk -> Night)
  themeCycleButton?.addEventListener('click', () => {
    lightingModeIndex = (lightingModeIndex + 1) % LIGHTING_MODES.length;
    const mode = LIGHTING_MODES[lightingModeIndex];
    manualHour = mode.hour;
    scene.setHourOverride(mode.hour);
    themeCycleButton.textContent = mode.label;
  });

  // 1-click traffic hotspot focus cycle
  hotspotJumpButton?.addEventListener('click', () => {
    if (latestHotspots.length === 0) return;
    const hotspot = latestHotspots[nextHotspotCursor % latestHotspots.length];
    nextHotspotCursor = (nextHotspotCursor + 1) % latestHotspots.length;
    syncPresetButtons(null);
    scene.selectHotspotById(hotspot.id, true);
  });

  presetButtons.forEach(button => {
    button.addEventListener('click', () => {
      const presetId = button.dataset.preset ?? 'overview';
      activePresetId = presetId;
      isFollowingBus = false;
      scene.setFollowBus(null);
      scene.cameraRig.flyToPreset(presetId);
      syncPresetButtons(presetId);
    });
  });

  // Search box
  let currentMatches: SearchMatch[] = [];
  const closeSearch = () => {
    if (searchResults) {
      searchResults.hidden = true;
      searchResults.innerHTML = '';
    }
  };

  searchInput?.addEventListener('input', () => {
    const query = searchInput.value.trim();
    if (!query || !searchResults) {
      closeSearch();
      return;
    }
    const liveBuses = scene.interpolator.sampleAll(Date.now());
    currentMatches = queryRadarSearch(query, ebmsData, liveBuses, 10);
    if (currentMatches.length === 0) {
      searchResults.hidden = false;
      searchResults.innerHTML = '<div class="search-result-item"><span>Không tìm thấy tuyến, trạm hoặc biển số phù hợp.</span></div>';
      return;
    }
    searchResults.hidden = false;
    searchResults.innerHTML = currentMatches
      .map(
        (item, index) =>
          `<button type="button" class="search-result-item" data-match-index="${index}"><span>${escapeHtml(item.label)}</span><span class="search-result-meta">${escapeHtml(item.meta)}</span></button>`,
      )
      .join('');
  });

  searchResults?.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-match-index]');
    if (!target) return;
    const match = currentMatches[Number(target.dataset.matchIndex)];
    if (!match) return;
    closeSearch();
    if (match.kind === 'bus') {
      syncPresetButtons(null);
      scene.selectBusByPlate(match.bus.plate, true);
    } else if (match.kind === 'route') {
      syncPresetButtons(null);
      scene.selectBusByPlate(null);
      scene.setSelectedRoute(match.route.routeId, true);
      currentSelection = { kind: 'route', route: match.route };
      renderInspector(inspector, currentSelection, false);
      if (mapControls && window.innerWidth <= 960) mapControls.hidden = true;
    } else {
      syncPresetButtons(null);
      scene.selectBusByPlate(null);
      scene.cameraRig.flyToPoint(match.stop.x, match.stop.z, 38);
    }
  });

  document.addEventListener('click', event => {
    if (!searchResults || searchResults.hidden) return;
    const target = event.target as Node;
    if (!searchResults.contains(target) && target !== searchInput) {
      closeSearch();
    }
  });

  // Inspector actions
  inspector.closeButton.addEventListener('click', () => {
    scene.selectBusByPlate(null);
    currentSelection = null;
    isFollowingBus = false;
    renderInspector(inspector, null, false);
    if (mapControls) mapControls.hidden = false;
  });

  inspector.followButton.addEventListener('click', () => {
    if (currentSelection?.kind !== 'bus') return;
    isFollowingBus = !isFollowingBus;
    scene.setFollowBus(isFollowingBus ? currentSelection.bus.plate : null);
    renderInspector(inspector, currentSelection, isFollowingBus);
  });

  inspector.shareButton.addEventListener('click', async () => {
    const shareUrl = buildShareUrl(window.location.origin, window.location.pathname, {
      busPlate: currentSelection?.kind === 'bus' ? currentSelection.bus.plate : undefined,
      routeNo: currentSelection?.kind === 'route' ? currentSelection.route.routeNo : undefined,
      presetId: activePresetId,
      hour: manualHour ?? undefined,
    });
    try {
      await navigator.clipboard.writeText(shareUrl);
      inspector.shareButton.textContent = 'Đã sao chép';
      window.setTimeout(() => {
        inspector.shareButton.textContent = 'Sao chép link';
      }, 1500);
    } catch {
      window.history.replaceState(null, '', shareUrl);
    }
  });

  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      closeSearch();
      if (currentSelection) {
        scene.selectBusByPlate(null);
        currentSelection = null;
        isFollowingBus = false;
        renderInspector(inspector, null, false);
        if (mapControls) mapControls.hidden = false;
      }
    }
  });

  // Live inspector metric refresh every 1s
  window.setInterval(() => {
    if (currentSelection?.kind === 'bus') {
      const targetPlate = currentSelection.bus.plate;
      const updated = scene.interpolator.sampleAll(Date.now()).find(bus => bus.plate === targetPlate);
      if (updated) {
        currentSelection = { kind: 'bus', bus: updated, routeName: currentSelection.routeName };
        renderInspector(inspector, currentSelection, isFollowingBus);
      }
    } else if (currentSelection?.kind === 'metro') {
      const targetId = currentSelection.train.id;
      const state = computeMetroTrainsAtTime(Date.now());
      const updated = state.trains.find(train => train.id === targetId);
      if (updated) {
        currentSelection = { kind: 'metro', train: updated };
        renderInspector(inspector, currentSelection, false);
      }
    }
  }, 1000);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

void bootstrap();
