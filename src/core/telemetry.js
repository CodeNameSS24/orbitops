import { REGIONS, BACKBONE_LINKS, REGION_BY_ID } from './regions.js';
import { clamp } from './geo.js';

export const WINDOW_CONFIG = {
  '15m': { label: '15m', points: 30, sampleSeconds: 30 },
  '1h': { label: '1h', points: 36, sampleSeconds: 100 },
  '24h': { label: '24h', points: 48, sampleSeconds: 1800 },
};

const CHAOS_TEMPLATES = {
  latency_spike: {
    severity: 'degraded',
    title: 'Elevated p95 latency',
    summary: 'Cross-AZ queue contention pushing tail latency past SLA threshold.',
    service: 'edge-router',
    latencyMult: 3.1,
    errorAdd: 1.4,
    cpuAdd: 24,
  },
  outage: {
    severity: 'critical',
    title: 'Regional ingress outage',
    summary: 'Primary load balancer health checks failing; automatic failover engaged.',
    service: 'ingress-mesh',
    latencyMult: 6.4,
    errorAdd: 14.8,
    cpuAdd: 36,
  },
  packet_loss: {
    severity: 'degraded',
    title: 'Subsea link packet loss',
    summary: 'BGP transit flaps detected on upstream peering link; rerouting traffic.',
    service: 'transit-bgp',
    latencyMult: 2.3,
    errorAdd: 3.2,
    cpuAdd: 10,
  },
  traffic_surge: {
    severity: 'degraded',
    title: 'Unscheduled traffic surge',
    summary: 'Autoscaler spinning up reserve capacity to absorb 2.4x ingress burst.',
    service: 'api-gateway',
    latencyMult: 1.9,
    errorAdd: 0.9,
    cpuAdd: 32,
  },
};

export const CHAOS_TYPES = Object.keys(CHAOS_TEMPLATES);

function seededRand(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function deriveStatus(latencyMs, errorRate, baseLatencyMs, activeCritical) {
  if (activeCritical || errorRate >= 6 || latencyMs >= baseLatencyMs * 4.5) {
    return 'critical';
  }
  if (errorRate >= 1.2 || latencyMs >= baseLatencyMs * 1.8) {
    return 'degraded';
  }
  return 'healthy';
}

function makeHistory(baseVal, count, jitterFrac, rand, floor = 0) {
  const out = [];
  let cur = baseVal;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.45) * baseVal * jitterFrac * 0.4;
    cur = Math.max(floor, cur * 0.65 + (baseVal + wave + (rand() - 0.5) * baseVal * jitterFrac) * 0.35);
    out.push(round1(cur));
  }
  return out;
}

export class OrbitTelemetryEngine {
  constructor(options = {}) {
    this.maxHistory = options.maxHistory ?? 60;
    this.maxLogsPerRegion = options.maxLogsPerRegion ?? 30;
    this.maxEvents = options.maxEvents ?? 80;
    this.rand = options.seed !== undefined ? seededRand(options.seed) : Math.random;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.incidentSeq = 100;
    this.logSeq = 1;
    this.tickCount = 0;

    this.regions = {};
    this.incidents = [];
    this.events = [];
    this.links = BACKBONE_LINKS.map(([from, to], idx) => ({
      id: `${from}__${to}`,
      from,
      to,
      bandwidthGbps: round1(40 + ((idx * 17) % 60)),
      loadPct: 35,
      status: 'healthy',
      failover: false,
    }));

    this._initRegions();
    this._seedInitialIncident();
  }

  _initRegions() {
    const now = this.nowFn();
    for (const def of REGIONS) {
      const cpu = round1(28 + this.rand() * 24);
      const mem = round1(42 + this.rand() * 22);
      this.regions[def.id] = {
        ...def,
        status: 'healthy',
        latencyMs: round1(def.baseLatencyMs * (0.95 + this.rand() * 0.1)),
        rps: Math.round(def.baseRps * (0.94 + this.rand() * 0.12)),
        errorRate: round2(def.baseErrorRate),
        cpuPct: cpu,
        memPct: mem,
        uptimePct: 99.98,
        activePods: Math.round(18 + def.baseRps / 2400),
        activeIncidentId: null,
        latencyHistory: makeHistory(def.baseLatencyMs, 48, 0.2, this.rand, 8),
        rpsHistory: makeHistory(def.baseRps, 48, 0.14, this.rand, 1000),
        errorHistory: makeHistory(def.baseErrorRate, 48, 0.5, this.rand, 0.02),
        logs: [
          this._createLog('info', 'telemetry-agent', `Connected to ${def.code} control plane`, now - 45000),
          this._createLog('info', 'ingress-mesh', `Healthy health-check quorum (${Math.round(18 + def.baseRps / 2400)} pods ready)`, now - 15000),
        ],
        anomaly: null,
        updatedAt: now,
      };
    }
    this._recomputeLinks();
  }

  _seedInitialIncident() {
    // Start with one live degraded anomaly so the command center immediately looks alive.
    this.injectChaos('fra-1', 'latency_spike', { auto: true, ttlTicks: 24 });
    this._pushEvent('info', `OrbitOps control plane synced across ${REGIONS.length} global regions`, null);
  }

  _createLog(level, service, message, ts = this.nowFn()) {
    return {
      id: `log-${this.logSeq++}`,
      ts,
      level,
      service,
      message,
    };
  }

  _pushLog(region, level, service, message, ts = this.nowFn()) {
    region.logs.unshift(this._createLog(level, service, message, ts));
    if (region.logs.length > this.maxLogsPerRegion) {
      region.logs.length = this.maxLogsPerRegion;
    }
  }

  _pushEvent(level, message, regionId = null, ts = this.nowFn()) {
    const evt = {
      id: `evt-${this.logSeq++}`,
      ts,
      level,
      regionId,
      regionCode: regionId ? REGION_BY_ID[regionId]?.code ?? regionId : 'global',
      message,
    };
    this.events.unshift(evt);
    if (this.events.length > this.maxEvents) {
      this.events.length = this.maxEvents;
    }
    return evt;
  }

  _recomputeLinks() {
    for (const link of this.links) {
      const a = this.regions[link.from];
      const b = this.regions[link.to];
      const worst =
        a.status === 'critical' || b.status === 'critical'
          ? 'critical'
          : a.status === 'degraded' || b.status === 'degraded'
          ? 'degraded'
          : 'healthy';
      link.status = worst;
      link.failover = a.status === 'critical' || b.status === 'critical';
      const trafficFactor = (a.rps + b.rps) / (a.baseRps + b.baseRps);
      link.loadPct = round1(clamp(34 * trafficFactor + (worst === 'critical' ? 38 : worst === 'degraded' ? 18 : 0), 8, 99));
    }
  }

  injectChaos(regionId, type = 'latency_spike', options = {}) {
    const region = this.regions[regionId];
    if (!region) {
      throw new Error(`Unknown region: ${regionId}`);
    }
    const tpl = CHAOS_TEMPLATES[type] ?? CHAOS_TEMPLATES.latency_spike;
    const now = this.nowFn();
    const id = `INC-${++this.incidentSeq}`;

    // Resolve any prior active incident on the same region so each region tracks its primary alert cleanly.
    if (region.activeIncidentId) {
      this.resolveIncident(region.activeIncidentId, { silent: true });
    }

    const incident = {
      id,
      regionId,
      regionCode: region.code,
      city: region.city,
      type,
      severity: tpl.severity,
      title: tpl.title,
      summary: tpl.summary,
      service: tpl.service,
      status: 'open',
      acknowledged: false,
      workflowStage: 'investigating',
      createdBy: options.createdBy || 'system',
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
    };

    region.anomaly = {
      incidentId: id,
      type,
      severity: tpl.severity,
      latencyMult: tpl.latencyMult,
      errorAdd: tpl.errorAdd,
      cpuAdd: tpl.cpuAdd,
      ttlTicks: options.ttlTicks ?? 36,
      remainingTicks: options.ttlTicks ?? 36,
    };
    region.activeIncidentId = id;
    region.status = tpl.severity;
    region.latencyMs = round1(region.baseLatencyMs * tpl.latencyMult);
    region.errorRate = round2(region.baseErrorRate + tpl.errorAdd);
    region.cpuPct = round1(clamp(region.cpuPct + tpl.cpuAdd, 12, 99));
    region.uptimePct = round2(tpl.severity === 'critical' ? 99.12 : 99.78);
    region.updatedAt = now;

    this.incidents.unshift(incident);
    if (this.incidents.length > 40) this.incidents.length = 40;

    this._pushLog(
      region,
      tpl.severity === 'critical' ? 'error' : 'warn',
      tpl.service,
      `[${id}] ${tpl.title} — ${tpl.summary}`,
      now
    );
    const evt = this._pushEvent(
      tpl.severity === 'critical' ? 'error' : 'warn',
      `${id} ${region.code}: ${tpl.title}`,
      regionId,
      now
    );
    this._recomputeLinks();

    return { incident, event: evt, region: this.serializeRegion(regionId) };
  }

  acknowledgeIncident(incidentId) {
    const incident = this.incidents.find((i) => i.id === incidentId);
    if (!incident) return null;
    const now = this.nowFn();
    incident.acknowledged = true;
    incident.updatedAt = now;
    const region = this.regions[incident.regionId];
    if (region) {
      this._pushLog(region, 'info', 'oncall', `[${incidentId}] Acknowledged by operator`, now);
    }
    const evt = this._pushEvent('info', `${incidentId} acknowledged (${incident.regionCode})`, incident.regionId, now);
    return { incident, event: evt };
  }

  resolveIncident(incidentId, options = {}) {
    const incident = this.incidents.find((i) => i.id === incidentId);
    if (!incident || incident.status === 'resolved') return null;
    const now = this.nowFn();
    incident.status = 'resolved';
    incident.workflowStage = 'resolved';
    incident.resolvedAt = now;
    incident.updatedAt = now;

    const region = this.regions[incident.regionId];
    let evt = null;
    if (region && region.activeIncidentId === incidentId) {
      region.anomaly = null;
      region.activeIncidentId = null;
      region.status = 'healthy';
      region.latencyMs = round1(region.baseLatencyMs * (0.96 + this.rand() * 0.08));
      region.errorRate = round2(region.baseErrorRate);
      region.cpuPct = round1(clamp(30 + this.rand() * 20, 12, 85));
      region.uptimePct = 99.98;
      region.updatedAt = now;
      if (!options.silent) {
        this._pushLog(region, 'info', incident.service, `[${incidentId}] Mitigated — metrics returned to baseline`, now);
        evt = this._pushEvent('ok', `${incidentId} resolved (${incident.regionCode})`, incident.regionId, now);
      }
    }
    this._recomputeLinks();
    return { incident, event: evt };
  }

  updateIncidentStage(incidentId, stage, actor = 'operator') {
    const allowed = ['investigating', 'identified', 'monitoring', 'resolved'];
    if (!allowed.includes(stage)) return null;
    if (stage === 'resolved') return this.resolveIncident(incidentId);
    const incident = this.incidents.find((i) => i.id === incidentId);
    if (!incident) return null;
    const now = this.nowFn();
    incident.workflowStage = stage;
    incident.updatedAt = now;
    if (incident.status === 'resolved') {
      incident.status = 'open';
      incident.resolvedAt = null;
    }
    const region = this.regions[incident.regionId];
    if (region) {
      this._pushLog(region, 'info', 'oncall', `[${incidentId}] Stage updated to ${stage} by ${actor}`, now);
    }
    const evt = this._pushEvent('info', `${incidentId} → ${stage} (${incident.regionCode})`, incident.regionId, now);
    return { incident, event: evt };
  }

  applyExternalSample(sample) {
    const r = this.regions[sample.regionId];
    if (!r) return null;
    const now = Number(sample.ts) || this.nowFn();
    if (sample.latencyMs !== undefined) r.latencyMs = round1(clamp(Number(sample.latencyMs), 1, 2000));
    if (sample.rps !== undefined) r.rps = Math.round(clamp(Number(sample.rps), 0, 500000));
    if (sample.errorRate !== undefined) r.errorRate = round2(clamp(Number(sample.errorRate), 0, 100));
    if (sample.cpuPct !== undefined) r.cpuPct = round1(clamp(Number(sample.cpuPct), 0, 100));
    if (sample.memPct !== undefined) r.memPct = round1(clamp(Number(sample.memPct), 0, 100));
    r.status = deriveStatus(r.latencyMs, r.errorRate, r.baseLatencyMs, Boolean(r.anomaly?.severity === 'critical'));
    r.updatedAt = now;
    r.latencyHistory.push(r.latencyMs);
    r.rpsHistory.push(r.rps);
    r.errorHistory.push(r.errorRate);
    if (r.latencyHistory.length > this.maxHistory) r.latencyHistory.shift();
    if (r.rpsHistory.length > this.maxHistory) r.rpsHistory.shift();
    if (r.errorHistory.length > this.maxHistory) r.errorHistory.shift();
    if (sample.message) {
      this._pushLog(r, r.status === 'critical' ? 'error' : r.status === 'degraded' ? 'warn' : 'info', sample.service || 'ingest-agent', sample.message, now);
    }
    this._recomputeLinks();
    return this.serializeRegion(sample.regionId);
  }

  hydrateFromDb({ incidents = [], events = [], maxIncidentSeq = 100 }) {
    this.incidentSeq = Math.max(this.incidentSeq, maxIncidentSeq);
    if (incidents.length) {
      this.incidents = incidents;
      for (const inc of incidents) {
        if (inc.status === 'open' && this.regions[inc.regionId]) {
          const r = this.regions[inc.regionId];
          const tpl = CHAOS_TEMPLATES[inc.type] ?? CHAOS_TEMPLATES.latency_spike;
          r.activeIncidentId = inc.id;
          r.status = inc.severity;
          r.anomaly = {
            incidentId: inc.id,
            type: inc.type,
            severity: inc.severity,
            latencyMult: tpl.latencyMult,
            errorAdd: tpl.errorAdd,
            cpuAdd: tpl.cpuAdd,
            ttlTicks: 30,
            remainingTicks: 30,
          };
        }
      }
      this._recomputeLinks();
    }
    if (events.length) {
      this.events = events;
    }
  }

  tick(options = {}) {
    this.tickCount++;
    const now = this.nowFn();
    const emittedEvents = [];
    const allowAutoAnomaly = options.autoAnomaly !== false;

    for (const def of REGIONS) {
      const r = this.regions[def.id];
      const wave = Math.sin(this.tickCount * 0.25 + def.lon * 0.05) * 0.07;

      let targetLat = def.baseLatencyMs * (1 + wave + (this.rand() - 0.5) * 0.14);
      let targetErr = def.baseErrorRate * (0.85 + this.rand() * 0.35);
      let targetRps = def.baseRps * (1 + wave * 0.9 + (this.rand() - 0.5) * 0.08);
      let targetCpu = 32 + wave * 80 + this.rand() * 14;
      let targetMem = 48 + Math.sin(this.tickCount * 0.1 + def.lat * 0.04) * 6 + this.rand() * 6;

      let isCrit = false;
      if (r.anomaly) {
        isCrit = r.anomaly.severity === 'critical';
        targetLat *= r.anomaly.latencyMult;
        targetErr += r.anomaly.errorAdd;
        targetCpu += r.anomaly.cpuAdd;
        if (r.anomaly.type === 'traffic_surge') targetRps *= 2.1;
        if (r.anomaly.type === 'outage') targetRps *= 0.35;

        r.anomaly.remainingTicks -= 1;
        if (this.tickCount % 4 === 0) {
          this._pushLog(
            r,
            isCrit ? 'error' : 'warn',
            this.incidents.find((i) => i.id === r.activeIncidentId)?.service ?? 'edge-router',
            `p95=${round1(targetLat)}ms err=${round2(targetErr)}% cpu=${round1(clamp(targetCpu, 5, 99))}%`,
            now
          );
        }
        if (r.anomaly.remainingTicks <= 0 && r.activeIncidentId) {
          const res = this.resolveIncident(r.activeIncidentId);
          if (res?.event) emittedEvents.push(res.event);
        }
      } else if (this.tickCount % 12 === (def.id.charCodeAt(0) % 12)) {
        this._pushLog(r, 'info', 'metrics-collector', `Sample OK: p95=${round1(targetLat)}ms rps=${Math.round(targetRps)}`, now);
      }

      r.latencyMs = round1(clamp(r.latencyMs * 0.45 + targetLat * 0.55, 6, 650));
      r.errorRate = round2(clamp(r.errorRate * 0.45 + targetErr * 0.55, 0.02, 45));
      r.rps = Math.round(clamp(r.rps * 0.5 + targetRps * 0.5, 500, 180000));
      r.cpuPct = round1(clamp(r.cpuPct * 0.5 + targetCpu * 0.5, 5, 99));
      r.memPct = round1(clamp(r.memPct * 0.65 + targetMem * 0.35, 18, 96));
      r.status = deriveStatus(r.latencyMs, r.errorRate, def.baseLatencyMs, isCrit);
      r.updatedAt = now;

      r.latencyHistory.push(r.latencyMs);
      r.rpsHistory.push(r.rps);
      r.errorHistory.push(r.errorRate);
      if (r.latencyHistory.length > this.maxHistory) r.latencyHistory.shift();
      if (r.rpsHistory.length > this.maxHistory) r.rpsHistory.shift();
      if (r.errorHistory.length > this.maxHistory) r.errorHistory.shift();
    }

    // Occasionally trigger a realistic background anomaly if few are active
    const openCount = this.incidents.filter((i) => i.status === 'open').length;
    if (allowAutoAnomaly && openCount < 2 && this.tickCount % 14 === 0 && this.rand() < 0.75) {
      const healthy = REGIONS.filter((d) => !this.regions[d.id].activeIncidentId);
      if (healthy.length > 0) {
        const pick = healthy[Math.floor(this.rand() * healthy.length)];
        const typePick = CHAOS_TYPES[Math.floor(this.rand() * CHAOS_TYPES.length)];
        const res = this.injectChaos(pick.id, typePick, { ttlTicks: 18 });
        emittedEvents.push(res.event);
      }
    }

    this._recomputeLinks();
    return { snapshot: this.getSnapshot(), events: emittedEvents };
  }

  serializeRegion(regionId) {
    const r = this.regions[regionId];
    if (!r) return null;
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      city: r.city,
      cluster: r.cluster,
      lat: r.lat,
      lon: r.lon,
      provider: r.provider,
      status: r.status,
      latencyMs: r.latencyMs,
      baseLatencyMs: r.baseLatencyMs,
      rps: r.rps,
      errorRate: r.errorRate,
      cpuPct: r.cpuPct,
      memPct: r.memPct,
      uptimePct: r.uptimePct,
      activePods: r.activePods,
      activeIncidentId: r.activeIncidentId,
      latencyHistory: r.latencyHistory.slice(),
      rpsHistory: r.rpsHistory.slice(),
      errorHistory: r.errorHistory.slice(),
      logs: r.logs.slice(),
      updatedAt: r.updatedAt,
    };
  }

  getSummary() {
    const list = Object.values(this.regions);
    const totalRps = list.reduce((sum, r) => sum + r.rps, 0);
    const avgLatencyMs = round1(list.reduce((sum, r) => sum + r.latencyMs, 0) / list.length);
    const errorRatePct = round2(list.reduce((sum, r) => sum + r.errorRate * r.rps, 0) / Math.max(totalRps, 1));
    const healthyCount = list.filter((r) => r.status === 'healthy').length;
    const degradedCount = list.filter((r) => r.status === 'degraded').length;
    const criticalCount = list.filter((r) => r.status === 'critical').length;
    const openIncidents = this.incidents.filter((i) => i.status === 'open').length;

    return {
      totalRps,
      avgLatencyMs,
      errorRatePct,
      regionCount: list.length,
      healthyCount,
      degradedCount,
      criticalCount,
      openIncidents,
      slaPct: round2(100 - errorRatePct * 0.15),
    };
  }

  getSnapshot() {
    return {
      ts: this.nowFn(),
      tick: this.tickCount,
      summary: this.getSummary(),
      regions: REGIONS.map((d) => this.serializeRegion(d.id)),
      links: this.links.map((l) => ({ ...l })),
      incidents: this.incidents.slice(0, 20).map((i) => ({ ...i })),
      events: this.events.slice(0, 30).map((e) => ({ ...e })),
    };
  }
}
