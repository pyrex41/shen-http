import { build } from 'vite';
import { compileSpecs } from './shen-compiler.mjs';

async function runBuild() {
  console.log('[build] Compiling shen-api/spec/*.shen -> shen-api/edge/generated/...');
  const compiled = compileSpecs({ writeToDisk: true });
  console.log(
    `[build] Invariants verified (${compiled.invariants.length}/3) and emitted ${Object.keys(compiled.luaModules).length} LuaJIT modules + openapi.json in ${compiled.elapsedMs}ms.`
  );

  console.log('[build] Bundling lightweight JS frontend...');
  await build();
  console.log('[build] Build completed.');
}

runBuild().catch((err) => {
  console.error('[build] Failed:', err.message);
  process.exit(1);
});
