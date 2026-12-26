import { createOrbitGlobe } from '../scene/globe.js';
import { OrbitTelemetryEngine, WINDOW_CONFIG } from '../core/telemetry.js';
import { REGIONS, REGION_BY_ID } from '../core/regions.js';
import { formatLatLon, haversineKm, getUtcSunDirection } from '../core/geo.js';

const ALL_WINDOWS = { ...WINDOW_CONFIG, '7d': { label: '7d', points: 56, sampleSeconds: 10800 } };

// URL-synced view state
const params = new URLSearchParams(window.location.search);
const state = {
  mode: 'connecting',
  user: null,
  authMode: 'login',
  snapshot: null,
  activeTab: 'regions',
  statusFilter: 'all',
  selectedRegionId: params.get('region') && REGION_BY_ID[params.get('region')] ? params.get('region') : null,
  windowKey: ALL_WINDOWS[params.get('window')] ? params.get('window') : '1h',
  showArcs: params.get('arcs') !== '0',
  liveSun: params.get('sun') !== '0',
  autoRotate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  perfOpen: false,
  railCollapsed: window.innerWidth <= 600,
  opsTab: 'rules',
  revealedApiKey: null,
  seriesCache: null,
  commentsIncidentId: null,
  comments: [],
  replayActive: false,
  replayPlaying: false,
  replaySpeed: 1,
  replayRange: null,
  replayTs: null,
  replayTimer: null,
};

const ROLE_RANK = { viewer: 1, operator: 2, admin: 3 };
const hasRole = (req) => state.user && (ROLE_RANK[state.user.role] || 0) >= (ROLE_RANK[req] || 99);

function syncUrl() {
  const next = new URLSearchParams();
  if (state.selectedRegionId) next.set('region', state.selectedRegionId);
  if (state.windowKey !== '1h') next.set('window', state.windowKey);
  if (!state.showArcs) next.set('arcs', '0');
  if (!state.liveSun) next.set('sun', '0');
  const qs = next.toString();
  const target = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  window.history.replaceState(null, '', target);
}

const $ = (id) => document.getElementById(id);
const canvas = $('globe-canvas');
const loadingPill = $('loading-pill');
const webglFallback = $('webgl-fallback');
const connPill = $('conn-pill');
const connLabel = $('conn-label');
const pinTooltip = $('pin-tooltip');
const leftRail = $('left-rail');
const railReopen = $('rail-reopen');
const railFilters = $('rail-filters');
const railBody = $('rail-body');
const drawer = $('inspector-drawer');
const chaosPanel = $('chaos-panel');
const chaosRegion = $('chaos-region');
const chaosType = $('chaos-type');
const perfHud = $('perf-hud');
const tableModal = $('table-modal');
const tableBody = $('table-body');
const authModal = $('auth-modal');
const opsModal = $('ops-modal');
const guideModal = $('guide-modal');
const opsBody = $('ops-body');
const replayBar = $('replay-bar');
const replaySlider = $('replay-slider');
const replayMarkers = $('replay-markers');
const replayTime = $('replay-time');
const toasts = $('toasts');

for (const r of REGIONS) {
  const opt = document.createElement('option');
  opt.value = r.id;
  opt.textContent = `${r.city} (${r.code})`;
  chaosRegion.appendChild(opt);
}

function fmtRps(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}
function fmtTime(ts) {
  return new Date(ts).toTimeString().slice(0, 8);
}
function fmtDateTime(ts) {
  const d = new Date(ts);
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${d.toTimeString().slice(0, 5)}`;
}
function isDayAtRegion(lat, lon) {
  const sun = getUtcSunDirection(new Date());
  const rad = Math.PI / 180;
  return (
    Math.sin(lat * rad) * Math.sin(sun.lat * rad) +
    Math.cos(lat * rad) * Math.cos(sun.lat * rad) * Math.cos((lon - sun.lon) * rad) >= 0
  );
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function pushToast(message, level = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = message;
  toasts.appendChild(el);
  while (toasts.children.length > 3) toasts.removeChild(toasts.firstChild);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  let data = null;
  try {
    data = await res.json();
  } catch { /* empty body */ }
  return { ok: res.ok, status: res.status, data };
}

function requireAuthPrompt(requiredRole, actionLabel) {
  if (state.mode !== 'sse') return true;
  if (hasRole(requiredRole)) return true;
  pushToast(`Sign in as ${requiredRole.toUpperCase()} to ${actionLabel}.`, 'warn');
  openAuthModal();
  return false;
}

function renderSparkline(svgEl, statsEl, values, color, unit = '') {
  const slice = (values || []).slice(-60);
  if (!slice.length) return;
  const min = Math.min(...slice);
  const max = Math.max(...slice);
  const avg = slice.reduce((a, b) => a + b, 0) / slice.length;
  const span = Math.max(max - min, max * 0.1, 0.5);
  const padMin = Math.max(0, min - span * 0.15);
  const padMax = max + span * 0.15;
  const range = Math.max(padMax - padMin, 0.1);
  const w = 320;
  const h = 64;
  const pts = slice.map((v, i) => {
    const x = slice.length === 1 ? w / 2 : (i / (slice.length - 1)) * w;
    const y = h - 4 - ((v - padMin) / range) * (h - 10);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const lineD = `M ${pts.join(' L ')}`;
  const areaD = `${lineD} L ${w},${h} L 0,${h} Z`;
  const gradId = `g-${svgEl.id}`;
  svgEl.innerHTML = `
    <defs>
      <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity="0.34"/>
        <stop offset="100%" stop-color="${color}" stop-opacity="0.0"/>
      </linearGradient>
    </defs>
    <path d="${areaD}" fill="url(#${gradId})"/>
    <path d="${lineD}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
  `;
  const fmtVal = (v) => (unit === 'rps' ? fmtRps(v) : v.toFixed(unit === '%' ? 2 : 1));
  statsEl.textContent = `avg ${fmtVal(avg)}${unit === 'rps' ? '' : unit} · peak ${fmtVal(max)}${unit === 'rps' ? '' : unit}`;
}

const globe = createOrbitGlobe(canvas, {
  onReady() {
    loadingPill.style.opacity = '0';
    setTimeout(() => loadingPill.classList.add('hidden'), 420);
    if (state.snapshot) globe.updateTelemetry(state.snapshot);
    if (state.selectedRegionId) globe.focusRegion(state.selectedRegionId);
  },
  onError(err) {
    console.warn('WebGL unavailable:', err);
    loadingPill.classList.add('hidden');
    webglFallback.classList.remove('hidden');
  },
  onHoverRegion(regionId, pos) {
    if (!regionId || !pos || !state.snapshot) {
      pinTooltip.classList.add('hidden');
      return;
    }
    const r = state.snapshot.regions.find((x) => x.id === regionId);
    if (!r) return;
    $('tip-dot').className = `status-dot ${r.status}`;
    $('tip-city').textContent = r.city;
    $('tip-code').textContent = r.code;
    $('tip-lat').textContent = `${r.latencyMs}ms`;
    $('tip-rps').textContent = fmtRps(r.rps);
    $('tip-err').textContent = `${r.errorRate.toFixed(2)}%`;
    pinTooltip.style.left = `${Math.min(pos.x, window.innerWidth - 220)}px`;
    pinTooltip.style.top = `${Math.max(88, Math.min(pos.y, window.innerHeight - 90))}px`;
    pinTooltip.classList.remove('hidden');
  },
  onSelectRegion(regionId) {
    selectRegion(regionId, false);
  },
  onPerfUpdate(perf) {
    if (!state.perfOpen) return;
    $('perf-fps').textContent = `${perf.fps}`;
    $('perf-ms').textContent = `${perf.frameMs}ms`;
    $('perf-dpr').textContent = `${perf.dpr}×`;
    $('perf-calls').textContent = `${perf.drawCalls}`;
    $('perf-tris').textContent = perf.triangles.toLocaleString();
    $('perf-sun').textContent = formatLatLon(perf.utcSun.lat, perf.utcSun.lon);
  },
});

if (globe) {
  globe.setShowArcs(state.showArcs);
  globe.setLiveTerminator(state.liveSun);
  globe.setAutoRotate(state.autoRotate);
}

function syncAuthUi() {
  const lbl = $('auth-btn-label');
  if (state.user) {
    lbl.textContent = `${state.user.name.split(' ')[0]} · ${state.user.role.toUpperCase()}`;
    $('auth-session').classList.remove('hidden');
    $('auth-form').classList.add('hidden');
    $('demo-roles').classList.add('hidden');
    $('session-name').textContent = state.user.name;
    $('session-email').textContent = state.user.email;
    const rb = $('session-role');
    rb.textContent = state.user.role;
    rb.className = `role-badge ${state.user.role}`;
    $('auth-modal-sub').textContent = 'Signed in. Switch accounts or sign out below.';
  } else {
    lbl.textContent = 'Sign In';
    $('auth-session').classList.add('hidden');
    $('auth-form').classList.remove('hidden');
    $('demo-roles').classList.remove('hidden');
    $('auth-modal-sub').textContent = 'Sign in to acknowledge incidents, manage alert rules, or inject chaos faults.';
  }
}

function openAuthModal() {
  $('auth-error').classList.add('hidden');
  syncAuthUi();
  authModal.classList.remove('hidden');
}

async function hydrateAuth() {
  if (state.mode !== 'sse') return;
  const { ok, data } = await apiFetch('/api/auth/me');
  if (ok) {
    state.user = data.user || null;
    syncAuthUi();
  }
}

async function demoLogin(role) {
  if (state.mode !== 'sse') {
    state.user = { id: 'local', email: `${role}@orbitops.dev`, name: `Demo ${role}`, role };
    syncAuthUi();
    authModal.classList.add('hidden');
    pushToast(`Local demo mode: ${role.toUpperCase()}`, 'ok');
    return;
  }
  const { ok, data } = await apiFetch('/api/auth/demo-login', {
    method: 'POST',
    body: JSON.stringify({ role }),
  });
  if (ok) {
    state.user = data.user;
    syncAuthUi();
    authModal.classList.add('hidden');
    pushToast(`Signed in as ${data.user.name} (${data.user.role.toUpperCase()})`, 'ok');
    if (!opsModal.classList.contains('hidden')) renderOpsTab();
  } else {
    $('auth-error').textContent = data?.error || 'Demo login failed';
    $('auth-error').classList.remove('hidden');
  }
}

function renderKpis(snap) {
  const s = snap.summary;
  $('kpi-rps').textContent = `${fmtRps(s.totalRps)}/s`;
  $('kpi-lat').textContent = `${s.avgLatencyMs}ms`;
  $('kpi-err').textContent = `${s.errorRatePct.toFixed(2)}%`;
  $('kpi-regions').textContent = `${s.healthyCount}/${s.regionCount} OK`;
  const incEl = $('kpi-incidents');
  incEl.textContent = String(s.openIncidents);
  incEl.classList.toggle('alert', s.openIncidents > 0);
  $('badge-regions').textContent = String(s.regionCount);
  const bInc = $('badge-incidents');
  bInc.textContent = String(s.openIncidents);
  bInc.classList.toggle('has-items', s.openIncidents > 0);
  $('badge-reopen').textContent = String(s.openIncidents);
  $('badge-reopen').classList.toggle('has-items', s.openIncidents > 0);
}

function renderRail(snap) {
  railFilters.classList.toggle('hidden', state.activeTab !== 'regions');
  if (state.activeTab === 'regions') {
    const filtered = snap.regions.filter((r) => state.statusFilter === 'all' || r.status === state.statusFilter);
    if (!filtered.length) {
      railBody.innerHTML = `<div class="empty-state">No ${state.statusFilter} regions right now.</div>`;
      return;
    }
    railBody.innerHTML = filtered.map((r) => {
      const cls = ['region-item', r.status, r.id === state.selectedRegionId ? 'selected' : ''].filter(Boolean).join(' ');
      const latCls = r.status === 'critical' ? 'crit' : r.status === 'degraded' ? 'warn' : '';
      return `
        <button type="button" class="${cls}" data-region="${r.id}">
          <div class="ri-top">
            <span class="status-dot ${r.status}"></span>
            <strong>${escapeHtml(r.city)}</strong>
            <span class="ri-code">${escapeHtml(r.code)}</span>
          </div>
          <div class="ri-stats">
            <span class="${latCls}">${r.latencyMs}ms p95</span>
            <span>${fmtRps(r.rps)} rps</span>
            <span>${r.errorRate.toFixed(2)}% err</span>
          </div>
        </button>`;
    }).join('');
    railBody.querySelectorAll('[data-region]').forEach((b) => b.addEventListener('click', () => selectRegion(b.dataset.region, true)));
    return;
  }

  if (state.activeTab === 'incidents') {
    const open = snap.incidents.filter((i) => i.status === 'open');
    const resolved = snap.incidents.filter((i) => i.status === 'resolved').slice(0, 8);
    const list = [...open, ...resolved];
    if (!list.length) {
      railBody.innerHTML = '<div class="empty-state">All clear — no active incidents.</div>';
      return;
    }
    railBody.innerHTML = list.map((inc) => `
      <button type="button" class="incident-item ${inc.status === 'resolved' ? '' : inc.severity}" data-region="${inc.regionId}">
        <div class="inc-meta">
          <span>${escapeHtml(inc.id)} · ${escapeHtml(inc.regionCode)}</span>
          <span>${inc.status === 'resolved' ? 'RESOLVED' : (inc.workflowStage || inc.severity).toUpperCase()}</span>
        </div>
        <div class="inc-item-title">${escapeHtml(inc.title)}</div>
        <div class="inc-item-sub">${escapeHtml(inc.city)} · ${fmtTime(inc.createdAt)}</div>
      </button>`).join('');
    railBody.querySelectorAll('[data-region]').forEach((b) => b.addEventListener('click', () => selectRegion(b.dataset.region, true)));
    return;
  }

  if (!snap.events.length) {
    railBody.innerHTML = '<div class="empty-state">Waiting for telemetry events…</div>';
    return;
  }
  railBody.innerHTML = snap.events.map((evt) => `
    <div class="event-item ${escapeHtml(evt.level)}">
      <div class="event-time">${fmtTime(evt.ts)} · ${escapeHtml(evt.regionCode)}</div>
      <div>${escapeHtml(evt.message)}</div>
    </div>`).join('');
}

function renderComments() {
  const listEl = $('comments-list');
  if (!state.comments.length) {
    listEl.innerHTML = '<div style="font-size:11px;color:var(--muted-2)">No operator notes yet.</div>';
    return;
  }
  listEl.innerHTML = state.comments.map((c) => `
    <div class="comment-item">
      <div class="comment-meta">
        <strong>${escapeHtml(c.authorName)}</strong>
        <span class="role-badge ${escapeHtml(c.authorRole)}">${escapeHtml(c.authorRole)}</span>
        <span>${fmtTime(c.createdAt)}</span>
      </div>
      <div>${escapeHtml(c.body)}</div>
    </div>`).join('');
  listEl.scrollTop = listEl.scrollHeight;
}

async function loadComments(incidentId) {
  state.commentsIncidentId = incidentId;
  if (state.mode !== 'sse') {
    state.comments = [];
    renderComments();
    return;
  }
  const { ok, data } = await apiFetch(`/api/incidents/${encodeURIComponent(incidentId)}/comments`);
  if (ok && state.commentsIncidentId === incidentId) {
    state.comments = data.comments || [];
    renderComments();
  }
}

async function loadRegionSeries(regionId, windowKey) {
  if (state.mode !== 'sse') return;
  const { ok, data } = await apiFetch(`/api/series/${encodeURIComponent(regionId)}?window=${encodeURIComponent(windowKey)}`);
  if (ok && data.points && data.points.length >= 2 && state.selectedRegionId === regionId && state.windowKey === windowKey) {
    state.seriesCache = data;
    if (state.snapshot) renderInspector(state.snapshot);
  }
}

function renderInspector(snap) {
  if (!state.selectedRegionId) {
    drawer.classList.add('hidden');
    return;
  }
  const r = snap.regions.find((x) => x.id === state.selectedRegionId);
  if (!r) return;

  drawer.classList.remove('hidden');
  $('insp-dot').className = `status-dot ${r.status}`;
  $('insp-code').textContent = r.code;
  $('insp-coords').textContent = formatLatLon(r.lat, r.lon);
  $('insp-city').textContent = r.city;
  $('insp-meta').textContent = `${r.cluster} · ${r.provider}${snap.replay ? ' · REPLAY' : ''}`;

  const banner = $('insp-incident');
  const activeInc = r.activeIncidentId
    ? snap.incidents.find((i) => i.id === r.activeIncidentId && i.status === 'open')
    : null;

  if (activeInc) {
    banner.classList.remove('hidden');
    banner.classList.toggle('critical', activeInc.severity === 'critical');
    $('inc-id').textContent = activeInc.id;
    $('inc-sev').textContent = activeInc.acknowledged ? `${activeInc.severity.toUpperCase()} · ACK` : activeInc.severity.toUpperCase();
    $('inc-title').textContent = activeInc.title;
    $('inc-summary').textContent = activeInc.summary;
    $('inc-stage').value = activeInc.workflowStage || 'investigating';
    $('inc-stage').dataset.incidentId = activeInc.id;
    $('btn-ack').disabled = activeInc.acknowledged;
    $('btn-ack').textContent = activeInc.acknowledged ? 'Acked' : 'Ack';
    $('btn-ack').dataset.incidentId = activeInc.id;
    $('btn-resolve').dataset.incidentId = activeInc.id;
    if (state.commentsIncidentId !== activeInc.id) {
      loadComments(activeInc.id);
    }
  } else {
    banner.classList.add('hidden');
    state.commentsIncidentId = null;
  }

  $('m-lat').textContent = `${r.latencyMs}ms`;
  $('m-lat-base').textContent = `base ${r.baseLatencyMs}ms`;
  $('m-rps').textContent = `${fmtRps(r.rps)}/s`;
  $('m-pods').textContent = `${r.activePods} pods ready`;
  $('m-err').textContent = `${r.errorRate.toFixed(2)}%`;
  $('m-uptime').textContent = `SLA ${r.uptimePct.toFixed(2)}%`;
  $('m-cpu').textContent = `${r.cpuPct.toFixed(0)}% / ${r.memPct.toFixed(0)}%`;
  $('m-solar').textContent = isDayAtRegion(r.lat, r.lon) ? 'Local: Daylight' : 'Local: Night';

  // Use real SQLite time-bucketed series if loaded for this region + window
  const useDb = !snap.replay && state.seriesCache && state.seriesCache.regionId === r.id && state.seriesCache.window === state.windowKey && state.seriesCache.points.length >= 2;
  const latSeries = useDb ? state.seriesCache.points.map((p) => p.latencyMs) : r.latencyHistory;
  const rpsSeries = useDb ? state.seriesCache.points.map((p) => p.rps) : r.rpsHistory;
  const errSeries = useDb ? state.seriesCache.points.map((p) => p.errorRate) : r.errorHistory;

  const statusColor = r.status === 'critical' ? '#ff5c7a' : r.status === 'degraded' ? '#ffd27a' : '#5df0a8';
  renderSparkline($('chart-lat'), $('chart-lat-stats'), latSeries, statusColor, 'ms');
  renderSparkline($('chart-rps'), $('chart-rps-stats'), rpsSeries, '#6ea8ff', 'rps');
  renderSparkline($('chart-err'), $('chart-err-stats'), errSeries, r.errorRate >= 1.2 ? '#ff5c7a' : '#ffd27a', '%');

  const connected = (snap.links || []).filter((l) => l.from === r.id || l.to === r.id);
  const linksEl = $('insp-links');
  linksEl.innerHTML = connected.map((l) => {
    const peerId = l.from === r.id ? l.to : l.from;
    const peer = REGION_BY_ID[peerId];
    return `
      <button type="button" class="link-row" data-peer="${peerId}">
        <span class="status-dot ${l.status}"></span>
        <strong>${escapeHtml(peer.city)}</strong>
        <span class="link-meta">${Math.round(haversineKm(r, peer)).toLocaleString()} km · ${l.loadPct}%${l.failover ? ' · FAILOVER' : ''}</span>
      </button>`;
  }).join('');
  linksEl.querySelectorAll('[data-peer]').forEach((b) => b.addEventListener('click', () => selectRegion(b.dataset.peer, true)));

  $('insp-logs').innerHTML = r.logs.slice(0, 14).map((log) => `
    <div class="log-entry">
      <div class="log-head">
        <span>${fmtTime(log.ts)}</span>
        <span class="log-lvl ${escapeHtml(log.level)}">${escapeHtml(log.level.toUpperCase())}</span>
        <span>${escapeHtml(log.service)}</span>
      </div>
      <div class="log-msg">${escapeHtml(log.message)}</div>
    </div>`).join('');
}

function renderTable(snap) {
  if (tableModal.classList.contains('hidden')) return;
  tableBody.innerHTML = snap.regions.map((r) => `
    <tr>
      <td><strong>${escapeHtml(r.city)}</strong></td>
      <td class="mono">${escapeHtml(r.code)}</td>
      <td class="mono">${formatLatLon(r.lat, r.lon)}</td>
      <td><span class="status-badge ${r.status}"><span class="status-dot ${r.status}"></span>${r.status}</span></td>
      <td class="mono">${r.latencyMs}ms</td>
      <td class="mono">${fmtRps(r.rps)}/s</td>
      <td class="mono">${r.errorRate.toFixed(2)}%</td>
      <td class="mono">${r.cpuPct.toFixed(0)}%</td>
      <td><button type="button" class="btn btn-ghost btn-xs" data-focus="${r.id}">Focus</button></td>
    </tr>`).join('');
  tableBody.querySelectorAll('[data-focus]').forEach((b) => {
    b.addEventListener('click', () => {
      tableModal.classList.add('hidden');
      selectRegion(b.dataset.focus, true);
    });
  });
}

function applySnapshot(snap, fromReplay = false) {
  if (state.replayActive && !fromReplay) return;
  state.snapshot = snap;
  renderKpis(snap);
  renderRail(snap);
  renderInspector(snap);
  renderTable(snap);
  if (globe) globe.updateTelemetry(snap);
}

function selectRegion(regionId, fly = true) {
  state.selectedRegionId = regionId;
  state.seriesCache = null;
  chaosPanel.classList.add('hidden');
  chaosRegion.value = regionId;
  syncUrl();
  if (globe) {
    if (fly) globe.focusRegion(regionId);
    else globe.setSelectedRegion(regionId);
  }
  if (state.snapshot) {
    renderRail(state.snapshot);
    renderInspector(state.snapshot);
  }
  if (!state.replayActive) loadRegionSeries(regionId, state.windowKey);
}

function closeInspector() {
  state.selectedRegionId = null;
  state.seriesCache = null;
  state.commentsIncidentId = null;
  syncUrl();
  if (globe) globe.setSelectedRegion(null);
  drawer.classList.add('hidden');
  if (state.snapshot) renderRail(state.snapshot);
}

async function renderOpsTab() {
  if (state.mode !== 'sse') {
    opsBody.innerHTML = '<div class="empty-state">Ops Console requires the live Node.js server (<code>npm start</code>).</div>';
    return;
  }

  if (state.opsTab === 'rules') {
    if (!hasRole('operator')) {
      opsBody.innerHTML = '<div class="empty-state">Sign in as <strong>Operator</strong> or <strong>Admin</strong> to inspect alert rules.</div>';
      return;
    }
    const { ok, data } = await apiFetch('/api/rules');
    if (!ok) {
      opsBody.innerHTML = `<div class="empty-state">${escapeHtml(data?.error || 'Failed to load rules')}</div>`;
      return;
    }
    const isAdmin = hasRole('admin');
    const ruleRows = (data.rules || []).map((rule) => `
      <tr>
        <td><strong>${escapeHtml(rule.name)}</strong></td>
        <td class="mono">${escapeHtml(rule.regionId)}</td>
        <td class="mono">${escapeHtml(rule.metric)} ${escapeHtml(rule.operator)} ${rule.threshold}</td>
        <td><span class="status-badge ${rule.severity}">${rule.severity}</span></td>
        <td class="mono">${rule.consecutiveSamples}x / ${rule.cooldownSec}s</td>
        <td>${rule.webhookUrl ? 'Signed' : '—'}</td>
        <td>${isAdmin ? `<button type="button" class="btn btn-ghost btn-xs" data-toggle-rule="${rule.id}" data-enabled="${rule.enabled}">${rule.enabled ? 'Disable' : 'Enable'}</button> <button type="button" class="btn btn-chaos btn-xs" data-del-rule="${rule.id}">Del</button>` : (rule.enabled ? 'Active' : 'Paused')}</td>
      </tr>`).join('');

    const formHtml = isAdmin ? `
      <form class="ops-form-grid" id="rule-form">
        <label class="field"><span>Rule name</span><input type="text" name="name" placeholder="EU Latency Spike" required /></label>
        <label class="field"><span>Region</span><select name="regionId"><option value="*">All Regions (*)</option>${REGIONS.map((r) => `<option value="${r.id}">${r.city} (${r.code})</option>`).join('')}</select></label>
        <label class="field"><span>Metric</span><select name="metric"><option value="latency_ms">latency_ms</option><option value="error_rate">error_rate</option><option value="cpu_pct">cpu_pct</option><option value="rps">rps</option></select></label>
        <label class="field"><span>Operator</span><select name="operator"><option value=">">&gt;</option><option value=">=">&gt;=</option><option value="<">&lt;</option><option value="<=">&lt;=</option></select></label>
        <label class="field"><span>Threshold</span><input type="number" step="0.1" name="threshold" value="100" required /></label>
        <label class="field"><span>Severity</span><select name="severity"><option value="degraded">degraded</option><option value="critical">critical</option></select></label>
        <label class="field"><span>Webhook URL (opt)</span><input type="url" name="webhookUrl" placeholder="https://discord.com/api/webhooks/…" /></label>
        <label class="field"><span>HMAC Secret (opt)</span><input type="text" name="webhookSecret" placeholder="whsec_…" /></label>
        <div class="ops-form-actions"><button type="submit" class="btn btn-primary btn-xs">Create Rule</button></div>
      </form>` : '<p class="panel-sub">Admin role required to create or edit alert rules.</p>';

    opsBody.innerHTML = `${formHtml}<div class="table-wrap"><table class="data-table"><thead><tr><th>Name</th><th>Region</th><th>Condition</th><th>Severity</th><th>Trigger</th><th>Webhook</th><th>Actions</th></tr></thead><tbody>${ruleRows || '<tr><td colspan="7">No rules configured.</td></tr>'}</tbody></table></div>`;

    $('rule-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const res = await apiFetch('/api/rules', {
        method: 'POST',
        body: JSON.stringify(Object.fromEntries(fd.entries())),
      });
      if (res.ok) {
        pushToast(`Created rule "${res.data.rule.name}"`, 'ok');
        renderOpsTab();
      } else pushToast(res.data?.error || 'Rule creation failed', 'error');
    });
    opsBody.querySelectorAll('[data-toggle-rule]').forEach((b) => b.addEventListener('click', async () => {
      await apiFetch(`/api/rules/${b.dataset.toggleRule}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: b.dataset.enabled !== 'true' }),
      });
      renderOpsTab();
    }));
    opsBody.querySelectorAll('[data-del-rule]').forEach((b) => b.addEventListener('click', async () => {
      await apiFetch(`/api/rules/${b.dataset.delRule}`, { method: 'DELETE' });
      renderOpsTab();
    }));
    return;
  }

  if (state.opsTab === 'webhooks') {
    if (!hasRole('operator')) {
      opsBody.innerHTML = '<div class="empty-state">Sign in as <strong>Operator</strong> or <strong>Admin</strong> to view webhook deliveries.</div>';
      return;
    }
    const { ok, data } = await apiFetch('/api/webhooks/deliveries');
    const rows = ok && data.deliveries.length ? data.deliveries.map((d) => `
      <tr>
        <td class="mono">${fmtTime(d.ts)}</td>
        <td><span class="status-badge ${d.ok ? 'healthy' : 'critical'}">${d.ok ? 'DELIVERED' : 'FAILED'}</span></td>
        <td class="mono">${d.statusCode ?? '—'}</td>
        <td class="mono">${d.attempts}</td>
        <td class="mono">${escapeHtml(d.incidentId || '—')}</td>
        <td class="mono">${escapeHtml(d.url)}</td>
        <td>${escapeHtml(d.errorMsg || '—')}</td>
      </tr>`).join('') : '<tr><td colspan="7">No webhook deliveries yet. Add a webhook URL to an alert rule to test HMAC-signed delivery.</td></tr>';
    opsBody.innerHTML = `<div class="table-wrap"><table class="data-table"><thead><tr><th>Time</th><th>Status</th><th>HTTP</th><th>Attempts</th><th>Incident</th><th>Endpoint</th><th>Error</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    return;
  }

  if (state.opsTab === 'keys') {
    if (!hasRole('admin')) {
      opsBody.innerHTML = '<div class="empty-state">Sign in as <strong>Admin</strong> to manage ingestion API keys.</div>';
      return;
    }
    const { ok, data } = await apiFetch('/api/keys');
    const revealHtml = state.revealedApiKey ? `
      <div class="key-reveal">
        <strong>New API Key (copy now — shown once):</strong>
        <code>${escapeHtml(state.revealedApiKey)}</code>
      </div>` : '';
    const rows = ok && data.keys.length ? data.keys.map((k) => `
      <tr>
        <td><strong>${escapeHtml(k.name)}</strong></td>
        <td class="mono">${escapeHtml(k.prefix)}</td>
        <td class="mono">${k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : 'Never'}</td>
        <td><span class="status-badge ${k.revokedAt ? 'critical' : 'healthy'}">${k.revokedAt ? 'Revoked' : 'Active'}</span></td>
        <td>${k.revokedAt ? '—' : `<button type="button" class="btn btn-chaos btn-xs" data-revoke-key="${k.id}">Revoke</button>`}</td>
      </tr>`).join('') : '<tr><td colspan="5">No API keys created yet.</td></tr>';

    opsBody.innerHTML = `
      ${revealHtml}
      <form class="ops-form-grid" id="key-form">
        <label class="field"><span>Key label</span><input type="text" name="name" placeholder="EU Edge Probe" required /></label>
        <div class="ops-form-actions"><button type="submit" class="btn btn-primary btn-xs">Generate API Key</button></div>
      </form>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Name</th><th>Prefix</th><th>Last Used</th><th>Status</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>
      <pre class="code-snippet">curl -X POST ${escapeHtml(window.location.origin)}/api/ingest \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: ${escapeHtml(state.revealedApiKey || 'ops_YOUR_KEY')}" \\
  -d '{"regionId":"fra-1","latencyMs":145,"rps":44000,"errorRate":6.2,"service":"edge-probe"}'</pre>`;

    $('key-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = new FormData(e.currentTarget).get('name');
      const res = await apiFetch('/api/keys', { method: 'POST', body: JSON.stringify({ name }) });
      if (res.ok) {
        state.revealedApiKey = res.data.key.key;
        pushToast('Generated ingestion API key', 'ok');
        renderOpsTab();
      } else pushToast(res.data?.error || 'Failed to create key', 'error');
    });
    opsBody.querySelectorAll('[data-revoke-key]').forEach((b) => b.addEventListener('click', async () => {
      await apiFetch(`/api/keys/${b.dataset.revokeKey}`, { method: 'DELETE' });
      state.revealedApiKey = null;
      renderOpsTab();
    }));
    return;
  }

  // Audit Log tab
  if (!hasRole('operator')) {
    opsBody.innerHTML = '<div class="empty-state">Sign in as <strong>Operator</strong> or <strong>Admin</strong> to view the audit log.</div>';
    return;
  }
  const { ok, data } = await apiFetch('/api/audit');
  const rows = ok && data.logs.length ? data.logs.map((a) => `
    <tr>
      <td class="mono">${fmtDateTime(a.ts)}</td>
      <td class="mono">${escapeHtml(a.actorEmail)}</td>
      <td><span class="role-badge ${escapeHtml(a.actorRole)}">${escapeHtml(a.actorRole)}</span></td>
      <td class="mono">${escapeHtml(a.action)}</td>
      <td class="mono">${escapeHtml(a.targetId || '—')}</td>
    </tr>`).join('') : '<tr><td colspan="5">No audit entries yet.</td></tr>';
  opsBody.innerHTML = `<div class="table-wrap"><table class="data-table"><thead><tr><th>Timestamp</th><th>Actor</th><th>Role</th><th>Action</th><th>Target</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

async function enterReplay() {
  if (state.mode !== 'sse') {
    pushToast('Historical replay requires the SQLite Node server (npm start).', 'warn');
    return;
  }
  const { ok, data } = await apiFetch('/api/replay/range');
  if (!ok || !data.minTs) {
    pushToast('No replay samples stored yet.', 'warn');
    return;
  }
  state.replayActive = true;
  state.replayRange = data;
  state.replayTs = data.maxTs;
  replayBar.classList.remove('hidden');
  $('toggle-replay').classList.add('active');
  $('toggle-replay').setAttribute('aria-pressed', 'true');
  connPill.classList.add('sim');
  connLabel.textContent = 'REPLAY';

  replaySlider.min = String(data.minTs);
  replaySlider.max = String(data.maxTs);
  replaySlider.value = String(data.maxTs);

  const span = Math.max(data.maxTs - data.minTs, 1);
  replayMarkers.innerHTML = (data.incidents || [])
    .filter((i) => i.createdAt >= data.minTs && i.createdAt <= data.maxTs)
    .map((i) => {
      const pct = ((i.createdAt - data.minTs) / span) * 100;
      return `<span class="replay-dot ${i.severity}" style="left:${pct.toFixed(1)}%" title="${escapeHtml(i.id)}: ${escapeHtml(i.title)}"></span>`;
    }).join('');
  await seekReplay(data.maxTs);
}

async function seekReplay(ts) {
  state.replayTs = Number(ts);
  replayTime.textContent = fmtDateTime(state.replayTs);
  const { ok, data } = await apiFetch(`/api/replay?ts=${Math.round(state.replayTs)}`);
  if (ok && state.replayActive) applySnapshot(data, true);
}

function stopReplayPlay() {
  state.replayPlaying = false;
  if (state.replayTimer) clearInterval(state.replayTimer);
  state.replayTimer = null;
  $('replay-play').textContent = 'Play';
}

function exitReplay() {
  stopReplayPlay();
  state.replayActive = false;
  replayBar.classList.add('hidden');
  $('toggle-replay').classList.remove('active');
  $('toggle-replay').setAttribute('aria-pressed', 'false');
  setConnectionMode(state.mode);
  if (state.mode === 'sse') {
    apiFetch('/api/snapshot').then(({ ok, data }) => {
      if (ok) applySnapshot(data);
    });
  }
}

let localEngine = null;
let sseSource = null;

function setConnectionMode(mode) {
  state.mode = mode;
  if (state.replayActive) return;
  connPill.classList.toggle('sim', mode === 'sim');
  connLabel.textContent = mode === 'sse' ? 'LIVE · SSE' : 'SIM · LOCAL';
}

function startLocalSimulation() {
  if (localEngine) return;
  setConnectionMode('sim');
  localEngine = new OrbitTelemetryEngine();
  applySnapshot(localEngine.getSnapshot());
  setInterval(() => {
    const { snapshot, events } = localEngine.tick({ autoAnomaly: true });
    applySnapshot(snapshot);
    for (const evt of events) {
      if (evt.level === 'error' || evt.level === 'warn' || evt.level === 'ok') pushToast(evt.message, evt.level);
    }
  }, 1500);
}

function connectStream() {
  if (window.location.protocol === 'file:') {
    startLocalSimulation();
    return;
  }
  let opened = false;
  try {
    sseSource = new EventSource('/api/stream');
  } catch {
    startLocalSimulation();
    return;
  }
  const timeout = setTimeout(() => {
    if (!opened) {
      sseSource.close();
      startLocalSimulation();
    }
  }, 2200);

  let replayedCount = 0;
  let replayFlushTimer = null;
  let hasConnectedOnce = false;

  sseSource.onopen = () => {
    const isReconnect = hasConnectedOnce;
    opened = true;
    hasConnectedOnce = true;
    clearTimeout(timeout);
    setConnectionMode('sse');
    hydrateAuth();
    if (isReconnect && state.commentsIncidentId) {
      loadComments(state.commentsIncidentId);
    }
  };
  sseSource.addEventListener('snapshot', (e) => {
    opened = true;
    clearTimeout(timeout);
    setConnectionMode('sse');
    try { applySnapshot(JSON.parse(e.data)); } catch {}
  });
  sseSource.addEventListener('replay_gap', (e) => {
    try {
      const info = JSON.parse(e.data);
      pushToast(`Reconnected — synced latest state (${info.replayed} events replayed).`, 'info');
    } catch {}
  });
  sseSource.addEventListener('event', (e) => {
    try {
      const evt = JSON.parse(e.data);
      if (!evt) return;
      if (evt.replayed) {
        replayedCount++;
        if (!replayFlushTimer) {
          replayFlushTimer = setTimeout(() => {
            if (replayedCount === 1) pushToast(evt.message, evt.level);
            else pushToast(`Synced ${replayedCount} missed events.`, 'info');
            replayedCount = 0;
            replayFlushTimer = null;
          }, 150);
        }
        return;
      }
      if (evt.level === 'error' || evt.level === 'warn' || evt.level === 'ok') {
        pushToast(evt.message, evt.level);
      }
    } catch {}
  });
  sseSource.addEventListener('comment', (e) => {
    try {
      const cmt = JSON.parse(e.data);
      if (cmt && cmt.incidentId === state.commentsIncidentId) {
        state.comments.push(cmt);
        renderComments();
      }
    } catch {}
  });
  sseSource.onerror = () => {
    if (!opened) {
      clearTimeout(timeout);
      sseSource.close();
      startLocalSimulation();
    }
  };
}

async function injectChaos(regionId, type) {
  if (state.replayActive) {
    pushToast('Exit replay mode to modify live incidents.', 'warn');
    return;
  }
  if (!requireAuthPrompt('admin', 'inject chaos faults')) return;
  if (state.mode === 'sse') {
    const { ok, status, data } = await apiFetch('/api/chaos', {
      method: 'POST',
      body: JSON.stringify({ regionId, type }),
    });
    if (ok) {
      applySnapshot(data.snapshot);
      selectRegion(regionId, true);
    } else if (status === 401 || status === 403) {
      pushToast(data?.error || 'Admin access required', 'warn');
      openAuthModal();
    } else pushToast(data?.error || 'Failed to inject fault', 'error');
    return;
  }
  const data = localEngine.injectChaos(regionId, type, { ttlTicks: 32 });
  pushToast(data.event.message, data.event.level);
  applySnapshot(localEngine.getSnapshot());
  selectRegion(regionId, true);
}

async function ackIncident(incidentId) {
  if (state.replayActive) {
    pushToast('Exit replay mode to modify live incidents.', 'warn');
    return;
  }
  if (!requireAuthPrompt('operator', 'acknowledge incidents')) return;
  if (state.mode === 'sse') {
    const { ok, data } = await apiFetch(`/api/incidents/${encodeURIComponent(incidentId)}/ack`, { method: 'POST' });
    if (ok) applySnapshot(data.snapshot);
    else pushToast(data?.error || 'Ack failed', 'error');
    return;
  }
  const data = localEngine.acknowledgeIncident(incidentId);
  if (data?.event) pushToast(data.event.message, 'info');
  applySnapshot(localEngine.getSnapshot());
}

async function resolveIncident(incidentId) {
  if (state.replayActive) {
    pushToast('Exit replay mode to modify live incidents.', 'warn');
    return;
  }
  if (!requireAuthPrompt('operator', 'resolve incidents')) return;
  if (state.mode === 'sse') {
    const { ok, data } = await apiFetch(`/api/incidents/${encodeURIComponent(incidentId)}/resolve`, { method: 'POST' });
    if (ok) applySnapshot(data.snapshot);
    else pushToast(data?.error || 'Resolve failed', 'error');
    return;
  }
  const data = localEngine.resolveIncident(incidentId);
  if (data?.event) pushToast(data.event.message, 'ok');
  applySnapshot(localEngine.getSnapshot());
}

async function changeStage(incidentId, stage) {
  if (state.replayActive) {
    pushToast('Exit replay mode to modify live incidents.', 'warn');
    return;
  }
  if (!requireAuthPrompt('operator', 'update incident stage')) return;
  if (state.mode === 'sse') {
    const { ok, data } = await apiFetch(`/api/incidents/${encodeURIComponent(incidentId)}/status`, {
      method: 'POST',
      body: JSON.stringify({ stage }),
    });
    if (ok) applySnapshot(data.snapshot);
    else pushToast(data?.error || 'Update failed', 'error');
    return;
  }
  const data = localEngine.updateIncidentStage(incidentId, stage, 'local');
  if (data?.event) pushToast(data.event.message, 'info');
  applySnapshot(localEngine.getSnapshot());
}

function syncControlButtons() {
  $('toggle-sun').classList.toggle('active', state.liveSun);
  $('toggle-sun').setAttribute('aria-pressed', String(state.liveSun));
  $('toggle-arcs').classList.toggle('active', state.showArcs);
  $('toggle-arcs').setAttribute('aria-pressed', String(state.showArcs));
  $('toggle-rotate').classList.toggle('active', state.autoRotate);
  $('toggle-rotate').setAttribute('aria-pressed', String(state.autoRotate));
  $('btn-perf').setAttribute('aria-pressed', String(state.perfOpen));
  perfHud.classList.toggle('hidden', !state.perfOpen);
  leftRail.classList.toggle('collapsed', state.railCollapsed);
  railReopen.classList.toggle('hidden', !state.railCollapsed);
  document.querySelectorAll('.seg-btn[data-window]').forEach((b) => {
    b.classList.toggle('active', b.dataset.window === state.windowKey);
  });
}
syncControlButtons();

document.querySelectorAll('.rail-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.activeTab = tab.dataset.tab;
    document.querySelectorAll('.rail-tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', String(t === tab));
    });
    if (state.snapshot) renderRail(state.snapshot);
  });
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    state.statusFilter = chip.dataset.filter;
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    if (state.snapshot) renderRail(state.snapshot);
  });
});

document.querySelectorAll('.seg-btn[data-window]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.windowKey = btn.dataset.window;
    syncUrl();
    syncControlButtons();
    if (state.selectedRegionId) loadRegionSeries(state.selectedRegionId, state.windowKey);
    if (state.snapshot) renderInspector(state.snapshot);
  });
});

$('rail-collapse').addEventListener('click', () => { state.railCollapsed = true; syncControlButtons(); });
railReopen.addEventListener('click', () => { state.railCollapsed = false; syncControlButtons(); });
$('drawer-close').addEventListener('click', closeInspector);

$('btn-ack').addEventListener('click', (e) => { if (e.currentTarget.dataset.incidentId) ackIncident(e.currentTarget.dataset.incidentId); });
$('btn-resolve').addEventListener('click', (e) => { if (e.currentTarget.dataset.incidentId) resolveIncident(e.currentTarget.dataset.incidentId); });
$('inc-stage').addEventListener('change', (e) => { if (e.currentTarget.dataset.incidentId) changeStage(e.currentTarget.dataset.incidentId, e.currentTarget.value); });

$('comment-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.commentsIncidentId) return;
  if (!requireAuthPrompt('operator', 'post incident comments')) return;
  const input = $('comment-input');
  const text = input.value.trim();
  if (!text) return;
  if (state.mode === 'sse') {
    const { ok, data } = await apiFetch(`/api/incidents/${encodeURIComponent(state.commentsIncidentId)}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body: text }),
    });
    if (ok) input.value = '';
    else pushToast(data?.error || 'Failed to post note', 'error');
  }
});

$('btn-chaos').addEventListener('click', () => {
  if (!requireAuthPrompt('admin', 'inject chaos faults')) return;
  if (state.selectedRegionId) chaosRegion.value = state.selectedRegionId;
  chaosPanel.classList.toggle('hidden');
});
$('chaos-close').addEventListener('click', () => chaosPanel.classList.add('hidden'));
$('chaos-submit').addEventListener('click', async () => {
  chaosPanel.classList.add('hidden');
  await injectChaos(chaosRegion.value, chaosType.value);
});

$('btn-auth').addEventListener('click', openAuthModal);
$('auth-close').addEventListener('click', () => authModal.classList.add('hidden'));
authModal.addEventListener('click', (e) => { if (e.target === authModal) authModal.classList.add('hidden'); });
document.querySelectorAll('[data-demo-role]').forEach((b) => b.addEventListener('click', () => demoLogin(b.dataset.demoRole)));
document.querySelectorAll('[data-auth-mode]').forEach((b) => {
  b.addEventListener('click', () => {
    state.authMode = b.dataset.authMode;
    document.querySelectorAll('[data-auth-mode]').forEach((x) => x.classList.toggle('active', x === b));
    $('auth-name-field').classList.toggle('hidden', state.authMode !== 'register');
    $('auth-submit').textContent = state.authMode === 'register' ? 'Create Account' : 'Sign In';
  });
});
$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('auth-error').classList.add('hidden');
  const endpoint = state.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
  const payload = {
    email: $('auth-email').value,
    password: $('auth-password').value,
    name: $('auth-name').value,
  };
  const { ok, data } = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify(payload) });
  if (ok) {
    state.user = data.user;
    syncAuthUi();
    authModal.classList.add('hidden');
    pushToast(`Welcome, ${data.user.name} (${data.user.role.toUpperCase()})`, 'ok');
  } else {
    $('auth-error').textContent = data?.error || 'Authentication failed';
    $('auth-error').classList.remove('hidden');
  }
});
$('btn-logout').addEventListener('click', async () => {
  await apiFetch('/api/auth/logout', { method: 'POST' });
  state.user = null;
  state.revealedApiKey = null;
  syncAuthUi();
  authModal.classList.add('hidden');
  pushToast('Signed out', 'info');
});

$('btn-ops').addEventListener('click', () => { opsModal.classList.remove('hidden'); renderOpsTab(); });
$('ops-close').addEventListener('click', () => opsModal.classList.add('hidden'));
opsModal.addEventListener('click', (e) => { if (e.target === opsModal) opsModal.classList.add('hidden'); });
document.querySelectorAll('[data-ops-tab]').forEach((t) => {
  t.addEventListener('click', () => {
    state.opsTab = t.dataset.opsTab;
    document.querySelectorAll('[data-ops-tab]').forEach((x) => x.classList.toggle('active', x === t));
    renderOpsTab();
  });
});

$('toggle-sun').addEventListener('click', () => {
  state.liveSun = !state.liveSun;
  if (globe) globe.setLiveTerminator(state.liveSun);
  syncControlButtons();
  syncUrl();
  if (state.snapshot) renderInspector(state.snapshot);
});
$('toggle-arcs').addEventListener('click', () => {
  state.showArcs = !state.showArcs;
  if (globe) globe.setShowArcs(state.showArcs);
  syncControlButtons();
  syncUrl();
});
$('toggle-rotate').addEventListener('click', () => {
  state.autoRotate = !state.autoRotate;
  if (globe) globe.setAutoRotate(state.autoRotate);
  syncControlButtons();
});
$('toggle-replay').addEventListener('click', () => {
  if (state.replayActive) exitReplay();
  else enterReplay();
});
$('replay-exit').addEventListener('click', exitReplay);
replaySlider.addEventListener('input', (e) => seekReplay(Number(e.target.value)));
$('replay-play').addEventListener('click', () => {
  if (!state.replayRange) return;
  if (state.replayPlaying) {
    stopReplayPlay();
    return;
  }
  state.replayPlaying = true;
  $('replay-play').textContent = 'Pause';
  if (state.replayTs >= state.replayRange.maxTs) state.replayTs = state.replayRange.minTs;
  state.replayTimer = setInterval(() => {
    const step = 60_000 * state.replaySpeed;
    const next = state.replayTs + step;
    if (next >= state.replayRange.maxTs) {
      seekReplay(state.replayRange.maxTs);
      replaySlider.value = String(state.replayRange.maxTs);
      stopReplayPlay();
      return;
    }
    replaySlider.value = String(next);
    seekReplay(next);
  }, 650);
});
$('replay-speed').addEventListener('click', () => {
  state.replaySpeed = state.replaySpeed === 1 ? 4 : 1;
  $('replay-speed').textContent = `${state.replaySpeed}×`;
});

$('btn-reset').addEventListener('click', () => { closeInspector(); if (globe) globe.resetView(); });
$('brand-reset').addEventListener('click', () => { closeInspector(); if (globe) globe.resetView(); });
$('btn-perf').addEventListener('click', () => { state.perfOpen = !state.perfOpen; syncControlButtons(); });

const openTable = () => { tableModal.classList.remove('hidden'); if (state.snapshot) renderTable(state.snapshot); };
$('btn-guide').addEventListener('click', () => guideModal.classList.remove('hidden'));
$('guide-close').addEventListener('click', () => guideModal.classList.add('hidden'));
guideModal.addEventListener('click', (e) => { if (e.target === guideModal) guideModal.classList.add('hidden'); });

$('btn-table').addEventListener('click', openTable);
$('fallback-table-btn').addEventListener('click', openTable);
$('table-close').addEventListener('click', () => tableModal.classList.add('hidden'));
tableModal.addEventListener('click', (e) => { if (e.target === tableModal) tableModal.classList.add('hidden'); });

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.key === 'Escape') {
    if (!guideModal.classList.contains('hidden')) guideModal.classList.add('hidden');
    else if (!opsModal.classList.contains('hidden')) opsModal.classList.add('hidden');
    else if (!authModal.classList.contains('hidden')) authModal.classList.add('hidden');
    else if (!tableModal.classList.contains('hidden')) tableModal.classList.add('hidden');
    else if (!chaosPanel.classList.contains('hidden')) chaosPanel.classList.add('hidden');
    else if (state.selectedRegionId) closeInspector();
  } else if (e.key === '?') {
    guideModal.classList.toggle('hidden');
  } else if (e.key === 'r' || e.key === 'R') {
    closeInspector();
    if (globe) globe.resetView();
  } else if (e.key === 't' || e.key === 'T') {
    if (tableModal.classList.contains('hidden')) openTable();
    else tableModal.classList.add('hidden');
  } else if (e.key === 'o' || e.key === 'O') {
    if (opsModal.classList.contains('hidden')) { opsModal.classList.remove('hidden'); renderOpsTab(); }
    else opsModal.classList.add('hidden');
  } else if (e.key === 'c' || e.key === 'C') {
    if (!requireAuthPrompt('admin', 'inject chaos faults')) return;
    if (state.selectedRegionId) chaosRegion.value = state.selectedRegionId;
    chaosPanel.classList.toggle('hidden');
  } else if (e.key === ' ') {
    e.preventDefault();
    state.autoRotate = !state.autoRotate;
    if (globe) globe.setAutoRotate(state.autoRotate);
    syncControlButtons();
  }
});

connectStream();
