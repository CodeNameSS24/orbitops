import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createOrbitServer } from '../server/index.mjs';
import { signWebhookPayload } from '../server/auth.mjs';
import { REGIONS } from '../src/core/regions.js';

async function startTestApp(opts = {}) {
  const webhookCalls = [];
  const mockFetch = async (url, init) => {
    webhookCalls.push({ url, headers: init.headers, body: init.body });
    return { ok: true, status: 200 };
  };

  const app = createOrbitServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    autoTick: false,
    seed: 123,
    fetchImpl: mockFetch,
    ...opts,
  });
  const addr = await app.start();
  const base = `http://127.0.0.1:${addr.port}`;

  const req = async (path, { method = 'GET', body, cookie, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    const cookieVal = setCookie ? setCookie.split(';')[0] : null;
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* plain text */ }
    return { status: res.status, json, text, cookie: cookieVal };
  };

  return { app, base, req, webhookCalls };
}

test('health, readiness, metrics, and static DB protection', async () => {
  const { app, req } = await startTestApp();
  try {
    const health = await req('/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');

    const ready = await req('/readyz');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.ready, true);

    const metrics = await req('/metrics');
    assert.equal(metrics.status, 200);
    assert.match(metrics.text, /orbitops_regions_healthy/);
    assert.match(metrics.text, /orbitops_region_latency_ms\{region="eu-central-1"/);

    const blocked = await req('/data/orbitops.sqlite');
    assert.equal(blocked.status, 403);
    assert.equal((await req('/server/db.mjs')).status, 403);
    assert.equal((await req('/.git/config')).status, 403);
    assert.equal((await req('/Dockerfile')).status, 403);
  } finally {
    await app.close();
  }
});

test('auth lifecycle and strict RBAC enforcement across roles', async () => {
  const { app, req } = await startTestApp();
  try {
    // Unauthenticated mutations blocked with 401
    assert.equal((await req('/api/chaos', { method: 'POST', body: { regionId: 'fra-1' } })).status, 401);
    assert.equal((await req('/api/keys')).status, 401);
    assert.equal((await req('/api/audit')).status, 401);

    // Register a new viewer account
    const reg = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'new@example.com', name: 'New Viewer', password: 'password123' },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.user.role, 'viewer');

    // Duplicate email rejected
    const dup = await req('/api/auth/register', {
      method: 'POST',
      body: { email: 'new@example.com', name: 'Dup', password: 'password123' },
    });
    assert.equal(dup.status, 409);

    // Viewer cannot ack, inject chaos, or read audit logs
    assert.equal((await req('/api/chaos', { method: 'POST', cookie: reg.cookie, body: { regionId: 'nrt-1' } })).status, 403);
    assert.equal((await req('/api/audit', { cookie: reg.cookie })).status, 403);

    // Operator demo login can ack/comment/read audit, cannot chaos or manage keys
    const op = await req('/api/auth/demo-login', { method: 'POST', body: { role: 'operator' } });
    assert.equal(op.status, 200);
    assert.equal(op.json.user.role, 'operator');
    assert.equal((await req('/api/chaos', { method: 'POST', cookie: op.cookie, body: { regionId: 'nrt-1' } })).status, 403);
    assert.equal((await req('/api/keys', { cookie: op.cookie })).status, 403);
    assert.equal((await req('/api/audit', { cookie: op.cookie })).status, 200);

    // Admin demo login can inject chaos, create API key, and operator can comment + resolve
    const admin = await req('/api/auth/demo-login', { method: 'POST', body: { role: 'admin' } });
    assert.equal(admin.status, 200);

    const chaos = await req('/api/chaos', {
      method: 'POST',
      cookie: admin.cookie,
      body: { regionId: 'nrt-1', type: 'outage' },
    });
    assert.equal(chaos.status, 201);
    const incId = chaos.json.incident.id;

    // Operator updates workflow stage, posts comment, acknowledges & resolves
    const stageRes = await req(`/api/incidents/${incId}/status`, {
      method: 'POST',
      cookie: op.cookie,
      body: { stage: 'identified' },
    });
    assert.equal(stageRes.status, 200);
    assert.equal(stageRes.json.incident.workflowStage, 'identified');

    const cmtRes = await req(`/api/incidents/${incId}/comments`, {
      method: 'POST',
      cookie: op.cookie,
      body: { body: 'Failover traffic shifted to ap-southeast-1.' },
    });
    assert.equal(cmtRes.status, 201);

    const cmtList = await req(`/api/incidents/${incId}/comments`);
    assert.equal(cmtList.status, 200);
    assert.equal(cmtList.json.comments.length, 1);

    assert.equal((await req(`/api/incidents/${incId}/ack`, { method: 'POST', cookie: op.cookie })).status, 200);
    assert.equal((await req(`/api/incidents/${incId}/resolve`, { method: 'POST', cookie: op.cookie })).status, 200);

    // Audit log captured actions
    const audit = await req('/api/audit', { cookie: op.cookie });
    assert.ok(audit.json.logs.some((l) => l.action === 'chaos.inject' && l.targetId === incId));
    assert.ok(audit.json.logs.some((l) => l.action === 'incident.comment' && l.targetId === incId));
    assert.ok(audit.json.logs.some((l) => l.action === 'incident.resolve' && l.targetId === incId));

    // Logout invalidates session
    await req('/api/auth/logout', { method: 'POST', cookie: op.cookie });
    assert.equal((await req('/api/auth/me', { cookie: op.cookie })).json.user, null);
  } finally {
    await app.close();
  }
});

test('API key ingestion triggers alert rules and HMAC-signed webhook delivery', async () => {
  const { app, req, webhookCalls } = await startTestApp();
  try {
    const admin = await req('/api/auth/demo-login', { method: 'POST', body: { role: 'admin' } });
    const keyRes = await req('/api/keys', { method: 'POST', cookie: admin.cookie, body: { name: 'CI Probe' } });
    assert.equal(keyRes.status, 201);
    const rawKey = keyRes.json.key.key;

    // Create a rule targeting Sydney with HMAC secret
    const secret = `whsec_${crypto.randomBytes(6).toString('hex')}`;
    const ruleRes = await req('/api/rules', {
      method: 'POST',
      cookie: admin.cookie,
      body: {
        name: 'Sydney Latency Alert',
        regionId: 'syd-1',
        metric: 'latency_ms',
        operator: '>',
        threshold: 100,
        consecutiveSamples: 2,
        severity: 'degraded',
        cooldownSec: 60,
        webhookUrl: 'https://hooks.example.test/orbitops',
        webhookSecret: secret,
      },
    });
    assert.equal(ruleRes.status, 201);

    // Invalid key rejected
    assert.equal((await req('/api/ingest', { method: 'POST', headers: { 'X-API-Key': 'ops_bad' }, body: { regionId: 'syd-1', latencyMs: 180 } })).status, 401);

    // First sample breaches once (should not trigger yet)
    const ing1 = await req('/api/ingest', {
      method: 'POST',
      headers: { 'X-API-Key': rawKey },
      body: { regionId: 'syd-1', latencyMs: 185, rps: 20000, errorRate: 2.1 },
    });
    assert.equal(ing1.status, 202);
    assert.equal(ing1.json.alertsTriggered, 0);

    // Second consecutive sample breaches → opens incident + fires HMAC webhook
    const ing2 = await req('/api/ingest', {
      method: 'POST',
      headers: { 'X-API-Key': rawKey },
      body: { regionId: 'syd-1', latencyMs: 195, rps: 21000, errorRate: 2.4 },
    });
    assert.equal(ing2.status, 202);
    assert.equal(ing2.json.alertsTriggered, 1);

    // Allow microtask webhook dispatch to finish
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(webhookCalls.length, 1);
    assert.equal(
      webhookCalls[0].headers['X-OrbitOps-Signature'],
      signWebhookPayload(webhookCalls[0].body, secret)
    );

    const deliveries = await req('/api/webhooks/deliveries', { cookie: admin.cookie });
    assert.equal(deliveries.status, 200);
    assert.equal(deliveries.json.deliveries[0].ok, true);

    // Revoking key blocks further ingestion
    await req(`/api/keys/${keyRes.json.key.id}`, { method: 'DELETE', cookie: admin.cookie });
    assert.equal((await req('/api/ingest', { method: 'POST', headers: { 'X-API-Key': rawKey }, body: { regionId: 'syd-1', latencyMs: 50 } })).status, 401);
  } finally {
    await app.close();
  }
});

test('SQLite time-bucketed series and historical replay endpoints work', async () => {
  const { app, req } = await startTestApp();
  try {
    const series = await req('/api/series/fra-1?window=1h');
    assert.equal(series.status, 200);
    assert.ok(series.json.points.length >= 10, `expected seeded historical points, got ${series.json.points.length}`);

    const range = await req('/api/replay/range');
    assert.equal(range.status, 200);
    assert.ok(range.json.maxTs > range.json.minTs);

    const midTs = Math.round((range.json.minTs + range.json.maxTs) / 2);
    const frame = await req(`/api/replay?ts=${midTs}`);
    assert.equal(frame.status, 200);
    assert.equal(frame.json.replay, true);
    assert.equal(frame.json.regions.length, REGIONS.length);
  } finally {
    await app.close();
  }
});

test('SSE replays missed events via Last-Event-ID and signals replay_gap on large gaps', async () => {
  const { app, base, req } = await startTestApp();

  async function readSseFrames(headers = {}, maxFrames = 5, timeoutMs = 400) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const frames = [];
    let raw = '';
    try {
      const res = await fetch(`${base}/api/stream`, { headers, signal: controller.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (frames.length < maxFrames) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = raw.indexOf('\n\n')) !== -1) {
          const block = raw.slice(0, idx);
          raw = raw.slice(idx + 2);
          const frame = { id: null, event: 'message', data: null, retry: null };
          for (const line of block.split('\n')) {
            if (line.startsWith('id: ')) frame.id = Number(line.slice(4));
            else if (line.startsWith('event: ')) frame.event = line.slice(7);
            else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
            else if (line.startsWith('retry: ')) frame.retry = Number(line.slice(7));
          }
          if (frame.event !== 'message' || frame.retry !== null || frame.data !== null) {
            frames.push(frame);
          }
        }
      }
    } catch {
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return frames;
  }

  try {
    const initial = await readSseFrames({}, 2, 200);
    const snapFrame = initial.find((f) => f.event === 'snapshot');
    assert.ok(snapFrame, 'expected initial snapshot frame');
    assert.ok(Number.isInteger(snapFrame.id) && snapFrame.id > 0, 'snapshot should carry monotonic id');
    const lastId = snapFrame.id;

    const admin = await req('/api/auth/demo-login', { method: 'POST', body: { role: 'admin' } });
    const chaos = await req('/api/chaos', {
      method: 'POST',
      cookie: admin.cookie,
      body: { regionId: 'fra-1', type: 'outage' },
    });
    assert.equal(chaos.status, 201);
    const incId = chaos.json.incident.id;
    assert.equal((await req(`/api/incidents/${incId}/resolve`, { method: 'POST', cookie: admin.cookie })).status, 200);

    const reconnected = await readSseFrames({ 'Last-Event-ID': String(lastId) }, 4, 250);
    const replayedEvents = reconnected.filter((f) => f.event === 'event');
    assert.equal(replayedEvents.length, 2, `expected 2 replayed events, got ${replayedEvents.length}`);
    assert.equal(replayedEvents[0].data.replayed, true);
    assert.equal(replayedEvents[1].data.replayed, true);
    assert.ok(replayedEvents[0].id > lastId && replayedEvents[1].id > replayedEvents[0].id);
    assert.match(replayedEvents[0].data.message, new RegExp(incId));
    assert.match(replayedEvents[1].data.message, /resolved/);

    for (let i = 0; i < 105; i++) {
      app.db.appendEvent({
        id: `gap-evt-${i}`,
        ts: Date.now() + i,
        level: 'info',
        regionId: null,
        regionCode: 'global',
        message: `Gap filler ${i}`,
      });
    }
    const gapFrames = await readSseFrames({ 'Last-Event-ID': String(lastId) }, 105, 450);
    assert.ok(gapFrames.some((f) => f.event === 'replay_gap'), 'expected replay_gap when >100 events missed');
    const cappedEvents = gapFrames.filter((f) => f.event === 'event');
    assert.equal(cappedEvents.length, 100);
  } finally {
    await app.close();
  }
});
