// Core performance comparison: production JS fallback engines vs native Rust
// harness on the same synthetic fixture. Prints precise medians + sample runs.
//
// Usage: node scripts/perf/core-bench.mjs [--fixture <dir>] [--rust-bin <path>] [--out <json>]

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import JSZip from 'jszip';
import { loadTsFile } from './load-ts.mjs';
import { writeFixture } from './fixture.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function timeMs(fn, warmup = 1, iterations = 5) {
  for (let i = 0; i < warmup; i++) fn();
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    fn();
    samples.push(round3(performance.now() - t));
  }
  return { medianMs: round3(median(samples)), samplesMs: samples };
}

async function timeMsAsync(fn, warmup = 1, iterations = 3) {
  for (let i = 0; i < warmup; i++) await fn();
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    await fn();
    samples.push(round3(performance.now() - t));
  }
  return { medianMs: round3(median(samples)), samplesMs: samples };
}

function fnv1a(h, bytes) {
  for (const b of bytes) {
    h ^= BigInt(b);
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h;
}

function hex64(n) {
  return n.toString(16).padStart(16, '0');
}

function utf8Bytes(s) {
  return new TextEncoder().encode(s);
}

function uint64Le(n) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(n), true);
  return new Uint8Array(buf);
}

function qaDigest(result) {
  let h = 0xcbf29ce484222325n;
  for (const m of result.matches) {
    h = fnv1a(h, uint64Le(m.num));
    h = fnv1a(h, utf8Bytes(m.file));
    for (const e of m.errors) h = fnv1a(h, utf8Bytes(e));
  }
  h = fnv1a(h, uint64Le(result.matches.length));
  return hex64(h);
}

// Mirrors stringifyExportLinesFallback in src/storage-worker.ts.
function stringifyExportLines(lines, disableEmptyLineValidation) {
  const translated = (line) => !!line.is_translated &&
    (disableEmptyLineValidation || !!String(line.trans_message || '').trim());
  const rows = lines.map((line) => {
    const entry = {};
    entry.name = translated(line)
      ? (String(line.trans_name || line.name || '').replace(/^\[\?\]\s*/, '') || line.name)
      : line.name;
    entry.message = translated(line)
      ? String(line.trans_message || '').replace(/^\[\?\]\s*/, '')
      : line.message;
    if (entry.name) entry.name = String(entry.name).replace(/\\n/g, '\n');
    else delete entry.name;
    if (entry.message) entry.message = String(entry.message).replace(/\\n/g, '\n');
    return entry;
  });
  return JSON.stringify(rows, null, 2);
}

function isIlustrasi(line) {
  return line && line.message === '[Ilustrasi]' && !!line.epub_img_src;
}

// Mirrors the JS fallback branch of loadDashboardProjects in src/project.ts.
function scanMetaJs(storageDir) {
  const entries = [];
  const diskIds = [];
  for (const name of fs.readdirSync(storageDir)) {
    if (!name.endsWith('.copas') && !name.endsWith('.cstl')) continue;
    const full = path.join(storageDir, name);
    if (!fs.statSync(full).isFile()) continue;
    diskIds.push(name);
    const stat = fs.statSync(full);
    const text = fs.readFileSync(full, 'utf8');
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!data || typeof data !== 'object') {
      entries.push({
        id: name,
        name: name.replace(/\.(copas|cstl)$/, ''),
        updatedAt: Math.round(stat.mtimeMs),
        fileCount: 0,
        lineCount: 0,
        totalLines: 0,
        translatedLines: 0,
        projectType: undefined,
        customParserId: null,
        corrupt: true,
      });
      continue;
    }
    const lines = Array.isArray(data.lines) ? data.lines : [];
    let totalLines = 0;
    let translatedLines = 0;
    for (const line of lines) {
      if (!isIlustrasi(line)) totalLines++;
      if (line && !isIlustrasi(line) && line.is_translated &&
        (data.disable_empty_line_validation || !!String(line.trans_message || '').trim())) {
        translatedLines++;
      }
    }
    const fileCount = Array.isArray(data.imported_files) && data.imported_files.length > 0
      ? data.imported_files.length
      : (Array.isArray(data.file_order) ? data.file_order.length : 0);
    entries.push({
      id: name,
      name: data.projectName || name.replace(/\.(copas|cstl)$/, ''),
      updatedAt: data.updatedAt || Math.round(stat.mtimeMs),
      fileCount,
      lineCount: totalLines,
      totalLines,
      translatedLines,
      projectType: data.projectType,
      customParserId: data.custom_parser_id || null,
    });
  }
  return { disk_ids: diskIds, entries };
}

function backupAllJs(storageDir, projects) {
  const results = [];
  for (const p of projects) {
    const raw = fs.readFileSync(path.join(storageDir, p.id), 'utf8');
    const obj = JSON.parse(raw);
    obj.agent_sessions = { version: 1, revision: 0, activeId: '', sessions: [] };
    obj.subagent_runs = '[]';
    if (obj.projectType === 'custom') {
      const sidecar = path.join(storageDir, p.id.replace(/\.(copas|cstl)$/, '') + '_custom_src.json');
      if (fs.existsSync(sidecar)) {
        const custom = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
        obj.customRawFiles = custom.customRawFiles || {};
        obj.customRawBuffers = custom.customRawBuffers || {};
      }
    }
    results.push({ spec: p, data: JSON.stringify(obj) });
  }
  return results;
}

const args = parseArgs(process.argv.slice(2));
const fixtureDir = args.fixture ? path.resolve(args.fixture) : path.join(ROOT, '.perf-fixture');
const manifestPath = path.join(fixtureDir, 'manifest.json');
const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : writeFixture(fixtureDir);
const storageDir = manifest.storageDir;
const config = manifest.config;

const bigPath = path.join(storageDir, 'perf_big.copas');
const bigText = fs.readFileSync(bigPath, 'utf8');
const bigProject = JSON.parse(bigText);

const { runQaJs } = loadTsFile(path.join(ROOT, 'src/qa-engine.ts'));
const { searchLineNumsJs, replaceAllLinesJs } = loadTsFile(path.join(ROOT, 'src/proofread-engine.ts'));
const { salvageJsonObject } = loadTsFile(path.join(ROOT, 'src/json-repair.ts'));

const report = {
  fixture: {
    storageDir,
    bigLines: bigProject.lines.length,
    bigBytes: Buffer.byteLength(bigText),
    projects: manifest.projects.length,
  },
  js: {},
  native: null,
  ansi: {},
};

// Dashboard metadata scan.
let jsScanInfo = null;
const jsScan = timeMs(() => {
  const res = scanMetaJs(storageDir);
  jsScanInfo = {
    disk_ids: res.disk_ids.length,
    entries: res.entries.length,
    corrupt: res.entries.filter((e) => e.corrupt).length,
    totalLines: res.entries.reduce((s, e) => s + e.totalLines, 0),
    translatedLines: res.entries.reduce((s, e) => s + e.translatedLines, 0),
  };
}, 1, 5);
report.js.scanProjectsMeta = { ...jsScan, info: jsScanInfo };

// Salvage truncated JSON.
const damagedText = fs.readFileSync(path.join(storageDir, 'perf_damaged.copas'), 'utf8');
let jsSalvageInfo = null;
const jsSalvage = timeMs(() => {
  const map = salvageJsonObject(damagedText);
  jsSalvageInfo = {
    keys: map ? Object.keys(map).length : 0,
    lines: map && Array.isArray(map.lines) ? map.lines.length : 0,
    projectName: map ? map.projectName : null,
  };
}, 1, 5);
report.js.salvageDamagedProject = { ...jsSalvage, info: jsSalvageInfo };

// Project open parse component (worker JSON.parse analogue in Node).
const jsParse = timeMs(() => { JSON.parse(bigText); }, 1, 5);
report.js.parseBigProject = jsParse;
const jsStringifyBig = timeMs(() => { JSON.stringify(bigProject); }, 1, 5);
report.js.stringifyBigProject = jsStringifyBig;

// Full QA.
const qaCompact = bigProject.lines.map((l) => ({
  line_num: l.line_num,
  file: l.file,
  name: l.name ?? null,
  message: l.message || '',
  trans_name: l.trans_name ?? null,
  trans_message: l.trans_message ?? null,
  is_translated: Boolean(l.is_translated),
  epub_img_src: l.epub_img_src ?? null,
}));
const qaPayloadSize = Buffer.byteLength(JSON.stringify(qaCompact));
const qaPayloadSerialize = timeMs(() => { JSON.stringify(qaCompact); }, 1, 5);
let jsQaResult = null;
const jsQa = timeMs(() => {
  jsQaResult = runQaJs(bigProject.lines, config.glossary, config.qaOptions);
}, 1, 5);
report.js.qaPayload = { ...qaPayloadSerialize, bytes: qaPayloadSize };
report.js.runQaFull = {
  ...jsQa,
  matches: jsQaResult.matches.length,
  counts: jsQaResult.counts,
  digest: qaDigest(jsQaResult),
};

// Proofread search per keystroke.
const proofSearchJs = {};
for (const spec of config.proofreadSearches) {
  let found = [];
  const timed = timeMs(() => {
    found = searchLineNumsJs(bigProject.lines, spec.query, false);
  }, 1, 5);
  proofSearchJs[spec.name] = {
    ...timed,
    matched: found.length,
    first: found[0] ?? null,
    last: found.at(-1) ?? null,
  };
}
let syncCompact = null;
let syncPayloadBytes = 0;
const syncTimed = timeMs(() => {
  const compact = bigProject.lines.map((l) => ({
    line_num: l.line_num,
    name: l.name ?? null,
    message: l.message || '',
    trans_name: l.trans_name ?? null,
    trans_message: l.trans_message ?? null,
    is_translated: Boolean(l.is_translated),
    hidden: Boolean(l._hidden),
    human_locked: Boolean(l.human_locked),
    epub_img_src: l.epub_img_src ?? null,
  }));
  const text = JSON.stringify(compact);
  syncPayloadBytes = Buffer.byteLength(text);
}, 1, 5);
syncCompact = syncTimed;
report.js.proofreadSearch = {
  syncSerialize: { ...syncCompact, bytes: syncPayloadBytes },
  search: proofSearchJs,
};

// Proofread replace-all.
let jsReplaceSummary = null;
const jsReplaceSamples = [];
for (let w = 0; w < 1; w++) {
  const work = structuredClone(bigProject.lines);
  replaceAllLinesJs(work, config.proofreadReplace, false);
}
for (let i = 0; i < 5; i++) {
  const work = structuredClone(bigProject.lines);
  const t = performance.now();
  const res = replaceAllLinesJs(work, config.proofreadReplace, false);
  jsReplaceSamples.push(round3(performance.now() - t));
  let h = 0xcbf29ce484222325n;
  for (const line of work) {
    h = fnv1a(h, uint64Le(line.line_num));
    h = fnv1a(h, utf8Bytes(line.trans_message ?? ''));
    h = fnv1a(h, utf8Bytes(line.trans_name ?? ''));
  }
  jsReplaceSummary = { patches: res.patches.length, lockedSkipped: res.lockedSkipped, digest: hex64(h) };
}
report.js.proofreadReplaceAll = {
  medianMs: round3(median(jsReplaceSamples)),
  samplesMs: jsReplaceSamples,
  summary: jsReplaceSummary,
};

// Export entries (production fallback formatting), written for both runtimes.
const byFile = new Map();
for (const line of bigProject.lines) {
  if (!byFile.has(line.file)) byFile.set(line.file, []);
  byFile.get(line.file).push(line);
}
let exportEntries = [];
const exportFormatTimed = timeMs(() => {
  exportEntries = [];
  for (const [file, lines] of byFile) {
    const fn = `${file.replace(/\.(xhtml|html|json)$/i, '')}.json`;
    exportEntries.push({ path: fn, text: stringifyExportLines(lines, false) });
  }
}, 1, 3);
fs.writeFileSync(path.join(fixtureDir, 'export_entries.json'), JSON.stringify(exportEntries));
report.js.exportFormat = {
  ...exportFormatTimed,
  entries: exportEntries.length,
  bytes: exportEntries.reduce((s, e) => s + Buffer.byteLength(e.text), 0),
};

let jsZipBytes = 0;
const jsZipTimed = await timeMsAsync(async () => {
  const zip = new JSZip();
  for (const entry of exportEntries) zip.file(entry.path, entry.text);
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  jsZipBytes = bytes.length;
}, 1, 3);
report.js.packExportZip = {
  ...jsZipTimed,
  entries: exportEntries.length,
  zipBytes: jsZipBytes,
};

// Backup all projects ZIP (JS fallback: fetch each JSON, merge, zip).
let jsBackupBytes = 0;
const jsBackupTimed = await timeMsAsync(async () => {
  const prepared = backupAllJs(storageDir, manifest.projects);
  const zip = new JSZip();
  const used = new Set();
  for (const { spec, data } of prepared) {
    const safe = String(spec.name || spec.id).replace(/[^a-z0-9._-]/gi, '_').toLowerCase();
    let name = `${safe}_backup.copas`;
    let suffix = 2;
    while (used.has(name)) name = `${safe}_${suffix++}_backup.copas`;
    used.add(name);
    zip.file(name, data);
  }
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  jsBackupBytes = bytes.length;
}, 1, 3);
report.js.backupAllProjectsZip = {
  ...jsBackupTimed,
  projects: manifest.projects.length,
  zipBytes: jsBackupBytes,
};

// Rust native harness.
const rustBin = args['rust-bin']
  ? path.resolve(args['rust-bin'])
  : path.join(ROOT, 'src-tauri', 'target', 'release', 'examples', process.platform === 'win32' ? 'perf_runner.exe' : 'perf_runner');
if (fs.existsSync(rustBin)) {
  const res = spawnSync(rustBin, [fixtureDir], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) {
    console.error(res.stderr);
    throw new Error(`perf_runner failed with status ${res.status}`);
  }
  report.native = JSON.parse(res.stdout);
  report.nativeBinary = rustBin;
} else {
  report.nativeError = `Rust perf harness not found at ${rustBin}. Build: cd src-tauri && cargo build --release --example perf_runner`;
}

// Cross-check digests/counts when both sides ran.
if (report.native) {
  const n = report.native;
  const sameCounts = (a, b) => JSON.stringify(Object.fromEntries(Object.keys(a).sort().map((k) => [k, a[k]])))
    === JSON.stringify(Object.fromEntries(Object.keys(b).sort().map((k) => [k, b[k]])));
  report.parity = {
    qaMatches: report.js.runQaFull.matches === n.runQaFull.matches,
    qaCounts: sameCounts(report.js.runQaFull.counts, n.runQaFull.counts),
    qaDigest: report.js.runQaFull.digest === n.runQaFull.digest,
    replacePatches: report.js.proofreadReplaceAll.summary.patches === n.proofreadReplaceAll.summary.patches,
    replaceLocked: report.js.proofreadReplaceAll.summary.lockedSkipped === n.proofreadReplaceAll.summary.lockedSkipped,
    replaceDigest: report.js.proofreadReplaceAll.summary.digest === n.proofreadReplaceAll.summary.digest,
    scanEntries: report.js.scanProjectsMeta.info.entries === n.scanProjectsMeta.info.entries,
    salvageLines: report.js.salvageDamagedProject.info.lines === n.salvageDamagedProject.info.lines,
    proofreadSearch: Object.fromEntries(Object.entries(report.js.proofreadSearch.search).map(([k, v]) => [k, v.matched === n.proofreadSearch.search[k]?.matched])),
  };
}

const text = JSON.stringify(report, null, 2);
if (args.out) fs.writeFileSync(path.resolve(args.out), text);
console.log(text);
