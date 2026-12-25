import test from 'node:test';
import assert from 'node:assert/strict';

import {
  latLonToVec3,
  vec3ToLatLon,
  haversineKm,
  greatCircleArcPoints,
  getUtcSunDirection,
  formatLatLon,
} from '../src/core/geo.js';
import { REGIONS, BACKBONE_LINKS, REGION_BY_ID } from '../src/core/regions.js';
import { OrbitTelemetryEngine } from '../src/core/telemetry.js';

test('latLonToVec3 and vec3ToLatLon round-trip accurately across regions', () => {
  for (const region of REGIONS) {
    const v = latLonToVec3(region.lat, region.lon, 1.95);
    const radius = Math.hypot(v.x, v.y, v.z);
    assert.ok(Math.abs(radius - 1.95) < 1e-6, `radius mismatch for ${region.id}`);
    const back = vec3ToLatLon(v.x, v.y, v.z);
    assert.ok(Math.abs(back.lat - region.lat) < 1e-6, `lat mismatch for ${region.id}`);
    assert.ok(Math.abs(back.lon - region.lon) < 1e-6, `lon mismatch for ${region.id}`);
  }
});

test('haversineKm matches known great-circle distances', () => {
  const lhr = REGION_BY_ID['lhr-1'];
  const iad = REGION_BY_ID['iad-1'];
  const dist = haversineKm(lhr, iad);
  assert.ok(dist > 5800 && dist < 6050, `London–Ashburn should be ~5900 km, got ${dist}`);
  assert.equal(haversineKm(lhr, lhr), 0);
});

test('greatCircleArcPoints starts/ends near surface and arches at midpoint', () => {
  const from = REGION_BY_ID['sfo-1'];
  const to = REGION_BY_ID['nrt-1'];
  const r = 1.95;
  const pts = greatCircleArcPoints(from, to, r, 40, 0.24);
  assert.equal(pts.length, 41);

  const startR = Math.hypot(pts[0].x, pts[0].y, pts[0].z);
  const endR = Math.hypot(pts[40].x, pts[40].y, pts[40].z);
  const midR = Math.hypot(pts[20].x, pts[20].y, pts[20].z);

  assert.ok(Math.abs(startR - r * 1.012) < 1e-4);
  assert.ok(Math.abs(endR - r * 1.012) < 1e-4);
  assert.ok(midR > r * 1.12, `midpoint should lift significantly above surface, got ${midR}`);
});

test('getUtcSunDirection puts subsolar longitude at 0 deg at 12:00 UTC', () => {
  const equinoxNoon = new Date(Date.UTC(2026, 2, 21, 12, 0, 0));
  const sun = getUtcSunDirection(equinoxNoon);
  assert.ok(Math.abs(sun.lon) < 0.5, `expected lon ~0 at 12:00 UTC, got ${sun.lon}`);
  assert.ok(Math.abs(sun.lat) < 1.5, `expected lat ~0 near equinox, got ${sun.lat}`);
  const len = Math.hypot(sun.dir.x, sun.dir.y, sun.dir.z);
  assert.ok(Math.abs(len - 1) < 1e-6);
});

test('formatLatLon formats hemisphere labels cleanly', () => {
  assert.equal(formatLatLon(51.5, -0.1), '51.5°N, 0.1°W');
  assert.equal(formatLatLon(-33.86, 151.2), '33.9°S, 151.2°E');
});

test('backbone links reference valid unique region IDs', () => {
  assert.ok(REGIONS.length >= 10);
  for (const [from, to] of BACKBONE_LINKS) {
    assert.ok(REGION_BY_ID[from], `missing region ${from}`);
    assert.ok(REGION_BY_ID[to], `missing region ${to}`);
    assert.notEqual(from, to);
  }
});

test('OrbitTelemetryEngine handles chaos injection, ack, resolve, and failover links', () => {
  let clock = 1_700_000_000_000;
  const engine = new OrbitTelemetryEngine({ seed: 42, nowFn: () => clock });

  const initial = engine.getSnapshot();
  assert.equal(initial.regions.length, REGIONS.length);
  assert.ok(initial.summary.openIncidents >= 1);

  clock += 1000;
  const injected = engine.injectChaos('nrt-1', 'outage', { ttlTicks: 10 });
  assert.equal(injected.incident.severity, 'critical');
  assert.equal(injected.region.status, 'critical');

  const nrtLinks = engine.links.filter((l) => l.from === 'nrt-1' || l.to === 'nrt-1');
  assert.ok(nrtLinks.every((l) => l.failover && l.status === 'critical'));

  clock += 1000;
  const acked = engine.acknowledgeIncident(injected.incident.id);
  assert.equal(acked.incident.acknowledged, true);

  clock += 1000;
  const resolved = engine.resolveIncident(injected.incident.id);
  assert.equal(resolved.incident.status, 'resolved');
  assert.equal(engine.regions['nrt-1'].status, 'healthy');
  assert.equal(engine.regions['nrt-1'].activeIncidentId, null);

  // Tick forward deterministically and verify history growth
  const prevHistLen = engine.regions['iad-1'].latencyHistory.length;
  engine.tick({ autoAnomaly: false });
  assert.equal(engine.regions['iad-1'].latencyHistory.length, prevHistLen + 1);
});
