import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { REGIONS, BACKBONE_LINKS, REGION_BY_ID } from '../src/core/regions.js';
import { hashPassword, sha256Hex, generateOpaqueToken, sanitizeUser } from './auth.mjs';

export const SERIES_WINDOWS = {
  '15m': { spanMs: 15 * 60 * 1000, bucketMs: 30 * 1000 },
  '1h': { spanMs: 60 * 60 * 1000, bucketMs: 100 * 1000 },
  '24h': { spanMs: 24 * 60 * 60 * 1000, bucketMs: 30 * 60 * 1000 },
  '7d': { spanMs: 7 * 24 * 60 * 60 * 1000, bucketMs: 3 * 60 * 60 * 1000 },
};

export const DEMO_ACCOUNTS = [
  { email: 'admin@orbitops.dev', password: process.env.DEMO_ADMIN_PASSWORD || 'admin123', name: 'Ava Chen', role: 'admin' },
  { email: 'operator@orbitops.dev', password: process.env.DEMO_OPERATOR_PASSWORD || 'operator123', name: 'Marcus Diaz', role: 'operator' },
  { email: 'viewer@orbitops.dev', password: process.env.DEMO_VIEWER_PASSWORD || 'viewer123', name: 'Priya Nair', role: 'viewer' },
];

export class OrbitDatabase {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._migrate();
    this._seedDefaults();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_by TEXT,
        last_used_at INTEGER,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS metric_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        region_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        latency_ms REAL NOT NULL,
        rps REAL NOT NULL,
        error_rate REAL NOT NULL,
        cpu_pct REAL NOT NULL,
        mem_pct REAL NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'sim'
      );
      CREATE INDEX IF NOT EXISTS idx_metric_region_ts ON metric_samples(region_id, ts);
      CREATE INDEX IF NOT EXISTS idx_metric_ts ON metric_samples(ts);

      CREATE TABLE IF NOT EXISTS incidents (
        id TEXT PRIMARY KEY,
        region_id TEXT NOT NULL,
        region_code TEXT NOT NULL,
        city TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        service TEXT NOT NULL,
        status TEXT NOT NULL,
        acknowledged INTEGER NOT NULL DEFAULT 0,
        workflow_stage TEXT NOT NULL DEFAULT 'investigating',
        created_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS incident_comments (
        id TEXT PRIMARY KEY,
        incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        user_id TEXT,
        author_name TEXT NOT NULL,
        author_role TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_comments_incident ON incident_comments(incident_id, created_at);

      CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        region_id TEXT NOT NULL DEFAULT '*',
        metric TEXT NOT NULL CHECK (metric IN ('latency_ms', 'error_rate', 'cpu_pct', 'rps')),
        operator TEXT NOT NULL CHECK (operator IN ('>', '>=', '<', '<=')),
        threshold REAL NOT NULL,
        consecutive_samples INTEGER NOT NULL DEFAULT 3,
        severity TEXT NOT NULL CHECK (severity IN ('degraded', 'critical')),
        cooldown_sec INTEGER NOT NULL DEFAULT 120,
        enabled INTEGER NOT NULL DEFAULT 1,
        webhook_url TEXT,
        webhook_secret TEXT,
        last_triggered_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        rule_id TEXT,
        incident_id TEXT,
        url TEXT NOT NULL,
        status_code INTEGER,
        attempts INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        error_msg TEXT,
        ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        actor_id TEXT,
        actor_email TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        details_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts DESC);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        region_id TEXT,
        region_code TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_id ON events(id);
    `);

    const cols = this.db.prepare('PRAGMA table_info(events)').all();
    if (!cols.some((c) => c.name === 'seq')) {
      this.db.exec(`
        ALTER TABLE events RENAME TO events_legacy;
        CREATE TABLE events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL,
          ts INTEGER NOT NULL,
          level TEXT NOT NULL,
          region_id TEXT,
          region_code TEXT NOT NULL,
          message TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_events_id ON events(id);
        INSERT INTO events (id, ts, level, region_id, region_code, message)
        SELECT id, ts, level, region_id, region_code, message FROM events_legacy ORDER BY rowid ASC;
        DROP TABLE events_legacy;
      `);
    }
  }

  _seedDefaults() {
    const now = Date.now();
    const userCount = this.db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    if (userCount === 0) {
      const insertUser = this.db.prepare(
        'INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const acc of DEMO_ACCOUNTS) {
        insertUser.run(
          `usr_${crypto.randomBytes(6).toString('hex')}`,
          acc.email,
          acc.name,
          hashPassword(acc.password),
          acc.role,
          now
        );
      }
      this.appendAudit({
        actorEmail: 'system',
        actorRole: 'admin',
        action: 'db.seeded_demo_users',
        targetType: 'system',
        targetId: 'users',
        details: { count: DEMO_ACCOUNTS.length },
      });
    }

    const ruleCount = this.db.prepare('SELECT COUNT(*) AS c FROM alert_rules').get().c;
    if (ruleCount === 0) {
      this.createAlertRule({
        name: 'High p95 Latency Breach',
        regionId: '*',
        metric: 'latency_ms',
        operator: '>',
        threshold: 120,
        consecutiveSamples: 3,
        severity: 'degraded',
        cooldownSec: 180,
      });
      this.createAlertRule({
        name: 'Critical Error Rate Surge',
        regionId: '*',
        metric: 'error_rate',
        operator: '>=',
        threshold: 5,
        consecutiveSamples: 2,
        severity: 'critical',
        cooldownSec: 120,
      });
    }

    const envProbeKey = process.env.ORBITOPS_PROBE_KEY;
    if (envProbeKey) {
      const hash = sha256Hex(envProbeKey);
      const exists = this.db.prepare('SELECT id FROM api_keys WHERE key_hash = ?').get(hash);
      if (!exists) {
        this.db.prepare(
          'INSERT INTO api_keys (id, name, prefix, key_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(
          `key_${crypto.randomBytes(5).toString('hex')}`,
          'Docker Probe Worker',
          `${envProbeKey.slice(0, 10)}…`,
          hash,
          'system',
          now
        );
      }
    }

    // Backfill 40 minutes of realistic historical metric samples on a brand-new DB so replay works immediately
    const sampleCount = this.db.prepare('SELECT COUNT(*) AS c FROM metric_samples').get().c;
    if (sampleCount === 0) {
      this.db.exec('BEGIN');
      try {
        const insertSample = this.db.prepare(`
          INSERT INTO metric_samples (region_id, ts, latency_ms, rps, error_rate, cpu_pct, mem_pct, status, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'seed')
        `);
        const steps = 40;
        const stepMs = 60_000;
        for (let i = steps; i >= 1; i--) {
          const ts = now - i * stepMs;
          for (const r of REGIONS) {
            const spike = r.id === 'fra-1' && i >= 18 && i <= 24;
            const wave = Math.sin(i * 0.35 + r.lon * 0.05);
            const lat = Number((r.baseLatencyMs * (spike ? 2.8 : 1 + wave * 0.12)).toFixed(1));
            const rps = Math.round(r.baseRps * (1 + wave * 0.09));
            const err = Number((spike ? r.baseErrorRate + 1.8 : r.baseErrorRate * (0.9 + Math.abs(wave) * 0.25)).toFixed(2));
            const cpu = Number((spike ? 78 : 34 + wave * 10 + (r.lat % 11)).toFixed(1));
            const mem = Number((48 + Math.cos(i * 0.2 + r.lon * 0.03) * 8).toFixed(1));
            const status = spike ? 'degraded' : 'healthy';
            insertSample.run(r.id, ts, lat, rps, err, cpu, mem, status);
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  getUserByEmail(email) {
    return this.db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(String(email).trim());
  }

  getUserById(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  }

  createUser({ email, name, password, role = 'viewer' }) {
    const id = `usr_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.db.prepare(
      'INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, String(email).trim().toLowerCase(), String(name).trim(), hashPassword(password), role, now);
    return sanitizeUser(this.getUserById(id));
  }

  createSession(userId, ttlMs = 7 * 24 * 60 * 60 * 1000) {
    const token = generateOpaqueToken('sess_');
    const now = Date.now();
    this.db.prepare(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
    ).run(sha256Hex(token), userId, now + ttlMs, now);
    return { token, expiresAt: now + ttlMs };
  }

  getSessionUser(token) {
    if (!token) return null;
    const hash = sha256Hex(token);
    const row = this.db.prepare(`
      SELECT u.*, s.expires_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `).get(hash);
    if (!row) return null;
    if (row.expires_at < Date.now()) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
      return null;
    }
    return sanitizeUser(row);
  }

  deleteSession(token) {
    if (!token) return;
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
  }

  createApiKey({ name, createdBy = null }) {
    const rawKey = generateOpaqueToken('ops_');
    const id = `key_${crypto.randomBytes(5).toString('hex')}`;
    const prefix = `${rawKey.slice(0, 10)}…`;
    const now = Date.now();
    this.db.prepare(
      'INSERT INTO api_keys (id, name, prefix, key_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, String(name).trim().slice(0, 64) || 'Ingestion Key', prefix, sha256Hex(rawKey), createdBy, now);
    return { id, name, prefix, key: rawKey, createdAt: now };
  }

  listApiKeys() {
    return this.db.prepare(`
      SELECT id, name, prefix, created_by AS createdBy, last_used_at AS lastUsedAt, revoked_at AS revokedAt, created_at AS createdAt
      FROM api_keys
      ORDER BY created_at DESC
    `).all();
  }

  verifyApiKey(rawKey) {
    if (!rawKey) return null;
    const row = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').get(sha256Hex(rawKey));
    if (!row) return null;
    this.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id);
    return { id: row.id, name: row.name, prefix: row.prefix };
  }

  revokeApiKey(id) {
    const res = this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id);
    return res.changes > 0;
  }

  insertMetricSamples(samples) {
    if (!samples.length) return;
    const stmt = this.db.prepare(`
      INSERT INTO metric_samples (region_id, ts, latency_ms, rps, error_rate, cpu_pct, mem_pct, status, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec('BEGIN');
    try {
      for (const s of samples) {
        stmt.run(s.regionId, s.ts, s.latencyMs, s.rps, s.errorRate, s.cpuPct, s.memPct, s.status, s.source || 'sim');
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  pruneOldMetrics(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    this.db.prepare('DELETE FROM metric_samples WHERE ts < ?').run(cutoff);
  }

  getRegionSeries(regionId, windowKey = '1h') {
    const cfg = SERIES_WINDOWS[windowKey] || SERIES_WINDOWS['1h'];
    const now = Date.now();
    const startTs = now - cfg.spanMs;
    const rows = this.db.prepare(`
      SELECT
        (CAST(ts / ? AS INTEGER) * ?) AS bucketTs,
        ROUND(AVG(latency_ms), 1) AS latencyMs,
        ROUND(AVG(rps), 0) AS rps,
        ROUND(AVG(error_rate), 2) AS errorRate,
        ROUND(AVG(cpu_pct), 1) AS cpuPct,
        COUNT(*) AS samples
      FROM metric_samples
      WHERE region_id = ? AND ts >= ?
      GROUP BY CAST(ts / ? AS INTEGER)
      ORDER BY bucketTs ASC
    `).all(cfg.bucketMs, cfg.bucketMs, regionId, startTs, cfg.bucketMs);

    return {
      regionId,
      window: windowKey,
      startTs,
      endTs: now,
      bucketMs: cfg.bucketMs,
      points: rows,
    };
  }

  getReplayRange() {
    const bounds = this.db.prepare('SELECT MIN(ts) AS minTs, MAX(ts) AS maxTs, COUNT(*) AS count FROM metric_samples').get();
    const incidents = this.db.prepare(`
      SELECT id, region_id AS regionId, region_code AS regionCode, severity, title, created_at AS createdAt, resolved_at AS resolvedAt
      FROM incidents
      ORDER BY created_at DESC
      LIMIT 60
    `).all();
    return {
      minTs: bounds.minTs || Date.now(),
      maxTs: bounds.maxTs || Date.now(),
      sampleCount: bounds.count || 0,
      incidents,
    };
  }

  getReplayFrame(targetTs) {
    const ts = Number(targetTs) || Date.now();
    const regionRows = {};
    const histStmt = this.db.prepare(`
      SELECT * FROM metric_samples
      WHERE region_id = ? AND ts <= ?
      ORDER BY ts DESC
      LIMIT 24
    `);

    const regions = REGIONS.map((def) => {
      const rows = histStmt.all(def.id, ts).reverse();
      const row = rows.length ? rows[rows.length - 1] : null;
      const latencyMs = row ? row.latency_ms : def.baseLatencyMs;
      const rps = row ? Math.round(row.rps) : def.baseRps;
      const errorRate = row ? row.error_rate : def.baseErrorRate;
      const cpuPct = row ? row.cpu_pct : 34;
      const memPct = row ? row.mem_pct : 48;
      const status = row ? row.status : 'healthy';
      const item = {
        ...def,
        status,
        latencyMs,
        rps,
        errorRate,
        cpuPct,
        memPct,
        uptimePct: status === 'critical' ? 99.1 : status === 'degraded' ? 99.78 : 99.98,
        activePods: Math.round(18 + def.baseRps / 2400),
        activeIncidentId: null,
        latencyHistory: rows.length ? rows.map((x) => x.latency_ms) : [latencyMs],
        rpsHistory: rows.length ? rows.map((x) => Math.round(x.rps)) : [rps],
        errorHistory: rows.length ? rows.map((x) => x.error_rate) : [errorRate],
        logs: [{
          id: `replay-${def.id}-${ts}`,
          ts: row ? row.ts : ts,
          level: status === 'critical' ? 'error' : status === 'degraded' ? 'warn' : 'info',
          service: 'replay-store',
          message: `Historical sample (${row?.source || 'seed'}): p95=${latencyMs}ms err=${errorRate}%`,
        }],
        updatedAt: row ? row.ts : ts,
      };
      regionRows[def.id] = item;
      return item;
    });

    const activeIncidents = this.db.prepare(`
      SELECT * FROM incidents
      WHERE created_at <= ? AND (resolved_at IS NULL OR resolved_at > ?)
      ORDER BY created_at DESC
    `).all(ts, ts).map((row) => this._mapIncident(row));

    for (const inc of activeIncidents) {
      if (regionRows[inc.regionId]) {
        regionRows[inc.regionId].activeIncidentId = inc.id;
      }
    }

    const links = BACKBONE_LINKS.map(([from, to], idx) => {
      const a = regionRows[from];
      const b = regionRows[to];
      const worst =
        a.status === 'critical' || b.status === 'critical'
          ? 'critical'
          : a.status === 'degraded' || b.status === 'degraded'
          ? 'degraded'
          : 'healthy';
      return {
        id: `${from}__${to}`,
        from,
        to,
        bandwidthGbps: 40 + ((idx * 17) % 60),
        loadPct: Math.min(99, Math.round(35 + (worst === 'critical' ? 38 : worst === 'degraded' ? 18 : 0))),
        status: worst,
        failover: a.status === 'critical' || b.status === 'critical',
      };
    });

    const totalRps = regions.reduce((s, r) => s + r.rps, 0);
    const avgLatencyMs = Math.round((regions.reduce((s, r) => s + r.latencyMs, 0) / regions.length) * 10) / 10;
    const errorRatePct = Math.round((regions.reduce((s, r) => s + r.errorRate * r.rps, 0) / Math.max(totalRps, 1)) * 100) / 100;

    return {
      ts,
      replay: true,
      summary: {
        totalRps,
        avgLatencyMs,
        errorRatePct,
        regionCount: regions.length,
        healthyCount: regions.filter((r) => r.status === 'healthy').length,
        degradedCount: regions.filter((r) => r.status === 'degraded').length,
        criticalCount: regions.filter((r) => r.status === 'critical').length,
        openIncidents: activeIncidents.length,
        slaPct: Math.round((100 - errorRatePct * 0.15) * 100) / 100,
      },
      regions,
      links,
      incidents: activeIncidents,
      events: this.getRecentEvents(20, ts),
    };
  }

  _mapIncident(row) {
    if (!row) return null;
    return {
      id: row.id,
      regionId: row.region_id,
      regionCode: row.region_code,
      city: row.city,
      type: row.type,
      severity: row.severity,
      title: row.title,
      summary: row.summary,
      service: row.service,
      status: row.status,
      acknowledged: Boolean(row.acknowledged),
      workflowStage: row.workflow_stage || 'investigating',
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at,
    };
  }

  upsertIncident(inc) {
    this.db.prepare(`
      INSERT INTO incidents (
        id, region_id, region_code, city, type, severity, title, summary, service,
        status, acknowledged, workflow_stage, created_by, created_at, updated_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        acknowledged = excluded.acknowledged,
        workflow_stage = excluded.workflow_stage,
        updated_at = excluded.updated_at,
        resolved_at = excluded.resolved_at
    `).run(
      inc.id,
      inc.regionId,
      inc.regionCode,
      inc.city,
      inc.type,
      inc.severity,
      inc.title,
      inc.summary,
      inc.service,
      inc.status,
      inc.acknowledged ? 1 : 0,
      inc.workflowStage || (inc.status === 'resolved' ? 'resolved' : 'investigating'),
      inc.createdBy || 'system',
      inc.createdAt,
      inc.updatedAt,
      inc.resolvedAt || null
    );
  }

  getOpenIncidents() {
    return this.db.prepare(`SELECT * FROM incidents WHERE status = 'open' ORDER BY created_at DESC`).all().map((r) => this._mapIncident(r));
  }

  getRecentIncidents(limit = 30) {
    return this.db.prepare(`SELECT * FROM incidents ORDER BY created_at DESC LIMIT ?`).all(limit).map((r) => this._mapIncident(r));
  }

  getIncident(id) {
    const row = this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id);
    return this._mapIncident(row);
  }

  getMaxIncidentSeq() {
    const rows = this.db.prepare('SELECT id FROM incidents').all();
    let max = 100;
    for (const r of rows) {
      const m = /^INC-(\d+)$/.exec(r.id);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return max;
  }

  addIncidentComment({ incidentId, user, body }) {
    const id = `cmt_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO incident_comments (id, incident_id, user_id, author_name, author_role, body, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, incidentId, user.id, user.name, user.role, String(body).trim().slice(0, 1000), now);
    return {
      id,
      incidentId,
      userId: user.id,
      authorName: user.name,
      authorRole: user.role,
      body: String(body).trim().slice(0, 1000),
      createdAt: now,
    };
  }

  listIncidentComments(incidentId) {
    return this.db.prepare(`
      SELECT id, incident_id AS incidentId, user_id AS userId, author_name AS authorName,
             author_role AS authorRole, body, created_at AS createdAt
      FROM incident_comments
      WHERE incident_id = ?
      ORDER BY created_at ASC
    `).all(incidentId);
  }

  _mapRule(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      regionId: row.region_id,
      metric: row.metric,
      operator: row.operator,
      threshold: row.threshold,
      consecutiveSamples: row.consecutive_samples,
      severity: row.severity,
      cooldownSec: row.cooldown_sec,
      enabled: Boolean(row.enabled),
      webhookUrl: row.webhook_url || '',
      hasWebhookSecret: Boolean(row.webhook_secret),
      webhookSecret: row.webhook_secret || '',
      lastTriggeredAt: row.last_triggered_at,
      createdAt: row.created_at,
    };
  }

  createAlertRule(rule) {
    const id = `rule_${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO alert_rules (
        id, name, region_id, metric, operator, threshold, consecutive_samples,
        severity, cooldown_sec, enabled, webhook_url, webhook_secret, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      String(rule.name).trim().slice(0, 80),
      rule.regionId && REGION_BY_ID[rule.regionId] ? rule.regionId : '*',
      rule.metric,
      rule.operator,
      Number(rule.threshold),
      Math.max(1, Math.min(20, Number(rule.consecutiveSamples) || 3)),
      rule.severity === 'critical' ? 'critical' : 'degraded',
      Math.max(10, Math.min(86400, Number(rule.cooldownSec) || 120)),
      rule.enabled === false ? 0 : 1,
      rule.webhookUrl ? String(rule.webhookUrl).trim() : null,
      rule.webhookSecret ? String(rule.webhookSecret).trim() : null,
      now
    );
    return this._mapRule(this.db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(id));
  }

  listAlertRules({ includeSecrets = false } = {}) {
    return this.db.prepare('SELECT * FROM alert_rules ORDER BY created_at DESC').all().map((row) => {
      const mapped = this._mapRule(row);
      if (!includeSecrets) delete mapped.webhookSecret;
      return mapped;
    });
  }

  updateAlertRule(id, patch) {
    const existing = this.db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(id);
    if (!existing) return null;
    const nextThreshold = patch.threshold !== undefined && Number.isFinite(Number(patch.threshold))
      ? Number(patch.threshold)
      : existing.threshold;
    const nextCooldown = patch.cooldownSec !== undefined && Number.isFinite(Number(patch.cooldownSec))
      ? Math.max(10, Math.min(86400, Number(patch.cooldownSec)))
      : existing.cooldown_sec;
    this.db.prepare(`
      UPDATE alert_rules
      SET enabled = ?, threshold = ?, cooldown_sec = ?, webhook_url = ?, webhook_secret = ?, last_triggered_at = ?
      WHERE id = ?
    `).run(
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
      nextThreshold,
      nextCooldown,
      patch.webhookUrl !== undefined ? (patch.webhookUrl || null) : existing.webhook_url,
      patch.webhookSecret !== undefined ? (patch.webhookSecret || null) : existing.webhook_secret,
      patch.lastTriggeredAt !== undefined ? patch.lastTriggeredAt : existing.last_triggered_at,
      id
    );
    const updated = this._mapRule(this.db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(id));
    delete updated.webhookSecret;
    return updated;
  }

  deleteAlertRule(id) {
    return this.db.prepare('DELETE FROM alert_rules WHERE id = ?').run(id).changes > 0;
  }

  recordWebhookDelivery({ ruleId, incidentId, url, statusCode, attempts, ok, errorMsg }) {
    const id = `whd_${crypto.randomBytes(5).toString('hex')}`;
    const ts = Date.now();
    this.db.prepare(`
      INSERT INTO webhook_deliveries (id, rule_id, incident_id, url, status_code, attempts, ok, error_msg, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, ruleId || null, incidentId || null, url, statusCode ?? null, attempts, ok ? 1 : 0, errorMsg || null, ts);
    return { id, ruleId, incidentId, url, statusCode, attempts, ok: Boolean(ok), errorMsg, ts };
  }

  listWebhookDeliveries(limit = 30) {
    return this.db.prepare(`
      SELECT id, rule_id AS ruleId, incident_id AS incidentId, url,
             status_code AS statusCode, attempts, ok, error_msg AS errorMsg, ts
      FROM webhook_deliveries
      ORDER BY ts DESC
      LIMIT ?
    `).all(limit).map((r) => ({ ...r, ok: Boolean(r.ok) }));
  }

  appendEvent(evt) {
    const res = this.db.prepare(`
      INSERT INTO events (id, ts, level, region_id, region_code, message)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(evt.id, evt.ts, evt.level, evt.regionId || null, evt.regionCode || 'global', evt.message);
    return { ...evt, seq: Number(res.lastInsertRowid) };
  }

  getLatestEventSeq() {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM events').get();
    return Number(row?.maxSeq || 0);
  }

  getEventsAfter(lastSeq, limit = 100) {
    const rows = this.db.prepare(`
      SELECT seq, id, ts, level, region_id, region_code, message
      FROM events
      WHERE seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `).all(Number(lastSeq), limit + 1);
    const truncated = rows.length > limit;
    const slice = truncated ? rows.slice(rows.length - limit) : rows;
    return {
      truncated,
      events: slice.map((r) => ({
        seq: Number(r.seq),
        id: r.id,
        ts: r.ts,
        level: r.level,
        regionId: r.region_id,
        regionCode: r.region_code,
        message: r.message,
      })),
    };
  }

  getRecentEvents(limit = 30, beforeTs = null) {
    const rows = beforeTs
      ? this.db.prepare('SELECT seq, id, ts, level, region_id, region_code, message FROM events WHERE ts <= ? ORDER BY seq DESC LIMIT ?').all(beforeTs, limit)
      : this.db.prepare('SELECT seq, id, ts, level, region_id, region_code, message FROM events ORDER BY seq DESC LIMIT ?').all(limit);
    return rows.map((r) => ({
      seq: Number(r.seq),
      id: r.id,
      ts: r.ts,
      level: r.level,
      regionId: r.region_id,
      regionCode: r.region_code,
      message: r.message,
    }));
  }

  appendAudit({ actorId = null, actorEmail = 'anonymous', actorRole = 'viewer', action, targetType = null, targetId = null, details = null }) {
    const id = `aud_${crypto.randomBytes(6).toString('hex')}`;
    const ts = Date.now();
    this.db.prepare(`
      INSERT INTO audit_logs (id, ts, actor_id, actor_email, actor_role, action, target_type, target_id, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, ts, actorId, actorEmail, actorRole, action, targetType, targetId, details ? JSON.stringify(details) : null);
    return { id, ts, actorId, actorEmail, actorRole, action, targetType, targetId, details };
  }

  listAuditLogs(limit = 60) {
    return this.db.prepare('SELECT * FROM audit_logs ORDER BY ts DESC LIMIT ?').all(limit).map((r) => ({
      id: r.id,
      ts: r.ts,
      actorId: r.actor_id,
      actorEmail: r.actor_email,
      actorRole: r.actor_role,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      details: r.details_json ? JSON.parse(r.details_json) : null,
    }));
  }

  close() {
    this.db.close();
  }
}
