import './styles/app.css';
import { haversineMeters, latLngToWorld } from './shared/geo.js';
import { computeMetroTrainsAtTime, getMetroWorldTrack, getVietnamTimeParts } from './shared/metro.js';
import { isBusOperatingHour } from './shared/timeline-sim.js';
import {
  buildStopRouteIndex,
  computeStopArrivals,
  findNearestStops,
  loadPinnedStopIds,
  resolveStopApproachPoint,
  togglePinnedStopId,
  type StopArrivalBoard,
} from './shared/stop-wait.js';
import type { LiveBusRecord } from '../worker/ebms.js';
import type { TrafficSegment } from '../worker/traffic.js';
import { TacticalRadar2D, type RadarThemeMode, type RegionStaticData } from './map/tactical-radar-2d.js';
import type { RideCameraMode, WaitStopCameraMode } from './scene/camera-rig.js';
import {
  SaigonRadarScene,
  type CityStaticData,
  type EbmsStaticData,
  type SelectedEntity,
} from './scene/radar-scene.js';
import type { CityTrafficSummary, TrafficHotspot } from './scene/traffic-flow.js';
import { renderInspector, type InspectorElements, type InspectorTabId } from './ui/inspector.js';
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
  { label: 'Evening', hour: 17.8 },
  { label: 'Night', hour: 21.0 },
  { label: 'Day', hour: 13.5 },
  { label: 'Live', hour: null },
];

type ViewMode = 'radar' | 'ride3d';

const THEME_STORAGE_KEY = 'saigon-radar:theme:v1';
const WEEKDAY_LABELS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;

const MOON_ICON_SVG =
  '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.8 12.6A6.5 6.5 0 0 1 7.4 4.2a6.6 6.6 0 1 0 8.4 8.4z" /></svg>';
const SUN_ICON_SVG =
  '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="3.6" /><line x1="10" y1="2.2" x2="10" y2="4.2" /><line x1="10" y1="15.8" x2="10" y2="17.8" /><line x1="2.2" y1="10" x2="4.2" y2="10" /><line x1="15.8" y1="10" x2="17.8" y2="10" /><line x1="4.5" y1="4.5" x2="5.9" y2="5.9" /><line x1="14.1" y1="14.1" x2="15.5" y2="15.5" /><line x1="15.5" y1="4.5" x2="14.1" y2="5.9" /><line x1="5.9" y1="14.1" x2="4.5" y2="15.5" /></svg>';

function formatIctClock(epochMs: number): string {
  const vnDate = new Date(epochMs + 7 * 3600 * 1000);
  const weekday = WEEKDAY_LABELS[vnDate.getUTCDay()] ?? 'DAY';
  const hours = String(vnDate.getUTCHours()).padStart(2, '0');
  const minutes = String(vnDate.getUTCMinutes()).padStart(2, '0');
  return `${weekday} ${hours}:${minutes}`;
}

function buildClockPieArcPath(epochMs: number): string {
  const vnDate = new Date(epochMs + 7 * 3600 * 1000);
  const hoursTwelve = vnDate.getUTCHours() % 12 + vnDate.getUTCMinutes() / 60;
  const sweepRatio = Math.max(0.06, hoursTwelve / 12);
  const angleRad = -Math.PI * 0.5 + sweepRatio * Math.PI * 2;
  const radius = 6.4;
  const endX = (10 + Math.cos(angleRad) * radius).toFixed(2);
  const endY = (10 + Math.sin(angleRad) * radius).toFixed(2);
  const largeArcFlag = sweepRatio > 0.5 ? 1 : 0;
  return `M10 10 L10 3.6 A${radius} ${radius} 0 ${largeArcFlag} 1 ${endX} ${endY} Z`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function bootstrap(): Promise<void> {
  const appShell = document.querySelector<HTMLElement>('#app');
  const radar2DCanvas = document.querySelector<HTMLCanvasElement>('#radar-2d-canvas');
  const canvas3D = document.querySelector<HTMLCanvasElement>('#radar-canvas');
  const radarChrome = document.querySelector<HTMLElement>('#radar-chrome');
  const ride3DChrome = document.querySelector<HTMLElement>('#ride-3d-chrome');

  const clockPill = document.querySelector<HTMLButtonElement>('#clock-pill');
  const clockText = document.querySelector<HTMLElement>('#clock-text');
  const clockPieWedge = document.querySelector<SVGPathElement>('#clock-pie-wedge');
  const offhoursBanner = document.querySelector<HTMLElement>('#offhours-banner');
  const offhoursPreviewButton = document.querySelector<HTMLButtonElement>('#offhours-preview-btn');
  const offhoursDismissButton = document.querySelector<HTMLButtonElement>('#offhours-dismiss-btn');
  const timelineBar = document.querySelector<HTMLElement>('#timeline-bar');
  const timelineModeLabel = document.querySelector<HTMLElement>('#timeline-mode-label');
  const timelineLiveButton = document.querySelector<HTMLButtonElement>('#timeline-live-btn');
  const timelinePlayButton = document.querySelector<HTMLButtonElement>('#timeline-play-btn');
  const timelinePlayLabel = document.querySelector<HTMLElement>('#timeline-play-label');
  const timelineSpeedButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-timeline-speed]'));
  const timelineSlider = document.querySelector<HTMLInputElement>('#timeline-slider');
  const timelineFootnote = document.querySelector<HTMLElement>('#timeline-footnote');
  const timelinePresetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-timeline-min]'));
  const themeToggleButton = document.querySelector<HTMLButtonElement>('#map-theme-toggle-btn');
  const regionToggleButton = document.querySelector<HTMLButtonElement>('#region-toggle-btn');
  const regionPopover = document.querySelector<HTMLElement>('#region-popover');
  const layersToggleButton = document.querySelector<HTMLButtonElement>('#layers-toggle-btn');
  const layersPopover = document.querySelector<HTMLElement>('#layers-popover');
  const enter3DButton = document.querySelector<HTMLButtonElement>('#enter-3d-btn');
  const mapMode3DButton = document.querySelector<HTMLButtonElement>('#map-mode-3d-btn');
  const quickBason3DButton = document.querySelector<HTMLButtonElement>('#quick-bason-3d-btn');

  const searchInput = document.querySelector<HTMLInputElement>('#radar-search');
  const searchResults = document.querySelector<HTMLElement>('#search-results');
  const nearMeButton = document.querySelector<HTMLButtonElement>('#near-me-btn');
  const radarToast = document.querySelector<HTMLElement>('#radar-toast');
  const hotspotJumpButton = document.querySelector<HTMLButtonElement>('#hotspot-jump-btn');
  const mapZoomInButton = document.querySelector<HTMLButtonElement>('#map-zoom-in');
  const mapZoomOutButton = document.querySelector<HTMLButtonElement>('#map-zoom-out');
  const mapResetButton = document.querySelector<HTMLButtonElement>('#map-reset-btn');

  const exit3DButton = document.querySelector<HTMLButtonElement>('#exit-3d-btn');
  const rideContextTitle = document.querySelector<HTMLElement>('#ride-context-title');
  const rideContextSub = document.querySelector<HTMLElement>('#ride-context-sub');
  const rideShareButton = document.querySelector<HTMLButtonElement>('#ride-share-btn');
  const themeCycleButton = document.querySelector<HTMLButtonElement>('#theme-cycle-btn');
  const rideProgressFill = document.querySelector<HTMLElement>('#ride-progress-fill');
  const rideSpeed = document.querySelector<HTMLElement>('#ride-speed');
  const rideClock = document.querySelector<HTMLElement>('#ride-clock');
  const rideNextStop = document.querySelector<HTMLElement>('#ride-next-stop');
  const rideEta = document.querySelector<HTMLElement>('#ride-eta');
  const rideBoardBusButton = document.querySelector<HTMLButtonElement>('#ride-board-bus-btn');
  const rideFollowToggle = document.querySelector<HTMLButtonElement>('#ride-follow-toggle');
  const rideCameraModesBar = document.querySelector<HTMLElement>('#ride-camera-modes');
  const waitCameraModesBar = document.querySelector<HTMLElement>('#wait-camera-modes');
  const rideAngleButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-ride-mode]'));
  const waitAngleButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wait-mode]'));
  const ridePresetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-preset]'));

  const inspector: InspectorElements = {
    panel: document.querySelector<HTMLElement>('#inspector-panel')!,
    liveryCard: document.querySelector<HTMLElement>('#inspector-livery-card')!,
    chip: document.querySelector<HTMLElement>('#inspector-chip')!,
    metaTag: document.querySelector<HTMLElement>('#inspector-meta-tag')!,
    title: document.querySelector<HTMLElement>('#inspector-title')!,
    subtitle: document.querySelector<HTMLElement>('#inspector-subtitle')!,
    progressSection: document.querySelector<HTMLElement>('#inspector-progress-section')!,
    originLabel: document.querySelector<HTMLElement>('#inspector-origin')!,
    destLabel: document.querySelector<HTMLElement>('#inspector-dest')!,
    progressFill: document.querySelector<HTMLElement>('#inspector-progress-fill')!,
    progressMeta: document.querySelector<HTMLElement>('#inspector-progress-meta')!,
    kpis: document.querySelector<HTMLElement>('#inspector-kpis')!,
    fitRouteButton: document.querySelector<HTMLButtonElement>('#inspector-fit-route')!,
    followButton: document.querySelector<HTMLButtonElement>('#inspector-follow')!,
    ride3DButton: document.querySelector<HTMLButtonElement>('#inspector-ride-3d')!,
    provenance: document.querySelector<HTMLElement>('#inspector-provenance')!,
    tabButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('#inspector-tabs [data-tab]')),
    tabBody: document.querySelector<HTMLElement>('#inspector-tab-body')!,
    backButton: document.querySelector<HTMLButtonElement>('#inspector-back')!,
    shareButton: document.querySelector<HTMLButtonElement>('#inspector-share')!,
    closeButton: document.querySelector<HTMLButtonElement>('#inspector-close')!,
  };

  if (!radar2DCanvas || !canvas3D) return;

  const initialState = parseShareState(window.location.search);
  const urlParams = new URLSearchParams(window.location.search);
  const initial3DPreset = initialState.presetId;

  const [cityRes, ebmsRes, regionRes] = await Promise.all([
    fetch('/data/saigon-city.json'),
    fetch('/data/ebms-routes.json'),
    fetch('/data/hcmc-region.json').catch(() => null),
  ]);
  const cityData = (await cityRes.json()) as CityStaticData;
  const ebmsData = (await ebmsRes.json()) as EbmsStaticData;
  const regionData = regionRes && regionRes.ok ? ((await regionRes.json()) as RegionStaticData) : null;

  const scene = new SaigonRadarScene(canvas3D, cityData, ebmsData, initial3DPreset ?? 'bason');
  scene.attachVisibilityPause();

  const stopRouteIndex = buildStopRouteIndex(ebmsData);
  let pinnedStopIds = new Set<number>(loadPinnedStopIds());
  let currentSelection: SelectedEntity | null = null;
  let activeInspectorTab: InspectorTabId = 'stops';
  let activeStopRouteFilter: string | null = null;
  let isFollowingBus = false;
  let rideTrackingActive = true;
  let activeRideMode: RideCameraMode = 'chase';
  let activeWaitCameraMode: WaitStopCameraMode = 'curb';
  let userLocation: { lat: number; lng: number; x: number; z: number } | null = null;
  let lastAlertedBusPlate: string | null = null;
  let toastTimeoutId: number | null = null;
  let viewMode: ViewMode = urlParams.get('mode') === '3d' || Boolean(initial3DPreset) ? 'ride3d' : 'radar';
  let activePresetId = initial3DPreset ?? 'bason';
  let manualHour: number | null = typeof initialState.hour === 'number' ? initialState.hour : null;
  let lightingModeIndex = 0;
  let shardCount = 5;
  let latestTrafficSummary: CityTrafficSummary = scene.getTrafficSummary();
  let latestHotspots: readonly TrafficHotspot[] = [];
  let nextHotspotCursor = 0;

  const showToast = (message: string) => {
    if (!radarToast) return;
    radarToast.textContent = message;
    radarToast.hidden = false;
    if (toastTimeoutId !== null) {
      window.clearTimeout(toastTimeoutId);
    }
    toastTimeoutId = window.setTimeout(() => {
      radarToast.hidden = true;
    }, 3800);
  };

  const getActiveStopBoard = (): StopArrivalBoard | null => {
    if (currentSelection?.kind !== 'stop') return null;
    return computeStopArrivals(
      currentSelection.stop,
      scene.getActiveBuses(),
      ebmsData,
      stopRouteIndex,
      activeStopRouteFilter,
    );
  };

  const syncShellLayoutClasses = () => {
    appShell?.classList.toggle('is-3d', viewMode === 'ride3d');
    appShell?.classList.toggle('has-inspector', viewMode === 'radar' && !inspector.panel.hidden);
    const rideStripOpen =
      viewMode === 'ride3d' &&
      ((rideCameraModesBar && !rideCameraModesBar.hidden) ||
        (waitCameraModesBar && !waitCameraModesBar.hidden));
    appShell?.classList.toggle('has-ride-strip', Boolean(rideStripOpen));
  };

  const renderCurrentInspector = () => {
    const stopBoard = getActiveStopBoard();
    const walkInfo =
      currentSelection?.kind === 'stop' && userLocation
        ? (() => {
            const distanceMeters = Math.round(
              haversineMeters(
                { lat: userLocation.lat, lng: userLocation.lng },
                { lat: currentSelection.stop.lat, lng: currentSelection.stop.lng },
              ),
            );
            return {
              distanceMeters,
              walkMinutes: Math.max(1, Math.round(distanceMeters / 75)),
            };
          })()
        : null;

    if (
      currentSelection?.kind === 'stop' &&
      stopBoard?.closestArrival &&
      stopBoard.closestArrival.remainingMeters <= 200 &&
      stopBoard.closestArrival.bus.plate !== lastAlertedBusPlate
    ) {
      lastAlertedBusPlate = stopBoard.closestArrival.bus.plate;
      showToast(
        `Route ${stopBoard.closestArrival.bus.routeNo} (${stopBoard.closestArrival.bus.plate}) arriving soon (${Math.round(stopBoard.closestArrival.remainingMeters)} m)`,
      );
    }

    renderInspector(inspector, currentSelection, isFollowingBus, activeInspectorTab, ebmsData, cityData, {
      stopBoard,
      activeStopRouteFilter,
      isPinnedStop: currentSelection?.kind === 'stop' ? pinnedStopIds.has(currentSelection.stop.id) : false,
      userWalkInfo: walkInfo,
    });
    syncShellLayoutClasses();
  };

  if (manualHour !== null) {
    scene.setHourOverride(manualHour);
    const matchedIndex = LIGHTING_MODES.findIndex(
      option => option.hour !== null && Math.abs(option.hour - manualHour!) < 0.35,
    );
    lightingModeIndex = matchedIndex >= 0 ? matchedIndex : 2;
    if (themeCycleButton) {
      themeCycleButton.textContent = matchedIndex >= 0 ? LIGHTING_MODES[matchedIndex].label : `${Math.round(manualHour)}h`;
    }
  }

  let timelineActive = false;
  let timelineMinutes = 7 * 60 + 30;
  let timelinePlaying = false;
  let timelineSpeedMultiplier = 10;
  let timelineBarVisible = false;
  let initialPollFinished = false;
  let offhoursDismissed = false;

  let cachedClockText = '';
  let cachedRideClockText = '';
  let cachedSliderValue = '';
  let cachedModeLabel = '';
  let cachedPlayState = '';
  let cachedSpeedValue = -1;
  let cachedPresetMinute = -999;
  let cachedFootnote = '';
  let cachedOffhoursHidden: boolean | null = null;
  let cachedBarVisible: boolean | null = null;

  const formatShortIctClock = (epochMs: number): string => {
    const vnDate = new Date(epochMs + 7 * 3600 * 1000);
    const hours = String(vnDate.getUTCHours()).padStart(2, '0');
    const minutes = String(vnDate.getUTCMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
  };

  const resolveActiveEpochMs = (): number => {
    if (!timelineActive) return Date.now();
    const vnNow = new Date(Date.now() + 7 * 3600 * 1000);
    const vnMidnightUtcMs =
      Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - 7 * 3600 * 1000;
    return vnMidnightUtcMs + timelineMinutes * 60 * 1000;
  };

  const syncTimelineUi = (activeEpochMs: number) => {
    const normalizedMinutes = ((timelineMinutes % 1440) + 1440) % 1440;
    const roundedMinutes = Math.floor(normalizedMinutes);
    const sliderStepString = (Math.round(normalizedMinutes * 4) / 4).toFixed(2);
    const shortTime = formatShortIctClock(activeEpochMs);
    const clockLabel = timelineActive ? `SIM ${shortTime}` : formatIctClock(activeEpochMs);

    if (clockText && clockLabel !== cachedClockText) {
      cachedClockText = clockLabel;
      clockText.textContent = clockLabel;
    }
    if (shortTime !== cachedModeLabel) {
      if (clockPieWedge) clockPieWedge.setAttribute('d', buildClockPieArcPath(activeEpochMs));
    }
    clockPill?.classList.toggle('is-sim', timelineActive);

    const rideClockLabel = timelineActive ? `SIM ${shortTime} ICT` : `${shortTime} ICT`;
    if (rideClock && rideClockLabel !== cachedRideClockText) {
      cachedRideClockText = rideClockLabel;
      rideClock.textContent = rideClockLabel;
    }
    if (timelineSlider && sliderStepString !== cachedSliderValue) {
      cachedSliderValue = sliderStepString;
      timelineSlider.value = sliderStepString;
    }
    const modeReadout = timelineActive ? `${shortTime} ICT` : 'Live GPS';
    if (timelineModeLabel && modeReadout !== cachedModeLabel) {
      cachedModeLabel = modeReadout;
      timelineModeLabel.textContent = modeReadout;
    }

    timelineLiveButton?.classList.toggle('is-active', !timelineActive);
    const playStateKey = timelineActive && timelinePlaying ? 'Pause' : 'Play';
    if (playStateKey !== cachedPlayState) {
      cachedPlayState = playStateKey;
      timelinePlayButton?.classList.toggle('is-active', timelineActive && timelinePlaying);
      if (timelinePlayLabel) timelinePlayLabel.textContent = playStateKey;
      const playIconSvg = timelinePlayButton?.querySelector('svg');
      if (playIconSvg) {
        playIconSvg.innerHTML =
          playStateKey === 'Pause'
            ? '<rect x="3.5" y="2.5" width="3" height="11" rx="0.8"/><rect x="9.5" y="2.5" width="3" height="11" rx="0.8"/>'
            : '<polygon points="4,2.5 13.5,8 4,13.5" />';
      }
    }

    if (timelineSpeedMultiplier !== cachedSpeedValue) {
      cachedSpeedValue = timelineSpeedMultiplier;
      timelineSpeedButtons.forEach(button => {
        const buttonSpeed = Number.parseInt(button.dataset.timelineSpeed || '0', 10);
        button.classList.toggle('is-active', buttonSpeed === timelineSpeedMultiplier);
      });
    }

    const activePresetKey = timelineActive ? roundedMinutes : -999;
    if (activePresetKey !== cachedPresetMinute) {
      cachedPresetMinute = activePresetKey;
      timelinePresetButtons.forEach(button => {
        const presetMinute = Number.parseInt(button.dataset.timelineMin || '-1', 10);
        button.classList.toggle('is-active', timelineActive && Math.abs(roundedMinutes - presetMinute) <= 2);
      });
    }

    const isCurrentlyOffhours = !isBusOperatingHour(getVietnamTimeParts(activeEpochMs).decimalHour);
    const liveCount = scene.interpolator.count();
    const footnoteText = !timelineActive
      ? (isCurrentlyOffhours || initialPollFinished) && liveCount === 0
        ? 'Off-hours (22:00 to 05:00 ICT)'
        : `${liveCount} live buses active`
      : roundedMinutes / 60 < 5 || roundedMinutes / 60 >= 22
        ? 'Off-hours (22:00 to 05:00 ICT)'
        : 'Buses active 05:00 to 22:00 ICT';
    if (timelineFootnote && footnoteText !== cachedFootnote) {
      cachedFootnote = footnoteText;
      timelineFootnote.textContent = footnoteText;
    }

    if (timelineBar && cachedBarVisible !== timelineBarVisible) {
      cachedBarVisible = timelineBarVisible;
      timelineBar.hidden = !timelineBarVisible;
      clockPill?.setAttribute('aria-expanded', String(timelineBarVisible));
    }

    if (offhoursBanner) {
      const shouldShowOffhours =
        !timelineActive &&
        !timelineBarVisible &&
        !offhoursDismissed &&
        (isCurrentlyOffhours || initialPollFinished) &&
        liveCount === 0 &&
        viewMode === 'radar';
      const nextHidden = !shouldShowOffhours;
      if (cachedOffhoursHidden !== nextHidden) {
        cachedOffhoursHidden = nextHidden;
        offhoursBanner.hidden = nextHidden;
      }
    }
  };

  const applyTimelineState = (refreshTrains = true, forceTrafficRefresh = true) => {
    const activeEpochMs = resolveActiveEpochMs();
    scene.setSimulatedEpochMs(timelineActive ? activeEpochMs : null, forceTrafficRefresh);
    if (timelineActive && viewMode === 'ride3d' && manualHour !== null) {
      manualHour = null;
      scene.setHourOverride(null);
      if (themeCycleButton) themeCycleButton.textContent = 'Timeline';
    }
    if (refreshTrains) {
      const metroState = computeMetroTrainsAtTime(activeEpochMs);
      scene.setMetroTrains(metroState.trains);
    }
    syncTimelineUi(activeEpochMs);
  };

  const refreshClockPills = () => {
    if (!timelineActive) {
      syncTimelineUi(Date.now());
    }
  };
  refreshClockPills();
  window.setInterval(refreshClockPills, 15000);

  const syncPresetButtons = (activeId: string | null) => {
    ridePresetButtons.forEach(button => button.classList.toggle('is-active', button.dataset.preset === activeId));
  };

  const syncRideAngleButtons = (mode: RideCameraMode) => {
    rideAngleButtons.forEach(button => button.classList.toggle('is-active', button.dataset.rideMode === mode));
  };

  const syncWaitAngleButtons = (mode: WaitStopCameraMode) => {
    waitAngleButtons.forEach(button => button.classList.toggle('is-active', button.dataset.waitMode === mode));
  };

  const updateRideDock = () => {
    if (viewMode !== 'ride3d') return;
    if (currentSelection?.kind === 'stop') {
      const { stop } = currentSelection;
      const stopBoard = getActiveStopBoard();
      const closestArrival = stopBoard?.closestArrival ?? null;
      const totalServiced = stopBoard?.servingRoutes.length ?? 0;

      if (rideContextTitle) rideContextTitle.textContent = `Waiting / ${stop.name}`;
      if (rideContextSub) {
        rideContextSub.textContent =
          totalServiced > 0 ? `${totalServiced} routes / ${stop.street || 'HCMC'}` : stop.street || 'Bus Stop';
      }

      if (closestArrival) {
        const fillPct = Math.max(10, Math.min(100, Math.round((1 - Math.min(3000, closestArrival.remainingMeters) / 3000) * 100)));
        const etaMinutes = Math.max(1, Math.round(closestArrival.etaSeconds / 60));
        if (rideProgressFill) rideProgressFill.style.width = `${fillPct}%`;
        if (rideSpeed) rideSpeed.textContent = `Route ${closestArrival.bus.routeNo} (${closestArrival.bus.plate})`;
        if (rideNextStop) {
          rideNextStop.textContent =
            closestArrival.remainingMeters <= 200
              ? `Arriving soon (${Math.round(closestArrival.remainingMeters)} m)`
              : `${closestArrival.remainingMeters} m / ${closestArrival.stopsAway} ${closestArrival.stopsAway === 1 ? 'stop' : 'stops'} away`;
        }
        if (rideEta) {
          rideEta.textContent = closestArrival.remainingMeters <= 200 ? 'Ready to board' : `About ${etaMinutes} min`;
        }
        if (rideBoardBusButton) {
          rideBoardBusButton.hidden = false;
          rideBoardBusButton.dataset.boardPlate = closestArrival.bus.plate;
        }
      } else {
        if (rideProgressFill) rideProgressFill.style.width = '18%';
        if (rideSpeed) rideSpeed.textContent = 'Waiting for bus';
        if (rideNextStop) rideNextStop.textContent = stop.name;
        if (rideEta) rideEta.textContent = '3D shelter view';
        if (rideBoardBusButton) {
          rideBoardBusButton.hidden = true;
          delete rideBoardBusButton.dataset.boardPlate;
        }
      }

      if (rideCameraModesBar) rideCameraModesBar.hidden = true;
      if (waitCameraModesBar) waitCameraModesBar.hidden = false;
      if (rideFollowToggle) rideFollowToggle.hidden = true;

      const lookPoint = closestArrival
        ? { x: closestArrival.bus.x, z: closestArrival.bus.z }
        : resolveStopApproachPoint(stop, stopRouteIndex);
      scene.cameraRig.setWaitStopTarget({
        stopX: stop.x,
        stopY: 0.14,
        stopZ: stop.z,
        lookAtX: lookPoint.x,
        lookAtZ: lookPoint.z,
        mode: activeWaitCameraMode,
      });
      return;
    }

    if (rideBoardBusButton) rideBoardBusButton.hidden = true;
    if (waitCameraModesBar) waitCameraModesBar.hidden = true;

    if (currentSelection?.kind === 'bus') {
      const liveBus = scene.getActiveBusByPlate(currentSelection.bus.plate) ?? currentSelection.bus;
      const route = ebmsData.routes.find(item => item.routeId === liveBus.routeId);
      const variant = route?.vars.find(item => item.varId === liveBus.varId) ?? route?.vars[0];
      const totalMeters = variant?.distanceMeters || 1000;
      const progressPct = Math.max(0, Math.min(100, Math.round((liveBus.distAlongRoute / totalMeters) * 100)));

      if (rideContextTitle) rideContextTitle.textContent = `Route ${liveBus.routeNo} / ${liveBus.plate}`;
      if (rideContextSub) rideContextSub.textContent = variant?.shortName || currentSelection.routeName;
      if (rideProgressFill) rideProgressFill.style.width = `${progressPct}%`;
      if (rideSpeed) rideSpeed.textContent = `≈${Math.round(liveBus.speedKmh)} km/h`;
      if (rideNextStop) rideNextStop.textContent = liveBus.nextStopName || 'In transit';
      if (rideEta) {
        const mins = Math.max(1, Math.round(liveBus.etaSec / 60));
        rideEta.textContent = liveBus.etaSec <= 20 ? 'Arriving' : `Next stop / ${mins} min`;
      }
      if (rideCameraModesBar) rideCameraModesBar.hidden = false;
      if (rideFollowToggle) rideFollowToggle.hidden = false;
      if (rideTrackingActive) {
        const busY = 0.25;
        scene.cameraRig.setRideTarget(
          { x: liveBus.x, y: busY, z: liveBus.z, headingRad: liveBus.headingRad },
          activeRideMode,
        );
      }
      return;
    }

    if (currentSelection?.kind === 'metro') {
      const liveTrain = scene.getActiveTrainById(currentSelection.train.id) ?? currentSelection.train;
      if (rideContextTitle) rideContextTitle.textContent = `Metro ${liveTrain.code}`;
      if (rideContextSub) rideContextSub.textContent = liveTrain.directionLabel;
      if (rideProgressFill) rideProgressFill.style.width = `${Math.round(liveTrain.progress * 100)}%`;
      if (rideSpeed) rideSpeed.textContent = `≈${Math.round(liveTrain.speedKmh)} km/h`;
      if (rideNextStop) rideNextStop.textContent = liveTrain.nextStopName;
      if (rideEta) {
        const mins = Math.max(1, Math.round(liveTrain.etaSec / 60));
        rideEta.textContent = `Next station / ${mins} min`;
      }
      if (rideCameraModesBar) rideCameraModesBar.hidden = false;
      if (rideFollowToggle) rideFollowToggle.hidden = false;
      if (rideTrackingActive) {
        scene.cameraRig.setRideTarget(
          { x: liveTrain.x, y: 0.96, z: liveTrain.z, headingRad: liveTrain.headingRad },
          activeRideMode,
        );
      }
      return;
    }

    const activePreset = ridePresetButtons.find(button => button.dataset.preset === activePresetId);
    const activeLightingLabel = LIGHTING_MODES[lightingModeIndex]?.label ?? 'Evening';
    const lightingSubtitle =
      timelineActive && manualHour === null
        ? `Timeline ${formatShortIctClock(resolveActiveEpochMs())} ICT`
        : activeLightingLabel === 'Day'
        ? 'Daylight 3D'
        : activeLightingLabel === 'Night'
        ? 'Midnight 3D'
        : activeLightingLabel === 'Live'
        ? 'Live ICT 3D'
        : 'Golden Hour 3D';
    if (rideContextTitle) rideContextTitle.textContent = activePreset?.textContent?.trim() || 'Saigon Radar 3D';
    if (rideContextSub) rideContextSub.textContent = lightingSubtitle;
    if (rideProgressFill) rideProgressFill.style.width = '100%';
    const activeBusCount = timelineActive ? scene.getActiveBuses().length : scene.interpolator.count();
    const busCountLabel = timelineActive ? `${activeBusCount} sim buses` : `${activeBusCount} live buses`;
    if (rideSpeed) {
      rideSpeed.textContent = latestTrafficSummary.averageSpeedKmh > 0
        ? `Avg ${latestTrafficSummary.averageSpeedKmh} km/h`
        : busCountLabel;
    }
    if (rideNextStop) rideNextStop.textContent = busCountLabel;
    if (rideEta) rideEta.textContent = 'Free 3D camera';
    if (rideCameraModesBar) rideCameraModesBar.hidden = true;
    if (rideFollowToggle) rideFollowToggle.hidden = true;
    syncShellLayoutClasses();
  };

  const applyViewMode = (nextMode: ViewMode, targetPresetId?: string) => {
    viewMode = nextMode;
    const is3D = nextMode === 'ride3d';
    radar2DCanvas.hidden = is3D;
    if (radarChrome) radarChrome.hidden = is3D;
    canvas3D.hidden = !is3D;
    if (ride3DChrome) ride3DChrome.hidden = !is3D;

    if (is3D) {
      inspector.panel.hidden = true;
      scene.setRender3DEnabled(true);
      if (timelineActive) {
        manualHour = null;
        scene.setHourOverride(null);
        if (themeCycleButton) themeCycleButton.textContent = 'Timeline';
      } else if (manualHour === null) {
        scene.setHourOverride(17.8);
        if (themeCycleButton) themeCycleButton.textContent = 'Evening';
      }
      if (currentSelection?.kind === 'route') {
        const selectedRouteId = currentSelection.route.routeId;
        const firstBusOnRoute = scene.getActiveBuses().find(bus => bus.routeId === selectedRouteId);
        if (firstBusOnRoute) {
          scene.selectBusByPlate(firstBusOnRoute.plate, false);
        }
      }
      if (currentSelection?.kind === 'stop') {
        syncPresetButtons(null);
        syncWaitAngleButtons(activeWaitCameraMode);
      } else if (currentSelection?.kind === 'bus' || currentSelection?.kind === 'metro') {
        rideTrackingActive = true;
        syncPresetButtons(null);
      } else {
        const chosenPreset = targetPresetId ?? activePresetId ?? 'bason';
        activePresetId = chosenPreset;
        scene.cameraRig.setRideTarget(null);
        scene.cameraRig.setWaitStopTarget(null);
        scene.cameraRig.flyToPreset(chosenPreset);
        syncPresetButtons(chosenPreset);
      }
      updateRideDock();
    } else {
      scene.setRender3DEnabled(false);
      scene.cameraRig.setRideTarget(null);
      scene.cameraRig.setWaitStopTarget(null);
      renderCurrentInspector();
      if (currentSelection?.kind === 'bus') {
        radar2D.flyToPoint(currentSelection.bus.x, currentSelection.bus.z, 3.6);
      } else if (currentSelection?.kind === 'metro') {
        radar2D.flyToPoint(currentSelection.train.x, currentSelection.train.z, 3.2);
      } else if (currentSelection?.kind === 'stop') {
        radar2D.flyToPoint(currentSelection.stop.x, currentSelection.stop.z, 4.2);
      }
    }
    syncShellLayoutClasses();
    syncTimelineUi(resolveActiveEpochMs());
  };

  const selectStopAndWait = (stopId: number, flyToMap = true) => {
    activeStopRouteFilter = null;
    activeInspectorTab = 'stops';
    lastAlertedBusPlate = null;
    scene.selectStopById(stopId, false);
    const stop = ebmsData.stops[String(stopId)];
    if (stop && flyToMap && viewMode === 'radar') {
      radar2D.flyToPoint(stop.x, stop.z, 4.2);
    }
  };

  const radar2D = new TacticalRadar2D(
    radar2DCanvas,
    cityData,
    ebmsData,
    picked => {
      if (!picked) {
        scene.selectBusByPlate(null);
        currentSelection = null;
        isFollowingBus = false;
        renderCurrentInspector();
        return;
      }
      if (picked.kind === 'bus') {
        scene.selectBusByPlate(picked.plate, false);
        const hit = scene.getActiveBusByPlate(picked.plate);
        if (hit) radar2D.flyToPoint(hit.x, hit.z, Math.max(3.2, 3.4));
      } else if (picked.kind === 'metro') {
        scene.selectMetroById(picked.trainId, false);
        const train = scene.getActiveTrainById(picked.trainId);
        if (train) radar2D.flyToPoint(train.x, train.z, 3.0);
      } else if (picked.kind === 'stop') {
        selectStopAndWait(picked.stopId, false);
      } else {
        scene.selectHotspotById(picked.hotspotId, false);
      }
    },
    () => {
      if (isFollowingBus) {
        isFollowingBus = false;
        renderCurrentInspector();
      }
    },
    regionData,
  );

  let activeRadarTheme: RadarThemeMode = (() => {
    try {
      return window.localStorage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  })();

  const applyRadarTheme = (nextTheme: RadarThemeMode) => {
    activeRadarTheme = nextTheme;
    document.documentElement.dataset.theme = nextTheme;
    radar2D.setTheme(nextTheme);
    if (themeToggleButton) {
      themeToggleButton.innerHTML = nextTheme === 'dark' ? SUN_ICON_SVG : MOON_ICON_SVG;
      const actionLabel = nextTheme === 'dark' ? 'Switch to Paper Day theme' : 'Switch to Night Ink theme';
      themeToggleButton.setAttribute('aria-label', actionLabel);
      themeToggleButton.setAttribute('title', actionLabel);
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  };
  applyRadarTheme(activeRadarTheme);

  themeToggleButton?.addEventListener('click', () => {
    applyRadarTheme(activeRadarTheme === 'dark' ? 'light' : 'dark');
  });

  scene.onBeforeFrame = deltaSeconds => {
    if (!timelineActive || !timelinePlaying) return;
    timelineMinutes = (timelineMinutes + deltaSeconds * (timelineSpeedMultiplier / 60)) % 1440;
    const activeEpochMs = resolveActiveEpochMs();
    scene.setSimulatedEpochMs(activeEpochMs, false);
    if (viewMode === 'ride3d' && manualHour !== null) {
      manualHour = null;
      scene.setHourOverride(null);
      if (themeCycleButton) themeCycleButton.textContent = 'Timeline';
    }
    const metroState = computeMetroTrainsAtTime(activeEpochMs);
    scene.setMetroTrains(metroState.trains);
    syncTimelineUi(activeEpochMs);
  };

  scene.onLiveFrame = frame => {
    if (viewMode === 'radar') {
      const stopBoard = getActiveStopBoard();
      radar2D.renderFrame(
        {
          buses: frame.buses,
          trains: frame.trains,
          trafficRibbons: frame.trafficRibbons,
          hotspots: frame.hotspots,
          selection: currentSelection,
          layers: frame.layers,
          selectedRouteId: currentSelection?.kind === 'route' ? currentSelection.route.routeId : null,
          selectedRouteVariantId: currentSelection?.kind === 'bus' ? currentSelection.bus.varId : null,
          followPlate: isFollowingBus && currentSelection?.kind === 'bus' ? currentSelection.bus.plate : null,
          stopArrivals: stopBoard?.arrivals,
          pinnedStopIds,
          userLocation,
        },
        frame.deltaSeconds,
      );
    } else {
      updateRideDock();
    }
  };

  scene.onSelect = selection => {
    currentSelection = selection;
    if (!selection || selection.kind !== 'bus') {
      isFollowingBus = false;
    }
    if (viewMode === 'radar') {
      renderCurrentInspector();
    } else {
      updateRideDock();
    }
  };

  const updateTelemetryText = () => {
    const hotspotCount = latestHotspots.length;
    if (hotspotJumpButton) {
      hotspotJumpButton.hidden = hotspotCount === 0;
      hotspotJumpButton.textContent = `Congestion (${hotspotCount})`;
    }
  };

  scene.onTrafficUpdate = (summary, hotspots) => {
    latestTrafficSummary = summary;
    latestHotspots = hotspots;
    updateTelemetryText();
  };

  // Start rendering loop immediately and honor initial URL mode
  applyViewMode(viewMode, initial3DPreset ?? 'bason');
  scene.start();

  if (initialState.stopId && ebmsData.stops[String(initialState.stopId)]) {
    selectStopAndWait(initialState.stopId, true);
  } else if (initialState.routeNo) {
    const foundRoute = ebmsData.routes.find(
      route => route.routeNo.toLowerCase() === initialState.routeNo?.toLowerCase(),
    );
    if (foundRoute) {
      scene.setSelectedRoute(foundRoute.routeId, false);
      currentSelection = { kind: 'route', route: foundRoute };
      renderCurrentInspector();
      if (foundRoute.vars[0]?.flatXZ.length >= 4) {
        radar2D.fitPolylineBounds(foundRoute.vars[0].flatXZ);
      }
    }
  }

  // Metro Line 1 deterministic timetable refresh every 1s
  const refreshMetro = () => {
    const state = computeMetroTrainsAtTime(resolveActiveEpochMs());
    scene.setMetroTrains(state.trains);
  };
  refreshMetro();
  window.setInterval(refreshMetro, 1000);

  // Fetch all shards at startup, then poll one shard every 3.5s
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
        const hit =
          scene.getActiveBuses().find(bus => bus.plate.toLowerCase() === pendingInitialBusSelect?.toLowerCase()) ??
          payload.buses.find(bus => bus.plate.toLowerCase() === pendingInitialBusSelect?.toLowerCase());
        if (hit) {
          scene.selectBusByPlate(hit.plate, viewMode === 'ride3d');
          if (viewMode === 'radar') {
            radar2D.flyToPoint(hit.x, hit.z, 3.6);
          }
          pendingInitialBusSelect = null;
        }
      }
    } catch {
      // Retry next poll interval
    }
  }

  async function pollTraffic(): Promise<void> {
    try {
      const response = await fetch('/api/traffic');
      if (!response.ok) return;
      const payload = (await response.json()) as TrafficApiResponse;
      scene.setTrafficSegments(payload.segments ?? []);
    } catch {
      // Ignore transient traffic errors
    }
  }

  try {
    const metaRes = await fetch('/api/meta');
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as { shardCount: number };
      shardCount = meta.shardCount || shardCount;
    }
  } catch {
    // Keep default shardCount
  }

  Promise.all(Array.from({ length: shardCount }, (_, index) => pollShard(index))).then(() => {
    initialPollFinished = true;
    scene.markTrafficDirty();
    updateTelemetryText();
    syncTimelineUi(resolveActiveEpochMs());
  });
  void pollTraffic();

  window.setInterval(() => {
    if (document.hidden) return;
    void pollShard(nextShard);
    nextShard = (nextShard + 1) % shardCount;
  }, 2200);

  window.setInterval(() => {
    if (document.hidden) return;
    void pollTraffic();
  }, 60000);

  // 2D Overview controls
  mapZoomInButton?.addEventListener('click', () => radar2D.zoomBy(1.42));
  mapZoomOutButton?.addEventListener('click', () => radar2D.zoomBy(0.7));
  mapResetButton?.addEventListener('click', () => radar2D.resetView());
  enter3DButton?.addEventListener('click', () => applyViewMode('ride3d', 'bason'));
  mapMode3DButton?.addEventListener('click', () => applyViewMode('ride3d', 'bason'));
  quickBason3DButton?.addEventListener('click', () => applyViewMode('ride3d', 'bason'));

  const toggleReplayBar = () => {
    if (!timelineActive) {
      const vnParts = new Date(Date.now() + 7 * 3600 * 1000);
      const currentMinute = vnParts.getUTCHours() * 60 + vnParts.getUTCMinutes();
      timelineMinutes = currentMinute >= 5 * 60 && currentMinute < 22 * 60 ? currentMinute : 7 * 60 + 30;
      timelineActive = true;
      timelinePlaying = true;
      timelineBarVisible = true;
      applyTimelineState(true, true);
      return;
    }
    timelineBarVisible = !timelineBarVisible;
    syncTimelineUi(resolveActiveEpochMs());
  };

  clockPill?.addEventListener('click', event => {
    event.stopPropagation();
    toggleReplayBar();
  });

  rideClock?.addEventListener('click', event => {
    event.stopPropagation();
    toggleReplayBar();
  });

  timelineSlider?.addEventListener('input', () => {
    timelineActive = true;
    timelineBarVisible = true;
    timelineMinutes = Number.parseFloat(timelineSlider.value) || 0;
    applyTimelineState(true, true);
  });

  timelineLiveButton?.addEventListener('click', () => {
    timelineActive = false;
    timelinePlaying = false;
    timelineBarVisible = false;
    applyTimelineState(true, true);
  });

  timelinePlayButton?.addEventListener('click', () => {
    if (!timelineActive) {
      const vnParts = new Date(Date.now() + 7 * 3600 * 1000);
      const currentMinute = vnParts.getUTCHours() * 60 + vnParts.getUTCMinutes();
      timelineMinutes = currentMinute >= 5 * 60 && currentMinute < 22 * 60 ? currentMinute : 7 * 60 + 30;
      timelineActive = true;
      timelinePlaying = true;
      timelineBarVisible = true;
    } else {
      timelinePlaying = !timelinePlaying;
    }
    applyTimelineState(true, true);
  });

  timelineSpeedButtons.forEach(button => {
    button.addEventListener('click', () => {
      const nextSpeed = Number.parseInt(button.dataset.timelineSpeed || '10', 10);
      timelineSpeedMultiplier = Number.isFinite(nextSpeed) && nextSpeed > 0 ? nextSpeed : 10;
      if (!timelineActive) {
        timelineActive = true;
        timelinePlaying = true;
        timelineBarVisible = true;
        applyTimelineState(true, true);
        return;
      }
      syncTimelineUi(resolveActiveEpochMs());
    });
  });

  timelinePresetButtons.forEach(button => {
    button.addEventListener('click', () => {
      const presetMinute = Number.parseInt(button.dataset.timelineMin || '450', 10);
      timelineActive = true;
      timelineMinutes = presetMinute;
      timelinePlaying = true;
      timelineBarVisible = true;
      applyTimelineState(true, true);
    });
  });

  offhoursPreviewButton?.addEventListener('click', event => {
    event.stopPropagation();
    timelineActive = true;
    timelineMinutes = 7 * 60 + 30;
    timelinePlaying = true;
    timelineBarVisible = true;
    applyTimelineState(true, true);
  });

  offhoursDismissButton?.addEventListener('click', () => {
    offhoursDismissed = true;
    syncTimelineUi(resolveActiveEpochMs());
  });

  regionToggleButton?.addEventListener('click', event => {
    event.stopPropagation();
    if (!regionPopover) return;
    if (layersPopover) layersPopover.hidden = true;
    const nextHidden = !regionPopover.hidden;
    regionPopover.hidden = nextHidden;
    regionToggleButton.setAttribute('aria-expanded', String(!nextHidden));
  });

  document.querySelectorAll<HTMLButtonElement>('#region-popover [data-region]').forEach(button => {
    button.addEventListener('click', () => {
      const regionId = button.dataset.region ?? 'trung-tam';
      document.querySelectorAll<HTMLButtonElement>('#region-popover [data-region]').forEach(chip => {
        chip.classList.toggle('is-active', chip === button);
      });
      radar2D.flyToRegion(regionId);
      if (regionPopover) regionPopover.hidden = true;
      regionToggleButton?.setAttribute('aria-expanded', 'false');
    });
  });

  layersToggleButton?.addEventListener('click', event => {
    event.stopPropagation();
    if (!layersPopover) return;
    if (regionPopover) regionPopover.hidden = true;
    const nextHidden = !layersPopover.hidden;
    layersPopover.hidden = nextHidden;
    layersToggleButton.setAttribute('aria-expanded', String(!nextHidden));
  });

  document.querySelectorAll<HTMLButtonElement>('#layers-popover [data-layer]').forEach(button => {
    button.addEventListener('click', () => {
      const layer = button.dataset.layer as 'buses' | 'metro' | 'traffic' | 'stops';
      const active = !button.classList.contains('is-active');
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      scene.setLayers({ [layer]: active });
    });
  });

  hotspotJumpButton?.addEventListener('click', () => {
    if (latestHotspots.length === 0) return;
    const hotspot = latestHotspots[nextHotspotCursor % latestHotspots.length];
    nextHotspotCursor = (nextHotspotCursor + 1) % latestHotspots.length;
    scene.selectHotspotById(hotspot.id, false);
    radar2D.flyToPoint(hotspot.x, hotspot.z, 4.2);
  });

  // Search box
  let currentMatches: SearchMatch[] = [];
  const closeSearch = () => {
    if (searchResults) {
      searchResults.hidden = true;
      searchResults.innerHTML = '';
    }
  };

  const renderSearchQuickPicks = () => {
    if (!searchResults) return;
    const pinnedStops = Array.from(pinnedStopIds)
      .map(id => ebmsData.stops[String(id)])
      .filter((stop): stop is NonNullable<typeof stop> => Boolean(stop));
    const nearbyStops = userLocation ? findNearestStops(userLocation.lat, userLocation.lng, ebmsData.stops, 4).map(item => item.stop) : [];
    const centralFallbackStops = Object.values(ebmsData.stops)
      .filter(stop => stop.x >= -220 && stop.x <= 220 && stop.z >= -160 && stop.z <= 160)
      .sort((left, right) => right.routes.length - left.routes.length)
      .slice(0, 6);

    const seenStopIds = new Set<number>();
    const quickStops: Array<{ stop: (typeof centralFallbackStops)[number]; tag: string }> = [];
    for (const stop of pinnedStops) {
      if (seenStopIds.has(stop.id)) continue;
      seenStopIds.add(stop.id);
      quickStops.push({ stop, tag: 'Pinned' });
    }
    for (const stop of nearbyStops) {
      if (seenStopIds.has(stop.id)) continue;
      seenStopIds.add(stop.id);
      quickStops.push({ stop, tag: 'Nearby' });
    }
    for (const stop of centralFallbackStops) {
      if (quickStops.length >= 7) break;
      if (seenStopIds.has(stop.id)) continue;
      seenStopIds.add(stop.id);
      quickStops.push({ stop, tag: 'Central' });
    }

    currentMatches = quickStops.map(item => ({
      kind: 'stop',
      stop: item.stop,
      label: `Wait at / ${item.stop.name}`,
      meta: item.tag,
    }));
    if (currentMatches.length === 0) {
      closeSearch();
      return;
    }
    searchResults.hidden = false;
    searchResults.innerHTML = currentMatches
      .map(
        (item, index) =>
          `<button type="button" class="search-result-item" data-match-index="${index}"><span>${escapeHtml(item.label)}</span><span class="search-result-meta">${escapeHtml(item.meta)}</span></button>`,
      )
      .join('');
  };

  searchInput?.addEventListener('focus', () => {
    if (!searchInput.value.trim()) {
      renderSearchQuickPicks();
    }
  });

  searchInput?.addEventListener('input', () => {
    const query = searchInput.value.trim();
    if (!query || !searchResults) {
      renderSearchQuickPicks();
      return;
    }
    const liveBuses = scene.getActiveBuses();
    currentMatches = queryRadarSearch(query, ebmsData, liveBuses, 10);
    if (currentMatches.length === 0) {
      searchResults.hidden = false;
      searchResults.innerHTML = '<div class="search-result-item"><span>No matching routes, stops, or plates found.</span></div>';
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
      scene.selectBusByPlate(match.bus.plate, false);
      radar2D.flyToPoint(match.bus.x, match.bus.z, 3.6);
    } else if (match.kind === 'route') {
      scene.selectBusByPlate(null);
      scene.setSelectedRoute(match.route.routeId, false);
      currentSelection = { kind: 'route', route: match.route };
      renderCurrentInspector();
      if (match.route.vars[0]?.flatXZ.length >= 4) {
        radar2D.fitPolylineBounds(match.route.vars[0].flatXZ);
      }
    } else {
      selectStopAndWait(match.stop.id, true);
    }
  });

  nearMeButton?.addEventListener('click', () => {
    const openCentralFallbackStop = (notice: string) => {
      const centralStops = Object.values(ebmsData.stops)
        .filter(stop => stop.x >= -260 && stop.x <= 240 && stop.z >= -180 && stop.z <= 180)
        .sort((left, right) => right.routes.length - left.routes.length);
      const preferred = centralStops[0] ?? Object.values(ebmsData.stops)[0];
      if (preferred) {
        selectStopAndWait(preferred.id, true);
        showToast(notice);
      }
    };

    if (!navigator.geolocation) {
      openCentralFallbackStop('GPS is unavailable in this browser, opening central stop.');
      return;
    }

    nearMeButton.disabled = true;
    showToast('Locating your position...');
    navigator.geolocation.getCurrentPosition(
      position => {
        nearMeButton.disabled = false;
        const lat = position.coords.latitude;
        const lng = position.coords.longitude;
        const worldPoint = latLngToWorld(lat, lng);
        const insideMappedSaigon =
          worldPoint.x >= -4900 && worldPoint.x <= 9600 && worldPoint.z >= -8400 && worldPoint.z <= 5800;
        if (!insideMappedSaigon) {
          openCentralFallbackStop('Location is outside the coverage area, opening central stop.');
          return;
        }
        userLocation = { lat, lng, x: worldPoint.x, z: worldPoint.z };
        const nearest = findNearestStops(lat, lng, ebmsData.stops, 1)[0];
        if (nearest) {
          selectStopAndWait(nearest.stop.id, true);
          showToast(`Nearest stop: ${nearest.stop.name} (${nearest.distanceMeters} m)`);
        }
      },
      () => {
        nearMeButton.disabled = false;
        openCentralFallbackStop('GPS permission declined, opening central stop.');
      },
      { enableHighAccuracy: true, timeout: 5500, maximumAge: 60000 },
    );
  });

  document.addEventListener('click', event => {
    const target = event.target as Node;
    if (searchResults && !searchResults.hidden && !searchResults.contains(target) && target !== searchInput) {
      closeSearch();
    }
    if (
      layersPopover &&
      !layersPopover.hidden &&
      !layersPopover.contains(target) &&
      target !== layersToggleButton
    ) {
      layersPopover.hidden = true;
      layersToggleButton?.setAttribute('aria-expanded', 'false');
    }
    if (
      regionPopover &&
      !regionPopover.hidden &&
      !regionPopover.contains(target) &&
      target !== regionToggleButton
    ) {
      regionPopover.hidden = true;
      regionToggleButton?.setAttribute('aria-expanded', 'false');
    }
  });

  // Left Inspector actions & tabs
  const clearSelection = () => {
    scene.selectBusByPlate(null);
    currentSelection = null;
    activeStopRouteFilter = null;
    isFollowingBus = false;
    renderCurrentInspector();
  };

  inspector.backButton.addEventListener('click', clearSelection);
  inspector.closeButton.addEventListener('click', clearSelection);

  inspector.fitRouteButton.addEventListener('click', () => {
    if (currentSelection?.kind === 'stop') {
      pinnedStopIds = new Set(togglePinnedStopId(currentSelection.stop.id));
      const isNowPinned = pinnedStopIds.has(currentSelection.stop.id);
      showToast(isNowPinned ? `Pinned stop ${currentSelection.stop.name}` : `Unpinned stop ${currentSelection.stop.name}`);
      renderCurrentInspector();
      return;
    }
    if (currentSelection?.kind === 'bus') {
      const busSelection = currentSelection.bus;
      const matchedRoute = ebmsData.routes.find(item => item.routeId === busSelection.routeId);
      const variant = matchedRoute?.vars.find(item => item.varId === busSelection.varId) ?? matchedRoute?.vars[0];
      if (variant) radar2D.fitPolylineBounds(variant.flatXZ);
    } else if (currentSelection?.kind === 'route') {
      const variant = currentSelection.route.vars[0];
      if (variant) radar2D.fitPolylineBounds(variant.flatXZ);
    } else if (currentSelection?.kind === 'metro') {
      radar2D.fitPolylineBounds(getMetroWorldTrack().flatXZ);
    }
  });

  inspector.followButton.addEventListener('click', () => {
    if (currentSelection?.kind === 'stop') {
      radar2D.flyToPoint(currentSelection.stop.x, currentSelection.stop.z, 4.4);
      return;
    }
    if (currentSelection?.kind !== 'bus') return;
    isFollowingBus = !isFollowingBus;
    renderCurrentInspector();
  });

  inspector.ride3DButton.addEventListener('click', () => applyViewMode('ride3d'));

  for (const tabButton of inspector.tabButtons) {
    tabButton.addEventListener('click', () => {
      const nextTab = tabButton.dataset.tab as InspectorTabId;
      if (!nextTab) return;
      activeInspectorTab = nextTab;
      renderCurrentInspector();
    });
  }

  inspector.tabBody.addEventListener('click', event => {
    const target = event.target as HTMLElement;
    const stopWaitTrigger = target.closest<HTMLElement>('[data-wait-stop-id]');
    if (stopWaitTrigger) {
      const parsedId = Number.parseInt(stopWaitTrigger.dataset.waitStopId || '', 10);
      if (Number.isInteger(parsedId) && parsedId > 0) {
        selectStopAndWait(parsedId, true);
      }
      return;
    }

    const filterChip = target.closest<HTMLElement>('[data-stop-route-filter]');
    if (filterChip && currentSelection?.kind === 'stop') {
      const filterValue = filterChip.dataset.stopRouteFilter || 'all';
      activeStopRouteFilter = filterValue === 'all' ? null : filterValue;
      renderCurrentInspector();
      return;
    }

    const arrivalTrigger = target.closest<HTMLElement>('[data-board-bus-plate]');
    if (arrivalTrigger) {
      const plate = arrivalTrigger.dataset.boardBusPlate;
      if (plate) {
        scene.selectBusByPlate(plate, false);
        const bus = scene.getActiveBusByPlate(plate);
        if (bus) radar2D.flyToPoint(bus.x, bus.z, 3.8);
      }
      return;
    }

    const openRouteChip = target.closest<HTMLElement>('[data-open-route-id]');
    if (openRouteChip) {
      const routeId = Number.parseInt(openRouteChip.dataset.openRouteId || '', 10);
      const foundRoute = ebmsData.routes.find(route => route.routeId === routeId);
      if (foundRoute) {
        scene.selectBusByPlate(null);
        scene.setSelectedRoute(foundRoute.routeId, false);
        currentSelection = { kind: 'route', route: foundRoute };
        activeInspectorTab = 'stops';
        renderCurrentInspector();
        if (foundRoute.vars[0]?.flatXZ.length >= 4) {
          radar2D.fitPolylineBounds(foundRoute.vars[0].flatXZ);
        }
      }
    }
  });

  const copyShareLink = async (button: HTMLButtonElement | null) => {
    const shareUrl = buildShareUrl(window.location.origin, window.location.pathname, {
      busPlate: currentSelection?.kind === 'bus' ? currentSelection.bus.plate : undefined,
      routeNo: currentSelection?.kind === 'route' ? currentSelection.route.routeNo : undefined,
      stopId: currentSelection?.kind === 'stop' ? currentSelection.stop.id : undefined,
      presetId: viewMode === 'ride3d' && currentSelection?.kind !== 'stop' ? activePresetId : undefined,
      hour: manualHour ?? undefined,
    });
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast('Share link copied.');
      if (button) {
        const previousLabel = button.getAttribute('aria-label') || '';
        button.setAttribute('aria-label', 'Link copied');
        window.setTimeout(() => button.setAttribute('aria-label', previousLabel), 1500);
      }
    } catch {
      window.history.replaceState(null, '', shareUrl);
    }
  };

  inspector.shareButton.addEventListener('click', () => void copyShareLink(inspector.shareButton));
  rideShareButton?.addEventListener('click', () => void copyShareLink(rideShareButton));

  // Mode 2: 3D Ride chrome controls
  exit3DButton?.addEventListener('click', () => applyViewMode('radar'));

  themeCycleButton?.addEventListener('click', () => {
    lightingModeIndex = (lightingModeIndex + 1) % LIGHTING_MODES.length;
    const mode = LIGHTING_MODES[lightingModeIndex];
    manualHour = mode.hour;
    scene.setHourOverride(mode.hour);
    themeCycleButton.textContent = mode.label;
    updateRideDock();
  });

  ridePresetButtons.forEach(button => {
    button.addEventListener('click', () => {
      const presetId = button.dataset.preset ?? 'bason';
      activePresetId = presetId;
      rideTrackingActive = false;
      scene.cameraRig.setRideTarget(null);
      scene.cameraRig.setWaitStopTarget(null);
      scene.cameraRig.flyToPreset(presetId);
      syncPresetButtons(presetId);
      updateRideDock();
    });
  });

  rideAngleButtons.forEach(button => {
    button.addEventListener('click', () => {
      const mode = (button.dataset.rideMode as RideCameraMode) || 'chase';
      activeRideMode = mode;
      rideTrackingActive = true;
      scene.cameraRig.setRideMode(mode);
      syncRideAngleButtons(mode);
      updateRideDock();
    });
  });

  waitAngleButtons.forEach(button => {
    button.addEventListener('click', () => {
      const mode = (button.dataset.waitMode as WaitStopCameraMode) || 'curb';
      activeWaitCameraMode = mode;
      syncWaitAngleButtons(mode);
      updateRideDock();
    });
  });

  rideBoardBusButton?.addEventListener('click', () => {
    const boardPlate = rideBoardBusButton.dataset.boardPlate;
    if (!boardPlate) return;
    scene.selectBusByPlate(boardPlate, false);
    rideTrackingActive = true;
    activeRideMode = 'chase';
    scene.cameraRig.setRideMode('chase');
    syncRideAngleButtons('chase');
    updateRideDock();
  });

  rideFollowToggle?.addEventListener('click', () => {
    rideTrackingActive = !rideTrackingActive;
    if (!rideTrackingActive) {
      scene.cameraRig.setRideTarget(null);
    } else {
      updateRideDock();
    }
    rideFollowToggle.innerHTML = rideTrackingActive
      ? '<svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="5.5" y="4.5" width="3" height="11" rx="1"/><rect x="11.5" y="4.5" width="3" height="11" rx="1"/></svg>'
      : '<svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true"><polygon points="6,4 16,10 6,16"/></svg>';
  });

  window.addEventListener('keydown', event => {
    const activeTag = document.activeElement?.tagName;
    if (event.key === '/' && activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && viewMode === 'radar') {
      event.preventDefault();
      searchInput?.focus();
      return;
    }
    if (event.key === ' ' && timelineActive && activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && activeTag !== 'BUTTON') {
      event.preventDefault();
      timelinePlaying = !timelinePlaying;
      applyTimelineState(false, false);
      return;
    }
    if (event.key === 'Escape') {
      if (searchResults && !searchResults.hidden) {
        closeSearch();
        searchInput?.blur();
        return;
      }
      if (layersPopover && !layersPopover.hidden) {
        layersPopover.hidden = true;
        return;
      }
      if (regionPopover && !regionPopover.hidden) {
        regionPopover.hidden = true;
        return;
      }
      if (viewMode === 'ride3d') {
        applyViewMode('radar');
      } else if (currentSelection) {
        clearSelection();
      }
    }
  });

  // 1s live Inspector refresh without mutating FleetInterpolator
  window.setInterval(() => {
    if (viewMode !== 'radar' || !currentSelection) return;
    if (currentSelection.kind === 'bus') {
      const updated = scene.getActiveBusByPlate(currentSelection.bus.plate);
      if (updated) {
        currentSelection = { kind: 'bus', bus: updated, routeName: currentSelection.routeName };
        renderCurrentInspector();
      }
    } else if (currentSelection.kind === 'metro') {
      const targetId = currentSelection.train.id;
      const state = computeMetroTrainsAtTime(resolveActiveEpochMs());
      const updated = state.trains.find(train => train.id === targetId);
      if (updated) {
        currentSelection = { kind: 'metro', train: updated };
        renderCurrentInspector();
      }
    } else if (currentSelection.kind === 'stop') {
      renderCurrentInspector();
    }
  }, 1000);
}

void bootstrap();
