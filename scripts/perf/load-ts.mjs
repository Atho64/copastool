// Loads repo TypeScript modules in Node with extensionless relative imports,
// matching the bundler resolution used by Vite and the harness tests.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const cache = new Map();

export function loadTsFile(filePath) {
  const abs = path.resolve(filePath);
  const cached = cache.get(abs);
  if (cached) return cached;
  const source = fs.readFileSync(abs, 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  const module = { exports };
  let finished = false;
  const req = (id) => {
    if (!id.startsWith('.')) throw new Error(`Unsupported external import "${id}" in ${abs}`);
    const base = path.resolve(path.dirname(abs), id);
    for (const cand of [base, `${base}.ts`, `${base}.js`, `${base}.mjs`]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return loadTsFile(cand);
    }
    throw new Error(`Cannot resolve "${id}" from ${abs}`);
  };
  vm.runInNewContext(js, {
    exports,
    module,
    require: req,
    console,
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    Promise,
    performance,
  }, { filename: abs });
  finished = true;
  void finished;
  const out = module.exports;
  cache.set(abs, out);
  return out;
}
