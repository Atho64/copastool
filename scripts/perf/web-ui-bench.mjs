// Measures the web/PWA (JS fallback) UI paths in headless Chrome over CDP:
// dashboard metadata scan, open project + first rows, large list scrolling,
// proofread per-keystroke search, replace-all (including human_locked report),
// autosave (worker stringify + OPFS write), full QA, and chat tab switch.
//
// Usage: node scripts/perf/web-ui-bench.mjs [--fixture <dir>] [--url http://127.0.0.1:5199] [--out <json>] [--focus dashboard]

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { writeFixture } from './fixture.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(n, digits = 2) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function startFixtureServer(storageDir) {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || '/').split('?')[0].replace(/^\/+/, ''));
    const target = path.join(storageDir, name);
    if (!target.startsWith(storageDir) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': fs.statSync(target).size,
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(target).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method) {
        const list = this.handlers.get(msg.method);
        if (list) for (const fn of list) fn(msg.params);
      }
    });
  }

  static async connect(port) {
    let target = null;
    const started = Date.now();
    while (Date.now() - started < 15000) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!target) throw new Error('Chrome CDP target not found');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new Cdp(ws);
  }

  on(method, fn) {
    const list = this.handlers.get(method) || [];
    list.push(fn);
    this.handlers.set(method, list);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error('Page evaluate failed: ' + (d.exception?.description || d.text));
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

const INJECT_SCRIPT = (expectedCards) => `
(() => {
  try { localStorage.setItem('copastool-tutorial-v3-completed', '1'); } catch (_) {}
  window.__perfExpectedCards = ${Number(expectedCards)};
  window.__perf = { workerOps: [], opfsWrites: [], blobTexts: [] };
  window.__perfBoot = { start: performance.now() };

  const NativeWorker = window.Worker;
  if (NativeWorker) {
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        const jobs = new Map();
        const ownPost = this.postMessage.bind(this);
        this.postMessage = (msg, ...rest) => {
          if (msg && (msg.op === 'stringify' || msg.op === 'parse')) {
            jobs.set(msg.id, { op: msg.op, start: performance.now(), chars: msg.payload ? undefined : (msg.text ? msg.text.length : 0) });
          }
          return ownPost(msg, ...rest);
        };
        this.addEventListener('message', (ev) => {
          const d = ev.data;
          if (!d || d.batch || !jobs.has(d.id)) return;
          const j = jobs.get(d.id);
          jobs.delete(d.id);
          window.__perf.workerOps.push({
            op: j.op,
            ms: performance.now() - j.start,
            chars: d.text ? d.text.length : j.chars,
            ok: !!d.ok,
          });
        });
      }
    };
  }

  const wrapText = (proto) => {
    if (!proto || !proto.text || proto.__perfWrapped) return;
    const own = proto.text;
    proto.text = async function () {
      const t = performance.now();
      const s = await own.call(this);
      window.__perf.blobTexts.push({ name: this.name || '', bytes: this.size, ms: performance.now() - t });
      return s;
    };
    Object.defineProperty(proto, '__perfWrapped', { value: true });
  };
  wrapText(window.Blob && Blob.prototype);
  wrapText(window.File && File.prototype);
  const readBuffer = Blob.prototype.arrayBuffer;
  Blob.prototype.arrayBuffer = async function () {
    const t = performance.now();
    const bytes = await readBuffer.call(this);
    window.__perf.blobTexts.push({ name: this.name || '', bytes: bytes.byteLength, ms: performance.now() - t });
    return bytes;
  };

  const handleProto = window.FileSystemFileHandle && FileSystemFileHandle.prototype;
  if (handleProto && handleProto.createWritable) {
    const ownCreate = handleProto.createWritable;
    handleProto.createWritable = async function (...args) {
      const w = await ownCreate.apply(this, args);
      const name = this.name;
      const ownWrite = w.write.bind(w);
      const ownClose = w.close.bind(w);
      const ownAbort = w.abort ? w.abort.bind(w) : null;
      let bytes = 0;
      let started = 0;
      w.write = async (data) => {
        if (!started) started = performance.now();
        if (typeof data === 'string') bytes += data.length;
        else if (data && data.byteLength != null) bytes += data.byteLength;
        else if (data && data.size != null) bytes += data.size;
        return ownWrite(data);
      };
      w.close = async () => {
        try {
          return await ownClose();
        } finally {
          const now = performance.now();
          window.__perf.opfsWrites.push({
            name,
            bytes,
            ms: now - (started || now),
            closeMs: now - (w.__perfCloseStart || now),
          });
        }
      };
      if (ownAbort) w.abort = ownAbort;
      return w;
    };
  }

  document.addEventListener('DOMContentLoaded', () => {
    window.__perfBoot.dcl = performance.now();
    const obs = new MutationObserver(() => {
      const cards = document.querySelectorAll('#projectList .project-card').length;
      if (cards >= window.__perfExpectedCards && !window.__perfBoot.readyMs) {
        window.__perfBoot.readyMs = performance.now() - window.__perfBoot.start;
        window.__perfBoot.cards = cards;
        obs.disconnect();
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  });
  window.addEventListener('load', () => { window.__perfBoot.loadMs = performance.now(); });
})();
`;

async function runBench({ fixtureDir, baseUrl, chromePath }) {
  const manifestPath = path.join(fixtureDir, 'manifest.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : writeFixture(fixtureDir);
  const storageDir = manifest.storageDir;
  const allFiles = fs.readdirSync(storageDir).filter((f) => fs.statSync(path.join(storageDir, f)).isFile());
  const projectFiles = allFiles.filter((f) => f.endsWith('.copas') || f.endsWith('.cstl'));

  const fixtureServer = await startFixtureServer(storageDir);
  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copas-chrome-perf-'));
  const chrome = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--window-size=1280,800',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  let cdp;
  const consoleLines = [];
  const dialogs = [];
  const result = { fixture: { bigLines: manifest.bigLines, storageDir, projectFiles: projectFiles.length }, scenarios: {} };
  try {
    cdp = await Cdp.connect(debugPort);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Performance.enable');
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      consoleLines.push({ type: p.type, text });
    });
    cdp.on('Page.javascriptDialogOpening', (p) => {
      dialogs.push({ message: p.message, type: p.type });
      cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INJECT_SCRIPT(projectFiles.length) });
    await cdp.send('Page.navigate', { url: baseUrl });

    // Wait for app boot on empty storage.
    for (let i = 0; i < 200; i++) {
      const ready = await cdp.evaluate(`document.readyState === 'complete' && !!document.getElementById('projectList')`);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // Seed OPFS with the fixture files.
    await cdp.evaluate(`(async () => {
      const root = await navigator.storage.getDirectory();
      const names = ${JSON.stringify(allFiles)};
      for (const name of names) {
        const res = await fetch('http://127.0.0.1:${fixtureServer.port}/' + encodeURIComponent(name));
        const buf = await res.arrayBuffer();
        const fh = await root.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(buf);
        await w.close();
      }
      try { await root.removeEntry('_projects_meta_cache.json'); } catch (_) {}
      return names.length;
    })()`);

    // Cold dashboard scan (no metadata cache).
    await cdp.evaluate('window.__perf = { workerOps: [], opfsWrites: [], blobTexts: [] }; window.__perfBoot = { start: performance.now() };');
    await cdp.send('Page.reload', { ignoreCache: true });
    let boot = null;
    for (let i = 0; i < 600; i++) {
      boot = await cdp.evaluate(`window.__perfBoot && window.__perfBoot.readyMs ? window.__perfBoot : null`);
      if (boot) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!boot) throw new Error('Dashboard cards did not render');
    const bootDetail = await cdp.evaluate(`({
      cards: document.querySelectorAll('#projectList .project-card').length,
      workerOps: window.__perf.workerOps,
      blobTexts: window.__perf.blobTexts,
    })`);
    const parseOps = bootDetail.workerOps.filter((o) => o.op === 'parse');
    result.scenarios.dashboardScanJs = {
      bootToCardsMs: round(boot.readyMs),
      parseWorkerTotalMs: round(parseOps.reduce((s, o) => s + o.ms, 0)),
      parseWorkerMaxMs: round(Math.max(0, ...parseOps.map((o) => o.ms))),
      blobReadTotalMs: round(bootDetail.blobTexts.reduce((s, o) => s + o.ms, 0)),
      blobReadBytes: bootDetail.blobTexts.reduce((s, o) => s + o.bytes, 0),
      parsedFiles: parseOps.length,
      cards: bootDetail.cards,
    };

    // Open big project (cold read + parse + first rows render).
    consoleLines.length = 0;
    const preOpenWorkerOps = await cdp.evaluate('window.__perf.workerOps.length');
    const preOpenReads = await cdp.evaluate('window.__perf.blobTexts.length');
    const openResult = await cdp.evaluate(`(async () => {
      const cards = Array.from(document.querySelectorAll('#projectList .project-card'));
      const card = cards.find((c) => (c.querySelector('h3')?.textContent || '').trim() === 'Perf Big');
      if (!card) throw new Error('Perf Big card missing');
      const btn = card.querySelector('.btn-open');
      const start = performance.now();
      btn.click();
      const deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        const ws = document.getElementById('workspaceView');
        const rows = document.querySelectorAll('#previewContainer .preview-row[data-line-num]').length;
        if (ws && getComputedStyle(ws).display !== 'none' && rows > 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const firstRowsMs = performance.now() - start;
      await new Promise((r) => setTimeout(r, 100));
      return {
        firstRowsMs,
        renderedRows: document.querySelectorAll('#previewContainer .preview-row[data-line-num]').length,
        workspaceVisible: getComputedStyle(document.getElementById('workspaceView')).display !== 'none',
      };
    })()`);
    const openLog = consoleLines.map((l) => l.text).filter((t) => t.includes('[CSTL] Open') || t.includes('[CSTL] openProject') || t.includes('[CSTL] Failed'));
    const openOps = (await cdp.evaluate('window.__perf.workerOps')).slice(preOpenWorkerOps);
    const openParses = openOps.filter((o) => o.op === 'parse');
    const openReads = (await cdp.evaluate('window.__perf.blobTexts')).slice(preOpenReads);
    result.scenarios.openProjectJs = {
      firstRowsMs: round(openResult.firstRowsMs),
      renderedRows: openResult.renderedRows,
      workspaceVisible: openResult.workspaceVisible,
      appLogs: openLog,
      parseWorkerMs: round(openParses.reduce((s, o) => s + o.ms, 0)),
      blobReadMs: round(openReads.reduce((s, o) => s + o.ms, 0)),
    };
    if (!openResult.workspaceVisible || !openResult.renderedRows) throw new Error('Project failed to open');

    // Use a fresh dashboard so touch-triggered reads cannot warm the open test.
    if (args.focus === 'dashboard') {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 393, height: 851, deviceScaleFactor: 2, mobile: true });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await cdp.evaluate('window.__perfBoot = null');
      await cdp.send('Page.reload', { ignoreCache: true });
      for (let i = 0; i < 300; i++) {
        if (await cdp.evaluate('!!window.__perfBoot?.readyMs')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      result.scenarios.dashboardTouchScroll = await cdp.evaluate(`(async () => {
        const view = document.getElementById('dashboardView');
        const cards = Array.from(document.querySelectorAll('#projectList .project-card:not(.project-card-corrupt)'));
        const max = view.scrollHeight - view.clientHeight;
        if (!cards.length || max <= 0) throw new Error('Need a scrollable dashboard');
        const frames = [];
        let last = performance.now();
        for (let i = 0; i < 120; i++) {
          if (i % 12 === 0) {
            const card = cards[Math.floor(i * cards.length / 120)];
            for (const el of [card, card.querySelector('.btn-open')]) {
              el.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch' }));
            }
          }
          view.scrollTop = Math.round(max * i / 119);
          await new Promise(requestAnimationFrame);
          const now = performance.now();
          frames.push(now - last);
          last = now;
        }
        await new Promise(r => setTimeout(r, 250));
        frames.sort((a, b) => a - b);
        return {
          cards: cards.length,
          scrollTop: view.scrollTop,
          frameP95Ms: +frames[Math.floor(frames.length * .95)].toFixed(1),
          frameMaxMs: +frames.at(-1).toFixed(1),
          projectReads: window.__perf.blobTexts.filter(r => /[.](copas|cstl)$/.test(r.name)).length,
          parses: window.__perf.workerOps.filter(o => o.op === 'parse').length,
        };
      })()`);
      const { projectReads, parses, scrollTop } = result.scenarios.dashboardTouchScroll;
      if (scrollTop <= 0) throw new Error('Dashboard did not scroll');
      if (projectReads || parses) throw new Error(`Dashboard scroll caused ${projectReads} project reads and ${parses} parses`);
      return result;
    }

    // Scroll benchmark using CDP main-thread task metrics.
    const metricNames = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration'];
    async function getMetrics() {
      const { metrics } = await cdp.send('Performance.getMetrics');
      const out = {};
      for (const m of metrics) if (metricNames.includes(m.name)) out[m.name] = m.value * 1000;
      return out;
    }
    const scrollRuns = [];
    for (let pass = 0; pass < 3; pass++) {
      await cdp.evaluate(`(async () => {
        const vp = document.getElementById('previewViewport');
        vp.scrollTop = 0;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
      const before = await getMetrics();
      const scrollDetail = await cdp.evaluate(`(async () => {
        const vp = document.getElementById('previewViewport');
        const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
        const steps = 120;
        const frames = [];
        let prev = performance.now();
        const wallStart = performance.now();
        for (let i = 1; i <= steps; i++) {
          vp.scrollTop = Math.round(max * i / steps);
          await new Promise((resolve) => requestAnimationFrame((ts) => {
            frames.push(performance.now() - prev);
            prev = performance.now();
            resolve();
          }));
        }
        await new Promise((r) => requestAnimationFrame(r));
        frames.sort((a, b) => a - b);
        return {
          wallMs: performance.now() - wallStart,
          steps,
          maxScroll: max,
          renderedRows: document.querySelectorAll('#previewContainer .preview-row').length,
          frameMedianMs: frames[Math.floor(frames.length / 2)],
          frameP95Ms: frames[Math.floor(frames.length * 0.95)],
          frameMaxMs: frames[frames.length - 1],
        };
      })()`);
      const after = await getMetrics();
      scrollRuns.push({
        wallMs: round(scrollDetail.wallMs),
        taskMs: round(after.TaskDuration - before.TaskDuration),
        scriptMs: round(after.ScriptDuration - before.ScriptDuration),
        layoutMs: round(after.LayoutDuration - before.LayoutDuration),
        styleMs: round(after.RecalcStyleDuration - before.RecalcStyleDuration),
        steps: scrollDetail.steps,
        maxScroll: scrollDetail.maxScroll,
        renderedRows: scrollDetail.renderedRows,
        frameMedianMs: round(scrollDetail.frameMedianMs),
        frameP95Ms: round(scrollDetail.frameP95Ms),
        frameMaxMs: round(scrollDetail.frameMaxMs),
      });
    }
    result.scenarios.scrollLargeList = {
      passes: scrollRuns,
      medianTaskMs: round(median(scrollRuns.map((r) => r.taskMs))),
      medianScriptMs: round(median(scrollRuns.map((r) => r.scriptMs))),
      medianWallMs: round(median(scrollRuns.map((r) => r.wallMs))),
      renderedRows: scrollRuns[0].renderedRows,
      maxScroll: scrollRuns[0].maxScroll,
    };

    // Chat tab switch latency.
    const chatTimes = [];
    for (let i = 0; i < 5; i++) {
      const ms = await cdp.evaluate(`(async () => {
        const btn = document.getElementById('btnNavChat');
        const t = performance.now();
        btn.click();
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          const panel = document.getElementById('chatPage');
          if (panel && getComputedStyle(panel).display !== 'none') break;
          await new Promise((r) => requestAnimationFrame(r));
        }
        await new Promise((r) => requestAnimationFrame(r));
        const elapsed = performance.now() - t;
        document.getElementById('btnNavEditor')?.click();
        await new Promise((r) => requestAnimationFrame(r));
        return elapsed;
      })()`);
      chatTimes.push(ms);
    }
    result.scenarios.chatMenuOpenJs = {
      runsMs: chatTimes.map((n) => round(n)),
      medianMs: round(median(chatTimes)),
    };

    // Proofread search per keystroke (JS fallback path in browser).
    await cdp.evaluate(`document.getElementById('btnProofread').click()`);
    await new Promise((r) => setTimeout(r, 300));
    const searchResults = {};
    for (const q of ['H', 'Ha', 'Hal', 'Halo']) {
      const samples = [];
      for (let rep = 0; rep < 3; rep++) {
        const ms = await cdp.evaluate(`(async () => {
          const input = document.getElementById('proofreadSearchInput');
          const status = document.getElementById('proofreadStatus');
          const container = document.getElementById('proofreadContainer');
          input.value = ${JSON.stringify(q)};
          const start = performance.now();
          await new Promise((resolve) => {
            let done = false;
            const finish = () => { if (!done) { done = true; obs.disconnect(); resolve(); } };
            const obs = new MutationObserver(finish);
            obs.observe(status, { childList: true, characterData: true, subtree: true });
            obs.observe(container, { childList: true });
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            setTimeout(finish, 10000);
          });
          await new Promise((r) => requestAnimationFrame(r));
          return { ms: performance.now() - start, status: status.textContent, rows: container.children.length };
        })()`);
        samples.push(ms);
      }
      searchResults[q] = {
        medianMs: round(median(samples.map((s) => s.ms))),
        runsMs: samples.map((s) => round(s.ms)),
        status: samples.at(-1).status,
        renderedRows: samples.at(-1).rows,
      };
    }
    result.scenarios.proofreadSearchJs = searchResults;

    // Replace-all + save path (worker stringify + OPFS write).
    const preWrites = await cdp.evaluate(`({ writes: window.__perf.opfsWrites.length, worker: window.__perf.workerOps.length, dialogs: ${dialogs.length} })`);
    const replaceDialog = await cdp.evaluate(`(async () => {
      document.getElementById('proofreadSearchInput').value = 'halo';
      document.getElementById('proofreadReplaceInput').value = 'hai';
      const start = performance.now();
      document.getElementById('btnProofreadReplaceAll').click();
      const deadline = performance.now() + 60000;
      while (performance.now() < deadline) {
        const body = document.querySelector('.cstl-dialog-backdrop .cstl-dialog-body');
        if (body) {
          const ms = performance.now() - start;
          const message = body.textContent || '';
          document.querySelector('.cstl-dialog-backdrop .cstl-dialog-ok')?.click();
          return { ms, message };
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      return { ms: performance.now() - start, message: null };
    })()`);
    const replaceDialogWall = replaceDialog.ms;
    // Wait for queued autosave (1s debounce) to finish its OPFS write.
    let saveDone = null;
    for (let i = 0; i < 600; i++) {
      saveDone = await cdp.evaluate(`(() => {
        const writes = window.__perf.opfsWrites.slice(${preWrites.writes});
        const ops = window.__perf.workerOps.slice(${preWrites.worker});
        const write = writes.find((w) => w.name === 'perf_big.copas');
        const stringify = ops.find((o) => o.op === 'stringify');
        return write && stringify ? { write, stringify, ops, writes } : null;
      })()`);
      if (saveDone) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    result.scenarios.replaceAllAndSaveJs = {
      replaceAllToDialogMs: round(replaceDialogWall),
      alertMessage: replaceDialog?.message || null,
      autosaveStringifyMs: saveDone ? round(saveDone.stringify.ms) : null,
      autosaveStringifyChars: saveDone ? saveDone.stringify.chars : null,
      autosaveOpfsWriteMs: saveDone ? round(saveDone.write.ms) : null,
      autosaveOpfsBytes: saveDone ? saveDone.write.bytes : null,
    };

    // Close proofread, run full QA in web UI.
    await cdp.evaluate(`document.getElementById('btnProofreadClose')?.click()`);
    await new Promise((r) => setTimeout(r, 100));
    await cdp.evaluate(`document.getElementById('btnQaCheck').click()`);
    await new Promise((r) => setTimeout(r, 250));
    const qaResult = await cdp.evaluate(`(async () => {
      const stats = document.getElementById('qaStats');
      const start = performance.now();
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; obs.disconnect(); resolve(); } };
        const obs = new MutationObserver(() => {
          if (stats.textContent.startsWith('Selesai.')) finish();
        });
        obs.observe(stats, { childList: true, characterData: true, subtree: true });
        document.getElementById('btnRunQa').click();
        const poll = setInterval(() => {
          if (stats.textContent.startsWith('Selesai.')) { clearInterval(poll); finish(); }
        }, 20);
        setTimeout(() => { clearInterval(poll); finish(); }, 30000);
      });
      await new Promise((r) => requestAnimationFrame(r));
      return {
        ms: performance.now() - start,
        stats: stats.textContent,
        rows: document.getElementById('qaResults')?.children.length || 0,
      };
    })()`);
    result.scenarios.qaFullJs = {
      runMs: round(qaResult.ms),
      stats: qaResult.stats,
      renderedRows: qaResult.rows,
    };
    result.resultDialogs = dialogs.map((d) => d.message);
    return result;
  } finally {
    cdp?.close();
    if (process.platform === 'win32' && chrome.pid) {
      spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try { chrome.kill('SIGTERM'); } catch {}
    }
    fixtureServer.server.close();
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

const args = parseArgs(process.argv.slice(2));
const fixtureDir = args.fixture ? path.resolve(args.fixture) : path.join(os.tmpdir(), 'copas-perf-fixture');
const baseUrl = args.url || process.env.PERF_BASE_URL || 'http://127.0.0.1:5199';
const chromePath = args.chrome || findChrome();
if (!chromePath) {
  console.error('Chrome/Edge tidak ditemukan. Set CHROME_PATH.');
  process.exit(2);
}
const report = await runBench({ fixtureDir, baseUrl, chromePath });
const text = JSON.stringify(report, null, 2);
if (args.out) fs.writeFileSync(args.out, text);
console.log(text);
