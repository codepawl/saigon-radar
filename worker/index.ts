import { computeMetroTrainsAtTime } from '../src/shared/metro.js';
import ebmsCoverJson from './ebms-cover.json';
import { parseShardPredictions, type EbmsCoverData, type EbmsStopRoutePrediction } from './ebms.js';
import { fetchTomTomTrafficSegments } from './traffic.js';

export interface Env {
  ASSETS: Fetcher;
  TOMTOM_API_KEY?: string;
}

const cover = ebmsCoverJson as unknown as EbmsCoverData;

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface MemoryCacheEntry {
  expiresAt: number;
  body: string;
  headers: Record<string, string>;
}

const memoryCache = new Map<string, MemoryCacheEntry>();

function jsonResponse(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

async function fetchStopPrediction(stopId: number): Promise<{ stopId: number; data: EbmsStopRoutePrediction[] | null }> {
  try {
    const response = await fetch(`https://apicms.ebms.vn/prediction/predictbystopid/${stopId}`, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'application/json, text/plain, */*',
      },
      signal: AbortSignal.timeout(5500),
    });
    if (!response.ok) return { stopId, data: null };
    const data = (await response.json()) as EbmsStopRoutePrediction[];
    return { stopId, data };
  } catch {
    return { stopId, data: null };
  }
}

async function handleBusesRequest(url: URL, request: Request, ctx: ExecutionContext): Promise<Response> {
  const shardParam = url.searchParams.get('shard') ?? '0';
  const shardIndex = Number.parseInt(shardParam, 10);
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= cover.shardCount) {
    return jsonResponse(JSON.stringify({ error: 'Invalid shard index', shardCount: cover.shardCount }), 400);
  }

  const cacheKey = `buses-shard-${shardIndex}`;
  const now = Date.now();
  const memHit = memoryCache.get(cacheKey);
  if (memHit && memHit.expiresAt > now) {
    return jsonResponse(memHit.body, 200, { ...memHit.headers, 'X-Cache': 'MEM-HIT' });
  }

  const edgeCache = (caches as unknown as { default?: Cache }).default;
  if (edgeCache) {
    const cached = await edgeCache.match(request);
    if (cached) return cached;
  }

  const stopIds = cover.shards[shardIndex] ?? [];
  const payloads = await Promise.all(stopIds.map(stopId => fetchStopPrediction(stopId)));
  const buses = parseShardPredictions(payloads, cover, now);
  const okStops = payloads.filter(item => Array.isArray(item.data)).length;

  const body = JSON.stringify({
    shard: shardIndex,
    shardCount: cover.shardCount,
    queriedStops: stopIds.length,
    okStops,
    fetchedAt: new Date(now).toISOString(),
    busCount: buses.length,
    buses,
  });

  const headers = {
    'Cache-Control': 'public, max-age=10, stale-while-revalidate=20',
    'X-Cache': 'MISS',
  };
  memoryCache.set(cacheKey, { expiresAt: now + 12000, body, headers });

  const response = jsonResponse(body, 200, headers);
  if (edgeCache) {
    ctx.waitUntil(edgeCache.put(request, response.clone()));
  }
  return response;
}

function handleMetroRequest(): Response {
  const nowMs = Date.now();
  const state = computeMetroTrainsAtTime(nowMs);
  return jsonResponse(
    JSON.stringify({
      source: 'timetable',
      fetchedAt: new Date(nowMs).toISOString(),
      operating: state.operating,
      headwayMin: state.headwayMin,
      trains: state.trains,
    }),
    200,
    { 'Cache-Control': 'no-store' },
  );
}

async function handleTrafficRequest(env: Env, request: Request, ctx: ExecutionContext): Promise<Response> {
  const now = Date.now();
  const apiKey = env.TOMTOM_API_KEY?.trim();
  if (!apiKey) {
    return jsonResponse(
      JSON.stringify({
        configured: false,
        source: 'tomtom',
        fetchedAt: new Date(now).toISOString(),
        segments: [],
      }),
      200,
      { 'Cache-Control': 'public, max-age=60' },
    );
  }

  const cacheKey = 'traffic-tomtom';
  const memHit = memoryCache.get(cacheKey);
  if (memHit && memHit.expiresAt > now) {
    return jsonResponse(memHit.body, 200, { ...memHit.headers, 'X-Cache': 'MEM-HIT' });
  }

  const edgeCache = (caches as unknown as { default?: Cache }).default;
  if (edgeCache) {
    const cached = await edgeCache.match(request);
    if (cached) return cached;
  }

  const segments = await fetchTomTomTrafficSegments(apiKey);
  const body = JSON.stringify({
    configured: true,
    source: 'tomtom',
    fetchedAt: new Date(now).toISOString(),
    segmentCount: segments.length,
    segments,
  });

  const headers = {
    'Cache-Control': 'public, max-age=60, stale-while-revalidate=60',
    'X-Cache': 'MISS',
  };
  memoryCache.set(cacheKey, { expiresAt: now + 60000, body, headers });

  const response = jsonResponse(body, 200, headers);
  if (edgeCache) {
    ctx.waitUntil(edgeCache.put(request, response.clone()));
  }
  return response;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/meta') {
      return jsonResponse(
        JSON.stringify({
          shardCount: cover.shardCount,
          coverStopCount: cover.coverStopCount,
          variantCount: Object.keys(cover.variants).length,
          tomTomConfigured: Boolean(env.TOMTOM_API_KEY?.trim()),
        }),
        200,
        { 'Cache-Control': 'public, max-age=300' },
      );
    }
    if (url.pathname === '/api/buses') {
      return handleBusesRequest(url, request, ctx);
    }
    if (url.pathname === '/api/metro') {
      return handleMetroRequest();
    }
    if (url.pathname === '/api/traffic') {
      return handleTrafficRequest(env, request, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};
