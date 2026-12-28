// End-to-end MCP protocol test against the real headless desktop server.
//
// Requires a built binary (target/debug or target/release copas-tool). Set
// COPAS_MCP_BIN to point at another build. The test checks:
//   1. `--mcp` refuses to start when the Settings permission flag is off
//      (clear stderr message, no stdout noise, non-zero exit).
//   2. With permission on, the server speaks pure JSON-RPC on stdout
//      (initialize, tools/list, tools/call through the same TS core) and
//      logs only to stderr.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const isWin = process.platform === 'win32';
const exe = isWin ? '.exe' : '';
const candidates = [
  process.env.COPAS_MCP_BIN,
  path.join(ROOT, 'src-tauri', 'target', 'debug', `copas-tool${exe}`),
  path.join(ROOT, 'src-tauri', 'target', 'release', `copas-tool${exe}`),
  path.join(ROOT, 'src-tauri', 'target', 'debug', `CopasTool${exe}`),
  path.join(ROOT, 'src-tauri', 'target', 'release', `CopasTool${exe}`),
].filter(Boolean);
const binary = candidates.find(p => fs.existsSync(p));
if (!binary) {
  console.error('Binary MCP tidak ditemukan.');
  console.error('Build dulu: cd src-tauri && cargo build --offline (atau set COPAS_MCP_BIN).');
  process.exit(2);
}

const permissionFile = path.join(os.tmpdir(), 'copastool-mcp-enabled');
let hadPermission = false;
let oldPermission = null;
try {
  oldPermission = fs.readFileSync(permissionFile, 'utf8');
  hadPermission = true;
} catch { /* no prior permission flag */ }

let checks = 0;
let failures = 0;
function check(cond, message) {
  checks++;
  if (cond) return;
  failures++;
  console.error('FAIL:', message);
}

let devServerChild = null;

async function ensureDevServerForDebugBinary() {
  const normalized = binary.replace(/\\/g, '/').toLowerCase();
  if (!normalized.includes('/target/debug/')) return;
  try {
    const res = await fetch('http://127.0.0.1:5173/', { signal: AbortSignal.timeout(800) });
    if (res.ok || res.status < 500) return;
  } catch { /* not running */ }
  console.log('Debug binary terdeteksi; menjalankan Vite dev server sementara di 127.0.0.1:5173...');
  if (process.platform === 'win32') {
    devServerChild = spawn('cmd.exe', ['/d', '/s', '/c', 'npm run dev -- --host 127.0.0.1'], {
      cwd: ROOT, stdio: 'ignore', windowsHide: true,
    });
  } else {
    devServerChild = spawn('npm', ['run', 'dev', '--', '--host', '127.0.0.1'], {
      cwd: ROOT, stdio: 'ignore',
    });
  }
  const started = Date.now();
  while (Date.now() - started < 25000) {
    await new Promise(r => setTimeout(r, 300));
    try {
      const res = await fetch('http://127.0.0.1:5173/', { signal: AbortSignal.timeout(800) });
      if (res.ok || res.status < 500) return;
    } catch { /* keep waiting */ }
  }
  throw new Error('Vite dev server tidak siap di 127.0.0.1:5173 dalam 25 detik.');
}

function stopDevServerChild() {
  if (!devServerChild) return;
  const pid = devServerChild.pid;
  devServerChild = null;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
  }
}

function restorePermission() {
  try {
    if (hadPermission) fs.writeFileSync(permissionFile, oldPermission ?? '');
    else fs.rmSync(permissionFile, { force: true });
  } catch { /* best effort */ }
}

try {
  // 1. Permission off: launch must be refused before any window/server starts.
  fs.rmSync(permissionFile, { force: true });
  const denied = spawnSync(binary, ['--mcp'], { encoding: 'utf8', timeout: 20000 });
  check(denied.status === 2, `permission-off exit code is 2 (got ${denied.status}); stderr=${denied.stderr}`);
  check((denied.stdout || '').trim() === '', 'permission-off writes no stdout');
  check((denied.stderr || '').includes('Izin MCP mati'), 'permission-off explains disabled permission on stderr');
  check((denied.stderr || '').includes('Skill & MCP'), 'permission-off tells user where to enable');

  // 2. Permission on: headless stdio JSON-RPC server.
  fs.writeFileSync(permissionFile, '1');
  await ensureDevServerForDebugBinary();
  const child = spawn(binary, ['--mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const queue = [];
  const waiters = [];
  rl.on('line', line => {
    if (waiters.length) waiters.shift()(line);
    else queue.push(line);
  });
  const exited = new Promise(resolve => { child.on('exit', code => resolve(code)); });
  let stdoutRaw = '';
  child.stdout.on('data', d => { stdoutRaw += d.toString(); });

  async function request(obj, timeoutMs = 45000) {
    child.stdin.write(JSON.stringify(obj) + '\n');
    const line = queue.length
      ? queue.shift()
      : await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout menunggu id=${obj.id}. stderr=${stderr.slice(-800)}`)), timeoutMs);
          waiters.push(l => { clearTimeout(timer); resolve(l); });
        });
    let msg = null;
    try { msg = JSON.parse(line); } catch { /* checked below */ }
    check(msg && typeof msg === 'object', `stdout line is JSON-RPC JSON (got ${String(line).slice(0, 120)})`);
    return msg || {};
  }

  try {
    // Wait for the server process to come up; initialize is the MCP handshake.
    await new Promise(r => setTimeout(r, 600));
    const init = await request({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'copas-protocol-test', version: '1.0' } },
    });
    check(init.jsonrpc === '2.0' && init.id === 1, 'initialize response has jsonrpc/id');
    check(init.result?.protocolVersion === '2024-11-05', 'initialize echoes protocolVersion');
    check(init.result?.capabilities?.tools !== undefined, 'initialize advertises tools capability');
    check(init.result?.serverInfo?.name === 'copastool', 'initialize serverInfo.name=copastool');

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const ping = await request({ jsonrpc: '2.0', id: 2, method: 'ping' });
    check(ping.id === 2 && ping.result && Object.keys(ping.result).length === 0, 'ping returns empty result');

    const list = await request({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = Array.isArray(list.result?.tools) ? list.result.tools : [];
    check(tools.length >= 10, `tools/list returns tool schemas (got ${tools.length})`);
    for (const name of ['open_project', 'get_lines', 'get_context', 'get_glossary', 'update_glossary', 'run_validation', 'apply_translations', 'run_workflow_stage', 'get_harness_status', 'get_decision_log']) {
      check(tools.some(t => t.name === name && t.inputSchema?.type === 'object'), `tools/list contains ${name} schema`);
    }

    const infoCall = await request({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'get_project_info', arguments: {} },
    });
    check(infoCall.id === 4 && Array.isArray(infoCall.result?.content), 'tools/call get_project_info returns content');
    let infoParsed = null;
    try { infoParsed = JSON.parse(infoCall.result.content[0].text); } catch { /* checked below */ }
    check(infoParsed && infoParsed.ok === true && typeof infoParsed.open === 'boolean', 'get_project_info runs through shared TS core');

    const statusCall = await request({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'get_harness_status', arguments: {} },
    });
    let statusParsed = null;
    try { statusParsed = JSON.parse(statusCall.result.content[0].text); } catch { /* checked below */ }
    check(statusParsed && statusParsed.ok === true && typeof statusParsed.open === 'boolean', 'get_harness_status runs through shared TS core');

    const unknownCall = await request({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'does_not_exist', arguments: {} },
    });
    check(unknownCall.id === 6 && unknownCall.result?.isError === true, 'unknown tool returns isError');
    check(String(unknownCall.result?.content?.[0]?.text || '').includes('tidak dikenal'), 'unknown tool error forwarded');

    const badMethod = await request({ jsonrpc: '2.0', id: 7, method: 'resources/list' });
    check(badMethod.id === 7 && badMethod.error?.code === -32601, 'unknown method returns -32601');

    child.stdin.write('{not valid json\n');
    const parseErrLine = queue.length ? queue.shift() : await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout parse-error response')), 5000);
      waiters.push(l => { clearTimeout(timer); resolve(l); });
    });
    let parseErr = null;
    try { parseErr = JSON.parse(parseErrLine); } catch { /* checked below */ }
    check(parseErr && parseErr.error?.code === -32700 && parseErr.id === null, 'invalid JSON returns parse error -32700');

    // Every stdout line must be a standalone JSON-RPC message (no logs mixed in).
    const stdoutLines = stdoutRaw.split(/\r?\n/).filter(l => l.trim());
    check(stdoutLines.length >= 7, 'stdout contains JSON-RPC response lines');
    check(stdoutLines.every(l => {
      try { const m = JSON.parse(l); return m && m.jsonrpc === '2.0'; } catch { return false; }
    }), 'stdout is pure JSON-RPC (no log lines)');
    check(stderr.includes('[mcp]'), 'server logs go to stderr');
  } finally {
    child.stdin.end();
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 3000)),
    ]);
    if (!graceful) {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      }
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      await Promise.race([exited, new Promise(r => setTimeout(r, 1500))]);
    }
  }
} finally {
  stopDevServerChild();
  restorePermission();
}

console.log(`MCP protocol checks: ${checks} checks, ${failures} failures (binary: ${binary})`);
if (failures > 0) process.exit(1);
