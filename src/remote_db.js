import pg from 'pg';
import {
  ACTIVE_WINDOW_MS, DAY_MS, BUCKET_MS, SNAPSHOT_SCHEMA, AGGREGATE_COLUMNS,
  queryRange, normalizePoll
} from './db_shared.js';
import { databaseFailure } from './database_errors.js';

// Configure PostgreSQL type parsers so bigints and numerics return as JavaScript numbers
pg.types.setTypeParser(20, val => (val === null ? null : Number(val)));
pg.types.setTypeParser(1700, val => (val === null ? null : parseFloat(val)));

const SETTINGS_SCHEMA = 'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)';
const SCHEMA_VERSION = 4;
const VERSION_SCHEMA = `CREATE TABLE IF NOT EXISTS bus_schema_version (
  id INTEGER PRIMARY KEY, version INTEGER NOT NULL
)`;
const SGT_OFFSET_MS = 8 * 3600000;

const REQUIRED_COLUMNS = {
  settings: ['key', 'value'],
  poll_batches: ['id', 'timestamp', 'records_count', 'source_provider', 'data_coverage', 'monitored_stops'],
  snapshots: [
    'id', 'poll_batch_id', 'timestamp', 'time_iso', 'time_str', 'route_code', 'vehplate',
    'lat', 'lng', 'speed', 'capacity', 'crowd_level', 'occupancy', 'ridership'
  ]
};

const SET_SETTING_SQL = `INSERT INTO settings(key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`;

const META_SETTINGS_KEYS = [
  'snapshots_count_meta',
  'available_dates_meta',
  'fleet_latest_meta',
  'history_24h_meta',
  'analytics_7d_meta'
];

const DELETE_META_SQL = `DELETE FROM settings WHERE key IN (${META_SETTINGS_KEYS.map(() => '?').join(', ')})`;

function parseJsonValue(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function isConstraintOrDbOutage(error) {
  if (!error) return false;
  if (['23505', '23514'].includes(error.code) || /UNIQUE|CHECK|constraint|duplicate/i.test(error.message || '')) {
    return true;
  }
  return Boolean(databaseFailure(error)) && !['42601', '42883', '42P01', '42703'].includes(error.code);
}

function round1(value) {
  return Math.round(value * 10 + 1e-9) / 10;
}

function formatBucketMeta(bucketTs, cache) {
  let cached = cache.get(bucketTs);
  if (!cached) {
    cached = {
      time_iso: new Date(bucketTs).toISOString(),
      time_str: new Date(bucketTs + SGT_OFFSET_MS).toISOString().slice(11, 16),
      sgt_date: new Date(bucketTs + SGT_OFFSET_MS).toISOString().slice(0, 10)
    };
    cache.set(bucketTs, cached);
  }
  return cached;
}

function toPgSql(sql) {
  let index = 1;
  return sql.replace(/\?/g, () => `$${index++}`);
}

export function createClientFromPool(pool) {
  return {
    async execute(queryOrObject, maybeArgs = []) {
      const text = typeof queryOrObject === 'string' ? queryOrObject : (queryOrObject?.sql || '');
      const args = typeof queryOrObject === 'string' ? maybeArgs : (queryOrObject?.args || maybeArgs || []);
      const res = await pool.query(toPgSql(text), args);
      return {
        rows: res.rows || [],
        rowsAffected: res.rowCount ?? 0,
        lastInsertRowid: res.rows?.[0]?.id ?? null
      };
    },
    async batch(statements) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const results = [];
        for (const item of statements) {
          const sqlText = typeof item === 'string' ? item : item.sql;
          const args = typeof item === 'string' ? [] : (item.args || []);
          const res = await client.query(toPgSql(sqlText), args);
          results.push({
            rows: res.rows || [],
            rowsAffected: res.rowCount ?? 0,
            lastInsertRowid: res.rows?.[0]?.id ?? null
          });
        }
        await client.query('COMMIT');
        return results;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    close() {
      return pool.end();
    }
  };
}

function remoteConfig(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new TypeError('SUPABASE_DB_URL must be a valid postgresql:// or postgres:// URL');
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new TypeError('SUPABASE_DB_URL must be a valid postgresql:// or postgres:// URL');
  }
  if (!['postgresql:', 'postgres:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new TypeError('SUPABASE_DB_URL must be a valid postgresql:// or postgres:// URL');
  }
  let connectionString = url.trim();
  const directMatch = parsed.hostname.match(/^db\.([a-z0-9_-]+)\.supabase\.co$/i);
  if (directMatch) {
    const projectRef = directMatch[1];
    const region = process.env.SUPABASE_REGION || 'ap-southeast-1';
    const poolerHost = `aws-0-${region}.pooler.supabase.com`;
    const username = (parsed.username && parsed.username !== 'postgres')
      ? parsed.username
      : `postgres.${projectRef}`;
    const password = parsed.password ? `:${parsed.password}` : '';
    const pathname = parsed.pathname || '/postgres';
    connectionString = `postgresql://${username}${password}@${poolerHost}:6543${pathname}`;
  }
  return {
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) ? 4 : 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    allowExitOnIdle: true,
    keepAlive: true
  };
}

/** Durable, shared Supabase PostgreSQL storage. Every operation awaits lazy schema initialization. */
export class RemoteBusDatabase {
  constructor({ url = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL, client, pool, pgFastPath } = {}) {
    if (client) {
      this.client = client;
    } else {
      const poolConfig = pool ? null : remoteConfig(url);
      this.pool = pool || new pg.Pool(poolConfig);
      this.client = createClientFromPool(this.pool);
    }
    this._pgFastPath = pgFastPath !== undefined ? Boolean(pgFastPath) : !client;
    this.storage = { type: 'supabase', persistent: true };
    this.initialization = null;
    this.closed = false;
    this._inflight = new Map();
    this._cache = {
      totalSnapshots: undefined,
      totalSnapshotsTime: 0,
      availableDates: null,
      availableDatesTime: 0,
      fleet: null,
      fleetTime: 0,
      fleetNowMs: 0
    };
  }

  _coalesce(key, fn) {
    const active = this._inflight.get(key);
    if (active) return active;
    const promise = Promise.resolve().then(fn).finally(() => {
      if (this._inflight.get(key) === promise) {
        this._inflight.delete(key);
      }
    });
    this._inflight.set(key, promise);
    return promise;
  }

  _invalidateCache() {
    this._cache.totalSnapshots = undefined;
    this._cache.availableDates = null;
    this._cache.fleet = null;
  }

  async ready() {
    if (this.closed) throw new Error('Database is closed');
    if (!this.initialization) {
      this.initialization = this.initSchema().catch(error => {
        this.initialization = null;
        throw error;
      });
    }
    await this.initialization;
  }

  async ensureHelperFunctions() {
    const fns = [
      `CREATE OR REPLACE FUNCTION sg_time_str(ts BIGINT) RETURNS TEXT AS $$
        SELECT to_char(to_timestamp(ts / 1000.0) AT TIME ZONE 'Asia/Singapore', 'HH24:MI');
      $$ LANGUAGE SQL IMMUTABLE;`,
      `CREATE OR REPLACE FUNCTION sg_time_iso(ts BIGINT) RETURNS TEXT AS $$
        SELECT to_char(to_timestamp(ts / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
      $$ LANGUAGE SQL IMMUTABLE;`,
      `CREATE OR REPLACE FUNCTION sg_date(ts BIGINT) RETURNS TEXT AS $$
        SELECT to_char(to_timestamp(ts / 1000.0) AT TIME ZONE 'Asia/Singapore', 'YYYY-MM-DD');
      $$ LANGUAGE SQL IMMUTABLE;`,
      `CREATE OR REPLACE FUNCTION sg_hour(ts BIGINT) RETURNS INTEGER AS $$
        SELECT CAST(to_char(to_timestamp(ts / 1000.0) AT TIME ZONE 'Asia/Singapore', 'HH24') AS INTEGER);
      $$ LANGUAGE SQL IMMUTABLE;`
    ];
    await Promise.all(fns.map(sql => this.client.execute({ sql, args: [] }).catch(() => {})));
  }

  async initSchema() {
    const tables = Object.keys(REQUIRED_COLUMNS);

    if (this._pgFastPath) {
      try {
        const [metaQuery, versionQuery] = await Promise.all([
          this.client.execute({
            sql: `SELECT 'col'::text AS kind, c.relname::text AS table_name, a.attname::text AS column_name
                  FROM pg_catalog.pg_class c
                  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
                  WHERE n.nspname = ANY (current_schemas(false))
                    AND c.relkind IN ('r', 'p')
                    AND c.relname IN ('settings', 'poll_batches', 'snapshots', 'bus_schema_version')
                    AND a.attnum > 0 AND NOT a.attisdropped
                  UNION ALL
                  SELECT DISTINCT 'proc'::text AS kind, p.proname::text AS table_name, ''::text AS column_name
                  FROM pg_catalog.pg_proc p
                  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = ANY (current_schemas(false))
                    AND (
                      (p.proname IN ('sg_time_str', 'sg_date', 'sg_hour') AND p.prosrc LIKE '%Asia/Singapore%')
                      OR (p.proname = 'sg_time_iso' AND p.prosrc LIKE '%UTC%')
                    )`,
            args: []
          }),
          this.client.execute({ sql: 'SELECT id, version FROM bus_schema_version', args: [] })
            .catch(err => ({ __queryError: err }))
        ]);

        const existingCols = {};
        const procNames = new Set();
        for (const row of metaQuery.rows) {
          if (row.kind === 'proc' || (!row.kind && row.proname)) {
            procNames.add(String(row.table_name || row.proname).toLowerCase());
            continue;
          }
          if (!row.table_name || !row.column_name) continue;
          const tbl = row.table_name.toLowerCase();
          const col = row.column_name.toLowerCase();
          if (!existingCols[tbl]) existingCols[tbl] = new Set();
          existingCols[tbl].add(col);
        }

        let version = 0;
        const hasVersionTable = Boolean(existingCols['bus_schema_version']?.size);
        if (hasVersionTable) {
          const cols = existingCols['bus_schema_version'];
          if (!cols.has('id') || !cols.has('version')) {
            throw new Error('Unsupported remote database schema for bus_schema_version');
          }
          if (versionQuery.__queryError) throw versionQuery.__queryError;
          if (versionQuery.rows.length !== 1 || versionQuery.rows[0].id !== 1 || !Number.isSafeInteger(versionQuery.rows[0].version)) {
            throw new Error('Unsupported remote database schema version metadata');
          }
          version = versionQuery.rows[0].version;
        }

        const existing = tables.some(t => Boolean(existingCols[t]?.size));
        if (version > SCHEMA_VERSION) {
          throw new Error('Database schema is newer than this application supports');
        }
        if ((existing && version !== SCHEMA_VERSION) || (!existing && (hasVersionTable || version !== 0))) {
          throw new Error('Unsupported remote database schema. Use a fresh Supabase database or import a compatible version 4 schema.');
        }
        if (existing) {
          for (const table of tables) {
            const tableCols = existingCols[table] || new Set();
            if (REQUIRED_COLUMNS[table].some(column => !tableCols.has(column)) || tableCols.has('is_mock')) {
              throw new Error(`Unsupported remote database schema for ${table}`);
            }
          }
          if (procNames.size < 4) {
            await this.ensureHelperFunctions();
          }
          return;
        }
      } catch (err) {
        if (err && /Unsupported remote database|Database schema is newer|database/i.test(err.message) && !/pg_catalog|current_schemas|pg_proc/i.test(err.message)) {
          throw err;
        }
        // If pg_catalog introspection failed (e.g., pg-mem pool), fall back to standard path.
        this._pgFastPath = false;
      }
    }

    const columnQuery = await this.client.execute({
      sql: `SELECT table_name, column_name FROM information_schema.columns
            WHERE table_name IN ('settings', 'poll_batches', 'snapshots', 'bus_schema_version')`,
      args: []
    });

    const existingCols = {};
    for (const row of columnQuery.rows) {
      const tbl = row.table_name.toLowerCase();
      const col = row.column_name.toLowerCase();
      if (!existingCols[tbl]) existingCols[tbl] = new Set();
      existingCols[tbl].add(col);
    }

    let version = 0;
    const hasVersionTable = Boolean(existingCols['bus_schema_version']?.size);
    if (hasVersionTable) {
      const cols = existingCols['bus_schema_version'];
      if (!cols.has('id') || !cols.has('version')) {
        throw new Error('Unsupported remote database schema for bus_schema_version');
      }
      const result = await this.client.execute({ sql: 'SELECT id, version FROM bus_schema_version', args: [] });
      if (result.rows.length !== 1 || result.rows[0].id !== 1 || !Number.isSafeInteger(result.rows[0].version)) {
        throw new Error('Unsupported remote database schema version metadata');
      }
      version = result.rows[0].version;
    }

    const existing = tables.some(t => Boolean(existingCols[t]?.size));
    if (version > SCHEMA_VERSION) {
      throw new Error('Database schema is newer than this application supports');
    }
    if ((existing && version !== SCHEMA_VERSION) || (!existing && (hasVersionTable || version !== 0))) {
      throw new Error('Unsupported remote database schema. Use a fresh Supabase database or import a compatible version 4 schema.');
    }
    if (existing) {
      for (const table of tables) {
        const tableCols = existingCols[table] || new Set();
        if (REQUIRED_COLUMNS[table].some(column => !tableCols.has(column)) || tableCols.has('is_mock')) {
          throw new Error(`Unsupported remote database schema for ${table}`);
        }
      }
      await this.ensureHelperFunctions();
      return;
    }

    await this.ensureHelperFunctions();

    await this.client.batch([
      VERSION_SCHEMA, SETTINGS_SCHEMA,
      ...SNAPSHOT_SCHEMA.split(';').map(sql => sql.trim()).filter(Boolean),
      'CREATE INDEX IF NOT EXISTS idx_snapshots_time ON snapshots(timestamp)',
      'CREATE INDEX IF NOT EXISTS idx_snapshots_vehicle_time ON snapshots(vehplate, timestamp DESC, id DESC)',
      'CREATE INDEX IF NOT EXISTS idx_poll_batches_time ON poll_batches(timestamp DESC, id DESC)',
      {
        sql: 'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
        args: ['last_polled_at', '0']
      },
      {
        sql: 'INSERT INTO bus_schema_version(id, version) VALUES (1, ?) ON CONFLICT(id) DO NOTHING',
        args: [SCHEMA_VERSION]
      }
    ]);
  }

  async rows(sql, args = []) {
    await this.ready();
    const result = await this.client.execute({ sql, args });
    return result.rows.map(row => ({ ...row }));
  }

  async getSetting(key) {
    return (await this.rows('SELECT value FROM settings WHERE key = ?', [key]))[0]?.value ?? null;
  }

  async getSettings(keys = []) {
    if (!Array.isArray(keys) || keys.length === 0) return {};
    const placeholders = keys.map(() => '?').join(', ');
    const rows = await this.rows(`SELECT key, value FROM settings WHERE key IN (${placeholders})`, keys);
    const result = {};
    for (const key of keys) result[key] = null;
    for (const row of rows) result[row.key] = row.value;
    return result;
  }

  async setSetting(key, value) {
    await this.ready();
    await this.client.execute({ sql: SET_SETTING_SQL, args: [key, String(value)] });
  }

  async deleteSetting(key) {
    await this.ready();
    return (await this.client.execute({ sql: 'DELETE FROM settings WHERE key = ?', args: [key] })).rowsAffected;
  }

  async recordPoll(records, timestamp = Date.now(), metadata = {}) {
    const { source, normalized } = normalizePoll(records, timestamp, metadata);
    await this.ready();

    if (this._pgFastPath) {
      const len = normalized.length;
      const timeIso = normalized[0]?.[1] ?? new Date(timestamp).toISOString();
      const timeStr = normalized[0]?.[2] ?? new Date(timestamp + SGT_OFFSET_MS).toISOString().slice(11, 16);
      const routeCodes = new Array(len);
      const vehplates = new Array(len);
      const lats = new Array(len);
      const lngs = new Array(len);
      const speeds = new Array(len);
      const capacities = new Array(len);
      const crowdLevels = new Array(len);
      const occupancies = new Array(len);
      const riderships = new Array(len);
      for (let i = 0; i < len; i++) {
        const rec = normalized[i];
        routeCodes[i] = rec[3];
        vehplates[i] = rec[4];
        lats[i] = rec[5];
        lngs[i] = rec[6];
        speeds[i] = rec[7];
        capacities[i] = rec[8];
        crowdLevels[i] = rec[9];
        occupancies[i] = rec[10];
        riderships[i] = rec[11];
      }
      try {
        const res = await this.client.execute({
          sql: `WITH batch AS (
              INSERT INTO poll_batches(timestamp, records_count, source_provider, data_coverage, monitored_stops)
              VALUES (?, ?, ?, ?, ?)
              RETURNING id
            ),
            inserted_snapshots AS (
              INSERT INTO snapshots (
                poll_batch_id, timestamp, time_iso, time_str, route_code, vehplate,
                lat, lng, speed, capacity, crowd_level, occupancy, ridership
              )
              SELECT
                batch.id, ?, ?, ?, u.route_code, u.vehplate,
                u.lat, u.lng, u.speed, u.capacity, u.crowd_level, u.occupancy, u.ridership
              FROM batch
              CROSS JOIN UNNEST(
                ?::text[], ?::text[], ?::double precision[], ?::double precision[],
                ?::double precision[], ?::integer[], ?::text[], ?::double precision[], ?::integer[]
              ) AS u(route_code, vehplate, lat, lng, speed, capacity, crowd_level, occupancy, ridership)
            ),
            updated_setting AS (
              INSERT INTO settings(key, value)
              SELECT 'last_polled_at', CAST(GREATEST(?, COALESCE((SELECT MAX(timestamp) FROM poll_batches), 0)) AS TEXT)
              ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value
            )
            SELECT id FROM batch`,
          args: [
            timestamp, records.length, source.dataProvider, source.coverage, source.monitoredStops,
            timestamp, timeIso, timeStr,
            routeCodes, vehplates, lats, lngs, speeds, capacities, crowdLevels, occupancies, riderships,
            timestamp
          ]
        });
        this._invalidateCache();
        const batchId = res.rows?.[0]?.id ?? res.lastInsertRowid ?? null;
        return { batchId: Number(batchId), recordsCount: records.length, timestamp };
      } catch (error) {
        if (isConstraintOrDbOutage(error)) throw error;
        this._pgFastPath = false;
      }
    }

    const CHUNK_SIZE = 500;
    const snapshotInserts = [];
    for (let i = 0; i < normalized.length; i += CHUNK_SIZE) {
      const chunk = normalized.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk
        .map(() => '((SELECT MAX(id) FROM poll_batches), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .join(', ');
      const args = [];
      for (const record of chunk) args.push(...record);
      snapshotInserts.push({
        sql: `INSERT INTO snapshots (
          poll_batch_id, timestamp, time_iso, time_str, route_code, vehplate,
          lat, lng, speed, capacity, crowd_level, occupancy, ridership
        ) VALUES ${placeholders}`,
        args
      });
    }

    const results = await this.client.batch([
      {
        sql: `INSERT INTO poll_batches(timestamp, records_count, source_provider, data_coverage, monitored_stops)
          VALUES (?, ?, ?, ?, ?) RETURNING id`,
        args: [timestamp, records.length, source.dataProvider, source.coverage, source.monitoredStops]
      },
      ...snapshotInserts,
      {
        sql: `INSERT INTO settings(key, value)
          SELECT 'last_polled_at', CAST(MAX(timestamp) AS TEXT) FROM poll_batches WHERE true
          ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
        args: []
      }
    ]);
    this._invalidateCache();
    const batchId = results[0]?.lastInsertRowid ?? results[0]?.rows?.[0]?.id ?? null;
    return { batchId: Number(batchId), recordsCount: records.length, timestamp };
  }

  async getMetaState(nowMs = Date.now()) {
    await this.ready();
    if (!this._pgFastPath || nowMs > Date.now() + 30000) return null;
    return this._coalesce(`metaState:${Math.floor(nowMs / 2000)}`, async () => {
      try {
        const res = await this.client.execute({
          sql: `SELECT
            (SELECT row_to_json(pb) FROM (
              SELECT id, timestamp, records_count, source_provider, data_coverage, monitored_stops
              FROM poll_batches WHERE timestamp <= ? ORDER BY timestamp DESC, id DESC LIMIT 1
            ) pb) AS latest_poll,
            (SELECT id FROM poll_batches WHERE timestamp <= ? ORDER BY id ASC LIMIT 1) AS min_id,
            (SELECT id FROM poll_batches WHERE timestamp <= ? ORDER BY id DESC LIMIT 1) AS max_id,
            (EXISTS(SELECT 1 FROM snapshots WHERE timestamp > ?) OR EXISTS(SELECT 1 FROM poll_batches WHERE timestamp > ?)) AS has_future,
            (SELECT json_object_agg(key, value) FROM settings WHERE key IN (
              'last_polled_at', 'last_attempt_at', 'last_error',
              'snapshots_count_meta', 'available_dates_meta', 'fleet_latest_meta',
              'history_24h_meta', 'analytics_7d_meta'
            )) AS settings_json`,
          args: [nowMs, nowMs, nowMs, nowMs, nowMs]
        });
        const row = res.rows?.[0];
        if (!row) return null;
        return {
          nowMs,
          latestPoll: parseJsonValue(row.latest_poll) || null,
          minId: row.min_id !== null && row.min_id !== undefined ? Number(row.min_id) : null,
          maxId: row.max_id !== null && row.max_id !== undefined ? Number(row.max_id) : null,
          hasFuture: Boolean(row.has_future),
          settings: parseJsonValue(row.settings_json) || {}
        };
      } catch (error) {
        if (isConstraintOrDbOutage(error)) throw error;
        return null;
      }
    });
  }

  async getLatestPoll(nowMs = Date.now()) {
    return (await this.rows('SELECT * FROM poll_batches WHERE timestamp <= ? ORDER BY timestamp DESC, id DESC LIMIT 1', [nowMs]))[0] ?? null;
  }

  async getLatestLiveBuses(nowMs = Date.now(), latestPoll = undefined) {
    if (latestPoll !== undefined) {
      await this.ready();
      if (!latestPoll || Number(latestPoll.timestamp) < nowMs - ACTIVE_WINDOW_MS || Number(latestPoll.records_count) === 0) {
        return [];
      }
      return this.rows(`
        SELECT s.*, ?::text AS source_provider, ?::text AS data_coverage, ?::text AS monitored_stops
        FROM snapshots s
        WHERE s.poll_batch_id = ? AND s.timestamp <= ?
        ORDER BY s.route_code, s.vehplate
      `, [latestPoll.source_provider, latestPoll.data_coverage, latestPoll.monitored_stops, latestPoll.id, nowMs]);
    }
    return this.rows(`
      SELECT s.*, p.source_provider, p.data_coverage, p.monitored_stops
      FROM snapshots s JOIN poll_batches p ON p.id = s.poll_batch_id
      WHERE p.id = (SELECT id FROM poll_batches WHERE timestamp <= ? ORDER BY timestamp DESC, id DESC LIMIT 1)
        AND p.timestamp >= ? AND s.timestamp <= ? ORDER BY s.route_code, s.vehplate
    `, [nowMs, nowMs - ACTIVE_WINDOW_MS, nowMs]);
  }

  async getAllFleetStatus(nowMs = Date.now(), { latestPoll = undefined, metaState = null } = {}) {
    await this.ready();
    const cache = this._cache;
    const now = Date.now();
    if (cache.fleet && Math.abs(nowMs - cache.fleetNowMs) < 10000 && now - cache.fleetTime < 10000) {
      const latestBatch = cache.fleet.latestBatch;
      const fresh = latestBatch && latestBatch.timestamp >= nowMs - ACTIVE_WINDOW_MS;
      return cache.fleet.records.map(record => ({
        ...record,
        status: !fresh ? 'stale' : record.poll_batch_id === latestBatch?.id ? 'active' : 'inactive',
        last_seen_at: record.timestamp
      }));
    }

    const raw = await this._coalesce(`fleet:${Math.floor(nowMs / 5000)}`, async () => {
      const tNow = Date.now();
      if (cache.fleet && Math.abs(nowMs - cache.fleetNowMs) < 10000 && tNow - cache.fleetTime < 10000) {
        return cache.fleet;
      }

      const canUseWatermark = this._pgFastPath && metaState && !metaState.hasFuture && Math.abs(nowMs - Date.now()) < 30000;
      const effectiveLatest = latestPoll !== undefined ? latestPoll : (metaState ? metaState.latestPoll : undefined);

      if (canUseWatermark) {
        if (metaState.minId === null || metaState.maxId === null) {
          cache.fleet = { latestBatch: null, records: [] };
          cache.fleetTime = Date.now();
          cache.fleetNowMs = nowMs;
          return cache.fleet;
        }
        const parsed = parseJsonValue(metaState.settings?.fleet_latest_meta);
        if (parsed && parsed.minBatchId === metaState.minId && Number.isSafeInteger(parsed.maxBatchId) && metaState.maxId >= parsed.maxBatchId && Array.isArray(parsed.records)) {
          const minTs = nowMs - 30 * DAY_MS;
          if (metaState.maxId === parsed.maxBatchId) {
            const records = parsed.records.filter(r => r.timestamp >= minTs && r.timestamp <= nowMs);
            cache.fleet = { latestBatch: effectiveLatest, records };
            cache.fleetTime = Date.now();
            cache.fleetNowMs = nowMs;
            return cache.fleet;
          }
          if (metaState.maxId - parsed.maxBatchId <= 200) {
            const deltaRes = await this.client.execute({
              sql: `SELECT s.*, pb.source_provider, pb.data_coverage, pb.monitored_stops
                    FROM snapshots s
                    JOIN poll_batches pb ON pb.id = s.poll_batch_id
                    WHERE s.poll_batch_id > ? AND s.poll_batch_id <= ? AND s.timestamp <= ? AND pb.timestamp <= ?
                    ORDER BY s.timestamp DESC, s.id DESC`,
              args: [parsed.maxBatchId, metaState.maxId, nowMs, nowMs]
            });
            const byPlate = new Map();
            for (const r of parsed.records) {
              if (r.timestamp >= minTs && r.timestamp <= nowMs) byPlate.set(r.vehplate, r);
            }
            for (const row of deltaRes.rows) {
              const r = { ...row };
              if (r.timestamp < minTs || r.timestamp > nowMs) continue;
              const existing = byPlate.get(r.vehplate);
              if (!existing || r.timestamp > existing.timestamp || (r.timestamp === existing.timestamp && r.id > existing.id)) {
                byPlate.set(r.vehplate, r);
              }
            }
            const records = [...byPlate.values()].sort((a, b) =>
              a.route_code !== b.route_code ? a.route_code.localeCompare(b.route_code) : a.vehplate.localeCompare(b.vehplate)
            );
            this.client.execute({
              sql: SET_SETTING_SQL,
              args: ['fleet_latest_meta', JSON.stringify({ minBatchId: metaState.minId, maxBatchId: metaState.maxId, records })]
            }).catch(() => {});
            cache.fleet = { latestBatch: effectiveLatest, records };
            cache.fleetTime = Date.now();
            cache.fleetNowMs = nowMs;
            return cache.fleet;
          }
        }
      }

      const latestPromise = effectiveLatest !== undefined
        ? Promise.resolve({ rows: effectiveLatest ? [effectiveLatest] : [] })
        : this.client.execute({
            sql: 'SELECT * FROM poll_batches WHERE timestamp <= ? ORDER BY timestamp DESC, id DESC LIMIT 1',
            args: [nowMs]
          });

      const fallbackFleetSql = `SELECT DISTINCT ON (s.vehplate)
          s.*, p.source_provider, p.data_coverage, p.monitored_stops
        FROM snapshots s JOIN poll_batches p ON p.id = s.poll_batch_id
        WHERE s.timestamp >= ? AND s.timestamp <= ? AND p.timestamp <= ?
        ORDER BY s.vehplate, s.timestamp DESC, s.poll_batch_id DESC, s.id DESC`;

      let fleetPromise;
      if (this._pgFastPath) {
        fleetPromise = this.client.execute({
          sql: `WITH RECURSIVE plates AS (
            (SELECT s.vehplate FROM snapshots s WHERE s.timestamp <= ? ORDER BY s.vehplate ASC LIMIT 1)
            UNION ALL
            SELECT (
              SELECT s.vehplate FROM snapshots s
              WHERE s.vehplate > p.vehplate AND s.timestamp <= ?
              ORDER BY s.vehplate ASC LIMIT 1
            )
            FROM plates p
            WHERE p.vehplate IS NOT NULL
          )
          SELECT lat_s.*
          FROM plates pl
          JOIN LATERAL (
            SELECT s.*, pb.source_provider, pb.data_coverage, pb.monitored_stops
            FROM snapshots s
            JOIN poll_batches pb ON pb.id = s.poll_batch_id
            WHERE s.vehplate = pl.vehplate AND s.timestamp >= ? AND s.timestamp <= ? AND pb.timestamp <= ?
            ORDER BY s.timestamp DESC, s.id DESC
            LIMIT 1
          ) lat_s ON true
          WHERE pl.vehplate IS NOT NULL`,
          args: [nowMs, nowMs, nowMs - 30 * DAY_MS, nowMs, nowMs]
        }).catch(err => {
          if (isConstraintOrDbOutage(err)) throw err;
          this._pgFastPath = false;
          return this.client.execute({
            sql: fallbackFleetSql,
            args: [nowMs - 30 * DAY_MS, nowMs, nowMs]
          });
        });
      } else {
        fleetPromise = this.client.execute({
          sql: fallbackFleetSql,
          args: [nowMs - 30 * DAY_MS, nowMs, nowMs]
        });
      }

      const [latestRes, fleetRes] = await Promise.all([latestPromise, fleetPromise]);
      const latestBatch = latestRes.rows[0] || null;
      const records = fleetRes.rows.slice().sort((a, b) => {
        if (a.route_code !== b.route_code) return a.route_code.localeCompare(b.route_code);
        return a.vehplate.localeCompare(b.vehplate);
      });
      if (canUseWatermark && metaState.minId !== null && metaState.maxId !== null) {
        this.client.execute({
          sql: SET_SETTING_SQL,
          args: ['fleet_latest_meta', JSON.stringify({ minBatchId: metaState.minId, maxBatchId: metaState.maxId, records })]
        }).catch(() => {});
      }
      cache.fleet = { latestBatch, records };
      cache.fleetTime = Date.now();
      cache.fleetNowMs = nowMs;
      return cache.fleet;
    });

    const latestBatch = raw.latestBatch;
    const fresh = latestBatch && latestBatch.timestamp >= nowMs - ACTIVE_WINDOW_MS;
    return raw.records.map(record => ({
      ...record,
      status: !fresh ? 'stale' : record.poll_batch_id === latestBatch.id ? 'active' : 'inactive',
      last_seen_at: record.timestamp
    }));
  }

  async getTotalSnapshotsCount({ metaState = null } = {}) {
    await this.ready();
    const now = Date.now();
    if (this._cache.totalSnapshots !== undefined && now - this._cache.totalSnapshotsTime < 60000) {
      return this._cache.totalSnapshots;
    }
    return this._coalesce('totalSnapshots', async () => {
      const ts = Date.now();
      if (this._cache.totalSnapshots !== undefined && ts - this._cache.totalSnapshotsTime < 60000) {
        return this._cache.totalSnapshots;
      }
      let count;
      if (this._pgFastPath) {
        try {
          const row = metaState
            ? {
                meta: metaState.settings?.snapshots_count_meta ?? null,
                min_id: metaState.minId,
                max_id: metaState.maxId,
                has_future: metaState.hasFuture
              }
            : (await this.client.execute({
                sql: `SELECT
                  (SELECT value FROM settings WHERE key = 'snapshots_count_meta') AS meta,
                  (SELECT id FROM poll_batches WHERE timestamp <= ? ORDER BY id ASC LIMIT 1) AS min_id,
                  (SELECT id FROM poll_batches WHERE timestamp <= ? ORDER BY id DESC LIMIT 1) AS max_id,
                  (EXISTS(SELECT 1 FROM snapshots WHERE timestamp > ?) OR EXISTS(SELECT 1 FROM poll_batches WHERE timestamp > ?)) AS has_future`,
                args: [ts, ts, ts, ts]
              })).rows[0] || {};
          if (!row.has_future) {
            if (row.min_id === null || row.min_id === undefined || row.max_id === null || row.max_id === undefined) {
              count = 0;
            } else {
              const minId = Number(row.min_id);
              const maxId = Number(row.max_id);
              const parsed = parseJsonValue(row.meta);
              if (parsed && Number.isSafeInteger(parsed.count) && parsed.minBatchId === minId && Number.isSafeInteger(parsed.maxBatchId) && maxId >= parsed.maxBatchId) {
                if (maxId === parsed.maxBatchId) {
                  count = parsed.count;
                } else {
                  const deltaRes = await this.client.execute({
                    sql: 'SELECT COALESCE(SUM(records_count), 0)::integer AS delta FROM poll_batches WHERE id > ? AND id <= ? AND timestamp <= ?',
                    args: [parsed.maxBatchId, maxId, ts]
                  });
                  count = parsed.count + Number(deltaRes.rows[0]?.delta ?? 0);
                  await this.client.execute({
                    sql: SET_SETTING_SQL,
                    args: ['snapshots_count_meta', JSON.stringify({ count, minBatchId: minId, maxBatchId: maxId })]
                  }).catch(() => {});
                }
              } else {
                const exactRes = await this.client.execute({
                  sql: `SELECT
                    COUNT(*)::integer AS count,
                    (SELECT id FROM poll_batches WHERE timestamp <= ? ORDER BY id ASC LIMIT 1) AS min_id,
                    (SELECT id FROM poll_batches WHERE timestamp <= ? ORDER BY id DESC LIMIT 1) AS max_id,
                    (EXISTS(SELECT 1 FROM snapshots WHERE timestamp > ?) OR EXISTS(SELECT 1 FROM poll_batches WHERE timestamp > ?)) AS has_future
                  FROM snapshots WHERE timestamp <= ?`,
                  args: [ts, ts, ts, ts, ts]
                });
                const baseRow = exactRes.rows[0] || {};
                count = Number(baseRow.count ?? 0);
                if (!baseRow.has_future && baseRow.min_id !== null && baseRow.max_id !== null) {
                  await this.client.execute({
                    sql: SET_SETTING_SQL,
                    args: ['snapshots_count_meta', JSON.stringify({ count, minBatchId: Number(baseRow.min_id), maxBatchId: Number(baseRow.max_id) })]
                  }).catch(() => {});
                }
              }
            }
          }
        } catch (err) {
          if (isConstraintOrDbOutage(err)) throw err;
          count = undefined;
        }
      }
      if (count === undefined) {
        const res = await this.client.execute({
          sql: 'SELECT COUNT(*)::integer AS count FROM snapshots WHERE timestamp <= ?',
          args: [ts]
        });
        count = Number(res.rows[0]?.count ?? 0);
      }
      this._cache.totalSnapshots = count;
      this._cache.totalSnapshotsTime = Date.now();
      return count;
    });
  }

  async getDataSources(startTimeMs, endTimeMs) {
    const range = queryRange(startTimeMs, endTimeMs, 7 * DAY_MS);
    return (await this.rows(`
      SELECT source_provider, data_coverage, monitored_stops,
        COUNT(*)::integer AS batch_count, SUM(records_count)::integer AS records_count,
        MIN(timestamp) AS first_observed_at, MAX(timestamp) AS last_observed_at
      FROM poll_batches WHERE timestamp >= ? AND timestamp <= ?
      GROUP BY source_provider, data_coverage, monitored_stops
      ORDER BY source_provider, data_coverage, monitored_stops
    `, [range.start, range.end])).map(row => ({
      dataProvider: row.source_provider, coverage: row.data_coverage,
      monitoredStops: JSON.parse(row.monitored_stops), batchCount: row.batch_count,
      recordsCount: row.records_count, firstObservedAt: row.first_observed_at, lastObservedAt: row.last_observed_at
    }));
  }

  async getDataSourcesDual(dayStart, weekStart, endTimeMs) {
    const r24 = queryRange(dayStart, endTimeMs, DAY_MS);
    const r7 = queryRange(weekStart, endTimeMs, 7 * DAY_MS);
    const outerStart = Math.min(r24.start, r7.start);
    const end = Math.max(r24.end, r7.end);
    await this.ready();
    if (this._pgFastPath) {
      try {
        const res = await this.client.execute({
          sql: `SELECT source_provider, data_coverage, monitored_stops,
            COUNT(*) FILTER (WHERE timestamp >= ?)::integer AS batch_count_7d,
            COALESCE(SUM(records_count) FILTER (WHERE timestamp >= ?), 0)::integer AS records_count_7d,
            MIN(timestamp) FILTER (WHERE timestamp >= ?) AS first_observed_at_7d,
            MAX(timestamp) FILTER (WHERE timestamp >= ?) AS last_observed_at_7d,
            COUNT(*) FILTER (WHERE timestamp >= ?)::integer AS batch_count_24h,
            COALESCE(SUM(records_count) FILTER (WHERE timestamp >= ?), 0)::integer AS records_count_24h,
            MIN(timestamp) FILTER (WHERE timestamp >= ?) AS first_observed_at_24h,
            MAX(timestamp) FILTER (WHERE timestamp >= ?) AS last_observed_at_24h
          FROM poll_batches WHERE timestamp >= ? AND timestamp <= ?
          GROUP BY source_provider, data_coverage, monitored_stops
          ORDER BY source_provider, data_coverage, monitored_stops`,
          args: [r7.start, r7.start, r7.start, r7.start, r24.start, r24.start, r24.start, r24.start, outerStart, end]
        });
        const sources7d = [];
        const sources24h = [];
        for (const row of res.rows) {
          const stops = JSON.parse(row.monitored_stops);
          if (row.batch_count_7d > 0) {
            sources7d.push({
              dataProvider: row.source_provider, coverage: row.data_coverage, monitoredStops: stops,
              batchCount: row.batch_count_7d, recordsCount: row.records_count_7d,
              firstObservedAt: row.first_observed_at_7d, lastObservedAt: row.last_observed_at_7d
            });
          }
          if (row.batch_count_24h > 0) {
            sources24h.push({
              dataProvider: row.source_provider, coverage: row.data_coverage, monitoredStops: stops,
              batchCount: row.batch_count_24h, recordsCount: row.records_count_24h,
              firstObservedAt: row.first_observed_at_24h, lastObservedAt: row.last_observed_at_24h
            });
          }
        }
        return { sources24h, sources7d };
      } catch (err) {
        if (isConstraintOrDbOutage(err)) throw err;
      }
    }
    const [sources24h, sources7d] = await Promise.all([
      this.getDataSources(r24.start, r24.end),
      this.getDataSources(r7.start, r7.end)
    ]);
    return { sources24h, sources7d };
  }

  async get24HourHistory(startTimeMs, endTimeMs, { includeVehicles = true, plate = null, compact = false, metaState = null } = {}) {
    const range = queryRange(startTimeMs, endTimeMs, DAY_MS);
    await this.ready();

    if (plate && typeof plate === 'string') {
      const cleanPlate = plate.trim();
      const res = await this.client.execute({
        sql: `SELECT
          CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS} AS bucket_ts,
          ROUND(AVG(ridership)::numeric, 1) AS avg_ridership,
          ROUND((AVG(occupancy) * 100)::numeric, 1) AS avg_occupancy_pct,
          COUNT(*)::integer AS sample_count,
          COUNT(occupancy)::integer AS occupancy_sample_count,
          COUNT(ridership)::integer AS ridership_sample_count,
          1::integer AS active_buses,
          sg_time_str(CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS}) AS time_str,
          sg_time_iso(CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS}) AS time_iso,
          vehplate, route_code
        FROM snapshots
        WHERE vehplate = ? AND timestamp >= ? AND timestamp <= ?
        GROUP BY bucket_ts, vehplate, route_code
        ORDER BY bucket_ts, vehplate`,
        args: [cleanPlate, range.start, range.end]
      });
      return {
        routeData: [],
        campusData: [],
        vehicleData: res.rows.map(row => ({ ...row }))
      };
    }

    if (this._pgFastPath) {
      const canUseWatermark = compact && metaState && !metaState.hasFuture &&
        Math.abs(range.end - Date.now()) < 30000 && Math.abs((range.end - range.start) - DAY_MS) < 5000;
      if (canUseWatermark) {
        if (metaState.minId === null || metaState.maxId === null) {
          return { compact: true, campus: [], routeBuckets: {}, vehicleDutyByDate: {} };
        }
        const parsed = parseJsonValue(metaState.settings?.history_24h_meta);
        if (parsed && parsed.minBatchId === metaState.minId && parsed.maxBatchId === metaState.maxId &&
            Date.now() - (parsed.computedAt || 0) < 60000 && parsed.data) {
          return parsed.data;
        }
      }

      try {
        if (compact) {
          const res = await this.client.execute({
            sql: `WITH base AS (
              SELECT
                (timestamp / ${BUCKET_MS}) * ${BUCKET_MS} AS bucket_ts,
                route_code,
                vehplate,
                SUM(ridership)::double precision AS sum_r,
                COUNT(ridership)::integer AS cnt_r,
                SUM(occupancy)::double precision AS sum_o,
                COUNT(occupancy)::integer AS cnt_o
              FROM snapshots
              WHERE timestamp >= ? AND timestamp <= ?
              GROUP BY 1, 2, 3
            ),
            campus_agg AS (
              SELECT
                bucket_ts,
                CASE WHEN SUM(cnt_r) > 0 THEN ROUND((SUM(sum_r) / SUM(cnt_r))::numeric, 1)::double precision ELSE NULL END AS avg_r,
                CASE WHEN SUM(cnt_o) > 0 THEN ROUND(((SUM(sum_o) * 100.0) / SUM(cnt_o))::numeric, 1)::double precision ELSE NULL END AS avg_o
              FROM base
              GROUP BY bucket_ts
              ORDER BY bucket_ts
            ),
            route_agg AS (
              SELECT
                route_code,
                bucket_ts,
                CASE WHEN SUM(cnt_r) > 0 THEN ROUND((SUM(sum_r) / SUM(cnt_r))::numeric, 1)::double precision ELSE NULL END AS avg_r,
                CASE WHEN SUM(cnt_o) > 0 THEN ROUND(((SUM(sum_o) * 100.0) / SUM(cnt_o))::numeric, 1)::double precision ELSE NULL END AS avg_o
              FROM base
              GROUP BY route_code, bucket_ts
              ORDER BY route_code, bucket_ts
            ),
            route_json AS (
              SELECT
                route_code,
                json_agg(json_build_array(bucket_ts, avg_r, avg_o) ORDER BY bucket_ts) AS pts
              FROM route_agg
              GROUP BY route_code
            ),
            duty_agg AS (
              SELECT
                vehplate,
                to_char(to_timestamp((bucket_ts + 28800000) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS sgt_date,
                COUNT(*)::integer AS mins
              FROM base
              GROUP BY vehplate, 2
            ),
            duty_plate_json AS (
              SELECT
                vehplate,
                json_object_agg(sgt_date, mins) AS dates_obj
              FROM duty_agg
              GROUP BY vehplate
            )
            SELECT
              COALESCE((SELECT json_agg(json_build_array(bucket_ts, avg_r, avg_o) ORDER BY bucket_ts) FROM campus_agg), '[]'::json) AS campus,
              COALESCE((SELECT json_object_agg(route_code, pts) FROM route_json), '{}'::json) AS route_buckets,
              COALESCE((SELECT json_object_agg(vehplate, dates_obj) FROM duty_plate_json), '{}'::json) AS vehicle_duty`,
            args: [range.start, range.end]
          });
          const row = res.rows?.[0] || {};
          const compactResult = {
            compact: true,
            campus: parseJsonValue(row.campus) || [],
            routeBuckets: parseJsonValue(row.route_buckets) || {},
            vehicleDutyByDate: parseJsonValue(row.vehicle_duty) || {}
          };
          if (canUseWatermark && metaState.minId !== null && metaState.maxId !== null) {
            this.client.execute({
              sql: SET_SETTING_SQL,
              args: ['history_24h_meta', JSON.stringify({ minBatchId: metaState.minId, maxBatchId: metaState.maxId, computedAt: Date.now(), data: compactResult })]
            }).catch(() => {});
          }
          return compactResult;
        }

        const res = await this.client.execute({
          sql: `SELECT
            (timestamp / ${BUCKET_MS}) * ${BUCKET_MS} AS bucket_ts,
            route_code,
            vehplate,
            SUM(ridership)::double precision AS sum_r,
            COUNT(ridership)::integer AS cnt_r,
            SUM(occupancy)::double precision AS sum_o,
            COUNT(occupancy)::integer AS cnt_o,
            COUNT(*)::integer AS cnt_all
          FROM snapshots
          WHERE timestamp >= ? AND timestamp <= ?
          GROUP BY 1, 2, 3`,
          args: [range.start, range.end]
        });

        const bucketMetaCache = new Map();
        const campusBuckets = new Map();
        const routeBuckets = new Map();
        const vehicleRows = includeVehicles && !compact ? [] : null;
        const vehicleDutyByDate = compact ? {} : null;

        for (const row of res.rows) {
          const bucketTs = Number(row.bucket_ts);
          const routeCode = row.route_code;
          const vehplate = row.vehplate;
          const sumR = row.sum_r === null ? 0 : Number(row.sum_r);
          const cntR = Number(row.cnt_r || 0);
          const sumO = row.sum_o === null ? 0 : Number(row.sum_o);
          const cntO = Number(row.cnt_o || 0);
          const cntAll = Number(row.cnt_all || 0);

          let cb = campusBuckets.get(bucketTs);
          if (!cb) {
            cb = { bucket_ts: bucketTs, sum_r: 0, cnt_r: 0, sum_o: 0, cnt_o: 0, cnt_all: 0, plates: new Set() };
            campusBuckets.set(bucketTs, cb);
          }
          cb.sum_r += sumR;
          cb.cnt_r += cntR;
          cb.sum_o += sumO;
          cb.cnt_o += cntO;
          cb.cnt_all += cntAll;
          cb.plates.add(vehplate);

          const rk = `${bucketTs}\0${routeCode}`;
          let rb = routeBuckets.get(rk);
          if (!rb) {
            rb = { bucket_ts: bucketTs, route_code: routeCode, sum_r: 0, cnt_r: 0, sum_o: 0, cnt_o: 0, cnt_all: 0, plates: new Set() };
            routeBuckets.set(rk, rb);
          }
          rb.sum_r += sumR;
          rb.cnt_r += cntR;
          rb.sum_o += sumO;
          rb.cnt_o += cntO;
          rb.cnt_all += cntAll;
          rb.plates.add(vehplate);

          if (compact) {
            const { sgt_date } = formatBucketMeta(bucketTs, bucketMetaCache);
            let plateMap = vehicleDutyByDate[vehplate];
            if (!plateMap) {
              plateMap = {};
              vehicleDutyByDate[vehplate] = plateMap;
            }
            plateMap[sgt_date] = (plateMap[sgt_date] || 0) + 1;
          } else if (vehicleRows) {
            const meta = formatBucketMeta(bucketTs, bucketMetaCache);
            vehicleRows.push({
              bucket_ts: bucketTs,
              avg_ridership: cntR > 0 ? round1(sumR / cntR) : null,
              avg_occupancy_pct: cntO > 0 ? round1((sumO * 100) / cntO) : null,
              sample_count: cntAll,
              occupancy_sample_count: cntO,
              ridership_sample_count: cntR,
              active_buses: 1,
              time_str: meta.time_str,
              time_iso: meta.time_iso,
              vehplate,
              route_code: routeCode
            });
          }
        }

        const sortedCampus = [...campusBuckets.values()].sort((a, b) => a.bucket_ts - b.bucket_ts);
        const sortedRoutes = [...routeBuckets.values()].sort((a, b) =>
          a.bucket_ts - b.bucket_ts || (a.route_code < b.route_code ? -1 : a.route_code > b.route_code ? 1 : 0)
        );

        if (compact) {
          const campus = sortedCampus.map(b => [
            b.bucket_ts,
            b.cnt_r > 0 ? round1(b.sum_r / b.cnt_r) : null,
            b.cnt_o > 0 ? round1((b.sum_o * 100) / b.cnt_o) : null
          ]);
          const routeBuckets = {};
          for (const b of sortedRoutes) {
            let list = routeBuckets[b.route_code];
            if (!list) {
              list = [];
              routeBuckets[b.route_code] = list;
            }
            list.push([
              b.bucket_ts,
              b.cnt_r > 0 ? round1(b.sum_r / b.cnt_r) : null,
              b.cnt_o > 0 ? round1((b.sum_o * 100) / b.cnt_o) : null
            ]);
          }
          return { compact: true, campus, routeBuckets, vehicleDutyByDate };
        }

        if (vehicleRows) {
          vehicleRows.sort((a, b) =>
            a.bucket_ts - b.bucket_ts || (a.vehplate < b.vehplate ? -1 : a.vehplate > b.vehplate ? 1 : 0)
          );
        }

        return {
          routeData: sortedRoutes.map(b => {
            const meta = formatBucketMeta(b.bucket_ts, bucketMetaCache);
            return {
              bucket_ts: b.bucket_ts,
              avg_ridership: b.cnt_r > 0 ? round1(b.sum_r / b.cnt_r) : null,
              avg_occupancy_pct: b.cnt_o > 0 ? round1((b.sum_o * 100) / b.cnt_o) : null,
              sample_count: b.cnt_all,
              occupancy_sample_count: b.cnt_o,
              ridership_sample_count: b.cnt_r,
              active_buses: b.plates.size,
              time_str: meta.time_str,
              time_iso: meta.time_iso,
              route_code: b.route_code
            };
          }),
          campusData: sortedCampus.map(b => {
            const meta = formatBucketMeta(b.bucket_ts, bucketMetaCache);
            return {
              bucket_ts: b.bucket_ts,
              avg_ridership: b.cnt_r > 0 ? round1(b.sum_r / b.cnt_r) : null,
              avg_occupancy_pct: b.cnt_o > 0 ? round1((b.sum_o * 100) / b.cnt_o) : null,
              sample_count: b.cnt_all,
              occupancy_sample_count: b.cnt_o,
              ridership_sample_count: b.cnt_r,
              active_buses: b.plates.size,
              time_str: meta.time_str,
              time_iso: meta.time_iso
            };
          }),
          vehicleData: vehicleRows || []
        };
      } catch (err) {
        if (isConstraintOrDbOutage(err)) throw err;
        this._pgFastPath = false;
      }
    }

    const select = `
      CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS} AS bucket_ts,
      ${AGGREGATE_COLUMNS},
      sg_time_str(CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS}) AS time_str,
      sg_time_iso(CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS}) AS time_iso
    `;
    const vehicleSelect = `
      CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS} AS bucket_ts,
      ROUND(AVG(ridership)::numeric, 1) AS avg_ridership,
      ROUND((AVG(occupancy) * 100)::numeric, 1) AS avg_occupancy_pct,
      COUNT(*)::integer AS sample_count,
      COUNT(occupancy)::integer AS occupancy_sample_count,
      COUNT(ridership)::integer AS ridership_sample_count,
      1::integer AS active_buses,
      sg_time_str(CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS}) AS time_str,
      sg_time_iso(CAST(timestamp / ${BUCKET_MS} AS BIGINT) * ${BUCKET_MS}) AS time_iso
    `;
    const needVehicles = includeVehicles || compact;
    const queries = [
      this.client.execute({
        sql: `SELECT ${select}, route_code FROM snapshots
          WHERE timestamp >= ? AND timestamp <= ? GROUP BY bucket_ts, route_code ORDER BY bucket_ts, route_code`,
        args: [range.start, range.end]
      }),
      this.client.execute({
        sql: `SELECT ${select} FROM snapshots
          WHERE timestamp >= ? AND timestamp <= ? GROUP BY bucket_ts ORDER BY bucket_ts`,
        args: [range.start, range.end]
      })
    ];
    if (needVehicles) {
      queries.push(this.client.execute({
        sql: `SELECT ${vehicleSelect}, vehplate, route_code FROM snapshots
          WHERE timestamp >= ? AND timestamp <= ? GROUP BY bucket_ts, vehplate, route_code ORDER BY bucket_ts, vehplate`,
        args: [range.start, range.end]
      }));
    }
    const [routeData, campusData, vehicleData] = await Promise.all(queries);

    if (compact) {
      const bucketMetaCache = new Map();
      const campus = campusData.rows.map(r => [r.bucket_ts, r.avg_ridership, r.avg_occupancy_pct]);
      const routeBuckets = {};
      for (const r of routeData.rows) {
        let list = routeBuckets[r.route_code];
        if (!list) {
          list = [];
          routeBuckets[r.route_code] = list;
        }
        list.push([r.bucket_ts, r.avg_ridership, r.avg_occupancy_pct]);
      }
      const vehicleDutyByDate = {};
      for (const r of (vehicleData?.rows || [])) {
        const { sgt_date } = formatBucketMeta(Number(r.bucket_ts), bucketMetaCache);
        let plateMap = vehicleDutyByDate[r.vehplate];
        if (!plateMap) {
          plateMap = {};
          vehicleDutyByDate[r.vehplate] = plateMap;
        }
        plateMap[sgt_date] = (plateMap[sgt_date] || 0) + 1;
      }
      return { compact: true, campus, routeBuckets, vehicleDutyByDate };
    }

    return {
      routeData: routeData.rows.map(row => ({ ...row })),
      campusData: campusData.rows.map(row => ({ ...row })),
      vehicleData: vehicleData ? vehicleData.rows.map(row => ({ ...row })) : []
    };
  }

  async get24HourHistoryCompact(startTimeMs, endTimeMs, options = {}) {
    return this.get24HourHistory(startTimeMs, endTimeMs, { ...options, compact: true });
  }

  async getVehicleSnapshots(vehplate, limit = 200) {
    if (!vehplate || typeof vehplate !== 'string') return [];
    const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 500));
    return (await this.rows(`
      SELECT vehplate, lat, lng, speed, capacity, crowd_level, occupancy, ridership, timestamp, time_str, time_iso
      FROM snapshots WHERE vehplate = ? ORDER BY timestamp DESC LIMIT ?
    `, [vehplate.trim(), safeLimit])).map(row => ({ ...row }));
  }

  async getAvailableDates({ metaState = null } = {}) {
    await this.ready();
    const now = Date.now();
    if (this._cache.availableDates && now - this._cache.availableDatesTime < 300000) {
      return this._cache.availableDates;
    }
    return this._coalesce('availableDates', async () => {
      const ts = Date.now();
      if (this._cache.availableDates && ts - this._cache.availableDatesTime < 300000) {
        return this._cache.availableDates;
      }
      const canUseWatermark = this._pgFastPath && metaState && !metaState.hasFuture;
      if (canUseWatermark) {
        if (metaState.minId === null || metaState.maxId === null) {
          this._cache.availableDates = [];
          this._cache.availableDatesTime = Date.now();
          return [];
        }
        const parsed = parseJsonValue(metaState.settings?.available_dates_meta);
        if (parsed && parsed.minBatchId === metaState.minId && Number.isSafeInteger(parsed.maxBatchId) && metaState.maxId >= parsed.maxBatchId && Array.isArray(parsed.dates)) {
          if (metaState.maxId === parsed.maxBatchId) {
            this._cache.availableDates = parsed.dates;
            this._cache.availableDatesTime = Date.now();
            return parsed.dates;
          }
          const deltaRes = await this.client.execute({
            sql: 'SELECT DISTINCT sg_date(timestamp) AS date FROM poll_batches WHERE id > ? AND id <= ? AND timestamp <= ? AND records_count > 0',
            args: [parsed.maxBatchId, metaState.maxId, ts]
          });
          const merged = new Set(parsed.dates);
          for (const row of deltaRes.rows) {
            if (row.date) merged.add(row.date);
          }
          const result = [...merged].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
          this.client.execute({
            sql: SET_SETTING_SQL,
            args: ['available_dates_meta', JSON.stringify({ minBatchId: metaState.minId, maxBatchId: metaState.maxId, dates: result })]
          }).catch(() => {});
          this._cache.availableDates = result;
          this._cache.availableDatesTime = Date.now();
          return result;
        }
      }

      let result = null;
      if (this._pgFastPath) {
        try {
          const res = await this.client.execute({
            sql: `WITH RECURSIVE days AS (
              (SELECT ((timestamp + 28800000) / 86400000) AS sg_day
               FROM poll_batches WHERE timestamp <= ? AND records_count > 0
               ORDER BY timestamp DESC LIMIT 1)
              UNION ALL
              SELECT (
                SELECT ((timestamp + 28800000) / 86400000)
                FROM poll_batches
                WHERE timestamp < (d.sg_day * 86400000 - 28800000) AND records_count > 0
                ORDER BY timestamp DESC LIMIT 1
              )
              FROM days d
              WHERE d.sg_day IS NOT NULL
            )
            SELECT sg_day FROM days WHERE sg_day IS NOT NULL`,
            args: [ts]
          });
          if (res.rows.length > 0) {
            result = res.rows.map(row => new Date(Number(row.sg_day) * DAY_MS).toISOString().slice(0, 10));
          }
        } catch (err) {
          if (isConstraintOrDbOutage(err)) throw err;
          result = null;
        }
      }
      if (!result || result.length === 0) {
        const dates = (await this.rows(`
          SELECT DISTINCT sg_date(timestamp) AS date
          FROM poll_batches WHERE timestamp <= ? AND records_count > 0 ORDER BY date DESC
        `, [ts])).map(row => row.date);
        result = dates.length > 0 ? dates : (await this.rows(`
          SELECT DISTINCT sg_date(timestamp) AS date
          FROM snapshots WHERE timestamp <= ? ORDER BY date DESC
        `, [ts])).map(row => row.date);
      }
      if (canUseWatermark && metaState.minId !== null && metaState.maxId !== null) {
        this.client.execute({
          sql: SET_SETTING_SQL,
          args: ['available_dates_meta', JSON.stringify({ minBatchId: metaState.minId, maxBatchId: metaState.maxId, dates: result })]
        }).catch(() => {});
      }
      this._cache.availableDates = result;
      this._cache.availableDatesTime = Date.now();
      return result;
    });
  }

  async getCommuteOptimizationAnalytics(startTimeMs, endTimeMs, { metaState = null } = {}) {
    const range = queryRange(startTimeMs, endTimeMs, 7 * DAY_MS);
    await this.ready();

    return this._coalesce(`analytics:${range.start}:${range.end}`, async () => {
      const canUseWatermark = this._pgFastPath && metaState && !metaState.hasFuture &&
        Math.abs(range.end - Date.now()) < 30000 && Math.abs((range.end - range.start) - 7 * DAY_MS) < 5000;
      if (canUseWatermark) {
        if (metaState.minId === null || metaState.maxId === null) {
          return {
            hourlyData: [],
            campusHourly: [],
            busiestHours: [],
            bestWindows: [],
            queryRange: range,
            timezone: 'Asia/Singapore'
          };
        }
        const parsed = parseJsonValue(metaState.settings?.analytics_7d_meta);
        if (parsed && parsed.minBatchId === metaState.minId && parsed.maxBatchId === metaState.maxId &&
            Date.now() - (parsed.computedAt || 0) < 300000 && parsed.data) {
          return { ...parsed.data, queryRange: range };
        }
      }

      if (this._pgFastPath) {
        try {
          const res = await this.client.execute({
            sql: `SELECT
              (((timestamp + 28800000) / 3600000) % 24)::integer AS hour,
              route_code,
              CASE WHEN COUNT(ridership) > 0 THEN ROUND(AVG(ridership)::numeric, 1)::double precision ELSE NULL END AS avg_ridership,
              CASE WHEN COUNT(occupancy) > 0 THEN ROUND((AVG(occupancy) * 100)::numeric, 1)::double precision ELSE NULL END AS avg_occupancy_pct,
              COUNT(*)::integer AS sample_count,
              COUNT(occupancy)::integer AS occupancy_sample_count,
              COUNT(ridership)::integer AS ridership_sample_count,
              COUNT(DISTINCT vehplate)::integer AS active_buses,
              CASE
                WHEN COUNT(occupancy) = 0 THEN NULL
                WHEN AVG(occupancy) < 0.35 THEN 'low'
                WHEN AVG(occupancy) < 0.75 THEN 'medium'
                ELSE 'high'
              END AS crowd_level
            FROM snapshots
            WHERE timestamp >= ? AND timestamp <= ?
            GROUP BY GROUPING SETS ((1, route_code), (1))
            ORDER BY 1, route_code NULLS LAST`,
            args: [range.start, range.end]
          });

          const hourlyData = [];
          const campusHourly = [];
          for (const row of res.rows) {
            const base = {
              hour: Number(row.hour),
              avg_ridership: row.avg_ridership === null ? null : Number(row.avg_ridership),
              avg_occupancy_pct: row.avg_occupancy_pct === null ? null : Number(row.avg_occupancy_pct),
              sample_count: Number(row.sample_count || 0),
              occupancy_sample_count: Number(row.occupancy_sample_count || 0),
              ridership_sample_count: Number(row.ridership_sample_count || 0),
              active_buses: Number(row.active_buses || 0),
              crowd_level: row.crowd_level ?? null
            };
            if (row.route_code !== null && row.route_code !== undefined) {
              hourlyData.push({ ...base, route_code: row.route_code });
            } else {
              campusHourly.push(base);
            }
          }

          const measuredHours = campusHourly.filter(row => row.occupancy_sample_count > 0);
          const payload = {
            hourlyData,
            campusHourly,
            busiestHours: [...measuredHours].sort((a, b) => b.avg_occupancy_pct - a.avg_occupancy_pct || a.hour - b.hour).slice(0, 3),
            bestWindows: [...measuredHours].sort((a, b) => a.avg_occupancy_pct - b.avg_occupancy_pct || a.hour - b.hour).slice(0, 3),
            queryRange: range,
            timezone: 'Asia/Singapore'
          };
          if (canUseWatermark && metaState.minId !== null && metaState.maxId !== null) {
            this.client.execute({
              sql: SET_SETTING_SQL,
              args: ['analytics_7d_meta', JSON.stringify({ minBatchId: metaState.minId, maxBatchId: metaState.maxId, computedAt: Date.now(), data: payload })]
            }).catch(() => {});
          }
          return payload;
        } catch (err) {
          if (isConstraintOrDbOutage(err)) throw err;
          this._pgFastPath = false;
        }
      }

      const select = `
        sg_hour(timestamp) AS hour,
        ${AGGREGATE_COLUMNS},
        CASE
          WHEN AVG(occupancy) IS NULL THEN NULL
          WHEN AVG(occupancy) < 0.35 THEN 'low'
          WHEN AVG(occupancy) < 0.75 THEN 'medium'
          ELSE 'high'
        END AS crowd_level
      `;
      const results = await Promise.all([
        this.client.execute({
          sql: `SELECT ${select}, route_code FROM snapshots
            WHERE timestamp >= ? AND timestamp <= ? GROUP BY sg_hour(timestamp), route_code ORDER BY hour, route_code`,
          args: [range.start, range.end]
        }),
        this.client.execute({
          sql: `SELECT ${select} FROM snapshots
            WHERE timestamp >= ? AND timestamp <= ? GROUP BY sg_hour(timestamp) ORDER BY hour`,
          args: [range.start, range.end]
        })
      ]);
      const [hourlyData, campusHourly] = results.map(result => result.rows.map(row => ({ ...row })));
      const measuredHours = campusHourly.filter(row => row.occupancy_sample_count > 0);
      return {
        hourlyData,
        campusHourly,
        busiestHours: [...measuredHours].sort((a, b) => b.avg_occupancy_pct - a.avg_occupancy_pct || a.hour - b.hour).slice(0, 3),
        bestWindows: [...measuredHours].sort((a, b) => a.avg_occupancy_pct - b.avg_occupancy_pct || a.hour - b.hour).slice(0, 3),
        queryRange: range,
        timezone: 'Asia/Singapore'
      };
    });
  }

  async getHourlyAnalytics(startTimeMs, endTimeMs, options = {}) {
    return this.getCommuteOptimizationAnalytics(startTimeMs, endTimeMs, options);
  }

  async getExportRows(limit = 10000) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000) throw new RangeError('Export limit must be between 1 and 100000');
    const now = Date.now();
    return this.rows(`
      SELECT s.timestamp, s.time_iso, s.time_str, s.route_code, s.vehplate, s.lat, s.lng, s.speed,
        s.capacity, s.crowd_level, s.occupancy, s.ridership, p.source_provider, p.data_coverage, p.monitored_stops
      FROM snapshots s JOIN poll_batches p ON p.id = s.poll_batch_id
      WHERE s.timestamp <= ? AND p.timestamp <= ? ORDER BY s.timestamp DESC, s.id DESC LIMIT ?
    `, [now, now, limit]);
  }

  async pruneRecordsOlderThan(cutoffMs, { batchLimit = 5000 } = {}) {
    if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0) {
      throw new TypeError('Cutoff timestamp must be a non-negative integer');
    }
    const safeLimit = Math.max(1, Math.min(Number(batchLimit) || 5000, 50000));
    await this.ready();

    let totalSnapshotsDeleted = 0;
    let totalBatchesDeleted = 0;

    while (true) {
      const result = await this.client.execute({
        sql: `DELETE FROM snapshots WHERE id IN (
          SELECT id FROM snapshots WHERE timestamp < ? LIMIT ?
        )`,
        args: [cutoffMs, safeLimit]
      });
      const affected = Number(result.rowsAffected || 0);
      totalSnapshotsDeleted += affected;
      if (affected < safeLimit) break;
    }

    while (true) {
      const result = await this.client.execute({
        sql: `DELETE FROM poll_batches WHERE id IN (
          SELECT id FROM poll_batches WHERE timestamp < ? LIMIT ?
        )`,
        args: [cutoffMs, safeLimit]
      });
      const affected = Number(result.rowsAffected || 0);
      totalBatchesDeleted += affected;
      if (affected < safeLimit) break;
    }

    if (this._pgFastPath) {
      await this.client.execute('DROP INDEX IF EXISTS idx_snapshots_route_time').catch(() => {});
      await this.client.execute('DROP INDEX IF EXISTS idx_snapshots_poll_batch').catch(() => {});
    }

    await this.client.execute({ sql: DELETE_META_SQL, args: META_SETTINGS_KEYS }).catch(() => {});
    this._invalidateCache();
    return {
      deletedBatches: totalBatchesDeleted,
      deletedSnapshots: totalSnapshotsDeleted
    };
  }

  async clearAllSnapshots() {
    await this.ready();
    const results = await this.client.batch([
      'DELETE FROM snapshots', 'DELETE FROM poll_batches',
      { sql: SET_SETTING_SQL, args: ['last_polled_at', '0'] },
      { sql: DELETE_META_SQL, args: META_SETTINGS_KEYS }
    ]);
    this._invalidateCache();
    return results[0].rowsAffected;
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      return this.client.close();
    }
  }
}
