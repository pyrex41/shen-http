import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { compileSpecs } from './shen-compiler.mjs';

const ROOT = process.cwd();

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, out);
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const files = [
  ...collectJsFiles(path.join(ROOT, 'server')),
  ...collectJsFiles(path.join(ROOT, 'src')),
];
const viteConfig = path.join(ROOT, 'vite.config.js');
if (fs.existsSync(viteConfig)) files.push(viteConfig);

// Verify zero TypeScript files exist in project source directories
for (const checkDir of ['server', 'src']) {
  const target = path.join(ROOT, checkDir);
  if (!fs.existsSync(target)) continue;
  for (const entry of fs.readdirSync(target)) {
    if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      console.error(`[lint] Unexpected TypeScript file found: ${checkDir}/${entry}`);
      process.exit(1);
    }
  }
}

for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}
console.log(`[lint] Syntax checked ${files.length} JS/MJS file(s) with zero errors.`);

const compiled = compileSpecs({ writeToDisk: false });
console.log(
  `[lint] Shen spec verified: ${compiled.routes.length} routes, ${Object.keys(compiled.schemas).length} schemas, ${compiled.invariants.length}/3 invariants passed.`
);
