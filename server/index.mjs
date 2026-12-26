import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OrbitTelemetryEngine, CHAOS_TYPES } from '../src/core/telemetry.js';
import { REGION_BY_ID } from '../src/core/regions.js';
import { OrbitDatabase, DEMO_ACCOUNTS } from './db.mjs';
import { AlertEngine } from './alerts.mjs';
import { RateLimiter } from './ratelimit.mjs';
import {
  SESSION_COOKIE_NAME,
  parseCookies,
  buildSessionCookie,
  clearSessionCookie,
  verifyPassword,
  hasRole,
  sanitizeUser,
} from './auth.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendSse(res, event, data, id = null) {
  const idLine = id !== null && id !== undefined ? `id: ${id}\n` : '';
  res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readJsonBody(req, limitBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  let decoded;
  try {
    decoded = decodeURIComponent(cleanPath);
  } catch {
    sendJson(res, 400, { error: 'Bad path' });
    return;
  }
  if (decoded !== '/index.html' && decoded !== '/styles.css' && !decoded.startsWith('/src/')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  if (decoded.includes('..')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }
  const resolved = path.resolve(ROOT_DIR, `.${decoded}`);
  if (!resolved.startsWith(ROOT_DIR + path.sep) && resolved !== path.join(ROOT_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });
    fs.createReadStream(resolved).pipe(res);
  });
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'local';
}

export function createOrbitServer(options = {}) {
  const port = options.port ?? (Number(process.env.PORT) || 4173);
  const host = options.host ?? (process.env.HOST || '127.0.0.1');
  const tickMs = options.tickMs ?? (Number(process.env.TICK_MS) || 2000);
  const dbPath = options.dbPath ?? (process.env.ORBITOPS_DB_PATH || path.join(ROOT_DIR, 'data', 'orbitops.sqlite'));
  const autoTick = options.autoTick ?? true;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const db = new OrbitDatabase(dbPath);
  const engine = new OrbitTelemetryEngine({ seed: options.seed });

  const savedIncidents = db.getRecentIncidents(40);
  const savedEvents = db.getRecentEvents(40);
  if (savedIncidents.length > 0) {
    engine.hydrateFromDb({
      incidents: savedIncidents,
      events: savedEvents,
      maxIncidentSeq: db.getMaxIncidentSeq(),
    });
  } else {
    for (const inc of engine.incidents) db.upsertIncident(inc);
    for (const evt of engine.events) db.appendEvent(evt);
  }

  const metricsCounters = {
    requestsTotal: 0,
    ingestSamplesTotal: 0,
    webhookOk: 0,
    webhookFail: 0,
  };

  const alerts = new AlertEngine({
    db,
    fetchImpl,
    onMetric: (kind) => {
      if (kind === 'ok') metricsCounters.webhookOk++;
      else metricsCounters.webhookFail++;
    },
  });

  const authLimiter = new RateLimiter({ windowMs: 60_000, max: 30 });
  const ingestLimiter = new RateLimiter({ windowMs: 60_000, max: 180 });
  const chaosLimiter = new RateLimiter({ windowMs: 60_000, max: 30 });

  const clients = new Set();
  const startedAt = Date.now();
  let samplePersistTick = 0;

  function broadcast(event, data, id = null) {
    for (const res of clients) {
      try {
        sendSse(res, event, data, id);
      } catch {
        clients.delete(res);
      }
    }
  }

  function persistAndBroadcastEvent(evt) {
    if (!evt) return null;
    const saved = db.appendEvent(evt);
    broadcast('event', saved, saved.seq);
    return saved;
  }

  function getAuthUser(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    return db.getSessionUser(token);
  }

  function requireRole(req, res, role) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: 'Authentication required', requiredRole: role });
      return null;
    }
    if (!hasRole(user, role)) {
      sendJson(res, 403, { error: `Requires ${role} role`, currentRole: user.role, requiredRole: role });
      return null;
    }
    return user;
  }

  async function triggerAlertEvaluations(regionsSnapshot) {
    const triggered = alerts.evaluate(regionsSnapshot);
    for (const hit of triggered) {
      const incRes = engine.injectChaos(
        hit.region.id,
        hit.rule.severity === 'critical' ? 'outage' : 'latency_spike',
        { ttlTicks: 24, createdBy: `rule:${hit.rule.name}` }
      );
      incRes.incident.title = `${hit.rule.name} (${hit.value})`;
      incRes.incident.summary = `Alert rule triggered: ${hit.rule.metric} ${hit.rule.operator} ${hit.rule.threshold} on ${hit.region.code}.`;
      db.upsertIncident(incRes.incident);
      db.appendAudit({
        actorEmail: 'alert-engine',
        actorRole: 'admin',
        action: 'alert.rule_triggered',
        targetType: 'incident',
        targetId: incRes.incident.id,
        details: { ruleId: hit.rule.id, ruleName: hit.rule.name, regionId: hit.region.id, value: hit.value },
      });
      persistAndBroadcastEvent(incRes.event);
      if (hit.rule.webhookUrl) {
        alerts.dispatchWebhook({ rule: hit.rule, incident: incRes.incident, eventType: 'incident.opened' }).catch(() => {});
      }
    }
    return triggered.length;
  }

  function buildPrometheusMetrics() {
    const snap = engine.getSnapshot();
    const lines = [
      '# HELP orbitops_sse_clients Active SSE client connections',
      '# TYPE orbitops_sse_clients gauge',
      `orbitops_sse_clients ${clients.size}`,
      '# HELP orbitops_requests_total Total HTTP requests handled',
      '# TYPE orbitops_requests_total counter',
      `orbitops_requests_total ${metricsCounters.requestsTotal}`,
      '# HELP orbitops_ingest_samples_total Total external metric samples ingested',
      '# TYPE orbitops_ingest_samples_total counter',
      `orbitops_ingest_samples_total ${metricsCounters.ingestSamplesTotal}`,
      '# HELP orbitops_webhook_deliveries_total Outbound webhook deliveries by status',
      '# TYPE orbitops_webhook_deliveries_total counter',
      `orbitops_webhook_deliveries_total{status="ok"} ${metricsCounters.webhookOk}`,
      `orbitops_webhook_deliveries_total{status="fail"} ${metricsCounters.webhookFail}`,
      '# HELP orbitops_incidents_open Open incidents count',
      '# TYPE orbitops_incidents_open gauge',
      `orbitops_incidents_open ${snap.summary.openIncidents}`,
      '# HELP orbitops_regions_healthy Healthy regions count',
      '# TYPE orbitops_regions_healthy gauge',
      `orbitops_regions_healthy ${snap.summary.healthyCount}`,
      '# HELP orbitops_region_latency_ms Region p95 latency in ms',
      '# TYPE orbitops_region_latency_ms gauge',
      ...snap.regions.map((r) => `orbitops_region_latency_ms{region="${r.code}",status="${r.status}"} ${r.latencyMs}`),
      '# HELP orbitops_region_rps Region requests per second',
      '# TYPE orbitops_region_rps gauge',
      ...snap.regions.map((r) => `orbitops_region_rps{region="${r.code}"} ${r.rps}`),
      '# HELP orbitops_region_error_rate Region error rate percentage',
      '# TYPE orbitops_region_error_rate gauge',
      ...snap.regions.map((r) => `orbitops_region_error_rate{region="${r.code}"} ${r.errorRate}`),
    ];
    return `${lines.join('\n')}\n`;
  }

  const sessionCookieOpts = (req) => ({
    secure: process.env.NODE_ENV === 'production' && req.headers['x-forwarded-proto'] === 'https',
  });

  const server = http.createServer(async (req, res) => {
    metricsCounters.requestsTotal++;
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname } = url;
    const ip = clientIp(req);

    if (req.method === 'GET' && (pathname === '/api/health' || pathname === '/healthz')) {
      sendJson(res, 200, {
        status: 'ok',
        mode: 'sse',
        persistence: dbPath === ':memory:' ? 'memory' : 'sqlite',
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        clients: clients.size,
        tick: engine.tickCount,
        regions: Object.keys(REGION_BY_ID).length,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/readyz') {
      try {
        db.db.prepare('SELECT 1').get();
        sendJson(res, 200, { ready: true });
      } catch (err) {
        sendJson(res, 503, { ready: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/metrics') {
      const text = buildPrometheusMetrics();
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(text);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/auth/me') {
      sendJson(res, 200, { user: getAuthUser(req) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/demo-accounts') {
      sendJson(res, 200, {
        accounts: DEMO_ACCOUNTS.map(({ email, name, role }) => ({ email, name, role })),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      if (!authLimiter.check(`login:${ip}`).allowed) {
        sendJson(res, 429, { error: 'Too many login attempts. Please wait a minute.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const userRow = db.getUserByEmail(body.email || '');
        if (!userRow || !verifyPassword(body.password || '', userRow.password_hash)) {
          sendJson(res, 401, { error: 'Invalid email or password' });
          return;
        }
        const { token } = db.createSession(userRow.id);
        const user = sanitizeUser(userRow);
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'auth.login',
          targetType: 'user',
          targetId: user.id,
        });
        sendJson(res, 200, { user }, { 'Set-Cookie': buildSessionCookie(token, sessionCookieOpts(req)) });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/demo-login') {
      if (!authLimiter.check(`demo:${ip}`).allowed) {
        sendJson(res, 429, { error: 'Too many requests' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const role = ['admin', 'operator', 'viewer'].includes(body.role) ? body.role : 'viewer';
        const acc = DEMO_ACCOUNTS.find((a) => a.role === role);
        const userRow = acc ? db.getUserByEmail(acc.email) : null;
        if (!userRow) {
          sendJson(res, 404, { error: 'Demo account unavailable' });
          return;
        }
        const { token } = db.createSession(userRow.id);
        const user = sanitizeUser(userRow);
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'auth.demo_login',
          targetType: 'user',
          targetId: user.id,
        });
        sendJson(res, 200, { user }, { 'Set-Cookie': buildSessionCookie(token, sessionCookieOpts(req)) });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/register') {
      if (!authLimiter.check(`reg:${ip}`).allowed) {
        sendJson(res, 429, { error: 'Too many requests' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const name = String(body.name || '').trim();
        const password = String(body.password || '');
        if (!email.includes('@') || name.length < 2 || password.length < 6) {
          sendJson(res, 400, { error: 'Provide valid email, name (2+ chars), and password (6+ chars)' });
          return;
        }
        if (db.getUserByEmail(email)) {
          sendJson(res, 409, { error: 'Account with that email already exists' });
          return;
        }
        const user = db.createUser({ email, name, password, role: 'viewer' });
        const { token } = db.createSession(user.id);
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'auth.register',
          targetType: 'user',
          targetId: user.id,
        });
        sendJson(res, 201, { user }, { 'Set-Cookie': buildSessionCookie(token, sessionCookieOpts(req)) });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME];
      const user = db.getSessionUser(token);
      db.deleteSession(token);
      if (user) {
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'auth.logout',
          targetType: 'user',
          targetId: user.id,
        });
      }
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/snapshot') {
      sendJson(res, 200, engine.getSnapshot());
      return;
    }

    const seriesMatch = pathname.match(/^\/api\/series\/([a-z0-9-]+)$/);
    if (req.method === 'GET' && seriesMatch) {
      const regionId = seriesMatch[1];
      if (!REGION_BY_ID[regionId]) {
        sendJson(res, 404, { error: 'Unknown region' });
        return;
      }
      const win = url.searchParams.get('window') || '1h';
      sendJson(res, 200, db.getRegionSeries(regionId, win));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/replay/range') {
      sendJson(res, 200, db.getReplayRange());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/replay') {
      const tsParam = Number(url.searchParams.get('ts'));
      if (!Number.isFinite(tsParam) || tsParam <= 0) {
        sendJson(res, 400, { error: 'Provide valid ?ts=<epochMs>' });
        return;
      }
      sendJson(res, 200, db.getReplayFrame(tsParam));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      const lastEventRaw = req.headers['last-event-id'] ?? url.searchParams.get('lastEventId');
      const lastSeq = lastEventRaw !== null && lastEventRaw !== '' && /^\d+$/.test(String(lastEventRaw).trim())
        ? Number(String(lastEventRaw).trim())
        : null;
      const latestSeq = db.getLatestEventSeq();
      sendSse(res, 'snapshot', engine.getSnapshot(), latestSeq);
      if (lastSeq !== null && lastSeq < latestSeq) {
        const { events: missed, truncated } = db.getEventsAfter(lastSeq, 100);
        if (truncated) {
          sendSse(res, 'replay_gap', { lastSeq, latestSeq, replayed: missed.length });
        }
        for (const evt of missed) {
          sendSse(res, 'event', { ...evt, replayed: true }, evt.seq);
        }
      }
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ingest') {
      const rawApiKey = req.headers['x-api-key'];
      const keyRec = typeof rawApiKey === 'string' ? db.verifyApiKey(rawApiKey.trim()) : null;
      const adminUser = keyRec ? null : getAuthUser(req);
      if (!keyRec && !hasRole(adminUser, 'admin')) {
        sendJson(res, 401, { error: 'Valid X-API-Key header or admin session required' });
        return;
      }
      const rlKey = keyRec ? `key:${keyRec.id}` : `user:${adminUser.id}`;
      if (!ingestLimiter.check(rlKey).allowed) {
        sendJson(res, 429, { error: 'Ingest rate limit exceeded' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const batch = Array.isArray(body.samples) ? body.samples : [body];
        if (batch.length === 0 || batch.length > 50) {
          sendJson(res, 400, { error: 'Provide between 1 and 50 samples' });
          return;
        }
        const persisted = [];
        for (const item of batch) {
          if (!item || !REGION_BY_ID[item.regionId]) continue;
          const updated = engine.applyExternalSample(item);
          if (!updated) continue;
          persisted.push({
            regionId: updated.id,
            ts: updated.updatedAt,
            latencyMs: updated.latencyMs,
            rps: updated.rps,
            errorRate: updated.errorRate,
            cpuPct: updated.cpuPct,
            memPct: updated.memPct,
            status: updated.status,
            source: item.source || 'ingest',
          });
        }
        if (persisted.length === 0) {
          sendJson(res, 400, { error: 'No valid regionId samples found' });
          return;
        }
        db.insertMetricSamples(persisted);
        metricsCounters.ingestSamplesTotal += persisted.length;
        const snapshot = engine.getSnapshot();
        const alertsTriggered = await triggerAlertEvaluations(snapshot.regions);
        broadcast('snapshot', engine.getSnapshot());
        sendJson(res, 202, {
          accepted: persisted.length,
          alertsTriggered,
          source: keyRec ? keyRec.name : adminUser.email,
        });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/chaos') {
      const user = requireRole(req, res, 'admin');
      if (!user) return;
      if (!chaosLimiter.check(`chaos:${user.id}`).allowed) {
        sendJson(res, 429, { error: 'Chaos injection rate limit exceeded' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const regionIds = Object.keys(REGION_BY_ID);
        const regionId = body.regionId && REGION_BY_ID[body.regionId]
          ? body.regionId
          : regionIds[Math.floor(Math.random() * regionIds.length)];
        const type = body.type && CHAOS_TYPES.includes(body.type)
          ? body.type
          : CHAOS_TYPES[Math.floor(Math.random() * CHAOS_TYPES.length)];
        const result = engine.injectChaos(regionId, type, { ttlTicks: 40, createdBy: user.email });
        db.upsertIncident(result.incident);
        db.insertMetricSamples([{
          regionId: result.region.id,
          ts: result.region.updatedAt,
          latencyMs: result.region.latencyMs,
          rps: result.region.rps,
          errorRate: result.region.errorRate,
          cpuPct: result.region.cpuPct,
          memPct: result.region.memPct,
          status: result.region.status,
          source: 'chaos',
        }]);
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'chaos.inject',
          targetType: 'incident',
          targetId: result.incident.id,
          details: { regionId, type, severity: result.incident.severity },
        });
        const snapshot = engine.getSnapshot();
        broadcast('snapshot', snapshot);
        persistAndBroadcastEvent(result.event);
        sendJson(res, 201, { ...result, snapshot });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    const ackMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)\/ack$/);
    if (req.method === 'POST' && ackMatch) {
      const user = requireRole(req, res, 'operator');
      if (!user) return;
      const result = engine.acknowledgeIncident(ackMatch[1]);
      if (!result) {
        sendJson(res, 404, { error: 'Incident not found' });
        return;
      }
      db.upsertIncident(result.incident);
      db.appendAudit({
        actorId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'incident.ack',
        targetType: 'incident',
        targetId: result.incident.id,
      });
      const snapshot = engine.getSnapshot();
      broadcast('snapshot', snapshot);
      persistAndBroadcastEvent(result.event);
      sendJson(res, 200, { ...result, snapshot });
      return;
    }

    const resolveMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)\/resolve$/);
    if (req.method === 'POST' && resolveMatch) {
      const user = requireRole(req, res, 'operator');
      if (!user) return;
      const result = engine.resolveIncident(resolveMatch[1]);
      if (!result) {
        sendJson(res, 404, { error: 'Incident not found or already resolved' });
        return;
      }
      db.upsertIncident(result.incident);
      db.appendAudit({
        actorId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'incident.resolve',
        targetType: 'incident',
        targetId: result.incident.id,
      });
      const snapshot = engine.getSnapshot();
      broadcast('snapshot', snapshot);
      persistAndBroadcastEvent(result.event);
      sendJson(res, 200, { ...result, snapshot });
      return;
    }

    const stageMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)\/status$/);
    if (req.method === 'POST' && stageMatch) {
      const user = requireRole(req, res, 'operator');
      if (!user) return;
      try {
        const body = await readJsonBody(req);
        const result = engine.updateIncidentStage(stageMatch[1], body.stage, user.name);
        if (!result) {
          sendJson(res, 400, { error: 'Invalid incident ID or stage' });
          return;
        }
        db.upsertIncident(result.incident);
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'incident.stage_change',
          targetType: 'incident',
          targetId: result.incident.id,
          details: { stage: body.stage },
        });
        const snapshot = engine.getSnapshot();
        broadcast('snapshot', snapshot);
        persistAndBroadcastEvent(result.event);
        sendJson(res, 200, { ...result, snapshot });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    const commentsMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)\/comments$/);
    if (commentsMatch) {
      const incidentId = commentsMatch[1];
      if (!db.getIncident(incidentId)) {
        sendJson(res, 404, { error: 'Incident not found' });
        return;
      }
      if (req.method === 'GET') {
        sendJson(res, 200, { comments: db.listIncidentComments(incidentId) });
        return;
      }
      if (req.method === 'POST') {
        const user = requireRole(req, res, 'operator');
        if (!user) return;
        try {
          const body = await readJsonBody(req);
          const text = String(body.body || '').trim();
          if (text.length < 1) {
            sendJson(res, 400, { error: 'Comment cannot be empty' });
            return;
          }
          const comment = db.addIncidentComment({ incidentId, user, body: text });
          db.appendAudit({
            actorId: user.id,
            actorEmail: user.email,
            actorRole: user.role,
            action: 'incident.comment',
            targetType: 'incident',
            targetId: incidentId,
          });
          broadcast('comment', comment);
          sendJson(res, 201, { comment });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }
    }

    if (req.method === 'GET' && pathname === '/api/rules') {
      const user = requireRole(req, res, 'operator');
      if (!user) return;
      sendJson(res, 200, { rules: db.listAlertRules() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rules') {
      const user = requireRole(req, res, 'admin');
      if (!user) return;
      try {
        const body = await readJsonBody(req);
        if (
          !body.name ||
          !['latency_ms', 'error_rate', 'cpu_pct', 'rps'].includes(body.metric) ||
          !['>', '>=', '<', '<='].includes(body.operator) ||
          !Number.isFinite(Number(body.threshold))
        ) {
          sendJson(res, 400, { error: 'Invalid alert rule payload' });
          return;
        }
        const rule = db.createAlertRule(body);
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'rule.create',
          targetType: 'alert_rule',
          targetId: rule.id,
          details: { name: rule.name, metric: rule.metric, threshold: rule.threshold },
        });
        sendJson(res, 201, { rule });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    const ruleMatch = pathname.match(/^\/api\/rules\/(rule_[a-z0-9]+)$/);
    if (ruleMatch) {
      const user = requireRole(req, res, 'admin');
      if (!user) return;
      const ruleId = ruleMatch[1];
      if (req.method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          const rule = db.updateAlertRule(ruleId, body);
          if (!rule) {
            sendJson(res, 404, { error: 'Rule not found' });
            return;
          }
          db.appendAudit({
            actorId: user.id,
            actorEmail: user.email,
            actorRole: user.role,
            action: 'rule.update',
            targetType: 'alert_rule',
            targetId: rule.id,
            details: body,
          });
          sendJson(res, 200, { rule });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'DELETE') {
        const deleted = db.deleteAlertRule(ruleId);
        if (!deleted) {
          sendJson(res, 404, { error: 'Rule not found' });
          return;
        }
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'rule.delete',
          targetType: 'alert_rule',
          targetId: ruleId,
        });
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (req.method === 'GET' && pathname === '/api/webhooks/deliveries') {
      const user = requireRole(req, res, 'operator');
      if (!user) return;
      sendJson(res, 200, { deliveries: db.listWebhookDeliveries(40) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/keys') {
      const user = requireRole(req, res, 'admin');
      if (!user) return;
      sendJson(res, 200, { keys: db.listApiKeys() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/keys') {
      const user = requireRole(req, res, 'admin');
      if (!user) return;
      try {
        const body = await readJsonBody(req);
        const rec = db.createApiKey({ name: body.name || 'Probe Agent', createdBy: user.email });
        db.appendAudit({
          actorId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'apikey.create',
          targetType: 'api_key',
          targetId: rec.id,
          details: { name: rec.name, prefix: rec.prefix },
        });
        sendJson(res, 201, { key: rec });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    const keyMatch = pathname.match(/^\/api\/keys\/(key_[a-z0-9]+)$/);
    if (req.method === 'DELETE' && keyMatch) {
      const user = requireRole(req, res, 'admin');
      if (!user) return;
      const ok = db.revokeApiKey(keyMatch[1]);
      if (!ok) {
        sendJson(res, 404, { error: 'Key not found or already revoked' });
        return;
      }
      db.appendAudit({
        actorId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'apikey.revoke',
        targetType: 'api_key',
        targetId: keyMatch[1],
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/audit') {
      const user = requireRole(req, res, 'operator');
      if (!user) return;
      sendJson(res, 200, { logs: db.listAuditLogs(80) });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'API route not found' });
        return;
      }
      serveStatic(pathname, res);
      return;
    }

    sendJson(res, 405, { error: 'Method not allowed' });
  });

  let tickTimer = null;
  let heartbeatTimer = null;
  if (autoTick) {
    tickTimer = setInterval(async () => {
      const { snapshot, events } = engine.tick({ autoAnomaly: true });
      samplePersistTick++;
      if (samplePersistTick % 3 === 0) {
        db.insertMetricSamples(
          snapshot.regions.map((r) => ({
            regionId: r.id,
            ts: snapshot.ts,
            latencyMs: r.latencyMs,
            rps: r.rps,
            errorRate: r.errorRate,
            cpuPct: r.cpuPct,
            memPct: r.memPct,
            status: r.status,
            source: 'sim',
          }))
        );
        if (samplePersistTick % 90 === 0) db.pruneOldMetrics();
      }
      const savedEventsForTick = [];
      for (const evt of events) {
        savedEventsForTick.push(db.appendEvent(evt));
        const inc = snapshot.incidents.find((i) => evt.message.startsWith(i.id));
        if (inc) db.upsertIncident(inc);
      }
      await triggerAlertEvaluations(snapshot.regions);
      if (clients.size > 0) {
        broadcast('snapshot', engine.getSnapshot());
        for (const evt of savedEventsForTick) broadcast('event', evt, evt.seq);
      }
    }, tickMs);

    heartbeatTimer = setInterval(() => {
      authLimiter.prune();
      ingestLimiter.prune();
      chaosLimiter.prune();
      for (const res of clients) {
        try {
          res.write(': keepalive\n\n');
        } catch {
          clients.delete(res);
        }
      }
    }, 15_000);
  }

  return {
    server,
    db,
    engine,
    alerts,
    start() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address();
          resolve(addr);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (tickTimer) clearInterval(tickTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        for (const res of clients) {
          try { res.end(); } catch { /* ignore */ }
        }
        clients.clear();
        server.close(() => {
          db.close();
          resolve();
        });
      });
    },
  };
}

// Direct CLI execution
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const app = createOrbitServer();
  app.start().then((addr) => {
    const hostLabel = addr.address === '0.0.0.0' ? 'localhost' : addr.address;
    console.log(`OrbitOps full-stack server listening at http://${hostLabel}:${addr.port}`);
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
