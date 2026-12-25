import { signWebhookPayload } from './auth.mjs';

function compare(value, operator, threshold) {
  switch (operator) {
    case '>': return value > threshold;
    case '>=': return value >= threshold;
    case '<': return value < threshold;
    case '<=': return value <= threshold;
    default: return false;
  }
}

function getMetricValue(region, metric) {
  switch (metric) {
    case 'latency_ms': return region.latencyMs;
    case 'error_rate': return region.errorRate;
    case 'cpu_pct': return region.cpuPct;
    case 'rps': return region.rps;
    default: return 0;
  }
}

function isSafeWebhookUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Evaluates alert rules with consecutive-breach tracking & cooldown deduplication,
 * and delivers HMAC-SHA256 signed webhooks with exponential backoff.
 */
export class AlertEngine {
  constructor({ db, fetchImpl = globalThis.fetch, onMetric = () => {} }) {
    this.db = db;
    this.fetchImpl = fetchImpl;
    this.onMetric = onMetric;
    this.streaks = new Map();
  }

  evaluate(regions, now = Date.now()) {
    const rules = this.db.listAlertRules({ includeSecrets: true }).filter((r) => r.enabled);
    const triggered = [];

    for (const rule of rules) {
      const candidates = rule.regionId === '*'
        ? regions
        : regions.filter((r) => r.id === rule.regionId);

      for (const region of candidates) {
        const key = `${rule.id}::${region.id}`;
        const val = getMetricValue(region, rule.metric);
        const breached = compare(val, rule.operator, rule.threshold);

        if (!breached) {
          this.streaks.delete(key);
          continue;
        }

        const count = (this.streaks.get(key) || 0) + 1;
        this.streaks.set(key, count);

        if (count < rule.consecutiveSamples) continue;

        const cooldownMs = rule.cooldownSec * 1000;
        if (rule.lastTriggeredAt && now - rule.lastTriggeredAt < cooldownMs) continue;

        // Avoid duplicate open incidents if the region already has an incident of equal or worse severity
        if (region.activeIncidentId) continue;

        this.streaks.set(key, 0);
        this.db.updateAlertRule(rule.id, { lastTriggeredAt: now });
        triggered.push({ rule, region, value: val });
      }
    }

    return triggered;
  }

  async dispatchWebhook({ rule, incident, eventType = 'incident.opened', maxAttempts = 3 }) {
    const url = rule?.webhookUrl;
    if (!url || !isSafeWebhookUrl(url)) return null;

    const payload = {
      event: eventType,
      ts: Date.now(),
      rule: rule ? { id: rule.id, name: rule.name, metric: rule.metric, threshold: rule.threshold } : null,
      incident,
    };
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      'X-OrbitOps-Event': eventType,
    };
    if (rule.webhookSecret) {
      headers['X-OrbitOps-Signature'] = signWebhookPayload(body, rule.webhookSecret);
    }

    let lastStatus = null;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
        clearTimeout(timer);
        lastStatus = res.status;
        if (res.ok) {
          this.onMetric('ok');
          return this.db.recordWebhookDelivery({
            ruleId: rule.id,
            incidentId: incident?.id,
            url,
            statusCode: res.status,
            attempts: attempt,
            ok: true,
          });
        }
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err.message || 'Network error';
      }

      if (attempt < maxAttempts) {
        const backoffMs = 200 * Math.pow(2, attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }

    this.onMetric('fail');
    return this.db.recordWebhookDelivery({
      ruleId: rule.id,
      incidentId: incident?.id,
      url,
      statusCode: lastStatus,
      attempts: maxAttempts,
      ok: false,
      errorMsg: lastError,
    });
  }
}
