export interface RadarShareState {
  busPlate?: string;
  routeNo?: string;
  stopId?: number;
  presetId?: string;
  hour?: number;
}

export function parseShareState(search: string): RadarShareState {
  const params = new URLSearchParams(search);
  const out: RadarShareState = {};

  const bus = params.get('bus')?.trim();
  if (bus) out.busPlate = bus;

  const route = params.get('route')?.trim();
  if (route) out.routeNo = route;

  const rawStop = params.get('stop')?.trim();
  if (rawStop) {
    const parsedStop = Number.parseInt(rawStop, 10);
    if (Number.isInteger(parsedStop) && parsedStop > 0) {
      out.stopId = parsedStop;
    }
  }

  const preset = params.get('preset')?.trim();
  if (preset) out.presetId = preset;

  const rawHour = params.get('hour');
  if (rawHour !== null) {
    const parsed = Number.parseFloat(rawHour);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed < 24) {
      out.hour = Math.round(parsed * 10) / 10;
    }
  }

  return out;
}

export function buildShareUrl(origin: string, pathname: string, state: RadarShareState): string {
  const params = new URLSearchParams();
  if (state.busPlate) params.set('bus', state.busPlate);
  if (state.routeNo) params.set('route', state.routeNo);
  if (typeof state.stopId === 'number' && Number.isInteger(state.stopId) && state.stopId > 0) {
    params.set('stop', String(state.stopId));
  }
  if (state.presetId) params.set('preset', state.presetId);
  if (typeof state.hour === 'number' && Number.isFinite(state.hour)) {
    params.set('hour', state.hour.toFixed(1));
  }
  const query = params.toString();
  return `${origin}${pathname}${query ? `?${query}` : ''}`;
}
