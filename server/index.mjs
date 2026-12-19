import 'dotenv/config';
import { createCoreServer } from './core-server.mjs';
import { SqliteIsolate } from './db-isolate.mjs';
import { createEdgeApp, VALID_RUNTIME_MODES } from './edge-server.mjs';
import { compileSpecs } from './shen-compiler.mjs';

const EDGE_PORT = Number(process.env.PORT || 3000);
const CORE_PORT = Number(process.env.CORE_PORT || 8081);
const IS_DEV = process.env.NODE_ENV !== 'production';
const MAX_PENDING_TRACES = 256;

const initialEnvMode = String(process.env.RUNTIME_MODE || 'two-tier');
let runtimeMode = VALID_RUNTIME_MODES.includes(initialEnvMode) ? initialEnvMode : 'two-tier';

async function main() {
  // 1. Compile Shen single-source-of-truth specs at boot
  let compiled = compileSpecs({ writeToDisk: true });
  console.log(
    `[shen-compiler] Compiled ${compiled.routes.length} routes and ${Object.keys(compiled.schemas).length} schemas in ${compiled.elapsedMs}ms`
  );

  // 2. Start single-isolate SQLite WAL writer
  const dbIsolate = new SqliteIsolate();
  const dbStats = dbIsolate.getStats();
  console.log(
    `[shen-jit-core] SQLite WAL isolate ready (${dbStats.dbFile}, mode=${dbStats.walMode}, rows=${dbStats.totalOrders})`
  );

  const traceLog = [];
  const pendingCoreTraces = new Map();

  // 3. Boot Tier 2 Core HTTP/1.1 loopback listener (127.0.0.1:8081)
  const core = createCoreServer({
    dbIsolate,
    getCompiled: () => compiled,
    getRuntimeMode: () => runtimeMode,
    recordCoreTrace(requestId, meta) {
      if (!requestId) return;
      if (pendingCoreTraces.size >= MAX_PENDING_TRACES) {
        const oldestKey = pendingCoreTraces.keys().next().value;
        pendingCoreTraces.delete(oldestKey);
      }
      pendingCoreTraces.set(requestId, meta);
    },
  });
  await core.listen(CORE_PORT);
  console.log(`[shen-jit-core] Tier 2 Core listening on http://127.0.0.1:${CORE_PORT}`);

  // 4. Boot Tier 1 Edge + Topology Router + Workbench (0.0.0.0:3000)
  const edgeApp = await createEdgeApp({
    corePort: CORE_PORT,
    dbIsolate,
    getCompiled: () => compiled,
    setCompiled(next) {
      compiled = next;
    },
    getRuntimeMode: () => runtimeMode,
    setRuntimeMode(nextMode) {
      runtimeMode = nextMode;
      console.log(`[runtime] Switched active deployment topology to: ${runtimeMode}`);
    },
    onReloadCore(next) {
      core.reloadPolicy(next);
    },
    traceLog,
    pendingCoreTraces,
    isDev: IS_DEV,
  });

  const edgeServer = edgeApp.listen(EDGE_PORT, '0.0.0.0', () => {
    console.log(
      `[runtime] Active mode=${runtimeMode} | Entry listening on http://0.0.0.0:${EDGE_PORT}`
    );
  });

  edgeServer.keepAliveTimeout = 60_000;
  edgeServer.headersTimeout = 10_000;
  edgeServer.requestTimeout = 20_000;
  edgeServer.on('connection', (socket) => {
    socket.setNoDelay(true);
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[runtime] Received ${signal}, draining servers and checkpointing SQLite WAL...`);
    edgeServer.close();
    await core.close();
    dbIsolate.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal] Startup failed:', err);
  process.exit(1);
});
