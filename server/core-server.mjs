import http from 'node:http';
import {
  verifyEdgeProof,
  verifyJwt,
  verifyStandaloneDispatchProof,
} from './auth.mjs';
import { DatalogEngine } from './datalog.mjs';
import { validateSchemaBody } from './schema-validator.mjs';

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readRawBody(req) {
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

// Tier 2 Core Server (mirrors shen-api/core/server.shen + auth_datalog.shen + db_isolate.shen)
export function createCoreServer({ dbIsolate, getCompiled, getRuntimeMode, recordCoreTrace }) {
  let datalog = new DatalogEngine(
    getCompiled().policy.facts,
    getCompiled().policy.rules
  );

  function reloadPolicy(compiled) {
    datalog = new DatalogEngine(compiled.policy.facts, compiled.policy.rules);
  }

  const server = http.createServer(async (req, res) => {
    const startNs = process.hrtime.bigint();
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const method = (req.method || 'GET').toUpperCase();
    const compiled = getCompiled();
    const requestId = String(req.headers['x-request-id'] || '');
    const isDryRun = req.headers['x-dry-run'] === '1';
    const wantTrace = req.headers['x-trace-enable'] !== '0';

    const standaloneHeader = req.headers['x-core-standalone'] === '1';
    const standaloneProof = String(req.headers['x-standalone-proof'] || '');
    const isStandaloneCore =
      standaloneHeader &&
      (getRuntimeMode() === 'core-only' || verifyStandaloneDispatchProof(requestId, standaloneProof));

    // O(1) compiled route lookup
    const route = compiled.routeIndex.get(`${method} ${pathname}`);

    // Public liveness endpoint
    if (method === 'GET' && pathname === '/v1/health') {
      const stats = dbIsolate.getStats();
      if (wantTrace) {
        const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
        recordCoreTrace(requestId, {
          coreMs,
          policyEval: null,
          isolateOp: 'health-probe',
          sub: 'anonymous',
          role: 'public',
        });
      }
      return sendJson(res, 200, {
        status: 'ok',
        tier: isStandaloneCore ? 'shen-jit-core-only' : 'shen-jit-core',
        runtime_mode: isStandaloneCore ? 'core-only' : getRuntimeMode(),
        wal_mode: stats.walMode,
        total_orders: stats.totalOrders,
      });
    }

    let sub = 'anonymous';
    let role = 'public';
    let body = null;

    if (isStandaloneCore) {
      if (!route) {
        if (wantTrace) {
          const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          recordCoreTrace(requestId, { coreMs, policyEval: null, isolateOp: 'none' });
        }
        return sendJson(res, 404, { error: 'not_found', tier: 'shen-jit-core-only' });
      }

      if (route.auth.mode === 'jwt') {
        const authHdr = String(req.headers.authorization || '');
        if (!authHdr.startsWith('Bearer ')) {
          if (wantTrace) {
            const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            recordCoreTrace(requestId, { coreMs, policyEval: null, isolateOp: 'rejected_auth', sub: 'anonymous', role: 'none' });
          }
          return sendJson(res, 401, {
            error: 'missing_bearer_token',
            tier: 'shen-jit-core-only',
            phase: 'core_jwt_verify',
            request_id: requestId,
          });
        }
        const verified = verifyJwt(authHdr.slice(7).trim());
        if (!verified.verified) {
          if (wantTrace) {
            const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            recordCoreTrace(requestId, { coreMs, policyEval: null, isolateOp: 'rejected_auth', sub: 'anonymous', role: 'none' });
          }
          return sendJson(res, 401, {
            error: verified.reason,
            tier: 'shen-jit-core-only',
            phase: 'core_jwt_verify',
            request_id: requestId,
          });
        }
        sub = String(verified.payload.sub || 'unknown');
        role = String(verified.payload.role || 'unknown');

        if (!route.roleSet.has(role)) {
          if (wantTrace) {
            const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            recordCoreTrace(requestId, { coreMs, policyEval: null, isolateOp: 'rejected_rbac', sub, role });
          }
          return sendJson(res, 403, {
            error: 'forbidden_role',
            tier: 'shen-jit-core-only',
            phase: 'core_rbac_check',
            request_id: requestId,
          });
        }
        const scopeMap =
          verified.payload.scopes && typeof verified.payload.scopes === 'object'
            ? verified.payload.scopes
            : {};
        for (const reqScope of route.auth.scopes) {
          if (!scopeMap[reqScope]) {
            if (wantTrace) {
              const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
              recordCoreTrace(requestId, { coreMs, policyEval: null, isolateOp: 'rejected_rbac', sub, role });
            }
            return sendJson(res, 403, {
              error: 'missing_scope',
              scope: reqScope,
              tier: 'shen-jit-core-only',
              phase: 'core_rbac_check',
              request_id: requestId,
            });
          }
        }
      }

      if (route.bodySchema) {
        let rawText;
        try {
          rawText = await readRawBody(req);
        } catch {
          return sendJson(res, 413, { error: 'payload_too_large', tier: 'shen-jit-core-only' });
        }
        const schema = compiled.schemas[route.bodySchema];
        const validation = validateSchemaBody(schema, rawText);
        if (!validation.ok) {
          if (wantTrace) {
            const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
            recordCoreTrace(requestId, { coreMs, policyEval: null, isolateOp: 'rejected_schema', sub, role });
          }
          return sendJson(res, validation.status, {
            ...validation.payload,
            tier: 'shen-jit-core-only',
            phase: 'core_schema_validate',
            schema: schema.name,
            request_id: requestId,
          });
        }
        body = validation.body;
      }
    } else {
      // Two-tier mode: verify internal edge-to-core HMAC proof so loopback core cannot be forged directly
      sub = String(req.headers['x-auth-sub'] || '');
      role = String(req.headers['x-auth-role'] || '');
      const scopes = String(req.headers['x-auth-scopes'] || '');
      const edgeProof = String(req.headers['x-edge-proof'] || '');

      if (!verifyEdgeProof(sub, role, scopes, requestId, edgeProof)) {
        return sendJson(res, 401, {
          error: 'untrusted_upstream_caller',
          tier: 'shen-jit-core',
        });
      }

      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        try {
          const raw = await readRawBody(req);
          body = raw ? JSON.parse(raw) : null;
        } catch {
          return sendJson(res, 400, { error: 'invalid_json', tier: 'shen-jit-core' });
        }
      }
    }

    // Domain handlers matching shen-api/core/server.shen (with Datalog ABAC + SQLite WAL)
    try {
      if (method === 'POST' && pathname === '/v1/orders') {
        const priority = (body && body.priority) || 'standard';
        const quantity = Number(body && body.quantity);
        const policyEval = datalog.queryAllowed(
          { sub, role, action: 'orders:write', priority, quantity },
          { trace: wantTrace }
        );

        if (wantTrace) {
          const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          recordCoreTrace(requestId, {
            coreMs,
            policyEval,
            isolateOp: policyEval.allowed
              ? isDryRun
                ? 'sqlite.insert-order (dry-run)'
                : 'sqlite.insert-order'
              : 'skipped',
            sub,
            role,
          });
        }

        if (!policyEval.allowed) {
          return sendJson(res, 403, {
            error: 'policy_denied',
            engine: 'datalog',
            tier: isStandaloneCore ? 'shen-jit-core-only' : 'shen-jit-core',
            detail: `Datalog denied orders:write for role=${role}, priority=${priority}, quantity=${quantity}`,
          });
        }

        if (isDryRun) {
          return sendJson(res, 201, {
            order_id: 'ord_dry_run',
            sku: body.sku,
            quantity,
            priority,
            status: 'accepted',
            owner: sub,
            dry_run: true,
          });
        }

        const order = await dbIsolate.insertOrder(sub, {
          sku: body.sku,
          quantity,
          priority,
        });
        return sendJson(res, 201, order);
      }

      if (method === 'GET' && pathname === '/v1/orders') {
        const policyEval = datalog.queryAllowed(
          { sub, role, action: 'orders:read', priority: 'standard', quantity: 0 },
          { trace: wantTrace }
        );

        if (wantTrace) {
          const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          recordCoreTrace(requestId, {
            coreMs,
            policyEval,
            isolateOp: policyEval.allowed ? 'sqlite.list-orders' : 'skipped',
            sub,
            role,
          });
        }

        if (!policyEval.allowed) {
          return sendJson(res, 403, { error: 'policy_denied', engine: 'datalog' });
        }

        const result = await dbIsolate.listOrders(sub, role);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/v1/orders/cancel') {
        const params = qIdx === -1 ? new URLSearchParams() : new URLSearchParams(rawUrl.slice(qIdx + 1));
        const orderId = params.get('order_id') || '';
        if (!orderId) {
          return sendJson(res, 400, { error: 'missing_order_id' });
        }
        const policyEval = datalog.queryAllowed(
          { sub, role, action: 'orders:cancel', priority: 'standard', quantity: 0 },
          { trace: wantTrace }
        );

        if (wantTrace) {
          const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          recordCoreTrace(requestId, {
            coreMs,
            policyEval,
            isolateOp: policyEval.allowed
              ? isDryRun
                ? 'sqlite.cancel-order (dry-run)'
                : 'sqlite.cancel-order'
              : 'skipped',
            sub,
            role,
          });
        }

        if (!policyEval.allowed) {
          return sendJson(res, 403, { error: 'policy_denied', engine: 'datalog' });
        }

        if (isDryRun) {
          return sendJson(res, 200, {
            order_id: orderId,
            status: 'cancelled',
            cancel_reason: body.reason,
            dry_run: true,
          });
        }

        const outcome = await dbIsolate.cancelOrder(orderId, sub, role, body.reason);
        if (outcome.error) {
          return sendJson(res, outcome.status, { error: outcome.error });
        }
        return sendJson(res, 200, outcome.order);
      }

      if (route) {
        const policyEval = datalog.queryAllowed(
          {
            sub,
            role,
            action: route.action,
            priority: (body && body.priority) || 'standard',
            quantity: Number((body && body.quantity) || 0),
          },
          { trace: wantTrace }
        );
        if (wantTrace) {
          const coreMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
          recordCoreTrace(requestId, { coreMs, policyEval, isolateOp: 'custom-route-isolate', sub, role });
        }

        if (!policyEval.allowed) {
          return sendJson(res, 403, { error: 'policy_denied', engine: 'datalog' });
        }
        return sendJson(res, 200, {
          status: 'accepted',
          route: route.slug,
          sub,
          role,
          body,
        });
      }

      return sendJson(res, 404, { error: 'not_found', tier: 'shen-jit-core' });
    } catch (err) {
      const code = err?.statusCode || 500;
      return sendJson(res, code, { error: err?.message || 'internal_core_error', tier: 'shen-jit-core' });
    }
  });

  // Kill Nagle + Delayed-ACK 40ms loopback latency spikes and enforce socket timeouts
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.on('connection', (socket) => {
    socket.setNoDelay(true);
  });

  return {
    server,
    reloadPolicy,
    listen(port = 8081) {
      return new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => resolve(port));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
