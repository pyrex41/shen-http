import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import {
  getJwtSecretStatus,
  signEdgeProof,
  signJwt,
  signStandaloneDispatchProof,
  verifyJwt,
} from './auth.mjs';
import {
  BENCHMARK_WORKLOADS,
  getLatestLiveReport,
  REFERENCE_MATRIX,
  runLiveBenchmarks,
} from './benchmark.mjs';
import { validateSchemaBody } from './schema-validator.mjs';
import {
  compileSpecs,
  readSpecSources,
  SHEN_API_DIR,
  SPEC_DIR,
} from './shen-compiler.mjs';

// Enable TCP_NODELAY on loopback keepalive pool to eliminate 40ms Nagle + Delayed-ACK tail spikes
const CORE_AGENT = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 64,
  noDelay: true,
});
const CORE_TIMEOUT_MS = 3000;
const MAX_RATE_BUCKETS = 10_000;
const BUCKET_IDLE_TTL_MS = 120_000;
export const VALID_RUNTIME_MODES = ['two-tier', 'edge-only', 'core-only'];

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

const DEFAULT_SPECS = {
  schemas: fs.readFileSync(path.join(SPEC_DIR, 'schemas.shen'), 'utf8'),
  policy: fs.readFileSync(path.join(SPEC_DIR, 'policy.shen'), 'utf8'),
  routes: fs.readFileSync(path.join(SPEC_DIR, 'routes.shen'), 'utf8'),
};

// Bounded token bucket rate limiter (prevents unbounded Map OOM under IP rotation/DDoS)
class RateLimiter {
  constructor(ratePerSec = 30, burst = 60, maxBuckets = MAX_RATE_BUCKETS) {
    this.ratePerSec = ratePerSec;
    this.burst = burst;
    this.maxBuckets = maxBuckets;
    this.buckets = new Map();
  }

  #evictStale(now) {
    for (const [key, b] of this.buckets) {
      if (now - b.lastMs > BUCKET_IDLE_TTL_MS || this.buckets.size > this.maxBuckets) {
        this.buckets.delete(key);
        if (this.buckets.size <= Math.floor(this.maxBuckets * 0.8)) break;
      }
    }
  }

  allow(ip) {
    const now = Date.now();
    let bucket = this.buckets.get(ip);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) {
        this.#evictStale(now);
      }
      bucket = { tokens: this.burst, lastMs: now };
      this.buckets.set(ip, bucket);
    }
    const elapsedSec = (now - bucket.lastMs) / 1000;
    bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSec * this.ratePerSec);
    bucket.lastMs = now;
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }
}

function readRawRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 65536) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function proxyToCore({ corePort, method, pathWithQuery, headers, bodyString }) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: '127.0.0.1',
      port: corePort,
      path: pathWithQuery,
      method,
      agent: CORE_AGENT,
      timeout: CORE_TIMEOUT_MS,
      headers: {
        ...headers,
        ...(bodyString !== null && bodyString !== undefined
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(bodyString),
            }
          : {}),
      },
    };
    const upstreamReq = http.request(options, (upstreamRes) => {
      const chunks = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        resolve({
          statusCode: upstreamRes.statusCode || 502,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    upstreamReq.on('timeout', () => {
      const err = new Error('core_upstream_timeout');
      err.code = 'ETIMEDOUT';
      upstreamReq.destroy(err);
    });
    upstreamReq.on('error', reject);
    if (bodyString !== null && bodyString !== undefined) {
      upstreamReq.write(bodyString);
    }
    upstreamReq.end();
  });
}

function listAllowedFiles(compiled) {
  const files = [
    { id: 'spec/schemas.shen', group: 'Spec (Single Source)', relPath: 'spec/schemas.shen', lang: 'shen' },
    { id: 'spec/policy.shen', group: 'Spec (Single Source)', relPath: 'spec/policy.shen', lang: 'shen' },
    { id: 'spec/routes.shen', group: 'Spec (Single Source)', relPath: 'spec/routes.shen', lang: 'shen' },
    { id: 'edge/nginx.conf', group: 'Tier 1: Edge (OpenResty)', relPath: 'edge/nginx.conf', lang: 'nginx' },
    { id: 'edge/nginx.edge-only.conf', group: 'Tier 1: Edge (OpenResty)', relPath: 'edge/nginx.edge-only.conf', lang: 'nginx' },
    { id: 'edge/compiler.shen', group: 'Tier 1: Edge (OpenResty)', relPath: 'edge/compiler.shen', lang: 'shen' },
    { id: 'edge/generated/openapi.json', group: 'Generated Artifacts', relPath: 'edge/generated/openapi.json', lang: 'json' },
  ];

  for (const luaRel of Object.keys(compiled.luaModules)) {
    const id = `edge/generated/${luaRel}`;
    files.push({
      id,
      group: 'Generated Artifacts',
      relPath: id,
      lang: 'lua',
    });
  }

  files.push(
    { id: 'core/server.shen', group: 'Tier 2: Core (shen-jit)', relPath: 'core/server.shen', lang: 'shen' },
    { id: 'core/auth_datalog.shen', group: 'Tier 2: Core (shen-jit)', relPath: 'core/auth_datalog.shen', lang: 'shen' },
    { id: 'core/db_isolate.shen', group: 'Tier 2: Core (shen-jit)', relPath: 'core/db_isolate.shen', lang: 'shen' },
    { id: 'bench/run_bench.sh', group: 'Benchmarks', relPath: 'bench/run_bench.sh', lang: 'bash' }
  );

  return files;
}

export async function createEdgeApp({
  corePort,
  dbIsolate,
  getCompiled,
  setCompiled,
  getRuntimeMode,
  setRuntimeMode,
  onReloadCore,
  traceLog,
  pendingCoreTraces,
  isDev,
}) {
  const app = express();
  app.disable('x-powered-by');
  const rateLimiter = new RateLimiter(30, 60);

  function pushTrace(entry) {
    traceLog.unshift(entry);
    if (traceLog.length > 60) {
      traceLog.length = 60;
    }
  }

  // Reusable dispatcher supporting all 3 topologies (two-tier, edge-only, core-only)
  async function executeApiRequest({
    mode,
    method,
    fullPath,
    pathWithQuery,
    queryParams,
    authHeader,
    rawBodyText,
    clientIp,
    dryRun = false,
    recordToLedger = true,
    bypassRateLimit = false,
  }) {
    const startNs = process.hrtime.bigint();
    const requestId = `req_${crypto.randomBytes(4).toString('hex')}`;
    const compiled = getCompiled();

    const trace = {
      id: requestId,
      timestamp: new Date().toISOString(),
      mode,
      method,
      path: fullPath,
      sub: 'anonymous',
      role: 'none',
      stoppedAt: mode === 'core-only' ? 'tier2-core' : 'tier1-edge',
      edgePhase: mode === 'core-only' ? 'bypassed (core-only)' : 'rate-limit',
      status: 500,
      edgeMs: 0,
      coreMs: 0,
      policyEval: null,
      isolateOp: 'none',
      error: null,
    };

    const finish = (status, body, extraHeaders = {}) => {
      trace.status = status;
      if (recordToLedger) pushTrace(trace);
      return { status, body, trace, headers: { 'X-Request-Id': requestId, 'X-Runtime-Mode': mode, ...extraHeaders } };
    };

    // -----------------------------------------------------------------------
    // MODE A: core-only (Bypass Tier 1 OpenResty Edge -> send raw directly to shen-jit Core)
    // -----------------------------------------------------------------------
    if (mode === 'core-only') {
      try {
        const upstream = await proxyToCore({
          corePort,
          method,
          pathWithQuery,
          headers: {
            'X-Core-Standalone': '1',
            'X-Standalone-Proof': signStandaloneDispatchProof(requestId),
            'X-Request-Id': requestId,
            'X-Trace-Enable': bypassRateLimit ? '0' : '1',
            ...(dryRun ? { 'X-Dry-Run': '1' } : {}),
            ...(authHeader ? { Authorization: authHeader } : {}),
          },
          bodyString: ['POST', 'PUT', 'PATCH'].includes(method) ? rawBodyText : null,
        });

        const coreMeta = pendingCoreTraces.get(requestId) || null;
        pendingCoreTraces.delete(requestId);

        trace.edgeMs = 0;
        trace.coreMs = coreMeta
          ? coreMeta.coreMs
          : Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        trace.policyEval = coreMeta ? coreMeta.policyEval : null;
        trace.isolateOp = coreMeta ? coreMeta.isolateOp : 'direct-core';
        if (coreMeta?.sub) trace.sub = coreMeta.sub;
        if (coreMeta?.role) trace.role = coreMeta.role;

        let parsedResp;
        try {
          parsedResp = JSON.parse(upstream.body);
        } catch {
          parsedResp = { raw: upstream.body };
        }
        if (upstream.statusCode >= 400) {
          trace.error = parsedResp?.error || `http_${upstream.statusCode}`;
        }
        return finish(upstream.statusCode, parsedResp, { 'X-Handled-Tier': 'core-only' });
      } catch (err) {
        const isTimeout = err && err.code === 'ETIMEDOUT';
        trace.error = isTimeout ? 'core_upstream_timeout' : 'core_upstream_unavailable';
        return finish(isTimeout ? 504 : 502, {
          error: trace.error,
          mode: 'core-only',
          request_id: requestId,
        });
      }
    }

    // -----------------------------------------------------------------------
    // Tier 1 OpenResty Edge Phase (shared by two-tier AND edge-only modes)
    // -----------------------------------------------------------------------
    if (!bypassRateLimit && !rateLimiter.allow(clientIp)) {
      trace.error = 'rate_limit_exceeded';
      trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
      return finish(429, { error: 'rate_limit_exceeded', tier: 'openresty-edge', request_id: requestId });
    }

    const route = compiled.routeIndex.get(`${method} ${fullPath}`);
    if (!route) {
      trace.edgePhase = 'route-match';
      trace.error = 'route_not_defined_in_spec';
      trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
      return finish(404, { error: 'not_found', tier: 'openresty-edge', request_id: requestId });
    }

    // Phase 1: M.access() — JWT + O(1) ALLOWED_ROLES / REQUIRED_SCOPES
    trace.edgePhase = 'access_by_lua';
    let sub = 'anonymous';
    let role = 'public';
    let scopesList = [];

    if (route.auth.mode === 'jwt') {
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        trace.error = 'missing_bearer_token';
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return finish(401, {
          error: 'missing_bearer_token',
          tier: 'openresty-edge',
          phase: 'access_by_lua',
          request_id: requestId,
        });
      }

      const verified = verifyJwt(authHeader.slice(7).trim());
      if (!verified.verified) {
        trace.error = verified.reason;
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return finish(401, {
          error: verified.reason,
          tier: 'openresty-edge',
          phase: 'access_by_lua',
          request_id: requestId,
        });
      }

      const payload = verified.payload;
      sub = String(payload.sub || 'unknown');
      role = String(payload.role || 'unknown');
      trace.sub = sub;
      trace.role = role;

      if (!route.roleSet.has(role)) {
        trace.error = 'forbidden_role';
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return finish(403, {
          error: 'forbidden_role',
          tier: 'openresty-edge',
          phase: 'access_by_lua',
          request_id: requestId,
        });
      }

      const scopeMap = payload.scopes && typeof payload.scopes === 'object' ? payload.scopes : {};
      for (const reqScope of route.auth.scopes) {
        if (!scopeMap[reqScope]) {
          trace.error = `missing_scope:${reqScope}`;
          trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          return finish(403, {
            error: 'missing_scope',
            scope: reqScope,
            tier: 'openresty-edge',
            phase: 'access_by_lua',
            request_id: requestId,
          });
        }
      }
      scopesList = Object.keys(scopeMap).filter((k) => scopeMap[k]);
    } else {
      trace.sub = 'anonymous';
      trace.role = 'public';
    }

    // Phase 2: Unrolled schema validator (M.validate_body())
    let validatedBody = null;
    if (route.bodySchema) {
      trace.edgePhase = 'validate_body';
      const schema = compiled.schemas[route.bodySchema];
      const validation = validateSchemaBody(schema, rawBodyText);
      if (!validation.ok) {
        trace.error = validation.payload.field
          ? `${validation.payload.error}:${validation.payload.field}`
          : validation.payload.error;
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return finish(validation.status, {
          ...validation.payload,
          tier: 'openresty-edge',
          phase: 'validate_body',
          schema: schema.name,
          request_id: requestId,
        });
      }
      validatedBody = validation.body;
    }

    // -----------------------------------------------------------------------
    // MODE B: edge-only (Standalone OpenResty M.content() — NO shen-jit proxy, NO Datalog ABAC)
    // -----------------------------------------------------------------------
    if (mode === 'edge-only') {
      trace.edgePhase = 'content_by_lua (direct)';
      trace.stoppedAt = 'tier1-edge';

      if (method === 'GET' && fullPath === '/v1/health') {
        const stats = dbIsolate.getStats();
        trace.isolateOp = 'edge-direct-health';
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return finish(
          200,
          {
            status: 'ok',
            tier: 'openresty-edge-only',
            runtime_mode: 'edge-only',
            wal_mode: stats.walMode,
            total_orders: stats.totalOrders,
          },
          { 'X-Handled-Tier': 'edge-only' }
        );
      }

      if (method === 'POST' && fullPath === '/v1/orders') {
        trace.isolateOp = dryRun ? 'orders_repo.insert (dry-run)' : 'orders_repo.insert (edge)';
        if (dryRun) {
          trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          return finish(
            201,
            {
              order_id: 'ord_dry_run',
              sku: validatedBody.sku,
              quantity: validatedBody.quantity,
              priority: validatedBody.priority,
              status: 'accepted',
              owner: sub,
              note: 'Executed in edge-only content_by_lua (Datalog ABAC bypassed)',
              dry_run: true,
            },
            { 'X-Handled-Tier': 'edge-only' }
          );
        }
        const order = await dbIsolate.insertOrder(sub, {
          sku: validatedBody.sku,
          quantity: validatedBody.quantity,
          priority: validatedBody.priority,
        });
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return finish(201, order, { 'X-Handled-Tier': 'edge-only' });
      }

      if (method === 'GET' && fullPath === '/v1/orders') {
        trace.isolateOp = 'orders_repo.list (edge)';
        const list = await dbIsolate.listOrders(sub, role);
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        return finish(200, list, { 'X-Handled-Tier': 'edge-only' });
      }

      if (method === 'POST' && fullPath === '/v1/orders/cancel') {
        const orderId = queryParams.get('order_id') || '';
        if (!orderId) {
          trace.error = 'missing_order_id';
          trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          return finish(400, { error: 'missing_order_id', tier: 'openresty-edge-only' });
        }
        trace.isolateOp = dryRun ? 'orders_repo.cancel (dry-run)' : 'orders_repo.cancel (edge)';
        if (dryRun) {
          trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          return finish(
            200,
            { order_id: orderId, status: 'cancelled', cancel_reason: validatedBody.reason, dry_run: true },
            { 'X-Handled-Tier': 'edge-only' }
          );
        }
        const outcome = await dbIsolate.cancelOrder(orderId, sub, role, validatedBody.reason);
        trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        if (outcome.error) {
          trace.error = outcome.error;
          return finish(outcome.status, { error: outcome.error, tier: 'openresty-edge-only' });
        }
        return finish(200, outcome.order, { 'X-Handled-Tier': 'edge-only' });
      }

      trace.isolateOp = 'edge-custom-content';
      trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
      return finish(
        200,
        { status: 'accepted', route: route.slug, tier: 'openresty-edge-only', sub, role, body: validatedBody },
        { 'X-Handled-Tier': 'edge-only' }
      );
    }

    // -----------------------------------------------------------------------
    // MODE C: two-tier (Proxy clean, authorized request to Tier 2 shen-jit Core)
    // -----------------------------------------------------------------------
    trace.edgeMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
    trace.edgePhase = 'passed_to_core';
    trace.stoppedAt = 'tier2-core';

    const scopesHeader = scopesList.join(' ');
    const edgeProof = signEdgeProof(sub, role, scopesHeader, requestId);

    try {
      const upstream = await proxyToCore({
        corePort,
        method,
        pathWithQuery,
        headers: {
          'X-Auth-Sub': sub,
          'X-Auth-Role': role,
          'X-Auth-Scopes': scopesHeader,
          'X-Request-Id': requestId,
          'X-Edge-Proof': edgeProof,
          'X-Trace-Enable': bypassRateLimit ? '0' : '1',
          ...(dryRun ? { 'X-Dry-Run': '1' } : {}),
        },
        bodyString: validatedBody !== null ? JSON.stringify(validatedBody) : null,
      });

      const coreMeta = pendingCoreTraces.get(requestId) || null;
      pendingCoreTraces.delete(requestId);

      trace.coreMs = coreMeta ? coreMeta.coreMs : 0;
      trace.policyEval = coreMeta ? coreMeta.policyEval : null;
      trace.isolateOp = coreMeta ? coreMeta.isolateOp : 'health';

      let parsedResp;
      try {
        parsedResp = JSON.parse(upstream.body);
      } catch {
        parsedResp = { raw: upstream.body };
      }

      if (upstream.statusCode >= 400) {
        trace.error = parsedResp?.error || `http_${upstream.statusCode}`;
      }
      return finish(upstream.statusCode, parsedResp, { 'X-Handled-Tier': 'edge->core' });
    } catch (err) {
      const isTimeout = err && err.code === 'ETIMEDOUT';
      trace.error = isTimeout ? 'core_upstream_timeout' : 'core_upstream_unavailable';
      return finish(isTimeout ? 504 : 502, {
        error: trace.error,
        tier: 'openresty-edge',
        request_id: requestId,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Static OpenAPI JSON emitted by Shen compiler
  // -------------------------------------------------------------------------
  app.get('/openapi.json', (_req, res) => {
    const compiled = getCompiled();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).send(compiled.openapiJson);
  });

  // -------------------------------------------------------------------------
  // Live /v1/* API Router (dispatches according to active runtime mode)
  // -------------------------------------------------------------------------
  app.use('/v1', async (req, res) => {
    const method = req.method.toUpperCase();
    const fullPath = `/v1${req.path === '/' ? '' : req.path}`;
    const pathWithQuery = `/v1${req.url === '/' ? '' : req.url}`;
    const urlObj = new URL(pathWithQuery, 'http://localhost');

    let rawBodyText = '';
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      try {
        rawBodyText = await readRawRequestBody(req);
      } catch {
        return res.status(413).json({ error: 'payload_too_large' });
      }
    }

    const result = await executeApiRequest({
      mode: getRuntimeMode(),
      method,
      fullPath,
      pathWithQuery,
      queryParams: urlObj.searchParams,
      authHeader: String(req.headers.authorization || ''),
      rawBodyText,
      clientIp: req.ip || req.socket.remoteAddress || '127.0.0.1',
      dryRun: req.headers['x-dry-run'] === '1',
      recordToLedger: true,
    });

    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
    return res.status(result.status).json(result.body);
  });

  // -------------------------------------------------------------------------
  // Workbench Management API
  // -------------------------------------------------------------------------
  const wbRouter = express.Router();
  wbRouter.use(express.json({ limit: '128kb' }));

  wbRouter.get('/state', (_req, res) => {
    const compiled = getCompiled();
    const sources = readSpecSources();
    res.json({
      runtimeMode: getRuntimeMode(),
      compiledAt: compiled.compiledAt,
      compileMs: compiled.elapsedMs,
      invariants: compiled.invariants,
      schemas: compiled.schemas,
      roles: compiled.policy.roles,
      facts: compiled.policy.facts,
      ruleCount: compiled.policy.rules.length,
      routes: compiled.routes,
      sources,
      files: listAllowedFiles(compiled),
      db: dbIsolate.getStats(),
      jwtSecret: getJwtSecretStatus(),
      traces: traceLog.slice(0, 30),
    });
  });

  wbRouter.post('/mode', (req, res) => {
    const requested = String(req.body?.mode || '');
    if (!VALID_RUNTIME_MODES.includes(requested)) {
      return res.status(400).json({
        error: 'invalid_runtime_mode',
        allowed: VALID_RUNTIME_MODES,
      });
    }
    setRuntimeMode(requested);
    return res.json({ ok: true, runtimeMode: getRuntimeMode() });
  });

  wbRouter.post('/compare', async (req, res) => {
    const method = String(req.body?.method || 'POST').toUpperCase();
    const fullPath = String(req.body?.path || '/v1/orders');
    const query = String(req.body?.query || '').replace(/^\?/, '');
    const pathWithQuery = query ? `${fullPath}?${query}` : fullPath;
    const urlObj = new URL(pathWithQuery, 'http://localhost');
    const rawBodyText = typeof req.body?.body === 'string' ? req.body.body : '';
    const token = String(req.body?.token || '');
    const authHeader = token ? `Bearer ${token}` : '';
    const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1';

    if (!fullPath.startsWith('/v1/')) {
      return res.status(400).json({ error: 'path_must_start_with_v1' });
    }

    const results = {};
    for (const mode of VALID_RUNTIME_MODES) {
      const outcome = await executeApiRequest({
        mode,
        method,
        fullPath,
        pathWithQuery,
        queryParams: urlObj.searchParams,
        authHeader,
        rawBodyText,
        clientIp,
        dryRun: true,
        recordToLedger: false,
      });
      results[mode] = {
        status: outcome.status,
        body: outcome.body,
        trace: outcome.trace,
      };
    }

    return res.json({ ok: true, results });
  });

  wbRouter.get('/benchmarks/reference', (_req, res) => {
    return res.json({
      workloads: BENCHMARK_WORKLOADS,
      reference: REFERENCE_MATRIX,
      latestLiveReport: getLatestLiveReport(),
    });
  });

  wbRouter.post('/benchmark', async (req, res) => {
    const workloadId = String(req.body?.workloadId || 'hostile_mix');
    const requestsPerMode = Number(req.body?.requestsPerMode || 120);
    const concurrency = Number(req.body?.concurrency || 12);

    const validWorkload = BENCHMARK_WORKLOADS.some((w) => w.id === workloadId)
      ? workloadId
      : 'hostile_mix';

    try {
      const report = await runLiveBenchmarks({
        executeApiRequest,
        workloadId: validWorkload,
        requestsPerMode,
        concurrency,
      });
      return res.json({ ok: true, report });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  wbRouter.get('/file', (req, res) => {
    const id = String(req.query.id || '');
    const compiled = getCompiled();
    const allowed = listAllowedFiles(compiled);
    const entry = allowed.find((f) => f.id === id);
    if (!entry) {
      return res.status(404).json({ error: 'file_not_found' });
    }
    const target = path.resolve(SHEN_API_DIR, entry.relPath);
    if (!target.startsWith(SHEN_API_DIR + path.sep)) {
      return res.status(403).json({ error: 'forbidden_path' });
    }
    if (!fs.existsSync(target)) {
      return res.status(404).json({ error: 'file_not_generated' });
    }
    const content = fs.readFileSync(target, 'utf8');
    return res.json({
      id: entry.id,
      group: entry.group,
      lang: entry.lang,
      bytes: Buffer.byteLength(content, 'utf8'),
      lines: content.split('\n').length,
      content,
    });
  });

  wbRouter.post('/compile', (req, res) => {
    const { schemas, policy, routes } = req.body || {};
    if (
      typeof schemas !== 'string' ||
      typeof policy !== 'string' ||
      typeof routes !== 'string'
    ) {
      return res.status(400).json({ error: 'schemas, policy, and routes strings are required' });
    }

    try {
      const compiled = compileSpecs({
        sources: { schemas, policy, routes },
        writeToDisk: true,
      });

      writeFileAtomic(path.join(SPEC_DIR, 'schemas.shen'), schemas);
      writeFileAtomic(path.join(SPEC_DIR, 'policy.shen'), policy);
      writeFileAtomic(path.join(SPEC_DIR, 'routes.shen'), routes);

      setCompiled(compiled);
      onReloadCore(compiled);

      return res.json({
        ok: true,
        compiledAt: compiled.compiledAt,
        compileMs: compiled.elapsedMs,
        invariants: compiled.invariants,
        generatedLuaCount: Object.keys(compiled.luaModules).length,
        files: listAllowedFiles(compiled),
      });
    } catch (err) {
      return res.status(422).json({
        ok: false,
        error: err.message,
        diagnostics: err.diagnostics || [err.message],
        invariants: err.checks || [],
      });
    }
  });

  wbRouter.post('/reset-spec', (_req, res) => {
    writeFileAtomic(path.join(SPEC_DIR, 'schemas.shen'), DEFAULT_SPECS.schemas);
    writeFileAtomic(path.join(SPEC_DIR, 'policy.shen'), DEFAULT_SPECS.policy);
    writeFileAtomic(path.join(SPEC_DIR, 'routes.shen'), DEFAULT_SPECS.routes);
    const compiled = compileSpecs({ writeToDisk: true });
    setCompiled(compiled);
    onReloadCore(compiled);
    return res.json({
      ok: true,
      compiledAt: compiled.compiledAt,
      sources: readSpecSources(),
      files: listAllowedFiles(compiled),
    });
  });

  wbRouter.post('/token', (req, res) => {
    const compiled = getCompiled();
    const persona = String(req.body?.persona || 'trader');

    if (persona === 'none') {
      return res.json({ token: '', claims: null, note: 'No Authorization header will be sent' });
    }

    if (persona === 'bad_signature') {
      const badToken = signJwt(
        {
          sub: 'trader_01',
          role: 'trader',
          scopes: { 'orders:read': true, 'orders:write': true, 'orders:cancel': true },
          scope_list: ['orders:read', 'orders:write', 'orders:cancel'],
        },
        3600,
        'wrong-signing-secret-for-negative-test'
      );
      return res.json({
        token: badToken,
        claims: { sub: 'trader_01', role: 'trader', tampered: true },
        note: 'Signed with a mismatched secret to test JWT rejection',
      });
    }

    if (persona === 'expired') {
      const expToken = signJwt(
        {
          sub: 'trader_01',
          role: 'trader',
          scopes: { 'orders:read': true, 'orders:write': true },
          scope_list: ['orders:read', 'orders:write'],
        },
        -60
      );
      return res.json({
        token: expToken,
        claims: { sub: 'trader_01', role: 'trader', expired: true },
        note: 'Expired 60s ago to test token expiration guards',
      });
    }

    const presets = {
      trader: { sub: 'trader_01', role: 'trader' },
      admin: { sub: 'admin_root', role: 'admin' },
      auditor: { sub: 'auditor_01', role: 'auditor' },
      suspended_trader: { sub: 'usr_locked_09', role: 'trader' },
    };

    const chosen = presets[persona] || presets.trader;
    const roleDef = compiled.policy.roles[chosen.role];
    const scopeList = roleDef ? roleDef.scopes : [];
    const scopesObj = {};
    for (const sc of scopeList) scopesObj[sc] = true;

    const claims = {
      sub: chosen.sub,
      role: chosen.role,
      scopes: scopesObj,
      scope_list: scopeList,
    };
    const token = signJwt(claims, 3600);
    return res.json({
      token,
      claims,
      note: `Server-signed HS256 JWT for ${chosen.sub} (${chosen.role})`,
    });
  });

  wbRouter.get('/orders', async (_req, res) => {
    const list = await dbIsolate.listOrders('workbench_observer', 'admin');
    res.json({
      ...list,
      db: dbIsolate.getStats(),
      traces: traceLog.slice(0, 30),
    });
  });

  wbRouter.get('/trace/:id', (req, res) => {
    const found = traceLog.find((t) => t.id === req.params.id);
    if (!found) return res.status(404).json({ error: 'trace_not_found' });
    return res.json(found);
  });

  app.use('/workbench', wbRouter);

  // -------------------------------------------------------------------------
  // Light Vanilla JS Frontend
  // -------------------------------------------------------------------------
  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}
