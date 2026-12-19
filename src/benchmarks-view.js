import { el } from './dom.js';

function formatRps(val) {
  return Number(val || 0).toLocaleString();
}

export function renderBenchmarksView({
  state,
  onRunLive,
  onOpenWrkScript,
  onUpdateState,
}) {
  const workloads = state.benchWorkloads || [];
  const ref = state.benchReference;
  const live = state.benchLiveReport;

  // -------------------------------------------------------------------------
  // Section 1: Live 3-Variant Load Harness (Measured on This Container)
  // -------------------------------------------------------------------------
  const workloadSelect = el(
    'select',
    {
      className:
        'px-3 py-2 text-xs bg-white border border-slate-200 rounded-md text-slate-900 focus:outline-none focus:border-blue-600',
      onChange: (e) => {
        state.benchLiveWorkload = e.target.value;
        onUpdateState();
      },
    },
    ...workloads.map((w) =>
      el('option', {
        value: w.id,
        selected: state.benchLiveWorkload === w.id,
        text: w.label,
      })
    )
  );

  const countSelect = el(
    'select',
    {
      className:
        'px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-md text-slate-900 focus:outline-none focus:border-blue-600',
      onChange: (e) => {
        state.benchReqCount = Number(e.target.value);
        onUpdateState();
      },
    },
    ...[80, 150, 300].map((n) =>
      el('option', {
        value: String(n),
        selected: state.benchReqCount === n,
        text: `${n} req / mode`,
      })
    )
  );

  const concSelect = el(
    'select',
    {
      className:
        'px-3 py-2 text-xs font-mono bg-white border border-slate-200 rounded-md text-slate-900 focus:outline-none focus:border-blue-600',
      onChange: (e) => {
        state.benchConcurrency = Number(e.target.value);
        onUpdateState();
      },
    },
    ...[6, 12, 24].map((c) =>
      el('option', {
        value: String(c),
        selected: state.benchConcurrency === c,
        text: `${c} concurrent`,
      })
    )
  );

  const selectedLiveMeta = workloads.find((w) => w.id === state.benchLiveWorkload);

  let liveBody;
  if (state.benchLiveBusy) {
    liveBody = el(
      'div',
      { className: 'p-6 text-sm text-slate-500 font-mono' },
      `Running ${state.benchReqCount * 3} live HTTP requests across two-tier, edge-only, and core-only...`
    );
  } else if (!live) {
    liveBody = el(
      'div',
      { className: 'p-6 text-sm text-slate-500 flex flex-col sm:flex-row sm:items-center justify-between gap-3' },
      el('div', {
        text: 'Click Run Live Benchmark to fire concurrent HTTP requests through all 3 live Shen topologies on this runtime.',
      }),
      el('button', {
        type: 'button',
        className: 'px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 whitespace-nowrap shrink-0 cursor-pointer',
        text: 'Run Live Benchmark',
        onClick: onRunLive,
      })
    );
  } else {
    const maxLiveRps = Math.max(...live.results.map((r) => r.rps), 1);
    liveBody = el(
      'div',
      { className: 'divide-y divide-slate-200' },
      el(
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
              el('th', { className: 'py-2.5 px-4 font-medium', text: 'Topology' }),
              el('th', { className: 'py-2.5 px-4 font-medium', text: 'Throughput (req/s)' }),
              el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'p50' }),
              el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'p95' }),
              el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'p99' }),
              el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'Core Spared' }),
              el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'HTTP Statuses' })
            )
          ),
          el(
            'tbody',
            { className: 'divide-y divide-slate-100 font-mono' },
            ...live.results.map((r) => {
              const pct = Math.max(4, Math.round((r.rps / maxLiveRps) * 100));
              const statusSummary = Object.entries(r.statusCounts || {})
                .map(([code, cnt]) => `${code}:${cnt}`)
                .join(' · ');
              return el(
                'tr',
                { className: 'hover:bg-slate-50' },
                el('td', { className: 'py-3 px-4 font-semibold text-slate-900 whitespace-nowrap', text: r.mode }),
                el(
                  'td',
                  { className: 'py-3 px-4 min-w-[200px]' },
                  el(
                    'div',
                    { className: 'flex items-center gap-3' },
                    el(
                      'div',
                      { className: 'flex-1 h-2 bg-slate-100 rounded-xs overflow-hidden' },
                      el('div', {
                        className: 'h-full bg-blue-700 rounded-xs',
                        style: `width: ${pct}%`,
                      })
                    ),
                    el('span', {
                      className: 'w-20 text-right text-slate-900 font-semibold tabular-nums',
                      text: `${formatRps(r.rps)}/s`,
                    })
                  )
                ),
                el('td', { className: 'py-3 px-4 text-right text-slate-700 tabular-nums whitespace-nowrap', text: `${r.p50Ms} ms` }),
                el('td', { className: 'py-3 px-4 text-right text-slate-700 tabular-nums whitespace-nowrap', text: `${r.p95Ms} ms` }),
                el('td', { className: 'py-3 px-4 text-right text-slate-900 font-medium tabular-nums whitespace-nowrap', text: `${r.p99Ms} ms` }),
                el('td', {
                  className: `py-3 px-4 text-right tabular-nums whitespace-nowrap ${r.coreSparedPct > 0 ? 'text-emerald-700 font-medium' : 'text-slate-500'}`,
                  text: `${r.coreSparedPct}% (${r.edgeDropped}/${r.totalRequests})`,
                }),
                el('td', { className: 'py-3 px-4 text-right text-slate-500 whitespace-nowrap', text: statusSummary })
              );
            })
          )
        )
      ),
      el(
        'div',
        { className: 'px-4 py-2.5 bg-slate-50/60 text-xs text-slate-500 flex flex-wrap items-center justify-between gap-2' },
        el('span', { text: live.runtimeNote }),
        el('button', {
          type: 'button',
          className: 'text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0 cursor-pointer',
          text: 'Inspect bare-metal wrk script',
          onClick: onOpenWrkScript,
        })
      )
    );
  }

  const liveSection = el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden' },
    el(
      'div',
      { className: 'px-5 py-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3' },
      el(
        'div',
        { className: 'space-y-0.5' },
        el('h2', { className: 'text-sm font-semibold text-slate-900', text: 'Live Container Harness — All 3 Shen Variants' }),
        el('p', {
          className: 'text-xs text-slate-500',
          text: selectedLiveMeta ? selectedLiveMeta.description : 'Real concurrent HTTP measurements against this running server.',
        })
      ),
      el(
        'div',
        { className: 'flex flex-wrap items-center gap-2' },
        workloadSelect,
        countSelect,
        concSelect,
        el('button', {
          type: 'button',
          disabled: state.benchLiveBusy,
          className:
            'px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50',
          text: state.benchLiveBusy ? 'Running...' : 'Run Live Benchmark',
          onClick: onRunLive,
        })
      )
    ),
    liveBody
  );

  // -------------------------------------------------------------------------
  // Section 2: Cross-Stack Production Reference Matrix (9 Runtimes)
  // -------------------------------------------------------------------------
  if (!ref) {
    return el('div', { className: 'space-y-6' }, liveSection);
  }

  const refWorkload = state.benchRefWorkload || 'hostile_mix';
  const refCategory = state.benchRefCategory || 'all';
  const refSort = state.benchRefSort || 'rps';

  const filteredStacks = ref.stacks
    .filter((s) => refCategory === 'all' || s.category === refCategory)
    .slice()
    .sort((a, b) => {
      const wa = a.workloads[refWorkload];
      const wb = b.workloads[refWorkload];
      if (refSort === 'p99') return wa.p99Ms - wb.p99Ms;
      if (refSort === 'rss') return a.idleRssMb - b.idleRssMb;
      return wb.rps - wa.rps;
    });

  const maxRefRps = Math.max(...filteredStacks.map((s) => s.workloads[refWorkload].rps), 1);

  const refWorkloadTabs = el(
    'div',
    { className: 'inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg' },
    ...[
      ['hostile_mix', 'Hostile Traffic (70% Bad)'],
      ['valid_write', 'Clean Valid Write'],
      ['policy_abac', 'Policy-Heavy ABAC'],
    ].map(([id, label]) =>
      el('button', {
        type: 'button',
        className: `px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
          refWorkload === id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
        }`,
        text: label,
        onClick: () => {
          state.benchRefWorkload = id;
          onUpdateState();
        },
      })
    )
  );

  const categoryFilter = el(
    'div',
    { className: 'inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg' },
    ...[
      ['all', 'All (9)'],
      ['shen', 'Shen (3)'],
      ['native', 'Native'],
      ['vm', 'VM / Managed'],
    ].map(([id, label]) =>
      el('button', {
        type: 'button',
        className: `px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
          refCategory === id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
        }`,
        text: label,
        onClick: () => {
          state.benchRefCategory = id;
          onUpdateState();
        },
      })
    )
  );

  const sortSelect = el(
    'select',
    {
      className: 'px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-800',
      onChange: (e) => {
        state.benchRefSort = e.target.value;
        onUpdateState();
      },
    },
    ...[
      ['rps', 'Sort: Throughput (High -> Low)'],
      ['p99', 'Sort: p99 Latency (Low -> High)'],
      ['rss', 'Sort: Idle Memory (Low -> High)'],
    ].map(([val, label]) =>
      el('option', { value: val, selected: refSort === val, text: label })
    )
  );

  const matrixTable = el(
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
          el('th', { className: 'py-2.5 px-4 font-medium', text: 'Runtime & Stack' }),
          el('th', { className: 'py-2.5 px-4 font-medium', text: 'Throughput (req/s)' }),
          el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'p50' }),
          el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'p99' }),
          el('th', { className: 'py-2.5 px-4 font-medium text-right', text: 'Idle RSS' }),
          el('th', { className: 'py-2.5 px-4 font-medium', text: 'Authorization & Schema Model' })
        )
      ),
      el(
        'tbody',
        { className: 'divide-y divide-slate-100' },
        ...filteredStacks.map((s) => {
          const w = s.workloads[refWorkload];
          const pct = Math.max(4, Math.round((w.rps / maxRefRps) * 100));
          const isShen = s.category === 'shen';
          return el(
            'tr',
            { className: isShen ? 'bg-blue-50/35 hover:bg-blue-50/60' : 'hover:bg-slate-50' },
            el(
              'td',
              { className: 'py-3 px-4 align-top' },
              el('div', {
                className: `font-semibold ${isShen ? 'text-blue-950' : 'text-slate-900'}`,
                text: s.name,
              }),
              el('div', { className: 'text-[11px] font-mono text-slate-500 mt-0.5', text: s.stack }),
              el('div', { className: 'text-[11px] text-slate-500 mt-0.5', text: `Footprint: ${s.binaryFootprint}` })
            ),
            el(
              'td',
              { className: 'py-3 px-4 align-top min-w-[210px]' },
              el(
                'div',
                { className: 'flex items-center gap-3 font-mono' },
                el(
                  'div',
                  { className: 'flex-1 h-2 bg-slate-100 rounded-xs overflow-hidden' },
                  el('div', {
                    className: `h-full rounded-xs ${isShen ? 'bg-blue-700' : 'bg-slate-400'}`,
                    style: `width: ${pct}%`,
                  })
                ),
                el('span', {
                  className: 'w-20 text-right font-semibold text-slate-900 tabular-nums',
                  text: `${formatRps(w.rps)}/s`,
                })
              ),
              el('div', { className: 'text-[11px] text-slate-500 mt-1 leading-snug', text: w.note })
            ),
            el('td', { className: 'py-3 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap', text: `${w.p50Ms} ms` }),
            el('td', { className: 'py-3 px-4 align-top text-right font-mono font-medium text-slate-900 tabular-nums whitespace-nowrap', text: `${w.p99Ms} ms` }),
            el('td', { className: 'py-3 px-4 align-top text-right font-mono text-slate-700 tabular-nums whitespace-nowrap', text: `${s.idleRssMb} MB` }),
            el(
              'td',
              { className: 'py-3 px-4 align-top max-w-[260px]' },
              el('div', { className: 'text-slate-800', text: s.policyModel }),
              el('div', { className: 'text-[11px] text-slate-500 mt-0.5', text: s.schemaEngine })
            )
          );
        })
      )
    )
  );

  const takeaways = el(
    'div',
    { className: 'grid grid-cols-1 md:grid-cols-3 gap-4 p-5 border-t border-slate-200 bg-slate-50/50 text-xs' },
    takeawayBox(
      'Why Rust Axum Still Wins Raw Single-Process Throughput',
      'Axum + serde hits ~112k req/s on clean writes and ~185k on hostile floods with ~9 MB RSS. Shen Two-Tier trades a loopback hop on clean writes for a single declarative spec compiling both edge validators and native Datalog policies.'
    ),
    takeawayBox(
      'Where Shen Two-Tier Beats Go, Woo, Bandit, Fastify & FastAPI',
      'Under 70% hostile traffic, OpenResty LuaJIT sheds bad JWTs and malformed payloads at ~142k–176k req/s without touching Core isolates—outpacing Go Chi, Common Lisp Woo, Elixir Bandit, Fastify, and FastAPI while enforcing native Datalog ABAC.'
    ),
    takeawayBox(
      'Why Elixir Bandit & Node Fastify Are the Key Peers',
      'Bandit mirrors shen-jit’s supervised isolate-per-connection fault model on BEAM, while Fastify mirrors Shen’s compiled JSON Schema approach via Ajv—making both the closest architectural benchmarks alongside Axum, Go Chi, Woo, and FastAPI.'
    )
  );

  const refSection = el(
    'section',
    { className: 'bg-white border border-slate-200 rounded-lg overflow-hidden' },
    el(
      'div',
      { className: 'px-5 py-4 border-b border-slate-200 space-y-3' },
      el(
        'div',
        { className: 'space-y-1' },
        el('h2', { className: 'text-sm font-semibold text-slate-900', text: 'Production Reference Envelope — 9 Runtimes Compared' }),
        el('p', { className: 'text-xs text-slate-500 leading-relaxed', text: ref.methodology })
      ),
      el(
        'div',
        { className: 'flex flex-wrap items-center justify-between gap-2.5' },
        refWorkloadTabs,
        el('div', { className: 'flex flex-wrap items-center gap-2' }, categoryFilter, sortSelect)
      )
    ),
    matrixTable,
    takeaways
  );

  return el('div', { className: 'space-y-6' }, liveSection, refSection);
}

function takeawayBox(title, body) {
  return el(
    'div',
    { className: 'space-y-1' },
    el('div', { className: 'font-semibold text-slate-900', text: title }),
    el('p', { className: 'text-slate-600 leading-relaxed', text: body })
  );
}
