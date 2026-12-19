import './index.css';
import { renderBenchmarksView } from './benchmarks-view.js';
import { clear, el, formatTime, statusColorClass, statusLabel } from './dom.js';

// ---------------------------------------------------------------------------
// Application State (pure JS in-memory — JWT token never touches localStorage)
// ---------------------------------------------------------------------------
const state = {
  activeTab: 'architecture',
  mobileNavOpen: false,
  loading: true,
  error: null,
  workbench: null,
  modeSwitching: false,

  // Spec editor state
  activeSpecFile: 'schemas',
  drafts: { schemas: '', policy: '', routes: '' },
  compileBusy: false,
  compileResult: null,

  // Artifact viewer state
  selectedFileId: 'edge/generated/routes/v1_orders_post.lua',
  fileData: null,
  fileLoading: false,
  copiedFileId: null,

  // Request console state
  persona: 'trader',
  token: '',
  tokenClaims: null,
  tokenNote: '',
  reqMethod: 'POST',
  reqPath: '/v1/orders',
  reqQuery: '',
  reqBody: JSON.stringify(
    { sku: 'NVME-GEN5-8TB', quantity: 50, priority: 'standard' },
    null,
    2
  ),
  reqBusy: false,
  reqOutcome: null,
  compareBusy: false,
  compareResults: null,

  // Orders & WAL view state
  orders: [],
  ordersLoading: false,
  orderSearch: '',
  orderStatusFilter: 'all',
  cancelBusyId: null,
  actionNotice: null,

  // Benchmarks state
  benchWorkloads: [],
  benchReference: null,
  benchLiveWorkload: 'hostile_mix',
  benchReqCount: 150,
  benchConcurrency: 12,
  benchLiveBusy: false,
  benchLiveReport: null,
  benchRefWorkload: 'hostile_mix',
  benchRefCategory: 'all',
  benchRefSort: 'rps',
};

const NAV_ITEMS = [
  { id: 'architecture', label: 'Architecture' },
  { id: 'benchmarks', label: 'Benchmarks' },
  { id: 'compiler', label: 'Spec & Compiler' },
  { id: 'artifacts', label: 'Generated Artifacts' },
  { id: 'console', label: 'Request Console' },
  { id: 'orders', label: 'Orders & WAL Log' },
];

const RUNTIME_MODES = [
  {
    id: 'two-tier',
    label: 'Two-Tier (Edge + Core)',
    shortLabel: 'Two-Tier',
    summary:
      'OpenResty LuaJIT edge sheds bad JWTs, rate-limited clients, and malformed JSON before proxying clean requests to shen-jit Core for Datalog ABAC and SQLite WAL.',
    bestFor: 'Internet-facing stateful APIs with untrusted traffic and complex authorization policies.',
    configArtifact: 'edge/nginx.conf',
  },
  {
    id: 'edge-only',
    label: 'Edge Only (OpenResty)',
    shortLabel: 'Edge Only',
    summary:
      'Standalone OpenResty + shen-lua runs M.access() and M.content() in one tier with zero proxy hop. Enforces JWT, O(1) roles/scopes, and unrolled schema guards, without Datalog ABAC.',
    bestFor: 'Low-latency CRUD gateways and stateless APIs where JWT RBAC + schema guards are enough.',
    configArtifact: 'edge/nginx.edge-only.conf',
  },
  {
    id: 'core-only',
    label: 'Core Only (shen-jit)',
    shortLabel: 'Core Only',
    summary:
      'Standalone native shen-jit binary handles HTTP/1.1, JWT verification, schema checks, compiled Datalog ABAC, and the single-isolate SQLite WAL writer in one process.',
    bestFor: 'Internal VPC microservices, sidecars, or single-binary deployments behind an existing LB.',
    configArtifact: 'core/server.shen',
  },
];

const SCENARIOS = [
  {
    label: 'Valid Standard Order',
    persona: 'trader',
    method: 'POST',
    path: '/v1/orders',
    query: '',
    body: { sku: 'NVME-GEN5-8TB', quantity: 50, priority: 'standard' },
  },
  {
    label: 'Rush > 100 (Diverges in Edge-Only)',
    persona: 'trader',
    method: 'POST',
    path: '/v1/orders',
    query: '',
    body: { sku: 'FPGA-ALVEO-U250', quantity: 250, priority: 'rush' },
  },
  {
    label: 'Admin Rush > 100 (Allowed)',
    persona: 'admin',
    method: 'POST',
    path: '/v1/orders',
    query: '',
    body: { sku: 'FPGA-ALVEO-U250', quantity: 250, priority: 'rush' },
  },
  {
    label: 'Suspended Trader (Datalog Fact)',
    persona: 'suspended_trader',
    method: 'POST',
    path: '/v1/orders',
    query: '',
    body: { sku: 'OPT-QSFP28-100G', quantity: 10, priority: 'standard' },
  },
  {
    label: 'Short SKU (Schema 422)',
    persona: 'trader',
    method: 'POST',
    path: '/v1/orders',
    query: '',
    body: { sku: 'AB', quantity: 10, priority: 'standard' },
  },
  {
    label: 'Bad JWT Signature (401)',
    persona: 'bad_signature',
    method: 'POST',
    path: '/v1/orders',
    query: '',
    body: { sku: 'NVME-GEN5-8TB', quantity: 10, priority: 'standard' },
  },
  {
    label: 'Auditor Write Attempt (RBAC 403)',
    persona: 'auditor',
    method: 'POST',
    path: '/v1/orders',
    query: '',
    body: { sku: 'NVME-GEN5-8TB', quantity: 10, priority: 'standard' },
  },
  {
    label: 'Public Health Check',
    persona: 'none',
    method: 'GET',
    path: '/v1/health',
    query: '',
    body: null,
  },
];

// ---------------------------------------------------------------------------
// API Helpers
// ---------------------------------------------------------------------------
async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data, headers: res.headers };
}

async function loadWorkbenchState(preserveDrafts = false) {
  const { ok, data } = await apiJson('/workbench/state');
  if (!ok) {
    state.error = data.error || 'Failed to load server state.';
    state.loading = false;
    render();
    return;
  }
  state.workbench = data;
  state.error = null;
  state.loading = false;
  if (!preserveDrafts) {
    state.drafts = { ...data.sources };
  }
  render();
}

async function switchRuntimeMode(nextMode) {
  if (!state.workbench || state.workbench.runtimeMode === nextMode || state.modeSwitching) {
    return;
  }
  state.modeSwitching = true;
  render();
  const { ok, data } = await apiJson('/workbench/mode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: nextMode }),
  });
  state.modeSwitching = false;
  if (ok && state.workbench) {
    state.workbench.runtimeMode = data.runtimeMode;
  }
  render();
}

async function loadArtifactFile(fileId) {
  state.selectedFileId = fileId;
  state.fileLoading = true;
  render();
  const { ok, data } = await apiJson(`/workbench/file?id=${encodeURIComponent(fileId)}`);
  state.fileLoading = false;
  state.fileData = ok ? data : { error: data.error || 'Unable to load file' };
  render();
}

async function mintPersonaToken(persona = state.persona) {
  state.persona = persona;
  const { ok, data } = await apiJson('/workbench/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ persona }),
  });
  if (ok) {
    state.token = data.token || '';
    state.tokenClaims = data.claims || null;
    state.tokenNote = data.note || '';
  }
  render();
}

async function loadOrders() {
  state.ordersLoading = true;
  render();
  const { ok, data } = await apiJson('/workbench/orders');
  state.ordersLoading = false;
  if (ok) {
    state.orders = data.orders || [];
    if (state.workbench) {
      state.workbench.db = data.db;
      state.workbench.traces = data.traces;
    }
  }
  render();
}

async function compileDrafts() {
  state.compileBusy = true;
  state.compileResult = null;
  render();

  const { ok, data } = await apiJson('/workbench/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state.drafts),
  });

  state.compileBusy = false;
  state.compileResult = { ok, ...data };
  if (ok) {
    await loadWorkbenchState(true);
    if (state.activeTab === 'artifacts') {
      await loadArtifactFile(state.selectedFileId);
    }
  } else {
    render();
  }
}

async function resetSpecDefaults() {
  state.compileBusy = true;
  render();
  const { ok, data } = await apiJson('/workbench/reset-spec', { method: 'POST' });
  state.compileBusy = false;
  if (ok) {
    state.drafts = { ...data.sources };
    state.compileResult = {
      ok: true,
      compiledAt: data.compiledAt,
      note: 'Restored default Shen spec files and recompiled artifacts.',
    };
    await loadWorkbenchState(false);
  } else {
    render();
  }
}

async function sendLiveRequest() {
  state.reqBusy = true;
  state.reqOutcome = null;
  render();

  const targetUrl = state.reqQuery
    ? `${state.reqPath}?${state.reqQuery.replace(/^\?/, '')}`
    : state.reqPath;

  const headers = {};
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const hasBody = ['POST', 'PUT', 'PATCH'].includes(state.reqMethod);
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }

  const t0 = performance.now();
  const res = await fetch(targetUrl, {
    method: state.reqMethod,
    headers,
    body: hasBody ? state.reqBody : undefined,
  });
  const totalMs = Number((performance.now() - t0).toFixed(2));
  const rawText = await res.text();
  let parsed = rawText;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // keep raw string
  }

  const reqId =
    res.headers.get('x-request-id') ||
    (parsed && typeof parsed === 'object' ? parsed.request_id : null);

  let trace = null;
  if (reqId) {
    const tr = await apiJson(`/workbench/trace/${encodeURIComponent(reqId)}`);
    if (tr.ok) trace = tr.data;
  }

  state.reqBusy = false;
  state.reqOutcome = {
    status: res.status,
    mode: res.headers.get('x-runtime-mode') || state.workbench?.runtimeMode || 'two-tier',
    totalMs,
    handledTier: res.headers.get('x-handled-tier') || (trace ? trace.stoppedAt : 'tier1-edge'),
    body: parsed,
    trace,
  };

  await loadWorkbenchState(true);
}

async function compareAllModes() {
  state.compareBusy = true;
  state.compareResults = null;
  render();

  const { ok, data } = await apiJson('/workbench/compare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: state.reqMethod,
      path: state.reqPath,
      query: state.reqQuery,
      body: ['POST', 'PUT', 'PATCH'].includes(state.reqMethod) ? state.reqBody : '',
      token: state.token,
    }),
  });

  state.compareBusy = false;
  if (ok) {
    state.compareResults = data.results;
  }
  render();
}

async function cancelOrderInline(orderId) {
  state.cancelBusyId = orderId;
  state.actionNotice = null;
  render();

  if (
    !state.token ||
    state.persona === 'none' ||
    state.persona === 'bad_signature' ||
    state.persona === 'expired'
  ) {
    await mintPersonaToken('admin');
  }

  const res = await fetch(`/v1/orders/cancel?order_id=${encodeURIComponent(orderId)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${state.token}`,
    },
    body: JSON.stringify({ reason: 'Cancelled from Orders & WAL Console' }),
  });
  const data = await res.json().catch(() => ({}));
  state.cancelBusyId = null;

  if (res.ok) {
    state.actionNotice = {
      ok: true,
      text: `Order ${orderId} cancelled in ${state.workbench?.runtimeMode || 'two-tier'} mode.`,
    };
    await loadOrders();
  } else {
    state.actionNotice = {
      ok: false,
      text: `Cancellation rejected (${res.status}): ${data.error || 'denied'}.`,
    };
    render();
  }
}

async function loadBenchmarkReference() {
  const { ok, data } = await apiJson('/workbench/benchmarks/reference');
  if (ok) {
    state.benchWorkloads = data.workloads || [];
    state.benchReference = data.reference || null;
    if (data.latestLiveReport) {
      state.benchLiveReport = data.latestLiveReport;
    }
  }
  render();
  if (!state.benchLiveReport) {
    await runLiveBenchmark();
  }
}

async function runLiveBenchmark() {
  state.benchLiveBusy = true;
  render();
  const { ok, data } = await apiJson('/workbench/benchmark', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workloadId: state.benchLiveWorkload,
      requestsPerMode: state.benchReqCount,
      concurrency: state.benchConcurrency,
    }),
  });
  state.benchLiveBusy = false;
  if (ok && data.report) {
    state.benchLiveReport = data.report;
  }
  render();
}

function switchTab(tabId) {
  state.activeTab = tabId;
  state.mobileNavOpen = false;
  if (tabId === 'artifacts' && !state.fileData) {
    loadArtifactFile(state.selectedFileId);
    return;
  }
  if (tabId === 'orders') {
    loadOrders();
    return;
  }
  if (tabId === 'benchmarks' && !state.benchReference) {
    loadBenchmarkReference();
    return;
  }
  render();
}

function modeDisplayName(modeId) {
  const m = RUNTIME_MODES.find((item) => item.id === modeId);
  return m ? m.shortLabel : modeId;
}

// ---------------------------------------------------------------------------
// Shared Runtime Topology Segmented Control
// ---------------------------------------------------------------------------
function renderModeSelectorBar() {
  const currentMode = state.workbench?.runtimeMode || 'two-tier';
  return el(
    'div',
    { className: 'inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg' },
    ...RUNTIME_MODES.map((m) =>
      el('button', {
        type: 'button',
        disabled: state.modeSwitching,
        className: `px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
          currentMode === m.id
            ? 'bg-white text-slate-900 shadow-xs'
            : 'text-slate-600 hover:text-slate-900'
        }`,
        text: m.label,
        onClick: () => switchRuntimeMode(m.id),
      })
    )
  );
}

// ---------------------------------------------------------------------------
// View Renderers
// ---------------------------------------------------------------------------
function renderArchitectureView() {
  const wb = state.workbench;
  const routes = wb.routes || [];
  const invariants = wb.invariants || [];
  const roles = Object.values(wb.roles || {});
  const db = wb.db || {};
  const activeMode = wb.runtimeMode || 'two-tier';
  const activeModeMeta = RUNTIME_MODES.find((m) => m.id === activeMode) || RUNTIME_MODES[0];

  const edgeActive = activeMode === 'two-tier' || activeMode === 'edge-only';
  const coreActive = activeMode === 'two-tier' || activeMode === 'core-only';

  // Live Runtime Topology Switcher Panel
  const topologySwitcher = el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg p-5 space-y-4' },
    el(
      'div',
      { className: 'flex flex-col md:flex-row md:items-center justify-between gap-3' },
      el(
        'div',
        { className: 'space-y-0.5' },
        el('h2', { className: 'text-sm font-semibold text-slate-900', text: 'Active Deployment Topology' }),
        el('p', {
          className: 'text-xs text-slate-500',
          text: 'Swap live between single-tier and two-tier execution using the exact same compiled Shen spec.',
        })
      ),
      renderModeSelectorBar()
    ),
    el(
      'div',
      { className: 'pt-3 border-t border-slate-100 grid grid-cols-1 md:grid-cols-3 gap-4 text-xs' },
      el(
        'div',
        { className: 'md:col-span-2 space-y-1' },
        el('div', { className: 'font-medium text-slate-900', text: activeModeMeta.summary }),
        el('div', { className: 'text-slate-500', text: `Best fit: ${activeModeMeta.bestFor}` })
      ),
      el(
        'div',
        { className: 'flex flex-col justify-between items-start md:items-end gap-2 font-mono text-slate-600' },
        el('div', { text: `CLI: npm run dev:${activeMode}` }),
        el('button', {
          type: 'button',
          className: 'font-sans text-xs font-medium text-blue-700 hover:underline cursor-pointer whitespace-nowrap',
          text: `Inspect ${activeModeMeta.configArtifact}`,
          onClick: () => {
            state.selectedFileId = activeModeMeta.configArtifact;
            state.activeTab = 'artifacts';
            loadArtifactFile(activeModeMeta.configArtifact);
          },
        })
      )
    )
  );

  // Metrics strip
  const metricStrip = el(
    'div',
    { className: 'grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200' },
    metricCell('Active Mode', activeModeMeta.shortLabel, edgeActive && coreActive ? 'Edge :3000 -> Core :8081' : edgeActive ? 'Edge :3000 (direct)' : 'Core :8081 (direct)'),
    metricCell('Compiled Routes', String(routes.length), 'Shared spec/routes.shen'),
    metricCell('Datalog Policy', coreActive ? 'Active' : 'Bypassed', `${wb.ruleCount || 0} rules · ${(wb.facts || []).length} fact`),
    metricCell('SQLite WAL Store', String(db.totalOrders ?? 0), `Mode: ${db.walMode || 'wal'} · Single isolate`)
  );

  // Execution path cards reflecting the active topology
  const pipeline = el(
    'section',
    { className: 'space-y-3' },
    el('h2', { className: 'text-base font-semibold text-slate-900', text: 'Single-Spec Execution Path' }),
    el(
      'div',
      { className: 'grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch' },
      tierCard(
        '01. Shared Shen Spec',
        'Active · shen-api/spec/*.shen',
        'Write defschema, defrole, Datalog rules, and defendpoint once. Compile-time checks enforce closed-world RBAC and reject unguarded routes before emit.',
        [
          `${Object.keys(wb.schemas || {}).length} schema definitions`,
          `${roles.length} closed-world roles`,
          `Compiled in ${wb.compileMs} ms`,
        ],
        'Edit Spec',
        () => switchTab('compiler'),
        true
      ),
      tierCard(
        '02. Tier 1 Edge (OpenResty + shen-lua)',
        edgeActive
          ? activeMode === 'edge-only'
            ? 'Active (Standalone) · M.access() + M.content()'
            : 'Active (Proxy) · M.access() + M.validate_body()'
          : 'Bypassed in Core-Only Mode',
        activeMode === 'edge-only'
          ? 'Runs standalone in OpenResty LuaJIT: verifies JWT, O(1) roles/scopes, unrolled JSON body guards, and executes M.content() directly without proxying.'
          : 'Handles hostile traffic at the edge: rate limiting, HS256 JWT verification, O(1) role/scope checks, and unrolled schema guards before proxying.',
        [
          'Phase 1: access_by_lua (JWT + RBAC)',
          activeMode === 'edge-only'
            ? 'Phase 2: content_by_lua (direct repo)'
            : 'Phase 2: validate_body -> proxy :8081',
          'Static /openapi.json emitted at build',
        ],
        'Inspect LuaJIT Output',
        () => {
          state.selectedFileId = 'edge/generated/routes/v1_orders_post.lua';
          switchTab('artifacts');
          loadArtifactFile(state.selectedFileId);
        },
        edgeActive
      ),
      tierCard(
        '03. Tier 2 Core (tizoc/shen-jit)',
        coreActive
          ? activeMode === 'core-only'
            ? 'Active (Standalone) · Direct HTTP/1.1 + Datalog'
            : 'Active (Upstream) · Loopback 127.0.0.1:8081'
          : 'Bypassed in Edge-Only Mode',
        activeMode === 'core-only'
          ? 'Runs standalone as a single native binary: handles JWT verification, schema checks, compiled Datalog ABAC, and serialized SQLite WAL writes directly.'
          : 'Verifies internal edge proof, evaluates fine-grained ABAC policies in compiled Datalog, and serializes writes through a single SQLite WAL isolate.',
        [
          'Datalog ABAC with stratified negation',
          'Parameterized SQLite WAL writer',
          activeMode === 'core-only'
            ? 'Handles JWT + schema directly in Core'
            : 'Zero wasted isolates on bad traffic',
        ],
        'Compare All 3 Modes',
        () => {
          switchTab('console');
        },
        coreActive
      )
    )
  );

  // Compile-time invariants table
  const invariantsSection = el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden' },
    el(
      'div',
      { className: 'px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4' },
      el('h2', { className: 'text-sm font-semibold text-slate-900', text: 'Compile-Time Invariants' }),
      el('span', {
        className: 'text-xs text-slate-500 font-mono tabular-nums',
        text: `Last build ${formatTime(wb.compiledAt)} · ${wb.compileMs} ms`,
      })
    ),
    el(
      'div',
      { className: 'divide-y divide-slate-100' },
      ...invariants.map((inv) =>
        el(
          'div',
          { className: 'px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-sm' },
          el(
            'div',
            { className: 'space-y-0.5' },
            el('div', { className: 'font-medium text-slate-900', text: inv.title }),
            el('div', { className: 'text-xs text-slate-500', text: inv.detail })
          ),
          el('span', {
            className: `text-xs font-medium whitespace-nowrap shrink-0 ${inv.passed ? 'text-emerald-700' : 'text-rose-700'}`,
            text: inv.passed ? 'Verified' : 'Failed',
          })
        )
      )
    )
  );

  // Compiled endpoints table
  const routesTable = el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden' },
    el(
      'div',
      { className: 'px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-4' },
      el('h2', { className: 'text-sm font-semibold text-slate-900', text: 'Compiled Endpoints' }),
      el('a', {
        href: '/openapi.json',
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0',
        text: 'Open /openapi.json',
      })
    ),
    el(
      'div',
      { className: 'overflow-x-auto' },
      el(
        'table',
        { className: 'w-full text-left border-collapse text-sm' },
        el(
          'thead',
          { className: 'bg-slate-50 border-b border-slate-200 text-xs text-slate-500' },
          el(
            'tr',
            {},
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Route' }),
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Auth Requirement' }),
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Body Schema' }),
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Emitted LuaJIT Module' }),
            el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'Action' })
          )
        ),
        el(
          'tbody',
          { className: 'divide-y divide-slate-100' },
          ...routes.map((r) =>
            el(
              'tr',
              { className: 'hover:bg-slate-50 transition-colors' },
              el(
                'td',
                { className: 'py-3 px-4 font-mono text-xs text-slate-900 whitespace-nowrap' },
                `${r.method} ${r.path}`
              ),
              el(
                'td',
                { className: 'py-3 px-4 text-xs text-slate-600' },
                r.auth.mode === 'public'
                  ? 'public'
                  : `jwt · roles: ${r.auth.roles.join(', ')} · scopes: ${r.auth.scopes.join(', ')}`
              ),
              el(
                'td',
                { className: 'py-3 px-4 font-mono text-xs text-slate-700' },
                r.bodySchema || '—'
              ),
              el(
                'td',
                { className: 'py-3 px-4 font-mono text-xs text-slate-600' },
                `routes/${r.slug}.lua`
              ),
              el(
                'td',
                { className: 'py-3 px-4 text-right whitespace-nowrap' },
                el('button', {
                  type: 'button',
                  className: 'text-xs font-medium text-blue-700 hover:underline cursor-pointer',
                  text: 'Inspect Lua',
                  onClick: () => {
                    state.selectedFileId = `edge/generated/routes/${r.slug}.lua`;
                    state.activeTab = 'artifacts';
                    loadArtifactFile(state.selectedFileId);
                  },
                })
              )
            )
          )
        )
      )
    )
  );

  return el(
    'div',
    { className: 'space-y-6' },
    topologySwitcher,
    metricStrip,
    pipeline,
    invariantsSection,
    routesTable
  );
}

function metricCell(label, value, subtext) {
  return el(
    'div',
    { className: 'p-4 space-y-1' },
    el('div', { className: 'text-xs text-slate-500', text: label }),
    el('div', { className: 'text-xl font-semibold text-slate-900 font-mono tabular-nums', text: value }),
    el('div', { className: 'text-xs text-slate-500', text: subtext })
  );
}

function tierCard(title, subtitle, description, points, ctaLabel, onCta, isActive = true) {
  return el(
    'div',
    {
      className: `border rounded-lg p-5 flex flex-col justify-between gap-4 transition-colors ${
        isActive ? 'bg-white border-slate-200' : 'bg-slate-50/70 border-slate-200/80 opacity-65'
      }`,
    },
    el(
      'div',
      { className: 'space-y-2.5' },
      el(
        'div',
        {},
        el('h3', { className: 'text-sm font-semibold text-slate-900', text: title }),
        el('div', {
          className: `text-xs font-mono mt-0.5 ${isActive ? 'text-slate-500' : 'text-amber-700'}`,
          text: subtitle,
        })
      ),
      el('p', { className: 'text-sm text-slate-600 leading-relaxed', text: description }),
      el(
        'ul',
        { className: 'space-y-1 pt-1 text-xs text-slate-600' },
        ...points.map((pt) => el('li', { text: `· ${pt}` }))
      )
    ),
    el(
      'div',
      { className: 'pt-2 border-t border-slate-100' },
      el('button', {
        type: 'button',
        className: 'text-xs font-medium text-blue-700 hover:text-blue-900 hover:underline cursor-pointer whitespace-nowrap',
        text: ctaLabel,
        onClick: onCta,
      })
    )
  );
}

function renderCompilerView() {
  const files = [
    { key: 'schemas', label: 'spec/schemas.shen' },
    { key: 'policy', label: 'spec/policy.shen' },
    { key: 'routes', label: 'spec/routes.shen' },
  ];

  const segmented = el(
    'div',
    { className: 'inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg' },
    ...files.map((f) =>
      el('button', {
        type: 'button',
        className: `px-3 py-1.5 text-xs font-mono rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
          state.activeSpecFile === f.key
            ? 'bg-white text-slate-900 font-medium shadow-xs'
            : 'text-slate-600 hover:text-slate-900'
        }`,
        text: f.label,
        onClick: () => {
          state.activeSpecFile = f.key;
          render();
        },
      })
    )
  );

  const toolbar = el(
    'div',
    { className: 'flex flex-wrap items-center justify-between gap-3' },
    segmented,
    el(
      'div',
      { className: 'flex items-center gap-2' },
      el('button', {
        type: 'button',
        className: 'px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer',
        text: 'Test Invariant Failure',
        onClick: () => {
          state.activeSpecFile = 'routes';
          state.drafts.routes =
            state.drafts.routes.trimEnd() +
            '\n\n(defendpoint DELETE "/v1/orders/purge"\n  :response OrderResponse\n  :summary "Missing :auth triggers compile failure")\n';
          compileDrafts();
        },
      }),
      el('button', {
        type: 'button',
        className: 'px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer',
        text: 'Reset Spec',
        disabled: state.compileBusy,
        onClick: resetSpecDefaults,
      }),
      el('button', {
        type: 'button',
        className: 'px-4 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50',
        text: state.compileBusy ? 'Compiling...' : 'Compile Spec',
        disabled: state.compileBusy,
        onClick: compileDrafts,
      })
    )
  );

  const editor = el('textarea', {
    className:
      'code-editor w-full h-[420px] p-4 bg-white border border-slate-200 rounded-lg text-xs leading-6 text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 resize-y',
    spellcheck: 'false',
    value: state.drafts[state.activeSpecFile] || '',
    onInput: (e) => {
      state.drafts[state.activeSpecFile] = e.target.value;
    },
  });

  let feedbackNode = null;
  if (state.compileResult) {
    const ok = state.compileResult.ok;
    feedbackNode = el(
      'div',
      {
        className: `p-4 rounded-lg border text-sm space-y-2 ${
          ok ? 'bg-emerald-50/60 border-emerald-200 text-emerald-950' : 'bg-rose-50/70 border-rose-200 text-rose-950'
        }`,
      },
      el('div', {
        className: 'font-semibold text-xs',
        text: ok
          ? `Compile succeeded in ${state.compileResult.compileMs ?? 0} ms — emitted ${state.compileResult.generatedLuaCount ?? 0} LuaJIT route modules (with both M.validate_body and M.content) and OpenAPI JSON, and reloaded all modes.`
          : 'Compile rejected — invariant violation detected (existing runtime and artifacts preserved).',
      }),
      state.compileResult.note
        ? el('div', { className: 'text-xs text-slate-700', text: state.compileResult.note })
        : null,
      !ok && Array.isArray(state.compileResult.diagnostics)
        ? el(
            'ul',
            { className: 'space-y-1 font-mono text-xs text-rose-900' },
            ...state.compileResult.diagnostics.map((d) => el('li', { text: d }))
          )
        : null
    );
  }

  return el(
    'div',
    { className: 'space-y-4' },
    el(
      'div',
      { className: 'space-y-1' },
      el('h2', { className: 'text-base font-semibold text-slate-900', text: 'Single-Source Shen Specification' }),
      el('p', {
        className: 'text-sm text-slate-600',
        text: 'Edit schemas, closed-world RBAC/Datalog rules, or route declarations once. Compiling regenerates both OpenResty LuaJIT modules (supporting two-tier proxy and standalone edge-only) and reloads shen-jit Core.',
      })
    ),
    toolbar,
    editor,
    feedbackNode
  );
}

function renderArtifactsView() {
  const files = state.workbench.files || [];
  const grouped = new Map();
  for (const f of files) {
    if (!grouped.has(f.group)) grouped.set(f.group, []);
    grouped.get(f.group).push(f);
  }

  const fileList = el(
    'div',
    { className: 'bg-white border border-slate-200 rounded-lg p-3 space-y-4' },
    ...Array.from(grouped.entries()).map(([groupName, items]) =>
      el(
        'div',
        { className: 'space-y-1' },
        el('div', { className: 'px-2 text-xs font-semibold text-slate-500', text: groupName }),
        ...items.map((item) =>
          el('button', {
            type: 'button',
            className: `w-full text-left px-2.5 py-2 rounded-md font-mono text-xs transition-colors truncate cursor-pointer ${
              state.selectedFileId === item.id
                ? 'bg-blue-50 text-blue-800 font-medium'
                : 'text-slate-700 hover:bg-slate-50'
            }`,
            text: item.relPath,
            onClick: () => loadArtifactFile(item.id),
          })
        )
      )
    )
  );

  let codeViewer;
  if (state.fileLoading) {
    codeViewer = el(
      'div',
      { className: 'bg-white border border-slate-200 rounded-lg p-6 text-sm text-slate-500' },
      'Loading artifact...'
    );
  } else if (!state.fileData || state.fileData.error) {
    codeViewer = el(
      'div',
      { className: 'bg-white border border-slate-200 rounded-lg p-6 text-sm text-rose-700' },
      state.fileData?.error || 'Select a file to inspect.'
    );
  } else {
    const fd = state.fileData;
    const isCopied = state.copiedFileId === fd.id;
    codeViewer = el(
      'div',
      { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col' },
      el(
        'div',
        { className: 'px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70' },
        el(
          'div',
          { className: 'flex items-center gap-2 text-xs text-slate-600 font-mono min-w-0' },
          el('span', { className: 'font-semibold text-slate-900 truncate', text: `shen-api/${fd.id}` }),
          el('span', { 'aria-hidden': 'true', text: '·' }),
          el('span', { className: 'tabular-nums', text: `${fd.lines} lines` }),
          el('span', { 'aria-hidden': 'true', text: '·' }),
          el('span', { className: 'tabular-nums', text: `${fd.bytes} bytes` })
        ),
        el('button', {
          type: 'button',
          className: 'px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer',
          text: isCopied ? 'Copied' : 'Copy File',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(fd.content);
              state.copiedFileId = fd.id;
              render();
              setTimeout(() => {
                if (state.copiedFileId === fd.id) {
                  state.copiedFileId = null;
                  render();
                }
              }, 1600);
            } catch {
              // ignore clipboard restriction
            }
          },
        })
      ),
      el(
        'pre',
        { className: 'p-4 overflow-x-auto text-xs leading-6 text-slate-800 bg-white max-h-[580px] overflow-y-auto' },
        el('code', { text: fd.content })
      )
    );
  }

  return el(
    'div',
    { className: 'space-y-4' },
    el(
      'div',
      { className: 'space-y-1' },
      el('h2', { className: 'text-base font-semibold text-slate-900', text: 'Repository & Generated LuaJIT Artifacts' }),
      el('p', {
        className: 'text-sm text-slate-600',
        text: 'Inspect generated flat LuaJIT route modules, OpenResty configs for both two-tier (nginx.conf) and standalone edge-only (nginx.edge-only.conf), OpenAPI JSON, and shen-jit core sources.',
      })
    ),
    el('div', { className: 'grid grid-cols-1 lg:grid-cols-[270px_1fr] gap-4 items-start' }, fileList, codeViewer)
  );
}

function renderComparisonPanel() {
  if (!state.compareResults) return null;

  const cards = RUNTIME_MODES.map((m) => {
    const res = state.compareResults[m.id];
    if (!res) return null;
    const tr = res.trace;
    const datalogVerdict = tr.policyEval
      ? tr.policyEval.allowed
        ? 'Allowed by Datalog'
        : 'Denied by Datalog'
      : m.id === 'edge-only'
      ? 'Not present (Edge only)'
      : 'Not reached';

    return el(
      'div',
      { className: 'p-4 space-y-2' },
      el(
        'div',
        { className: 'flex items-center justify-between gap-2' },
        el('span', { className: 'text-xs font-semibold text-slate-900', text: m.label }),
        el('span', {
          className: `text-xs font-semibold font-mono ${statusColorClass(res.status)}`,
          text: statusLabel(res.status),
        })
      ),
      el(
        'dl',
        { className: 'space-y-1 text-xs font-mono text-slate-600' },
        el(
          'div',
          { className: 'flex justify-between gap-2' },
          el('dt', { className: 'text-slate-400', text: 'Stopped at' }),
          el('dd', { text: tr.stoppedAt === 'tier2-core' ? 'Tier 2 Core' : 'Tier 1 Edge' })
        ),
        el(
          'div',
          { className: 'flex justify-between gap-2' },
          el('dt', { className: 'text-slate-400', text: 'Datalog ABAC' }),
          el('dd', { text: datalogVerdict })
        ),
        el(
          'div',
          { className: 'flex justify-between gap-2' },
          el('dt', { className: 'text-slate-400', text: 'Edge / Core' }),
          el('dd', { className: 'tabular-nums', text: `${tr.edgeMs}ms / ${tr.coreMs}ms` })
        )
      ),
      el('div', {
        className: 'text-[11px] font-mono text-slate-500 truncate',
        text: tr.error ? `Error: ${tr.error}` : `Op: ${tr.isolateOp}`,
      })
    );
  });

  return el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden' },
    el(
      'div',
      { className: 'px-4 py-3 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2' },
      el('h3', { className: 'text-xs font-semibold text-slate-900', text: '3-Way Topology Comparison (Dry-Run)' }),
      el('span', {
        className: 'text-xs text-slate-500',
        text: 'Executed across all three modes without mutating SQLite WAL',
      })
    ),
    el(
      'div',
      { className: 'grid grid-cols-1 lg:grid-cols-3 divide-y lg:divide-y-0 lg:divide-x divide-slate-200' },
      ...cards
    )
  );
}

function renderConsoleView() {
  const routes = state.workbench.routes || [];
  const activeMode = state.workbench.runtimeMode || 'two-tier';

  const scenarioButtons = el(
    'div',
    { className: 'flex flex-wrap gap-2' },
    ...SCENARIOS.map((sc) =>
      el('button', {
        type: 'button',
        className:
          'px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:border-blue-400 hover:text-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer',
        text: sc.label,
        onClick: async () => {
          state.reqMethod = sc.method;
          state.reqPath = sc.path;
          state.reqQuery = sc.query;
          state.reqBody = sc.body ? JSON.stringify(sc.body, null, 2) : '';
          await mintPersonaToken(sc.persona);
          await sendLiveRequest();
        },
      })
    )
  );

  const personaSelect = el(
    'select',
    {
      className:
        'w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-md text-slate-900 focus:outline-none focus:border-blue-600',
      onChange: (e) => mintPersonaToken(e.target.value),
    },
    ...[
      ['trader', 'trader_01 (role: trader · standard<=500, rush<=100)'],
      ['admin', 'admin_root (role: admin · full access)'],
      ['auditor', 'auditor_01 (role: auditor · read-only)'],
      ['suspended_trader', 'usr_locked_09 (trader · suspended Datalog fact)'],
      ['bad_signature', 'Tampered JWT signature (401)'],
      ['expired', 'Expired JWT (401)'],
      ['none', 'No Authorization header (401)'],
    ].map(([val, label]) =>
      el('option', { value: val, selected: state.persona === val, text: label })
    )
  );

  const routeSelect = el(
    'select',
    {
      className:
        'w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-md text-slate-900 focus:outline-none focus:border-blue-600',
      onChange: (e) => {
        const [m, p] = e.target.value.split(' ');
        state.reqMethod = m;
        state.reqPath = p;
        if (p === '/v1/orders/cancel') {
          state.reqQuery = 'order_id=ord_91a4c01';
          state.reqBody = JSON.stringify({ reason: 'Desk requested cancellation' }, null, 2);
        } else if (m === 'POST' && p === '/v1/orders') {
          state.reqQuery = '';
          state.reqBody = JSON.stringify({ sku: 'NVME-GEN5-8TB', quantity: 50, priority: 'standard' }, null, 2);
        } else {
          state.reqQuery = '';
          state.reqBody = '';
        }
        render();
      },
    },
    ...routes.map((r) => {
      const val = `${r.method} ${r.path}`;
      return el('option', {
        value: val,
        selected: `${state.reqMethod} ${state.reqPath}` === val,
        text: val,
      });
    })
  );

  const leftPanel = el(
    'div',
    { className: 'bg-white border border-slate-200 rounded-lg p-5 space-y-4' },
    el(
      'div',
      { className: 'flex items-center justify-between gap-2' },
      el('h3', { className: 'text-sm font-semibold text-slate-900', text: 'Request Builder' }),
      el('span', {
        className: 'text-xs font-mono text-slate-500',
        text: `Mode: ${modeDisplayName(activeMode)}`,
      })
    ),
    el(
      'div',
      { className: 'space-y-1.5' },
      el('label', { className: 'block text-xs font-medium text-slate-700', text: 'Caller Identity (Server-Signed HS256 JWT)' }),
      personaSelect,
      el('div', {
        className: 'text-xs text-slate-500 font-mono truncate',
        text: state.tokenNote || 'Token held in memory only',
      })
    ),
    el(
      'div',
      { className: 'space-y-1.5' },
      el('label', { className: 'block text-xs font-medium text-slate-700', text: 'Compiled Endpoint' }),
      routeSelect
    ),
    state.reqPath === '/v1/orders/cancel'
      ? el(
          'div',
          { className: 'space-y-1.5' },
          el('label', { className: 'block text-xs font-medium text-slate-700', text: 'Query String' }),
          el('input', {
            type: 'text',
            className: 'w-full px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-md',
            value: state.reqQuery,
            onInput: (e) => {
              state.reqQuery = e.target.value;
            },
          })
        )
      : null,
    ['POST', 'PUT', 'PATCH'].includes(state.reqMethod)
      ? el(
          'div',
          { className: 'space-y-1.5' },
          el('label', { className: 'block text-xs font-medium text-slate-700', text: 'JSON Request Body' }),
          el('textarea', {
            className:
              'code-editor w-full h-36 p-3 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:bg-white focus:border-blue-600',
            spellcheck: 'false',
            value: state.reqBody,
            onInput: (e) => {
              state.reqBody = e.target.value;
            },
          })
        )
      : null,
    el(
      'div',
      { className: 'pt-1 flex flex-wrap items-center gap-2.5' },
      el('button', {
        type: 'button',
        className:
          'px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50',
        text: state.reqBusy ? 'Sending...' : 'Send Request',
        disabled: state.reqBusy,
        onClick: sendLiveRequest,
      }),
      el('button', {
        type: 'button',
        className:
          'px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50',
        text: state.compareBusy ? 'Comparing...' : 'Compare All 3 Modes',
        disabled: state.compareBusy,
        onClick: compareAllModes,
      }),
      el('button', {
        type: 'button',
        className:
          'px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer',
        text: 'Rotate Token',
        onClick: () => mintPersonaToken(state.persona),
      })
    )
  );

  // Right Panel: Live Trace & Response
  let rightContent;
  if (!state.reqOutcome) {
    rightContent = el(
      'div',
      { className: 'bg-white border border-slate-200 rounded-lg p-6 text-sm text-slate-500 space-y-2' },
      el('div', { className: 'font-medium text-slate-800', text: 'No request sent yet' }),
      el('p', {
        text: 'Switch topologies above or click Compare All 3 Modes to see how the exact same Shen spec behaves in Two-Tier, Edge Only, and Core Only modes.',
      })
    );
  } else {
    const out = state.reqOutcome;
    const tr = out.trace;
    const reachedCore = tr && tr.stoppedAt === 'tier2-core';
    const edgeBypassed = tr && tr.mode === 'core-only';

    rightContent = el(
      'div',
      { className: 'bg-white border border-slate-200 rounded-lg divide-y divide-slate-200 overflow-hidden' },
      el(
        'div',
        { className: 'p-4 flex flex-wrap items-center justify-between gap-2 bg-slate-50/70' },
        el('div', {
          className: `text-sm font-semibold font-mono ${statusColorClass(out.status)}`,
          text: statusLabel(out.status),
        }),
        el('div', {
          className: 'text-xs text-slate-500 font-mono tabular-nums',
          text: `Mode: ${out.mode} · Stopped at: ${reachedCore ? 'Tier 2 Core' : 'Tier 1 Edge'} · ${out.totalMs} ms`,
        })
      ),

      // Tier 1 Edge Breakdown
      el(
        'div',
        { className: 'p-4 space-y-1.5' },
        el(
          'div',
          { className: 'flex items-center justify-between text-xs' },
          el('span', { className: 'font-semibold text-slate-900', text: 'Tier 1 Edge — OpenResty + shen-lua' }),
          el('span', {
            className: 'font-mono text-slate-500 tabular-nums',
            text: edgeBypassed ? 'Bypassed (core-only)' : tr ? `${tr.edgeMs} ms` : '—',
          })
        ),
        el('div', {
          className: 'text-xs text-slate-600 font-mono',
          text: edgeBypassed
            ? 'Direct request routed straight to shen-jit Core without an OpenResty edge hop.'
            : tr
            ? `Phase: ${tr.edgePhase} · Subject: ${tr.sub} · Role: ${tr.role}${!reachedCore && tr.error ? ` · Dropped: ${tr.error}` : ''}`
            : 'Processed at Edge',
        })
      ),

      // Tier 2 Core Datalog Breakdown
      el(
        'div',
        { className: 'p-4 space-y-2' },
        el(
          'div',
          { className: 'flex items-center justify-between text-xs' },
          el('span', { className: 'font-semibold text-slate-900', text: 'Tier 2 Core — shen-jit Datalog & SQLite Isolate' }),
          el('span', {
            className: 'font-mono text-slate-500 tabular-nums',
            text: reachedCore
              ? `${tr.coreMs} ms · ${tr.isolateOp}`
              : tr?.mode === 'edge-only'
              ? 'Bypassed (edge-only)'
              : 'Not invoked (shed at Edge)',
          })
        ),
        reachedCore && tr.policyEval
          ? el(
              'div',
              { className: 'space-y-1.5' },
              el('div', {
                className: `text-xs font-medium ${tr.policyEval.allowed ? 'text-emerald-700' : 'text-rose-700'}`,
                text: tr.policyEval.allowed
                  ? `Allowed by ${tr.policyEval.matchedRule}`
                  : 'Denied — no Datalog clause satisfied all body predicates',
              }),
              el(
                'div',
                { className: 'bg-slate-50 border border-slate-200 rounded-md p-2.5 space-y-1 font-mono text-[11px] text-slate-700 max-h-40 overflow-y-auto' },
                ...tr.policyEval.evaluations.map((ev) =>
                  el(
                    'div',
                    { className: ev.matched ? 'text-emerald-800 font-medium' : 'text-slate-500' },
                    `${ev.matched ? '[PASS]' : '[SKIP]'} ${ev.rule} -> ${ev.trace}`
                  )
                )
              )
            )
          : el('div', {
              className: 'text-xs text-slate-500',
              text:
                tr?.mode === 'edge-only'
                  ? 'Handled completely in Edge M.content() — Datalog ABAC rules are only evaluated when Tier 2 Core is enabled.'
                  : reachedCore
                  ? `Processed directly in Core isolate (${tr.isolateOp}).`
                  : 'Request terminated at Tier 1 Edge before spawning a Tier 2 isolate or touching SQLite.',
            })
      ),

      // Response Payload
      el(
        'div',
        { className: 'p-4 space-y-1.5' },
        el('div', { className: 'text-xs font-semibold text-slate-900', text: 'Response Body' }),
        el(
          'pre',
          { className: 'p-3 bg-slate-50 border border-slate-200 rounded-md text-xs font-mono text-slate-800 overflow-x-auto' },
          el('code', {
            text: typeof out.body === 'string' ? out.body : JSON.stringify(out.body, null, 2),
          })
        )
      )
    );
  }

  return el(
    'div',
    { className: 'space-y-5' },
    el(
      'div',
      { className: 'flex flex-col md:flex-row md:items-center justify-between gap-3' },
      el(
        'div',
        { className: 'space-y-1' },
        el('h2', { className: 'text-base font-semibold text-slate-900', text: 'Live Request Console' }),
        el('p', {
          className: 'text-sm text-slate-600',
          text: 'Swap runtime modes on the fly or run a 3-way comparison on the exact same Shen specification.',
        })
      ),
      renderModeSelectorBar()
    ),
    scenarioButtons,
    renderComparisonPanel(),
    el('div', { className: 'grid grid-cols-1 lg:grid-cols-2 gap-5 items-start' }, leftPanel, rightContent)
  );
}

function renderOrdersView() {
  const wb = state.workbench;
  const db = wb.db || {};
  const traces = wb.traces || [];
  const q = state.orderSearch.trim().toLowerCase();

  const filtered = state.orders.filter((o) => {
    if (state.orderStatusFilter !== 'all' && o.status !== state.orderStatusFilter) {
      return false;
    }
    if (!q) return true;
    return (
      o.order_id.toLowerCase().includes(q) ||
      o.sku.toLowerCase().includes(q) ||
      o.owner.toLowerCase().includes(q)
    );
  });

  const controls = el(
    'div',
    { className: 'flex flex-wrap items-center justify-between gap-3' },
    el('input', {
      type: 'search',
      placeholder: 'Filter by order ID, SKU, or owner...',
      className:
        'w-full sm:w-72 px-3 py-2 text-xs bg-white border border-slate-200 rounded-md text-slate-900 focus:outline-none focus:border-blue-600',
      value: state.orderSearch,
      onInput: (e) => {
        state.orderSearch = e.target.value;
        render();
      },
    }),
    el(
      'div',
      { className: 'inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg' },
      ...['all', 'accepted', 'cancelled'].map((f) =>
        el('button', {
          type: 'button',
          className: `px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            state.orderStatusFilter === f
              ? 'bg-white text-slate-900 shadow-xs'
              : 'text-slate-600 hover:text-slate-900'
          }`,
          text: f === 'all' ? 'All Orders' : f === 'accepted' ? 'Accepted' : 'Cancelled',
          onClick: () => {
            state.orderStatusFilter = f;
            render();
          },
        })
      )
    )
  );

  const notice = state.actionNotice
    ? el('div', {
        className: `px-4 py-2.5 rounded-md border text-xs ${
          state.actionNotice.ok
            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
            : 'bg-rose-50 border-rose-200 text-rose-900'
        }`,
        text: state.actionNotice.text,
      })
    : null;

  let ordersBody;
  if (state.ordersLoading) {
    ordersBody = el('div', { className: 'p-6 text-sm text-slate-500', text: 'Loading SQLite WAL records...' });
  } else if (filtered.length === 0) {
    ordersBody = el(
      'div',
      { className: 'p-8 text-center space-y-2' },
      el('div', { className: 'text-sm font-medium text-slate-800', text: 'No matching orders in SQLite WAL' }),
      el('p', { className: 'text-xs text-slate-500', text: 'Create an order from the Request Console to write through the single DB isolate.' }),
      el('button', {
        type: 'button',
        className: 'mt-1 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 cursor-pointer',
        text: 'Open Request Console',
        onClick: () => switchTab('console'),
      })
    );
  } else {
    ordersBody = el(
      'div',
      { className: 'overflow-x-auto' },
      el(
        'table',
        { className: 'w-full text-left border-collapse text-sm' },
        el(
          'thead',
          { className: 'bg-slate-50 border-b border-slate-200 text-xs text-slate-500' },
          el(
            'tr',
            {},
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Order ID' }),
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'SKU' }),
            el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'Qty' }),
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Priority' }),
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Owner' }),
            el('th', { className: 'py-2.5 px-4 font-medium', text: 'Status' }),
            el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'Created' }),
            el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'Action' })
          )
        ),
        el(
          'tbody',
          { className: 'divide-y divide-slate-100' },
          ...filtered.map((o) =>
            el(
              'tr',
              { className: 'hover:bg-slate-50 transition-colors' },
              el('td', { className: 'py-2.5 px-4 font-mono text-xs text-slate-900 whitespace-nowrap', text: o.order_id }),
              el('td', { className: 'py-2.5 px-4 font-mono text-xs text-slate-700 whitespace-nowrap', text: o.sku }),
              el('td', { className: 'py-2.5 px-4 font-mono text-xs text-slate-900 text-right tabular-nums', text: String(o.quantity) }),
              el('td', { className: 'py-2.5 px-4 text-xs text-slate-600', text: o.priority }),
              el('td', { className: 'py-2.5 px-4 font-mono text-xs text-slate-600', text: o.owner }),
              el('td', {
                className: `py-2.5 px-4 text-xs font-medium ${o.status === 'accepted' ? 'text-emerald-700' : 'text-slate-500'}`,
                text: o.status,
              }),
              el('td', { className: 'py-2.5 px-4 font-mono text-xs text-slate-500 text-right tabular-nums whitespace-nowrap', text: formatTime(o.created_at) }),
              el(
                'td',
                { className: 'py-2.5 px-4 text-right whitespace-nowrap' },
                o.status === 'accepted'
                  ? el('button', {
                      type: 'button',
                      className: 'text-xs font-medium text-rose-700 hover:underline cursor-pointer disabled:opacity-50',
                      disabled: state.cancelBusyId === o.order_id,
                      text: state.cancelBusyId === o.order_id ? 'Cancelling...' : 'Cancel',
                      onClick: () => cancelOrderInline(o.order_id),
                    })
                  : el('span', { className: 'text-xs text-slate-400', text: '—' })
              )
            )
          )
        )
      )
    );
  }

  const ordersSection = el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden' },
    el(
      'div',
      { className: 'px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2' },
      el('h2', { className: 'text-sm font-semibold text-slate-900', text: 'SQLite WAL Orders Table' }),
      el('span', {
        className: 'text-xs text-slate-500 font-mono tabular-nums',
        text: `${db.dbFile || 'shen-api/core/orders.db'} · journal_mode=${db.walMode || 'wal'} · ${db.sessionWrites ?? 0} session writes`,
      })
    ),
    ordersBody
  );

  const traceSection = el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden' },
    el(
      'div',
      { className: 'px-5 py-3.5 border-b border-slate-200 flex items-center justify-between' },
      el('h2', { className: 'text-sm font-semibold text-slate-900', text: 'Recent Request Ledger' }),
      el('span', { className: 'text-xs text-slate-500 font-mono tabular-nums', text: `${traces.length} recorded` })
    ),
    traces.length === 0
      ? el('div', {
          className: 'p-6 text-xs text-slate-500',
          text: 'No live requests recorded in this session yet. Send a test request in the Request Console.',
        })
      : el(
          'div',
          { className: 'overflow-x-auto' },
          el(
            'table',
            { className: 'w-full text-left border-collapse text-xs' },
            el(
              'thead',
              { className: 'bg-slate-50 border-b border-slate-200 text-slate-500' },
              el(
                'tr',
                {},
                el('th', { className: 'py-2.5 px-4 font-medium', text: 'Time' }),
                el('th', { className: 'py-2.5 px-4 font-medium', text: 'Mode' }),
                el('th', { className: 'py-2.5 px-4 font-medium', text: 'Request' }),
                el('th', { className: 'py-2.5 px-4 font-medium', text: 'Identity' }),
                el('th', { className: 'py-2.5 px-4 font-medium', text: 'Stopped At' }),
                el('th', { className: 'py-2.5 px-4 font-medium', text: 'Outcome' }),
                el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'Edge / Core' })
              )
            ),
            el(
              'tbody',
              { className: 'divide-y divide-slate-100 font-mono' },
              ...traces.map((t) =>
                el(
                  'tr',
                  { className: 'hover:bg-slate-50' },
                  el('td', { className: 'py-2.5 px-4 text-slate-500 tabular-nums whitespace-nowrap', text: formatTime(t.timestamp) }),
                  el('td', { className: 'py-2.5 px-4 text-slate-700 whitespace-nowrap', text: t.mode || 'two-tier' }),
                  el('td', { className: 'py-2.5 px-4 text-slate-900 whitespace-nowrap', text: `${t.method} ${t.path}` }),
                  el('td', { className: 'py-2.5 px-4 text-slate-600 whitespace-nowrap', text: `${t.sub} (${t.role})` }),
                  el('td', { className: 'py-2.5 px-4 text-slate-700 whitespace-nowrap', text: t.stoppedAt === 'tier2-core' ? 'Tier 2 Core' : 'Tier 1 Edge' }),
                  el('td', {
                    className: `py-2.5 px-4 whitespace-nowrap font-medium ${statusColorClass(t.status)}`,
                    text: t.error ? `${t.status} · ${t.error}` : statusLabel(t.status),
                  }),
                  el('td', {
                    className: 'py-2.5 px-4 text-right text-slate-500 tabular-nums whitespace-nowrap',
                    text: `${t.edgeMs}ms / ${t.coreMs}ms`,
                  })
                )
              )
            )
          )
        )
  );

  return el('div', { className: 'space-y-4' }, controls, notice, ordersSection, traceSection);
}

// ---------------------------------------------------------------------------
// Root Shell Renderer (Sidebar + Top Header Bar Contract + Main Viewport)
// ---------------------------------------------------------------------------
function render() {
  const root = document.getElementById('app');
  clear(root);

  if (state.loading) {
    root.appendChild(
      el(
        'div',
        { className: 'min-h-screen flex items-center justify-center text-sm text-slate-500' },
        'Loading Shen runtime...'
      )
    );
    return;
  }

  if (state.error) {
    root.appendChild(
      el(
        'div',
        { className: 'min-h-screen flex items-center justify-center p-6' },
        el(
          'div',
          { className: 'bg-white border border-rose-200 rounded-lg p-6 max-w-md space-y-3' },
          el('h1', { className: 'text-base font-semibold text-rose-800', text: 'Connection Error' }),
          el('p', { className: 'text-sm text-slate-600', text: state.error }),
          el('button', {
            type: 'button',
            className: 'px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md cursor-pointer',
            text: 'Retry',
            onClick: () => loadWorkbenchState(false),
          })
        )
      )
    );
    return;
  }

  const activeNav = NAV_ITEMS.find((n) => n.id === state.activeTab) || NAV_ITEMS[0];
  const activeMode = state.workbench.runtimeMode || 'two-tier';

  const sidebar = el(
    'aside',
    {
      className: `${
        state.mobileNavOpen ? 'fixed inset-y-0 left-0 z-40 block shadow-lg' : 'hidden'
      } lg:block lg:static w-60 shrink-0 bg-white border-r border-slate-200 flex flex-col`,
    },
    el(
      'div',
      { className: 'h-14 px-5 flex items-center justify-between border-b border-slate-200' },
      el('span', {
        className: 'font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0',
        text: 'Shen API',
      }),
      el('button', {
        type: 'button',
        className: 'lg:hidden text-xs text-slate-500 hover:text-slate-900',
        text: 'Close',
        onClick: () => {
          state.mobileNavOpen = false;
          render();
        },
      })
    ),
    el(
      'nav',
      { className: 'p-3 space-y-1 flex-1' },
      ...NAV_ITEMS.map((item) =>
        el('button', {
          type: 'button',
          className: `w-full text-left px-3 py-2 rounded-md text-sm transition-colors whitespace-nowrap cursor-pointer ${
            state.activeTab === item.id
              ? 'bg-slate-100 text-slate-950 font-medium'
              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
          }`,
          text: item.label,
          onClick: () => switchTab(item.id),
        })
      )
    ),
    el(
      'div',
      { className: 'p-4 border-t border-slate-200 text-xs text-slate-500 space-y-1 font-mono' },
      el('div', { text: `Mode: ${activeMode}` }),
      el('div', { text: `SQLite ${state.workbench.db?.walMode || 'wal'} · JS-only UI` })
    )
  );

  let headerActionLabel = 'Send Test Request';
  let headerActionFn = () => switchTab('console');
  if (state.activeTab === 'benchmarks') {
    headerActionLabel = state.benchLiveBusy ? 'Running...' : 'Run Live Benchmark';
    headerActionFn = runLiveBenchmark;
  } else if (state.activeTab === 'compiler') {
    headerActionLabel = state.compileBusy ? 'Compiling...' : 'Compile Spec';
    headerActionFn = compileDrafts;
  } else if (state.activeTab === 'console') {
    headerActionLabel = state.reqBusy ? 'Sending...' : 'Send Request';
    headerActionFn = sendLiveRequest;
  } else if (state.activeTab === 'orders') {
    headerActionLabel = 'Refresh Data';
    headerActionFn = loadOrders;
  }

  const header = el(
    'header',
    { className: 'h-14 bg-white border-b border-slate-200 px-5 flex items-center justify-between gap-8 shrink-0' },
    el(
      'div',
      { className: 'flex items-center gap-3 min-w-0' },
      el('button', {
        type: 'button',
        className: 'lg:hidden px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md whitespace-nowrap shrink-0',
        text: 'Menu',
        onClick: () => {
          state.mobileNavOpen = !state.mobileNavOpen;
          render();
        },
      }),
      el(
        'div',
        { className: 'flex items-center gap-2 text-sm min-w-0' },
        el('span', { className: 'text-slate-400 font-mono whitespace-nowrap', text: 'shen-api' }),
        el('span', { className: 'text-slate-300', 'aria-hidden': 'true', text: '/' }),
        el('h1', { className: 'font-semibold text-slate-900 truncate', text: activeNav.label })
      )
    ),
    el('button', {
      type: 'button',
      className:
        'px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer',
      text: headerActionLabel,
      onClick: headerActionFn,
    })
  );

  let mainContent;
  if (state.activeTab === 'architecture') mainContent = renderArchitectureView();
  else if (state.activeTab === 'benchmarks') {
    mainContent = renderBenchmarksView({
      state,
      onRunLive: runLiveBenchmark,
      onOpenWrkScript: () => {
        state.selectedFileId = 'bench/run_bench.sh';
        state.activeTab = 'artifacts';
        loadArtifactFile('bench/run_bench.sh');
      },
      onUpdateState: render,
    });
  } else if (state.activeTab === 'compiler') mainContent = renderCompilerView();
  else if (state.activeTab === 'artifacts') mainContent = renderArtifactsView();
  else if (state.activeTab === 'console') mainContent = renderConsoleView();
  else mainContent = renderOrdersView();

  const shell = el(
    'div',
    { className: 'min-h-screen flex bg-slate-50' },
    sidebar,
    el(
      'div',
      { className: 'flex-1 min-w-0 flex flex-col' },
      header,
      el('main', { className: 'flex-1 p-5 lg:p-8 max-w-6xl w-full mx-auto' }, mainContent)
    )
  );

  root.appendChild(shell);
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function init() {
  render();
  await loadWorkbenchState(false);
  await mintPersonaToken('trader');
}

init();
