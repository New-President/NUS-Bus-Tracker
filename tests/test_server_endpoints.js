import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import test from 'node:test';
import './no_provider_network.js';

for (const key of ['FMS_TOKEN', 'ADMIN_TOKEN', 'CRON_SECRET', 'VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'BUS_PROVIDER', 'BUS_STOPS']) delete process.env[key];
const { createRequestHandler } = await import('../src/server.js');
import { createTestDatabase } from './database_fixture.js';
const { BusCollector } = await import('../src/collector.js');
const { normalizeBus } = await import('../src/api_client.js');

async function fixture(t, env = {}, observations = []) {
  const db = createTestDatabase();
  let calls = 0;
  let guestCalls = 0;
  let sessionRenewAt = null;
  const univusClient = {
    async fetchBuses() {
      calls++;
      if (!sessionRenewAt) {
        guestCalls++;
        sessionRenewAt = new Date(Date.now() + 86400000 - 15 * 60000).toISOString();
      }
      return observations;
    },
    getStatus() {
      return { hasSession: sessionRenewAt !== null, tokenSource: 'guest', tokenExpiresAt: null, sessionRenewAt,
        sessionCookie: 'http-private-session-cookie' };
    }
  };
  const tokenProvider = {
    async getToken() { guestCalls++; return 'http-guest-provider-token'; },
    invalidate() {},
    getStatus() { return { tokenSource: 'guest', tokenExpiresAt: null }; }
  };
  const collector = new BusCollector(db, {
    env, tokenProvider, univusClient,
    fetchBuses: async () => {
      calls++;
      return [];
    }
  });
  const handler = createRequestHandler({ db, collector, env });
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      if (!res.headersSent) res.writeHead(500);
      res.end(error.message);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    collector.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  const port = server.address().port;
  const request = (pathname, { method = 'GET', body, rawBody, headers = {} } = {}) => {
    const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port, path: pathname, method,
        headers: {
          ...(payload === undefined ? {} : {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload)
          }),
          ...headers
        }
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          let json;
          try { json = JSON.parse(data); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, data, json });
        });
      });
      req.setTimeout(3000, () => req.destroy(new Error('Test request timed out')));
      req.on('error', reject);
      req.end(payload);
    });
  };
  return { db, collector, tokenProvider, univusClient, request, port, calls: () => calls, guestCalls: () => guestCalls };
}

test('public dashboard reads remain empty until actual observations arrive and never poll', async t => {
  const { request, db, calls, guestCalls } = await fixture(t);
  for (const endpoint of ['/api/status', '/api/live', '/api/history/24h', '/api/analytics/optimize']) {
    const res = await request(endpoint);
    assert.equal(res.status, 200, endpoint);
    assert.equal(res.data.includes('http-private-session-cookie'), false);
  }
  const { json: live } = await request('/api/live');
  assert.deepEqual(live.buses, []);
  assert.deepEqual(live.allFleet, []);
  assert.equal(live.activeCount, 0);
  const { json: history } = await request('/api/history/24h');
  assert.deepEqual(history.routeData, []);
  assert.deepEqual(history.campusData, []);
  const { json: analytics } = await request('/api/analytics/optimize');
  assert.deepEqual(analytics.bestWindows, []);
  assert.deepEqual(analytics.busiestHours, []);
  assert.equal(calls(), 0);
  assert.equal(guestCalls(), 0);
  assert.equal(await db.getTotalSnapshotsCount(), 0);
});

test('static assets are served and encoded path traversal cannot read repository files', async t => {
  const { request } = await fixture(t);
  for (const [pathname, type] of [
    ['/', 'text/html'],
    ['/styles.css', 'text/css'],
    ['/app.js', 'javascript'],
    ['/_vercel/insights/script.js', 'javascript'],
    ['/_vercel/speed-insights/script.js', 'javascript']
  ]) {
    const res = await request(pathname);
    assert.equal(res.status, 200, pathname);
    assert.ok(res.headers['content-type'].includes(type));
  }
  const head = await request('/app.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.data, '');
  for (const pathname of ['/..%2fpackage.json', '/%2e%2e%5cpackage.json', '/%00', '/%ZZ']) {
    const res = await request(pathname);
    assert.ok([400, 403, 404].includes(res.status), `Unsafe path ${pathname}: ${res.status}`);
    assert.equal(res.data.includes('"scripts"'), false);
  }
  const unknown = await request('/api/not-a-real-endpoint');
  assert.equal(unknown.status, 404);
  assert.equal(typeof unknown.json.error, 'string');
});

test('calendar history validates real dates and uses Singapore midnight on a UTC host', async t => {
  const { request } = await fixture(t);
  for (const query of ['mode=invalid', 'mode=date', 'mode=date&date=2026-02-30', 'mode=date&date=not-a-date', 'mode=date&date=2026-13-01', 'mode=date&date=0000-01-01', 'mode=date&date=1970-01-01']) {
    const res = await request('/api/history/24h?' + query);
    assert.equal(res.status, 400, query);
  }
  const res = await request('/api/history/24h?mode=date&date=2026-09-09');
  assert.equal(res.status, 200);
  assert.equal(res.json.selectedDate, '2026-09-09');
  assert.equal(res.json.queryRange.start, Date.parse('2026-09-08T16:00:00Z'));
  assert.equal(res.json.queryRange.end - res.json.queryRange.start, 86400000 - 1);
  assert.ok(res.json.queryRange.effectiveEnd <= res.json.currentTime);
});

test('on-demand collection reports guest authentication and upstream failures accurately', async t => {
  const { request, collector, univusClient, db, calls } = await fixture(t);
  univusClient.fetchBuses = async () => { throw new Error('Guest authentication failed'); };
  const unavailable = await request('/api/poll-now', { method: 'POST' });
  assert.equal(unavailable.status, 502);
  assert.equal(unavailable.json.success, false);
  assert.equal(calls(), 0);
  collector.fetchPublic = async () => { throw new Error('Provider unavailable'); };
  const failure = await request('/api/poll-now', { method: 'POST' });
  assert.equal(failure.status, 502);
  assert.equal(failure.json.success, false);
  assert.equal(await db.getTotalSnapshotsCount(), 0);
  univusClient.fetchBuses = async () => [];
  const empty = await request('/api/poll-now', { method: 'POST' });
  assert.equal(empty.status, 200);
  assert.equal(empty.json.success, true);
  assert.equal(empty.json.polledCount, 0);
});

test('on-demand collection works with automatic guest authentication and no saved token', async t => {
  const { request, calls, guestCalls } = await fixture(t);
  const status = await request('/api/status');
  assert.equal(status.json.authMode, 'guest');
  assert.equal(status.json.dataProvider, 'univus');
  assert.equal(status.json.hasToken, false);
  assert.equal(status.json.requiresToken, false);
  assert.equal(status.json.canPoll, true);
  assert.equal(guestCalls(), 0, 'Reading status must not log in');
  const result = await request('/api/poll-now', { method: 'POST' });
  assert.equal(result.status, 200);
  assert.equal(result.json.success, true);
  assert.equal(result.json.dataProvider, 'univus');
  assert.equal(calls(), 1);
  assert.equal(guestCalls(), 1);
});

test('automatic uNivUS collection exposes measured GPS and renewal metadata with API and CSV provenance but no credentials', async t => {
  const timestamp = Date.now() - 1000;
  const observation = normalizeBus({ vehplate: 'TEST-DIRECT-UNIVUS', lat: 1.3038, lng: 103.7738, speed: 12,
    loadInfo: { capacity: 60, ridership: 30 } }, 'A1', timestamp);
  const { request, univusClient, calls, guestCalls } = await fixture(t, {}, [observation]);
  const collected = await request('/api/poll-now', { method: 'POST' });
  assert.equal(collected.status, 200);
  assert.equal(collected.json.recordsCount, 1);
  assert.equal(collected.json.dataProvider, 'univus');
  assert.equal(collected.json.coverage, 'route-fleet');
  const status = await request('/api/status');
  assert.equal(status.json.dataProvider, 'univus');
  assert.equal(status.json.sourceUrl, 'https://univus.nus.edu.sg/');
  assert.equal(status.json.authMode, 'guest');
  assert.equal(status.json.tokenSource, 'guest');
  assert.equal(status.json.hasToken, true);
  assert.equal(status.json.tokenExpiresAt, null, 'Opaque server-session expiry is not invented');
  assert.equal(status.json.sessionRenewAt, univusClient.getStatus().sessionRenewAt);
  assert.ok(Date.parse(status.json.sessionRenewAt) > Date.now());
  const live = await request('/api/live');
  assert.equal(live.json.buses.length, 1);
  assert.equal(live.json.buses[0].lat, observation.lat);
  assert.equal(live.json.buses[0].lng, observation.lng);
  assert.equal(live.json.buses[0].ridership, 30);
  assert.equal(live.json.buses[0].occupancy, 0.5);
  assert.equal(live.json.buses[0].source_provider, 'univus');
  assert.equal(live.json.buses[0].data_coverage, 'route-fleet');
  assert.equal(live.json.latestPoll.source_provider, 'univus');
  const exported = await request('/api/export');
  assert.equal(exported.status, 200);
  assert.match(exported.data, /source_provider,data_coverage,monitored_stops/);
  assert.ok(exported.data.includes('"TEST-DIRECT-UNIVUS",1.3038,103.7738,12,60,'));
  assert.ok(exported.data.includes('"univus","route-fleet","[]"'));
  for (const response of [collected, status, live, exported]) {
    assert.doesNotMatch(response.data, /http-private-session-cookie|http-guest-provider-token|sessionCookie/);
  }
  assert.equal(calls(), 1, 'Read and export endpoints never recollect');
  assert.equal(guestCalls(), 1);
});

test('API method guards and preflight requests cannot trigger collection', async t => {
  const { request, calls } = await fixture(t);
  for (const [pathname, method, allowed] of [
    ['/api/poll-now', 'GET', 'POST'], ['/api/settings', 'GET', 'POST'],
    ['/api/clear-all', 'GET', 'POST'], ['/api/cron', 'POST', 'GET']
  ]) {
    const res = await request(pathname, { method });
    assert.equal(res.status, 405, pathname);
    assert.equal(res.headers.allow, allowed);
  }
  const preflight = await request('/api/poll-now', { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(calls(), 0);
});

test('settings report automatic configuration, reject invalid payloads, and reject mutations during collection', async t => {
  const { request, collector } = await fixture(t);
  for (const rawBody of ['{broken', 'null', '[]', '"token"']) {
    const res = await request('/api/settings', { method: 'POST', rawBody });
    assert.equal(res.status, 400, rawBody);
  }
  const oversized = await request('/api/settings', {
    method: 'POST', body: { data: 'x'.repeat(20 * 1024) }
  });
  assert.equal(oversized.status, 413);
  const res = await request('/api/settings', { method: 'POST', body: {} });
  assert.equal(res.status, 200);
  assert.equal(res.json.success, true);
  assert.equal(res.json.dataProvider, 'univus');
  assert.equal(res.json.authMode, 'guest');
  let release;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  collector.univusClient.fetchBuses = async () => new Promise(resolve => { release = resolve; markStarted(); });
  const pending = collector.pollNow();
  await started;
  try {
    const duringPoll = await request('/api/settings', { method: 'POST', body: {} });
    assert.equal(duringPoll.status, 409);
  } finally {
    release([]);
    await pending;
  }
});

test('local administrative actions reject hostile origins and Host headers', async t => {
  const { request } = await fixture(t);
  for (const headers of [
    { Origin: 'https://untrusted.example' },
    { Host: 'untrusted.example' },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'cross-site' }
  ]) {
    const res = await request('/api/settings', {
      method: 'POST', body: {}, headers
    });
    assert.ok([401, 403].includes(res.status), JSON.stringify(headers));
  }
});

test('deployed administrative endpoints require the configured bearer token', async t => {
  const { request } = await fixture(t, { VERCEL: '1', ADMIN_TOKEN: 'test-admin-token' });
  for (const pathname of ['/api/settings', '/api/poll-now', '/api/clear-all']) {
    const denied = await request(pathname, { method: 'POST', body: {} });
    assert.ok([401, 403].includes(denied.status), pathname);
  }
  const allowed = await request('/api/settings', {
    method: 'POST', body: {},
    headers: { Authorization: 'Bearer test-admin-token' }
  });
  assert.equal(allowed.status, 200);
});

test('hosted deployment without administrative credentials cannot mutate data', async t => {
  const { request } = await fixture(t, { VERCEL: '1' });
  const res = await request('/api/settings', { method: 'POST', body: {} });
  assert.ok([401, 403, 503].includes(res.status));
});

test('export quotes provider text, preserves newlines, and neutralizes spreadsheet formulas', async t => {
  const { request, db } = await fixture(t);
  const timestamp = Date.now() - 1000;
  await db.recordPoll([
    normalizeBus({ vehplate: 'TEST,"QUOTED"\nPLATE' }, 'A1', timestamp),
    normalizeBus({ vehplate: '=1+2' }, 'A2', timestamp)
  ], timestamp);
  const res = await request('/api/export');
  assert.equal(res.status, 200);
  assert.ok(res.headers['content-type'].includes('text/csv'));
  assert.ok(res.data.startsWith('timestamp,time_iso'));
  assert.ok(res.data.includes('"TEST,""QUOTED""\nPLATE"'), 'CSV escapes quotes and embedded newlines');
  assert.ok(res.data.includes("'=1+2"), 'CSV formulas are prefixed with an apostrophe');
});

test('clearing history resets observed fleet and returns an accurate count', async t => {
  const { request, db } = await fixture(t);
  const timestamp = Date.now() - 1000;
  await db.recordPoll([normalizeBus({ vehplate: 'TEST-CLEAR' }, 'A1', timestamp)], timestamp);
  const res = await request('/api/clear-all', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.json.clearedCount, 1);
  assert.equal(res.json.remainingSnapshots, 0);
  const live = await request('/api/live');
  assert.deepEqual(live.json.buses, []);
  assert.deepEqual(live.json.allFleet, []);
});

test('CSV export validates the requested row limit', async t => {
  const { request } = await fixture(t);
  for (const limit of ['0', '-1', '1.5', '100001', 'invalid']) {
    const res = await request('/api/export?limit=' + limit);
    assert.equal(res.status, 400, limit);
  }
  assert.equal((await request('/api/export?limit=1')).status, 200);
});

test('hosted CSV exports reject oversized responses with a usable retry hint', async t => {
  const { request, db } = await fixture(t, { VERCEL: '1' });
  db.getExportRows = async limit => limit > 1
    ? [{ vehplate: 'x'.repeat(4_000_000) }]
    : [{ vehplate: 'TEST-SMALL-EXPORT' }];
  const oversized = await request('/api/export');
  assert.equal(oversized.status, 413);
  assert.match(oversized.headers['content-type'], /application\/json/);
  assert.match(oversized.json.error, /smaller limit/);
  const smaller = await request('/api/export?limit=1');
  assert.equal(smaller.status, 200);
  assert.match(smaller.data, /TEST-SMALL-EXPORT/);
});


test('database errors identify Supabase failures without exposing driver details', async t => {
  const { DatabaseError } = await import('pg');
  const { request, db } = await fixture(t);
  for (const [driverCode, expectedCode] of [
    ['42601', 'database_query_failed'], ['28P01', 'database_access_failed'],
    ['08006', 'database_unavailable']
  ]) {
    db.getAvailableDates = async () => {
      const err = new DatabaseError('private-token https://private.example secret SQL', 0, 'error');
      err.code = driverCode;
      throw err;
    };
    const res = await request('/api/status');
    assert.equal(res.status, 503);
    assert.equal(res.json.code, expectedCode);
    assert.equal(res.json.databaseCode, driverCode);
    assert.match(res.json.error, /Supabase/);
    assert.doesNotMatch(res.data, /private-token|private.example|secret SQL/);
  }
});

test('GET /api/history/vehicle-snapshots returns recent snapshots for vehicle', async t => {
  const { request, db } = await fixture(t);
  const now = Date.now();
  await db.recordPoll([
    normalizeBus({ vehplate: 'PC7777A', lat: 1.3037, lng: 103.7744, loadInfo: { ridership: 20, capacity: 88 } }, 'D1', now)
  ], now);

  const resEmpty = await request('/api/history/vehicle-snapshots');
  assert.equal(resEmpty.status, 400);

  const res = await request('/api/history/vehicle-snapshots?plate=PC7777A&limit=10');
  assert.equal(res.status, 200);
  assert.equal(res.json.vehplate, 'PC7777A');
  assert.equal(res.json.count, 1);
  assert.equal(res.json.snapshots[0].vehplate, 'PC7777A');
  assert.equal(res.json.snapshots[0].ridership, 20);
});

test('GET /api/bootstrap and /api/history/24h compact & plate modes preserve queryRange and return expected shapes', async t => {
  const { request, db } = await fixture(t);
  const now = Date.now();
  const baseTs = Math.floor(now / 60000) * 60000 - 30 * 60000;
  for (let i = 0; i < 20; i++) {
    const ts = baseTs + i * 60000;
    await db.recordPoll([
      normalizeBus({ vehplate: 'PC1001A', lat: 1.295, lng: 103.772, loadInfo: { ridership: 20 + i, capacity: 80 } }, 'A1', ts),
      normalizeBus({ vehplate: 'PC1002B', lat: 1.300, lng: 103.774, loadInfo: { ridership: 35 + i, capacity: 80 } }, 'D1', ts)
    ], ts);
  }

  const boot = await request('/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.ok(boot.json.status);
  assert.ok(boot.json.live);
  assert.ok(boot.json.history);
  assert.ok(boot.json.analytics);
  assert.equal(boot.json.history.compact, true);
  assert.ok(Array.isArray(boot.json.history.campus));
  assert.ok(boot.json.history.routeBuckets.A1.length >= 20);
  assert.ok(boot.json.history.vehicleDutyByDate.PC1001A);
  assert.ok(typeof boot.json.history.queryRange.effectiveEnd === 'number');
  assert.ok(boot.json.history.queryRange.startIso);
  assert.ok(boot.json.history.queryRange.endIso);

  const compactRes = await request('/api/history/24h?mode=rolling&compact=1');
  assert.equal(compactRes.status, 200);
  assert.equal(compactRes.json.compact, true);
  assert.ok(Array.isArray(compactRes.json.routeBuckets.D1));
  assert.ok(typeof compactRes.json.queryRange.effectiveEnd === 'number');

  const plateRes = await request('/api/history/24h?mode=rolling&plate=PC1001A');
  assert.equal(plateRes.status, 200);
  assert.equal(plateRes.json.plate, 'PC1001A');
  assert.ok(Array.isArray(plateRes.json.vehicleData));
  assert.ok(plateRes.json.vehicleData.length >= 20);
  assert.ok(plateRes.json.vehicleData.every(r => r.vehplate === 'PC1001A'));

  const badPlate = await request('/api/history/24h?mode=rolling&plate=%20%20');
  assert.equal(badPlate.status, 400);
});

test('HTTP compression (br/gzip), ETag 304, and minified static assets work end-to-end', async t => {
  const { port, db } = await fixture(t);
  const now = Date.now();
  const baseTs = Math.floor(now / 60000) * 60000 - 35 * 60000;
  for (let i = 0; i < 30; i++) {
    const ts = baseTs + i * 60000;
    await db.recordPoll([
      normalizeBus({ vehplate: `PD${100 + (i % 5)}K`, lat: 1.295, lng: 103.772, loadInfo: { ridership: 24, capacity: 80 } }, i % 2 === 0 ? 'A1' : 'A2', ts)
    ], ts);
  }

  const rawGet = (pathname, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });

  const brRes = await rawGet('/api/bootstrap', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.ok(brRes.headers.etag);
  const brJson = JSON.parse(zlib.brotliDecompressSync(brRes.body).toString('utf8'));
  assert.equal(brJson.history.compact, true);

  const gzRes = await rawGet('/api/bootstrap', { 'Accept-Encoding': 'gzip' });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  assert.equal(gzRes.headers.etag, brRes.headers.etag);
  const gzJson = JSON.parse(zlib.gunzipSync(gzRes.body).toString('utf8'));
  assert.equal(gzJson.history.compact, true);

  const notMod = await rawGet('/api/bootstrap', { 'Accept-Encoding': 'br', 'If-None-Match': brRes.headers.etag });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.body.length, 0);

  const notModList = await rawGet('/api/bootstrap', { 'If-None-Match': `W/"stale", ${brRes.headers.etag}` });
  assert.equal(notModList.status, 304);

  const gzPreferred = await rawGet('/api/bootstrap', { 'Accept-Encoding': 'br;q=0, gzip;q=1' });
  assert.equal(gzPreferred.status, 200);
  assert.equal(gzPreferred.headers['content-encoding'], 'gzip');

  const noCompress = await rawGet('/api/bootstrap', { 'Accept-Encoding': 'br;q=0, gzip;q=0' });
  assert.equal(noCompress.status, 200);
  assert.equal(noCompress.headers['content-encoding'], undefined);

  for (const assetPath of ['/styles.min.css', '/app.min.js']) {
    const res = await rawGet(assetPath, { 'Accept-Encoding': 'br, gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'public, max-age=0, must-revalidate');
    assert.ok(res.headers.etag);
    const notModAsset = await rawGet(assetPath, { 'If-None-Match': res.headers.etag });
    assert.equal(notModAsset.status, 304);
  }
});

test('in-flight cache invalidation and shared analytics cache prevent stale post-mutation joins', async t => {
  const freshBus = normalizeBus({ vehplate: 'PD9999X', lat: 1.296, lng: 103.773, loadInfo: { ridership: 44, capacity: 80 } }, 'A1', Date.now());
  const { request, db } = await fixture(t, {}, [freshBus]);

  let analyticsCalls = 0;
  const origAnalytics = db.getHourlyAnalytics.bind(db);
  db.getHourlyAnalytics = async (...args) => {
    analyticsCalls++;
    return origAnalytics(...args);
  };

  const bootRes = await request('/api/bootstrap');
  assert.equal(bootRes.status, 200);
  const optRes = await request('/api/analytics/optimize');
  assert.equal(optRes.status, 200);
  assert.equal(analyticsCalls, 1, 'Analytics endpoint should reuse shared 7d cache populated by bootstrap');

  const origLive = db.getLatestLiveBuses.bind(db);
  let unblockFirst;
  let firstStarted;
  const firstStartedPromise = new Promise(r => { firstStarted = r; });
  let interceptFirst = true;
  db.getLatestLiveBuses = async ts => {
    if (interceptFirst) {
      interceptFirst = false;
      const before = await origLive(ts);
      firstStarted();
      await new Promise(r => { unblockFirst = r; });
      return before;
    }
    return origLive(ts);
  };

  const staleReqPromise = request('/api/live');
  await firstStartedPromise;

  const pollRes = await request('/api/poll-now', { method: 'POST' });
  assert.equal(pollRes.status, 200);

  const postPollLive = await request('/api/live');
  assert.equal(postPollLive.status, 200);
  assert.ok(postPollLive.json.buses.some(b => b.vehplate === 'PD9999X'), 'Post-mutation request must not join pre-mutation in-flight promise');

  unblockFirst();
  const staleRes = await staleReqPromise;
  assert.equal(staleRes.json.buses.length, 0);
});

test('compact=2 bootstrap and 24h history run-encode buckets, deduplicate metadata, omit live.buses, and match compact=1', async t => {
  const now = Date.now();
  const b1 = normalizeBus({ vehplate: 'PD701A', lat: 1.295, lng: 103.772, speed: 20, loadInfo: { ridership: 35, capacity: 70 } }, 'A1', now - 10 * 60000);
  const b2 = normalizeBus({ vehplate: 'PD702B', lat: 1.299, lng: 103.775, speed: 15, loadInfo: { ridership: 56, capacity: 80 } }, 'D1', now - 5 * 60000);
  const b3 = normalizeBus({ vehplate: 'PD701A', lat: 1.296, lng: 103.773, speed: 18, loadInfo: { ridership: 42, capacity: 70 } }, 'A1', now - 60000);

  const { request, db } = await fixture(t, {}, [b3, b2]);
  await db.recordPoll([b1], now - 10 * 60000);
  await db.recordPoll([b2, b3], now - 60000);

  const [boot1, boot2, hist1, hist2] = await Promise.all([
    request('/api/bootstrap'),
    request('/api/bootstrap?compact=2'),
    request('/api/history/24h?mode=rolling&compact=1'),
    request('/api/history/24h?mode=rolling&compact=2')
  ]);

  assert.equal(boot1.status, 200);
  assert.equal(boot2.status, 200);
  assert.equal(hist1.status, 200);
  assert.equal(hist2.status, 200);

  assert.equal(boot1.json.history.compact, true);
  assert.equal(boot2.json.history.compact, 2);
  assert.equal(hist2.json.compact, 2);

  // Deduplication and omitted fields in compact=2 bootstrap
  assert.equal(boot2.json.live.buses, undefined, 'compact=2 bootstrap omits live.buses (derived client-side)');
  assert.equal(boot2.json.live.routes, undefined, 'compact=2 bootstrap omits live.routes');
  assert.equal(boot2.json.history.routes, undefined, 'compact=2 bootstrap omits history.routes');
  assert.equal(boot2.json.history.availableDates, undefined, 'compact=2 bootstrap omits history.availableDates');
  assert.ok(boot2.json.status.routes, 'routes remain in status payload');
  assert.ok(Array.isArray(boot2.json.status.availableDates), 'availableDates remain in status payload');
  assert.ok(boot2.json.live.allFleet.length >= 2);
  for (const f of boot2.json.live.allFleet) {
    assert.equal(f.id, undefined, 'Strips internal DB id from allFleet');
    assert.equal(f.poll_batch_id, undefined, 'Strips internal DB poll_batch_id');
    assert.equal(f.time_iso, undefined, 'Strips redundant time_iso');
    assert.equal(f.time_str, undefined, 'Strips redundant time_str');
    assert.equal(f.last_seen_at, undefined, 'Strips redundant last_seen_at');
  }

  // Decode compact=2 runs back to [ts, avg_r, avg_o] and verify exact parity with compact=1
  const decodeRuns = (runs, baseTs) => {
    const out = [];
    for (const run of runs || []) {
      const t0 = baseTs + run[0] * 60000;
      const rArr = run[1] || [];
      const oArr = run[2] || [];
      for (let i = 0; i < rArr.length; i++) {
        out.push([
          t0 + i * 60000,
          rArr[i] === null ? null : rArr[i] / 10,
          oArr[i] === null ? null : oArr[i] / 10
        ]);
      }
    }
    return out;
  };

  assert.deepEqual(decodeRuns(hist2.json.campus, hist2.json.baseTs), hist1.json.campus);
  assert.deepEqual(decodeRuns(boot2.json.history.campus, boot2.json.history.baseTs), boot1.json.history.campus);
  for (const code of Object.keys(hist1.json.routeBuckets)) {
    assert.deepEqual(
      decodeRuns(hist2.json.routeBuckets[code], hist2.json.baseTs),
      hist1.json.routeBuckets[code],
      `compact=2 routeBuckets[${code}] must decode identically to compact=1`
    );
  }
  assert.ok(boot2.data.length < boot1.data.length, `compact=2 (${boot2.data.length}B) should be smaller than compact=1 (${boot1.data.length}B)`);
});
