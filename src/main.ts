import './styles/app.css';
import { computeMetroTrainsAtTime, getVietnamTimeParts } from './shared/metro.js';
import type { LiveBusRecord } from '../worker/ebms.js';
import type { TrafficSegment } from '../worker/traffic.js';
import {
  SaigonRadarScene,
  type CityStaticData,
  type EbmsStaticData,
  type SelectedEntity,
} from './scene/radar-scene.js';
import { loadImageTexture } from './scene/textures.js';
import { renderInspector, type InspectorElements } from './ui/inspector.js';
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

function formatHourClock(decimalHour: number): string {
  const norm = ((decimalHour % 24) + 24) % 24;
  const hours = Math.floor(norm);
  const mins = Math.floor((norm - hours) * 60);
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

async function bootstrap(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#radar-canvas');
  const telemetryLine = document.querySelector<HTMLElement>('#telemetry-line');
  const searchInput = document.querySelector<HTMLInputElement>('#radar-search');
  const searchResults = document.querySelector<HTMLElement>('#search-results');
  const timeLiveButton = document.querySelector<HTMLButtonElement>('#time-live-btn');
  const timeReadout = document.querySelector<HTMLElement>('#time-readout');
  const timeSlider = document.querySelector<HTMLInputElement>('#time-slider');
  const dataSourceNote = document.querySelector<HTMLElement>('#data-source-note');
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

  const [cityRes, ebmsRes, groundTexture] = await Promise.all([
    fetch('/data/saigon-city.json'),
    fetch('/data/ebms-routes.json'),
    loadImageTexture('/data/saigon-ground.jpg'),
  ]);
  const cityData = (await cityRes.json()) as CityStaticData;
  const ebmsData = (await ebmsRes.json()) as EbmsStaticData;

  const scene = new SaigonRadarScene(canvas, cityData, ebmsData, initialState.presetId ?? 'overview', groundTexture);
  scene.attachVisibilityPause();

  let currentSelection: SelectedEntity | null = null;
  let isFollowingBus = false;
  let activePresetId = initialState.presetId ?? 'overview';
  let manualHour: number | null = typeof initialState.hour === 'number' ? initialState.hour : null;
  let shardCount = 5;
  let tomTomConfigured = false;
  let lastVisibleBusCount = 0;
  let metroOperating = false;
  let metroTrainCount = 0;

  if (manualHour !== null) {
    scene.setHourOverride(manualHour);
    if (timeSlider) timeSlider.value = String(manualHour);
    timeLiveButton?.classList.remove('is-active');
  }

  scene.onThemeChange = (theme, snapshot) => {
    document.documentElement.dataset.theme = theme;
    if (timeReadout) {
      timeReadout.textContent = manualHour === null ? `Live ${formatHourClock(snapshot.hour)}` : formatHourClock(snapshot.hour);
    }
    if (manualHour === null && timeSlider) {
      timeSlider.value = snapshot.hour.toFixed(1);
    }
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

  scene.onFrameStats = visibleCount => {
    lastVisibleBusCount = visibleCount;
  };

  const updateTelemetryText = () => {
    const trackedTotal = scene.interpolator.count();
    const metroPart = metroOperating ? `${metroTrainCount} tàu Metro` : 'Metro nghỉ đêm';
    const trafficPart = tomTomConfigured ? 'TomTom live' : 'Chưa gắn key TomTom';
    const summary = `${trackedTotal} xe buýt live / ${metroPart} / ${trafficPart}`;
    telemetryLine.textContent = summary;
    if (mobileTelemetryCopy) {
      mobileTelemetryCopy.textContent = `${trackedTotal} buýt / ${metroPart}`;
    }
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

  // Metro 1 client-side timetable refresh every 1s (matches /api/metro)
  const refreshMetro = () => {
    const state = computeMetroTrainsAtTime(Date.now());
    metroOperating = state.operating;
    metroTrainCount = state.trains.length;
    scene.setMetroTrains(state.trains);
  };
  refreshMetro();
  window.setInterval(() => {
    refreshMetro();
    updateTelemetryText();
  }, 1000);

  // Fetch metadata + all shards once on boot, then round-robin one shard every 3.5s
  let nextShard = 0;
  let pendingInitialBusSelect = initialState.busPlate ?? null;

  async function pollShard(shardIdx: number): Promise<void> {
    try {
      const response = await fetch(`/api/buses?shard=${shardIdx}`);
      if (!response.ok) return;
      const payload = (await response.json()) as BusesApiResponse;
      shardCount = payload.shardCount || shardCount;
      scene.interpolator.ingestShard(payload.buses, Date.now());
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
      tomTomConfigured = payload.configured;
      scene.setTrafficSegments(payload.segments ?? []);
      if (dataSourceNote) {
        dataSourceNote.textContent = tomTomConfigured
          ? 'Kéo: di chuyển / Chuột phải hoặc 2 ngón: xoay 3D / TomTom, ebms.vn, OSM'
          : 'Kéo: di chuyển / Chuột phải hoặc 2 ngón: xoay 3D / Nguồn: ebms.vn, OSM';
      }
      updateTelemetryText();
    } catch {
      // Ignore transient traffic polling errors
    }
  }

  try {
    const metaRes = await fetch('/api/meta');
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as { shardCount: number; tomTomConfigured: boolean };
      shardCount = meta.shardCount || shardCount;
      tomTomConfigured = Boolean(meta.tomTomConfigured);
    }
  } catch {
    // Fallback to default shard count
  }

  // Initial staggered load of all 5 shards so the city fills in ~1s
  Promise.all(Array.from({ length: shardCount }, (_, index) => pollShard(index))).then(() => {
    updateTelemetryText();
  });
  pollTraffic();

  window.setInterval(() => {
    if (document.hidden) return;
    void pollShard(nextShard);
    nextShard = (nextShard + 1) % shardCount;
  }, 3500);

  window.setInterval(() => {
    if (document.hidden) return;
    void pollTraffic();
  }, 60000);

  // Mobile controls drawer & map navigation buttons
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

  // Camera presets
  const presetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-preset]'));
  const syncPresetButtons = (activeId: string | null) => {
    presetButtons.forEach(button => button.classList.toggle('is-active', button.dataset.preset === activeId));
  };
  syncPresetButtons(activePresetId);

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

  // Time controls
  const quickTimeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-hour]'));
  const applyManualHour = (hour: number | null) => {
    manualHour = hour;
    scene.setHourOverride(hour);
    timeLiveButton?.classList.toggle('is-active', hour === null);
    quickTimeButtons.forEach(button => {
      const buttonHour = Number.parseFloat(button.dataset.hour || '-1');
      button.classList.toggle('is-active', hour !== null && Math.abs(buttonHour - hour) < 0.25);
    });
    if (hour === null && timeSlider) {
      const vn = getVietnamTimeParts(Date.now());
      timeSlider.value = vn.decimalHour.toFixed(1);
    } else if (hour !== null && timeSlider) {
      timeSlider.value = hour.toFixed(1);
    }
  };

  timeLiveButton?.addEventListener('click', () => applyManualHour(null));
  timeSlider?.addEventListener('input', () => {
    const hourValue = Number.parseFloat(timeSlider.value);
    if (Number.isFinite(hourValue)) applyManualHour(hourValue);
  });
  quickTimeButtons.forEach(button => {
    button.addEventListener('click', () => {
      const hourValue = Number.parseFloat(button.dataset.hour || '13.5');
      applyManualHour(hourValue);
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
          `<button type="button" class="search-result-item" data-match-idx="${index}"><span>${escapeHtml(item.label)}</span><span class="search-result-meta">${escapeHtml(item.meta)}</span></button>`,
      )
      .join('');
  });

  searchResults?.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-match-idx]');
    if (!target) return;
    const match = currentMatches[Number(target.dataset.matchIdx)];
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
    void lastVisibleBusCount;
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
