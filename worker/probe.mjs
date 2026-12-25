/**
 * Standalone OrbitOps telemetry probe worker.
 * Pushes real endpoint latency probes (when ORBITOPS_PROBE_URLS is set)
 * or realistic multi-region telemetry batches into POST /api/ingest.
 *
 * Usage:
 *   ORBITOPS_API_URL=http://127.0.0.1:4173 ORBITOPS_API_KEY=ops_... node worker/probe.mjs
 */
import { REGIONS } from '../src/core/regions.js';

const API_URL = (process.env.ORBITOPS_API_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const API_KEY = process.env.ORBITOPS_API_KEY || process.env.ORBITOPS_PROBE_KEY || '';
const INTERVAL_MS = Number(process.env.PROBE_INTERVAL_MS) || 5000;
const PROBE_URLS = (process.env.ORBITOPS_PROBE_URLS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (!API_KEY) {
  console.error('[probe] Missing ORBITOPS_API_KEY (or ORBITOPS_PROBE_KEY). Generate one in Ops Console → API Keys.');
  process.exit(1);
}

async function measureUrl(url) {
  const start = performance.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(url, { method: 'HEAD', signal: controller.signal });
    clearTimeout(timer);
    return {
      latencyMs: Math.round((performance.now() - start) * 10) / 10,
      ok: res.ok,
      status: res.status,
    };
  } catch (err) {
    return {
      latencyMs: Math.round((performance.now() - start) * 10) / 10,
      ok: false,
      error: err.message,
    };
  }
}

async function runCycle() {
  const ts = Date.now();
  let samples = [];

  if (PROBE_URLS.length > 0) {
    for (let i = 0; i < PROBE_URLS.length; i++) {
      const region = REGIONS[i % REGIONS.length];
      const probe = await measureUrl(PROBE_URLS[i]);
      samples.push({
        regionId: region.id,
        ts,
        latencyMs: probe.latencyMs,
        rps: region.baseRps,
        errorRate: probe.ok ? region.baseErrorRate : 12.5,
        source: 'probe-http',
        service: 'http-probe',
        message: probe.ok
          ? `Probe ${PROBE_URLS[i]} → ${probe.status} in ${probe.latencyMs}ms`
          : `Probe ${PROBE_URLS[i]} failed: ${probe.error || probe.status}`,
      });
    }
  } else {
    // Pick 3 rotating regions to simulate edge probe agents reporting in
    const startIdx = Math.floor(ts / INTERVAL_MS) % REGIONS.length;
    for (let i = 0; i < 3; i++) {
      const r = REGIONS[(startIdx + i * 4) % REGIONS.length];
      const jitter = (Math.random() - 0.5) * 0.2;
      samples.push({
        regionId: r.id,
        ts,
        latencyMs: Math.round(r.baseLatencyMs * (1 + jitter) * 10) / 10,
        rps: Math.round(r.baseRps * (1 + jitter * 0.5)),
        errorRate: Math.round(r.baseErrorRate * (1 + Math.abs(jitter)) * 100) / 100,
        cpuPct: Math.round((32 + Math.random() * 22) * 10) / 10,
        memPct: Math.round((46 + Math.random() * 14) * 10) / 10,
        source: 'probe-worker',
        service: 'edge-agent',
        message: `Heartbeat OK from ${r.code} agent`,
      });
    }
  }

  try {
    const res = await fetch(`${API_URL}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': API_KEY,
      },
      body: JSON.stringify({ samples }),
    });
    const text = await res.text();
    console.log(`[probe] ${new Date(ts).toISOString()} → HTTP ${res.status} (${samples.length} samples) ${text}`);
  } catch (err) {
    console.error(`[probe] Failed to push metrics to ${API_URL}: ${err.message}`);
  }
}

console.log(`[probe] OrbitOps probe worker targeting ${API_URL} every ${INTERVAL_MS}ms`);
runCycle();
const timer = setInterval(runCycle, INTERVAL_MS);

process.on('SIGINT', () => {
  clearInterval(timer);
  process.exit(0);
});
process.on('SIGTERM', () => {
  clearInterval(timer);
  process.exit(0);
});
