import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseConfigurationError, getDatabase } from './db.js';
import { BusCollector } from './collector.js';
import { databaseFailure } from './database_errors.js';
import { NUS_ROUTES } from './routes.js';
import { getCronJobStatus } from './cron_job_sync.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const DAY_MS = 86400000;
const BUCKET_MS = 60000;
const COMPRESS_MIN_BYTES = 1024;
const EXPORT_COLUMNS = ['timestamp', 'time_iso', 'time_str', 'route_code', 'vehplate', 'lat', 'lng', 'speed', 'capacity', 'crowd_level', 'occupancy', 'ridership', 'source_provider', 'data_coverage', 'monitored_stops'];
const EXPORT_HEADER = EXPORT_COLUMNS.join(',');
const API_METHODS = {
  '/api/bootstrap': 'GET',
  '/api/status': 'GET', '/api/live': 'GET', '/api/history/24h': 'GET',
  '/api/history/vehicle-snapshots': 'GET',
  '/api/analytics/optimize': 'GET', '/api/export': 'GET', '/api/cron': 'GET',
  '/api/poll-now': 'POST', '/api/settings': 'POST', '/api/clear-all': 'POST'
};
const STATIC_FILES = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/styles.css': ['styles.css', 'text/css'],
  '/styles.min.css': ['styles.min.css', 'text/css', 'styles.css'],
  '/app.js': ['app.js', 'application/javascript'],
  '/app.min.js': ['app.min.js', 'application/javascript', 'app.js'],
  '/_vercel/insights/script.js': ['_vercel/insights/script.js', 'application/javascript'],
  '/_vercel/speed-insights/script.js': ['_vercel/speed-insights/script.js', 'application/javascript']
};

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function encodeSeriesRuns(tuples, baseTs) {
  if (!Array.isArray(tuples) || tuples.length === 0 || baseTs === null) return [];
  const runs = [];
  let curR = null;
  let curO = null;
  let prevIdx = -2;
  for (let i = 0; i < tuples.length; i++) {
    const t = tuples[i];
    const idx = Math.round((t[0] - baseTs) / BUCKET_MS);
    const r10 = t[1] === null || t[1] === undefined ? null : Math.round(t[1] * 10);
    const o10 = t[2] === null || t[2] === undefined ? null : Math.round(t[2] * 10);
    if (idx !== prevIdx + 1) {
      curR = [r10];
      curO = [o10];
      runs.push([idx, curR, curO]);
    } else {
      curR.push(r10);
      curO.push(o10);
    }
    prevIdx = idx;
  }
  return runs;
}

export function encodeCompactV2(compactV1) {
  const campus = compactV1?.campus || [];
  const routeBuckets = compactV1?.routeBuckets || {};
  let baseTs = campus.length ? campus[0][0] : null;
  for (const code of Object.keys(routeBuckets)) {
    const list = routeBuckets[code];
    if (list?.length && (baseTs === null || list[0][0] < baseTs)) {
      baseTs = list[0][0];
    }
  }
  const encodedRoutes = {};
  for (const code of Object.keys(routeBuckets)) {
    encodedRoutes[code] = encodeSeriesRuns(routeBuckets[code], baseTs);
  }
  return {
    compact: 2,
    baseTs,
    campus: encodeSeriesRuns(campus, baseTs),
    routeBuckets: encodedRoutes,
    vehicleDutyByDate: compactV1?.vehicleDutyByDate || {}
  };
}

function prepareEncodedResponse(content, contentType, { computeEtag = true, brQuality = 4, brModeText = false } = {}) {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const etag = computeEtag ? `W/"${createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"` : null;
  return {
    raw,
    contentType,
    etag,
    compressible: raw.length >= COMPRESS_MIN_BYTES,
    brQuality,
    brModeText,
    br: null,
    gzip: null
  };
}

function negotiateEncoding(req) {
  const ae = String(req?.headers?.['accept-encoding'] || '').trim();
  if (!ae) return null;
  let brQ = null;
  let gzQ = null;
  let starQ = null;
  for (const part of ae.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';');
    const coding = segments[0].trim().toLowerCase();
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i].trim().toLowerCase();
      if (param.startsWith('q=')) {
        const parsed = Number(param.slice(2).trim());
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
        break;
      }
    }
    if (coding === 'br') brQ = q;
    else if (coding === 'gzip') gzQ = q;
    else if (coding === '*') starQ = q;
  }
  const effectiveBr = brQ !== null ? brQ : (starQ !== null ? starQ : 0);
  const effectiveGz = gzQ !== null ? gzQ : (starQ !== null ? starQ : 0);
  if (effectiveBr <= 0 && effectiveGz <= 0) return null;
  return effectiveBr >= effectiveGz && effectiveBr > 0 ? 'br' : 'gzip';
}

function matchesIfNoneMatch(inm, etag) {
  if (!inm || !etag) return false;
  const raw = String(inm);
  if (raw.trim() === '*') return true;
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token === '*' || token === etag) return true;
  }
  return false;
}

function sendPrepared(req, res, code, prepared, cacheControl = 'no-store', extraHeaders = {}) {
  const method = (req?.method || 'GET').toUpperCase();
  const isGetOrHead = method === 'GET' || method === 'HEAD';
  const inm = req?.headers?.['if-none-match'];
  if (isGetOrHead && code === 200 && prepared.etag && matchesIfNoneMatch(inm, prepared.etag)) {
    res.writeHead(304, {
      ETag: prepared.etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      ...(prepared.compressible ? { Vary: 'Accept-Encoding' } : {}),
      ...extraHeaders
    });
    return res.end();
  }

  let body = prepared.raw;
  let encodingHeader = null;
  if (prepared.compressible) {
    const enc = negotiateEncoding(req);
    if (enc === 'br') {
      if (!prepared.br) {
        const brParams = { [zlibConstants.BROTLI_PARAM_QUALITY]: prepared.brQuality };
        if (prepared.brModeText) brParams[zlibConstants.BROTLI_PARAM_MODE] = zlibConstants.BROTLI_MODE_TEXT;
        prepared.br = brotliCompressSync(prepared.raw, { params: brParams });
      }
      body = prepared.br;
      encodingHeader = 'br';
    } else if (enc === 'gzip') {
      prepared.gzip ||= gzipSync(prepared.raw, { level: 6 });
      body = prepared.gzip;
      encodingHeader = 'gzip';
    }
  }

  const headers = {
    'Content-Type': prepared.contentType,
    'Content-Length': body.length,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    ...(code === 200 && isGetOrHead && prepared.etag ? { ETag: prepared.etag } : {}),
    ...(prepared.compressible ? { Vary: 'Accept-Encoding' } : {}),
    ...(encodingHeader ? { 'Content-Encoding': encodingHeader } : {}),
    ...extraHeaders
  };
  res.writeHead(code, headers);
  return res.end(method === 'HEAD' ? undefined : body);
}

function sendJson(res, code, data, cacheControl = 'no-store', req = null) {
  const prepared = prepareEncodedResponse(JSON.stringify(data), 'application/json; charset=utf-8', {
    computeEtag: cacheControl !== 'no-store'
  });
  return sendPrepared(req, res, code, prepared, cacheControl);
}

async function parseBody(req) {
  const maxBytes = 16384;
  const contentType = req.headers['content-type'] || '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) throw new RequestError(415, 'Content-Type must be application/json.');
  let value = req.body;
  if (value === undefined) {
    if (Number(req.headers['content-length']) > maxBytes) throw new RequestError(413, 'Request body is too large.');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > maxBytes) throw new RequestError(413, 'Request body is too large.');
      chunks.push(Buffer.from(chunk));
    }
    value = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.isBuffer(value)) value = value.toString('utf8');
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > maxBytes) throw new RequestError(413, 'Request body is too large.');
    try { value = JSON.parse(value); } catch { throw new RequestError(400, 'Invalid JSON.'); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, 'Expected a JSON object.');
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw new RequestError(413, 'Request body is too large.');
  return value;
}

function hasBearer(req, secret) {
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${secret}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function hosted(env) { return Boolean(env.VERCEL || env.AWS_LAMBDA_FUNCTION_NAME); }
function localRequest(req, env) {
  if (hosted(env)) return false;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return false;
  try {
    const host = new URL(`http://${req.headers.host}`);
    return ['localhost', '127.0.0.1', '[::1]'].includes(host.hostname);
  } catch { return false; }
}
function authorizeAdmin(req, env) {
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, 'Cross-site changes are not allowed.');
  if (req.headers.origin) {
    try {
      const origin = new URL(req.headers.origin);
      if (origin.host !== req.headers.host) throw new Error();
    } catch { throw new RequestError(403, 'Request origin is not allowed.'); }
  }
  if (env.ADMIN_TOKEN) {
    if (!hasBearer(req, env.ADMIN_TOKEN)) throw new RequestError(401, 'An administrator token is required.');
  } else if (!localRequest(req, env)) {
    throw new RequestError(403, 'Configure ADMIN_TOKEN to enable remote administrative actions.');
  }
}
function dateRange(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) throw new RequestError(400, 'date must be YYYY-MM-DD.');
  const utc = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== value) throw new RequestError(400, 'Invalid calendar date.');
  const start = utc - 8 * 3600000;
  if (start < 0) throw new RequestError(400, 'Date must be after 1970-01-01.');
  return { start, end: start + DAY_MS - 1 };
}
function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return '' + value;
  let text = String(value);
  if (text.length > 0) {
    const c0 = text.charCodeAt(0);
    if ((c0 <= 32 || c0 > 127 || c0 === 61 || c0 === 43 || c0 === 64 || c0 === 45) &&
        (/^[\s]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text))) {
      text = "'" + text;
    }
  }
  return text.indexOf('"') === -1 ? `"${text}"` : `"${text.replaceAll('"', '""')}"`;
}

function buildStatusResponse({ status, fleet, availableDates, cronJob, now, req, env, storageType }) {
  const nextPollAt = cronJob?.nextExecution || (status.nextPollInSec !== null && status.nextPollInSec !== undefined ? now + status.nextPollInSec * 1000 : null);
  const nextPollInSec = nextPollAt ? Math.max(0, Math.ceil((nextPollAt - now) / 1000)) : status.nextPollInSec;
  return {
    ...status,
    routes: NUS_ROUTES,
    knownFleetCount: fleet.length,
    availableDates,
    timeZone: 'Asia/Singapore',
    storage: storageType,
    adminRequired: Boolean(env.ADMIN_TOKEN) || !localRequest(req, env),
    cronJob: cronJob || null,
    nextPollAt,
    nextPollInSec
  };
}

function buildLiveResponse({ buses, allFleet, latestPoll, status, now }) {
  return {
    timestamp: now,
    lastPolledAt: status.lastPolledAt,
    isStale: status.isStale,
    latestPoll,
    buses,
    allFleet,
    activeCount: buses.length,
    inactiveCount: allFleet.filter(bus => bus.status === 'inactive').length,
    staleCount: allFleet.filter(bus => bus.status === 'stale').length,
    knownFleetCount: allFleet.length,
    routes: NUS_ROUTES
  };
}

let application;
function getApplication() {
  if (!application) {
    const db = getDatabase();
    application = { db, collector: new BusCollector(db) };
  }
  return application;
}

export function createRequestHandler({ db, collector, env = process.env } = {}) {
  const apiCache = new Map();
  const inflight = new Map();
  const dataCache = new Map();
  const dataInflight = new Map();
  const staticCache = new Map();
  let cacheEpoch = 0;

  function getCached(key) {
    const item = apiCache.get(key);
    if (!item) return null;
    if (Date.now() > item.expiresAt) {
      apiCache.delete(key);
      return null;
    }
    return item;
  }

  function setCached(key, data, ttlMs, cacheControl, epoch) {
    if (epoch !== cacheEpoch) return null;
    const prepared = prepareEncodedResponse(JSON.stringify(data), 'application/json; charset=utf-8');
    const entry = { prepared, cacheControl, expiresAt: Date.now() + ttlMs };
    apiCache.set(key, entry);
    while (apiCache.size > 200) {
      apiCache.delete(apiCache.keys().next().value);
    }
    return entry;
  }

  function clearCache() {
    cacheEpoch++;
    apiCache.clear();
    inflight.clear();
    dataCache.clear();
    dataInflight.clear();
  }

  async function withSingleflight(key, ttlMs, cacheControl, producer) {
    const cached = getCached(key);
    if (cached) return cached;
    const existing = inflight.get(key);
    if (existing) return existing;
    const epoch = cacheEpoch;
    const promise = Promise.resolve().then(async () => {
      const data = await producer();
      const entry = setCached(key, data, ttlMs, cacheControl, epoch);
      if (entry) return entry;
      return { prepared: prepareEncodedResponse(JSON.stringify(data), 'application/json; charset=utf-8'), cacheControl };
    }).finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
    inflight.set(key, promise);
    return promise;
  }

  async function withDataSingleflight(key, ttlMs, producer) {
    const cached = dataCache.get(key);
    if (cached && Date.now() <= cached.expiresAt) return cached.data;
    if (cached) dataCache.delete(key);
    const existing = dataInflight.get(key);
    if (existing) return existing;
    const epoch = cacheEpoch;
    const promise = Promise.resolve().then(async () => {
      const data = await producer();
      if (epoch === cacheEpoch) {
        dataCache.set(key, { data, expiresAt: Date.now() + ttlMs });
      }
      return data;
    }).finally(() => {
      if (dataInflight.get(key) === promise) dataInflight.delete(key);
    });
    dataInflight.set(key, promise);
    return promise;
  }

  async function getSharedRollingCompactHistory({ metaState = null, sourcesPromise = null } = {}) {
    return withDataSingleflight('history:rolling:compact', 60000, async () => {
      const ts = Date.now();
      const dayStart = ts - DAY_MS;
      const historyPromise = typeof db.get24HourHistoryCompact === 'function'
        ? db.get24HourHistoryCompact(dayStart, ts, { metaState })
        : db.get24HourHistory(dayStart, ts, { compact: true, metaState });
      const [historyCompact, dataSources24h] = await Promise.all([
        historyPromise,
        sourcesPromise || db.getDataSources(dayStart, ts)
      ]);
      return {
        ...historyCompact,
        mode: 'rolling',
        selectedDate: null,
        currentTime: ts,
        timeZone: 'Asia/Singapore',
        queryRange: {
          start: dayStart,
          end: ts,
          effectiveEnd: ts,
          startIso: new Date(dayStart).toISOString(),
          endIso: new Date(ts).toISOString()
        },
        dataSources: dataSources24h,
        routes: NUS_ROUTES
      };
    });
  }

  async function getSharedAnalyticsPayload({ metaState = null, sourcesPromise = null } = {}) {
    return withDataSingleflight('analytics:7d', 300000, async () => {
      const ts = Date.now();
      const weekStart = ts - 7 * DAY_MS;
      const [analytics, dataSources] = await Promise.all([
        db.getHourlyAnalytics(weekStart, ts, { metaState }),
        sourcesPromise || db.getDataSources(weekStart, ts)
      ]);
      return {
        ...analytics,
        timeZone: 'Asia/Singapore',
        dataSources,
        note: 'Observed averages from the past seven days. Sampling coverage varies; these are not travel forecasts.'
      };
    });
  }

  async function readStaticAsset(asset) {
    const [primary, contentType, fallback] = asset;
    const now = Date.now();
    const cached = staticCache.get(primary);
    if (cached && now - cached.checkedAt < 2000) {
      return cached.prepared;
    }
    let filePath = path.join(PUBLIC_DIR, primary);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (err) {
      if (fallback) {
        filePath = path.join(PUBLIC_DIR, fallback);
        stat = await fs.stat(filePath);
      } else {
        throw err;
      }
    }
    if (cached && cached.filePath === filePath && cached.mtimeMs === stat.mtimeMs) {
      cached.checkedAt = now;
      return cached.prepared;
    }
    const content = await fs.readFile(filePath);
    const prepared = prepareEncodedResponse(content, `${contentType}; charset=utf-8`, {
      computeEtag: true, brQuality: 9, brModeText: true
    });
    staticCache.set(primary, { filePath, mtimeMs: stat.mtimeMs, checkedAt: now, prepared });
    return prepared;
  }

  function resolveDependencies() {
    if (!db && !collector && env === process.env) {
      ({ db, collector } = getApplication());
    } else {
      db ||= getDatabase(env);
      collector ||= new BusCollector(db, { env });
    }
  }

  return async function requestHandler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); }
      catch { throw new RequestError(400, 'Invalid URL encoding.'); }
      if (pathname.includes('\0') || pathname.includes('\\') || pathname.split('/').includes('..')) throw new RequestError(400, 'Invalid path.');
      const method = (req.method || 'GET').toUpperCase();
      if (API_METHODS['/api' + pathname]) pathname = '/api' + pathname;
      const expectedMethod = API_METHODS[pathname];
      if (expectedMethod && method === 'OPTIONS') {
        res.writeHead(204, { Allow: `${expectedMethod}, OPTIONS` });
        return res.end();
      }
      if (expectedMethod && method !== expectedMethod) {
        res.setHeader('Allow', expectedMethod);
        return sendJson(res, 405, { error: 'Method not allowed.' }, 'no-store', req);
      }
      if (expectedMethod === 'POST') authorizeAdmin(req, env);
      if (expectedMethod) resolveDependencies();
      const now = Date.now();

      if (pathname === '/api/bootstrap') {
        const adminRequired = Boolean(env.ADMIN_TOKEN) || !localRequest(req, env);
        const compactV2 = url.searchParams.get('compact') === '2';
        const cacheKey = `bootstrap:${adminRequired ? '1' : '0'}:${compactV2 ? '2' : '1'}`;
        const cacheControl = 'public, max-age=0, s-maxage=5, stale-while-revalidate=10';
        const entry = await withSingleflight(cacheKey, 5000, cacheControl, async () => {
          const ts = Date.now();
          const metaState = typeof db.getMetaState === 'function' ? await db.getMetaState(ts) : null;
          const latestPollArg = metaState ? metaState.latestPoll : undefined;
          const latestPollPromise = metaState ? Promise.resolve(metaState.latestPoll) : db.getLatestPoll(ts);

          const hasHistCache = dataCache.has('history:rolling:compact') && Date.now() <= dataCache.get('history:rolling:compact').expiresAt;
          const hasAnaCache = dataCache.has('analytics:7d') && Date.now() <= dataCache.get('analytics:7d').expiresAt;
          const dualSourcesPromise = (!hasHistCache && !hasAnaCache && typeof db.getDataSourcesDual === 'function')
            ? db.getDataSourcesDual(ts - DAY_MS, ts - 7 * DAY_MS, ts)
            : null;

          const [
            latestPoll, buses, allFleet, status, availableDates, cronJob,
            rollingHistory, analyticsPayload
          ] = await Promise.all([
            latestPollPromise,
            compactV2 ? Promise.resolve(null) : db.getLatestLiveBuses(ts, latestPollArg),
            db.getAllFleetStatus(ts, { latestPoll: latestPollArg, metaState }),
            collector.getStatus({ latestPoll: latestPollPromise, metaState }),
            db.getAvailableDates({ metaState }),
            getCronJobStatus(env, { maxWaitMs: 120 }),
            getSharedRollingCompactHistory({ metaState, sourcesPromise: dualSourcesPromise?.then(d => d.sources24h) }),
            getSharedAnalyticsPayload({ metaState, sourcesPromise: dualSourcesPromise?.then(d => d.sources7d) })
          ]);

          const statusResp = buildStatusResponse({
            status, fleet: allFleet, availableDates, cronJob, now: ts, req, env, storageType: db.storage.type
          });

          if (compactV2) {
            const derivedBuses = allFleet.filter(b => b.status === 'active');
            const strippedFleet = allFleet.map(({ id, poll_batch_id, time_iso, time_str, last_seen_at, ...rest }) => rest);
            const liveResp = buildLiveResponse({ buses: derivedBuses, allFleet: strippedFleet, latestPoll, status, now: ts });
            const { buses: _b, routes: _lr, ...liveCore } = liveResp;
            const { routes: _hr, ...histCore } = rollingHistory;
            const encoded = encodeCompactV2(rollingHistory);
            return {
              status: statusResp,
              live: liveCore,
              history: {
                ...histCore,
                ...encoded
              },
              analytics: analyticsPayload
            };
          }

          const liveResp = buildLiveResponse({ buses, allFleet, latestPoll, status, now: ts });

          return {
            status: statusResp,
            live: liveResp,
            history: {
              ...rollingHistory,
              availableDates
            },
            analytics: analyticsPayload
          };
        });
        return sendPrepared(req, res, 200, entry.prepared, entry.cacheControl);
      }

      if (pathname === '/api/status') {
        const adminRequired = Boolean(env.ADMIN_TOKEN) || !localRequest(req, env);
        const cacheKey = `status:${adminRequired ? '1' : '0'}`;
        const cacheControl = 'public, max-age=0, s-maxage=5, stale-while-revalidate=10';
        const entry = await withSingleflight(cacheKey, 5000, cacheControl, async () => {
          const ts = Date.now();
          const metaState = typeof db.getMetaState === 'function' ? await db.getMetaState(ts) : null;
          const latestPollArg = metaState ? metaState.latestPoll : undefined;
          const [status, fleet, availableDates, cronJob] = await Promise.all([
            collector.getStatus({ latestPoll: metaState ? Promise.resolve(metaState.latestPoll) : undefined, metaState }),
            db.getAllFleetStatus(ts, { latestPoll: latestPollArg, metaState }),
            db.getAvailableDates({ metaState }),
            getCronJobStatus(env, { maxWaitMs: 120 })
          ]);
          return buildStatusResponse({
            status, fleet, availableDates, cronJob, now: ts, req, env, storageType: db.storage.type
          });
        });
        return sendPrepared(req, res, 200, entry.prepared, entry.cacheControl);
      }

      if (pathname === '/api/live') {
        const cacheControl = 'public, max-age=0, s-maxage=5, stale-while-revalidate=10';
        const entry = await withSingleflight('live', 5000, cacheControl, async () => {
          const ts = Date.now();
          const latestPollPromise = db.getLatestPoll(ts);
          const [buses, allFleet, latestPoll, status] = await Promise.all([
            db.getLatestLiveBuses(ts), db.getAllFleetStatus(ts), latestPollPromise,
            collector.getStatus({ latestPoll: latestPollPromise, includeTotalSnapshots: false })
          ]);
          return buildLiveResponse({ buses, allFleet, latestPoll, status, now: ts });
        });
        return sendPrepared(req, res, 200, entry.prepared, entry.cacheControl);
      }

      if (pathname === '/api/history/24h') {
        const mode = url.searchParams.get('mode') || 'rolling';
        if (!['rolling', 'date'].includes(mode)) throw new RequestError(400, 'mode must be rolling or date.');
        const selectedDate = mode === 'date' ? url.searchParams.get('date') : null;
        const { start, end } = mode === 'date' ? dateRange(selectedDate) : { start: now - DAY_MS, end: now };
        const effectiveEnd = Math.min(end, now);
        const plateParam = url.searchParams.get('plate');
        const compactParam = url.searchParams.get('compact');
        const compact = compactParam === '1' || compactParam === '2';
        const compactV2 = compactParam === '2';

        if (plateParam !== null) {
          const cleanPlate = plateParam.trim();
          if (!cleanPlate || cleanPlate.length > 64) throw new RequestError(400, 'plate must be a valid vehicle identifier.');
          const cacheKey = `history:plate:${mode}:${selectedDate || ''}:${cleanPlate}`;
          const cacheControl = 'public, max-age=15, s-maxage=30, stale-while-revalidate=60';
          const entry = await withSingleflight(cacheKey, 30000, cacheControl, async () => {
            const history = await db.get24HourHistory(start, effectiveEnd, { plate: cleanPlate });
            return {
              mode, selectedDate, currentTime: now, timeZone: 'Asia/Singapore',
              plate: cleanPlate,
              vehicleData: history.vehicleData || []
            };
          });
          return sendPrepared(req, res, 200, entry.prepared, entry.cacheControl);
        }

        const isPastDate = mode === 'date' && effectiveEnd < now - 3600000;
        const ttlMs = isPastDate ? 3600000 : 60000;
        const cacheControl = isPastDate
          ? 'public, max-age=86400, s-maxage=86400'
          : 'public, max-age=30, s-maxage=60, stale-while-revalidate=120';
        const cacheKey = `history:${url.search}`;
        const entry = await withSingleflight(cacheKey, ttlMs, cacheControl, async () => {
          if (mode === 'rolling' && compact) {
            const [rollingHistory, availableDates] = await Promise.all([
              getSharedRollingCompactHistory(),
              db.getAvailableDates()
            ]);
            if (compactV2) {
              return { ...rollingHistory, ...encodeCompactV2(rollingHistory), availableDates };
            }
            return { ...rollingHistory, availableDates };
          }
          const historyPromise = compact
            ? (typeof db.get24HourHistoryCompact === 'function'
                ? db.get24HourHistoryCompact(start, effectiveEnd)
                : db.get24HourHistory(start, effectiveEnd, { compact: true }))
            : db.get24HourHistory(start, effectiveEnd);
          const [history, dataSources, availableDates] = await Promise.all([
            historyPromise, db.getDataSources(start, effectiveEnd), db.getAvailableDates()
          ]);
          if (compactV2) {
            return {
              ...history,
              ...encodeCompactV2(history),
              mode, selectedDate, currentTime: now, timeZone: 'Asia/Singapore',
              queryRange: { start, end, effectiveEnd, startIso: new Date(start).toISOString(), endIso: new Date(end).toISOString() },
              dataSources, availableDates, routes: NUS_ROUTES
            };
          }
          return {
            ...history,
            mode, selectedDate, currentTime: now, timeZone: 'Asia/Singapore',
            queryRange: { start, end, effectiveEnd, startIso: new Date(start).toISOString(), endIso: new Date(end).toISOString() },
            dataSources, availableDates, routes: NUS_ROUTES
          };
        });
        return sendPrepared(req, res, 200, entry.prepared, entry.cacheControl);
      }

      if (pathname === '/api/history/vehicle-snapshots') {
        const plate = url.searchParams.get('plate');
        if (!plate) throw new RequestError(400, 'plate parameter is required.');
        const limit = url.searchParams.get('limit') || 200;
        const cacheKey = `vehicle:${plate}:${limit}`;
        const cacheControl = 'public, max-age=15, s-maxage=30, stale-while-revalidate=60';
        const entry = await withSingleflight(cacheKey, 30000, cacheControl, async () => {
          const snapshots = await db.getVehicleSnapshots(plate, limit);
          return { vehplate: plate, count: snapshots.length, snapshots };
        });
        return sendPrepared(req, res, 200, entry.prepared, entry.cacheControl);
      }

      if (pathname === '/api/analytics/optimize') {
        const cacheControl = 'public, max-age=300, s-maxage=300, stale-while-revalidate=600';
        const entry = await withSingleflight('analytics', 300000, cacheControl, getSharedAnalyticsPayload);
        return sendPrepared(req, res, 200, entry.prepared, entry.cacheControl);
      }

      if (pathname === '/api/poll-now' || pathname === '/api/cron') {
        const result = await collector.pollNow();
        if (result.success) clearCache();
        return sendJson(res, result.success ? 200 : result.statusCode || 502, result, 'no-store', req);
      }
      if (pathname === '/api/settings') {
        await parseBody(req);
        if (collector.isPolling) throw new RequestError(409, 'Wait for the current poll to finish before changing credentials.');
        clearCache();
        const status = await collector.getStatus();
        return sendJson(res, 200, { success: true, authMode: status.authMode, dataProvider: status.dataProvider, hasToken: status.hasToken, message: 'Settings are managed automatically.' }, 'no-store', req);
      }
      if (pathname === '/api/clear-all') {
        if (collector.isPolling) throw new RequestError(409, 'Wait for the current poll to finish before clearing history.');
        const clearedCount = await db.clearAllSnapshots();
        await db.deleteSetting('last_error');
        clearCache();
        return sendJson(res, 200, { success: true, clearedCount, remainingSnapshots: 0 }, 'no-store', req);
      }
      if (pathname === '/api/export') {
        const rawLimit = url.searchParams.get('limit') || '10000';
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100000) throw new RequestError(400, 'limit must be between 1 and 100000.');
        const rows = await db.getExportRows(Number(rawLimit));
        const isHosted = hosted(env);
        const lines = new Array(rows.length + 1);
        lines[0] = EXPORT_HEADER;
        let byteCount = Buffer.byteLength(EXPORT_HEADER);
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const line = `${csvCell(row.timestamp)},${csvCell(row.time_iso)},${csvCell(row.time_str)},${csvCell(row.route_code)},${csvCell(row.vehplate)},${csvCell(row.lat)},${csvCell(row.lng)},${csvCell(row.speed)},${csvCell(row.capacity)},${csvCell(row.crowd_level)},${csvCell(row.occupancy)},${csvCell(row.ridership)},${csvCell(row.source_provider)},${csvCell(row.data_coverage)},${csvCell(row.monitored_stops)}`;
          if (isHosted) {
            byteCount += 2 + Buffer.byteLength(line);
            if (byteCount > 4_000_000) {
              throw new RequestError(413, 'Export exceeds the hosted response limit. Retry with a smaller limit, for example /api/export?limit=1000.');
            }
          }
          lines[i + 1] = line;
        }
        const csv = lines.join('\r\n');
        const prepared = prepareEncodedResponse(csv, 'text/csv; charset=utf-8', { computeEtag: false, brQuality: 1, brModeText: true });
        return sendPrepared(req, res, 200, prepared, 'no-store', {
          'Content-Disposition': 'attachment; filename="nus_bus_crowd_data.csv"'
        });
      }
      if (!pathname.startsWith('/api') && ['GET', 'HEAD', 'POST'].includes(method) && !hosted(env)) {
        const asset = STATIC_FILES[pathname];
        if (asset && ['GET', 'HEAD'].includes(method)) {
          const prepared = await readStaticAsset(asset);
          const cc = pathname === '/favicon.svg'
            ? 'public, max-age=3600, stale-while-revalidate=86400'
            : 'public, max-age=0, must-revalidate';
          return sendPrepared(req, res, 200, prepared, cc, { 'Referrer-Policy': 'same-origin' });
        }
        if (pathname.startsWith('/_vercel/')) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
          return res.end('{"ok":true}');
        }
      }
      return sendJson(res, 404, { error: 'Not found.' }, 'no-store', req);
    } catch (error) {
      if (error instanceof DatabaseConfigurationError) return sendJson(res, 503, { success: false, error: error.message }, 'no-store', req);
      const failure = databaseFailure(error);
      if (failure) {
        console.error(`[Database] ${failure.databaseCode}: ${failure.error}`);
        return sendJson(res, failure.statusCode, { success: false, ...failure }, 'no-store', req);
      }
      return sendJson(res, error.status || 500, { success: false, error: error instanceof RequestError ? error.message : 'Internal server error.' }, 'no-store', req);
    }
  };
}

export const handleRequest = createRequestHandler();
export const server = http.createServer(handleRequest);
server.requestTimeout = 15000;
server.headersTimeout = 10000;

if (!hosted(process.env) && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Validate storage before listening or starting provider collection.
  const { db, collector } = getApplication();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  server.once('error', error => {
    console.error(`Unable to start server: ${error.code || 'unknown error'}. Set PORT to an available port.`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`NUS Shuttle Bus Crowd Tracker: http://${host}:${server.address().port}`);
    console.log('Collection runs every 1 minute. Automatic guest access renews daily; source and coverage are shown in the dashboard.');
    collector.start();
  });
  const shutdown = async () => {
    collector.stop();
    await new Promise(resolve => server.close(resolve));
    if (collector.pendingPoll) await collector.pendingPoll;
    await db.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
