// Behavior tests for src/advisor-review.ts (G7 advisor review per gelombang).
// Loads real TS modules in a VM sandbox (state, harness-state, agent-review and
// advisor-review) with a minimal DOM and injected complete(); never touches
// network, API keys or ai-client. Works both from scripts/ and from
// .verify-dist/polish/stage/ (prefers src/advisor-review.ts once integrated).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import vm from 'node:vm';

function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'src', 'state.ts'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Tidak menemukan root CopasTool dari ' + start);
}

const ROOT = findRepoRoot(import.meta.dirname);
let checks = 0;
let failures = 0;

function check(cond, message) {
  checks++;
  if (cond) console.log(`  PASS ${message}`);
  else {
    failures++;
    console.error(`  FAIL ${message}`);
  }
}

function section(title) {
  console.log(`\n== ${title} ==`);
}

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

async function waitFor(cond, timeoutMs = 1500, label = 'condition') {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timeout menunggu ' + label);
    await tick(10);
  }
}

// ---------------------------------------------------------------------------
// Minimal DOM mock (same pattern as scripts/test-harness-polish.mjs)
// ---------------------------------------------------------------------------
function makeElement(tag = 'div', ownerDoc = null) {
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    children: [],
    parentNode: null,
    style: { cssText: '' },
    dataset: {},
    attributes: {},
    textContent: '',
    hidden: false,
    disabled: false,
    open: false,
    checked: false,
    type: '',
    value: '',
    listeners: {},
    get isConnected() {
      return !!ownerDoc?.allElements?.includes(el) || el._mounted !== false;
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.parentNode.removeChild(child);
      this.children.push(child);
      child.parentNode = this;
      ownerDoc?.allElements?.push(child);
      return child;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
        else this.appendChild({ tagName: '#text', textContent: String(n), children: [], parentNode: this });
      }
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
      this._removed = true;
    },
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = String(v);
      }
    },
    getAttribute(k) {
      return k in this.attributes ? this.attributes[k] : (this.dataset[k] ?? null);
    },
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter(f => f !== fn);
    },
    dispatch(type, extra = {}) {
      for (const fn of [...(this.listeners[type] || [])]) fn({ type, target: this, ...extra });
    },
    click() {
      if (this.disabled) return;
      this.dispatch('click');
    },
    focus() {},
    contains(node) {
      if (node === this) return true;
      return this.children.some(c => c.contains ? c.contains(node) : c === node);
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentNode || null;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      walk(this, child => { if (matchesSelector(child, selector)) out.push(child); });
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    scrollHeight: 0,
    scrollTop: 0,
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._innerHTML || ''; },
    set(v) { this._innerHTML = String(v); if (v === '') this.children.length = 0; },
  });
  return el;
}

function walk(node, fn) {
  for (const c of [...(node.children || [])]) {
    fn(c);
    walk(c, fn);
  }
}

function matchesCompound(el, part) {
  if (!el || el.tagName === '#text') return false;
  const tokens = part.match(/([a-zA-Z0-9_-]+|\*|\[[^\]]+\]|\.[^\s.#:[\]]+|:not\([^)]+\))/g) || [];
  for (const t of tokens) {
    if (t === '*') continue;
    if (t.startsWith('.')) {
      if (!String(el.className || '').split(/\s+/).includes(t.slice(1))) return false;
    } else if (t.startsWith(':not(')) {
      if (matchesCompound(el, t.slice(5, -1))) return false;
    } else if (t.startsWith('[')) {
      const inner = t.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) {
        const key = inner.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        const val = el.dataset?.[key] ?? el.attributes?.[inner];
        if (val === undefined || val === null) return false;
      } else {
        const attr = inner.slice(0, eq).trim();
        const val = inner.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
        const key = attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        const actual = attr.startsWith('data-') ? el.dataset?.[key] : el.attributes?.[attr];
        if (String(actual) !== val) return false;
      }
    } else if (el.tagName !== t.toUpperCase()) {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  return selector.split(',').map(s => s.trim()).filter(Boolean).some(p => {
    const steps = p.split(/\s+/).filter(Boolean);
    if (!steps.length || !matchesCompound(el, steps[steps.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = steps.length - 2; i >= 0; i--) {
      while (cur && !matchesCompound(cur, steps[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

function makeDocument() {
  const byId = new Map();
  const body = makeElement('body');
  const doc = {
    body,
    allElements: [body],
    documentElement: makeElement('html'),
    createElement(tag) { return makeElement(tag, doc); },
    getElementById(id) {
      return byId.get(id) || doc.allElements.find(el => el.id === id) || null;
    },
    register(el) {
      if (el.id) byId.set(el.id, el);
      doc.allElements.push(el);
      body.appendChild(el);
      return el;
    },
    querySelector(sel) { return doc.allElements.filter(el => matchesSelector(el, sel))[0] || null; },
    querySelectorAll(sel) { return doc.allElements.filter(el => matchesSelector(el, sel)); },
    addEventListener() {},
    removeEventListener() {},
  };
  const gateArea = makeElement('div', doc);
  gateArea.id = 'agentGateArea';
  gateArea.style.display = 'none';
  gateArea.hidden = true;
  doc.register(gateArea);
  return doc;
}

// ---------------------------------------------------------------------------
// VM module loader
// ---------------------------------------------------------------------------
function resolveAdvisorFile() {
  const candidates = [
    path.join(ROOT, 'src', 'advisor-review.ts'),
    path.join(import.meta.dirname, 'advisor-review.ts'),
    path.join(ROOT, '.verify-dist', 'polish', 'stage', 'advisor-review.ts'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error('advisor-review.ts tidak ditemukan di src/ maupun stage/.');
}

function createRuntime(dom) {
  const modules = new Map();
  const loaded = [];
  const storage = new Map();
  const localStorage = {
    getItem: k => storage.get(k) ?? null,
    setItem: (k, v) => { storage.set(String(k), String(v)); },
    removeItem: k => { storage.delete(k); },
  };
  let autoSaveCalls = 0;
  let openChatHookCalls = 0;
  let fetchCalls = 0;

  const projectMock = {
    queueAutoSave() { autoSaveCalls++; },
    projectIsClosing: () => false,
    flushAutoSaveNow: async () => {},
  };
  const i18nMock = {
    getLang: () => 'id',
    t: (text, args) => String(text || '').replace(/\{(\w+)\}/g, (s, key) => String(args?.[key] ?? s)),
  };
  const overrides = new Map([
    ['./project', projectMock],
    ['./i18n', i18nMock],
    ['./ai-client', { __forbiddenAiClient: true }],
  ]);

  function load(name) {
    const clean = name.replace(/\.ts$/, '').replace(/^\.?\//, '');
    const overrideKey = './' + clean;
    if (overrides.has(overrideKey)) return overrides.get(overrideKey);
    if (modules.has(clean)) return modules.get(clean).exports;
    loaded.push(clean);

    const file = clean === 'advisor-review'
      ? resolveAdvisorFile()
      : path.join(ROOT, 'src', clean + '.ts');
    if (!fs.existsSync(file)) throw new Error('Modul TS tidak ditemukan: ' + file);
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} };
    modules.set(clean, mod);
    const requireFn = (id) => {
      if (id.startsWith('./') || id.startsWith('../')) {
        const resolved = path.posix.normalize(path.posix.join('src', path.posix.dirname(clean), id));
        return load(resolved.replace(/^src\//, ''));
      }
      throw new Error('Bare import tidak diizinkan dalam unit test: ' + id);
    };
    const sandbox = {
      exports: mod.exports,
      module: mod,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      Promise,
      Date,
      Math,
      JSON,
      Error,
      TypeError,
      Map,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      localStorage,
      document: dom,
      window: { addEventListener() {}, removeEventListener() {} },
      require: requireFn,
      globalThis: null,
      fetch: () => { fetchCalls++; throw new Error('fetch tidak boleh dipanggil advisor-review'); },
      alert() {},
      confirm: () => true,
      __cstlOpenChatForGate: () => { openChatHookCalls++; },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(js, sandbox, { filename: clean + '.ts' });
    modules.set(clean, mod);
    return mod.exports;
  }

  const stateMod = load('state');
  const advisorMod = load('advisor-review');
  const agentReviewMod = load('agent-review');

  return {
    state: stateMod.state,
    advisor: advisorMod,
    agentReview: agentReviewMod,
    loaded,
    getAutoSaveCalls: () => autoSaveCalls,
    getOpenChatHookCalls: () => openChatHookCalls,
    getFetchCalls: () => fetchCalls,
  };
}

function seedLines(rt, specs) {
  rt.state.lines = specs.map(s => ({
    line_num: s.num,
    file: 'test.scs',
    name: s.name ?? 'Aoi',
    message: s.message ?? '彼は知らないふりをした。',
    trans_name: s.trans_name ?? 'Aoi',
    trans_message: s.trans_message ?? '',
    is_translated: Boolean(s.trans_message),
    ...(s.human_locked ? { human_locked: true } : {}),
  }));
  rt.state.lineByNum = new Map(rt.state.lines.map(l => [l.line_num, l]));
  rt.state.currentProjectId = 'proj-advisor-test';
  rt.state.projectName = 'Uji Advisor';
  rt.state.glossaryText = 'Aoi -> Aoi (tetap)';
  rt.state.harness.needsReview = [];
  rt.state.harness.decisionLog = [];
}

const j = obj => JSON.stringify(obj);

async function main() {
  const dom = makeDocument();
  const rt = createRuntime(dom);
  const { state, advisor, agentReview } = rt;
  const gateArea = documentGetArea(dom);

  function documentGetArea(d) { return d.getElementById('agentGateArea'); }

  // 1. Pure parsing, aliases and schema filtering
  section('Parsing JSONL, alias field, dan validasi skema');
  {
    const text = [
      '```jsonl',
      '{"id":"a1","line_num":12,"category":"a","severity":"3","offending":"x","proposed":"y","reason":"salah"}',
      '{"text_index":"13","cat":"C","sev":1,"current":"kaku","fix":"lembut","issue":"minor"}',
      '{"line_num":14,"category":"E","severity":2,"offending":"x","proposed":"y"}',
      '{"line_num":15,"category":"B","severity":4,"offending":"x","proposed":"y"}',
      '{"line_num":16,"category":"B","severity":2,"offending":"sama","proposed":"sama"}',
      '{"line_num":0,"category":"B","severity":2,"offending":"a","proposed":"b"}',
      '{"line_num":17,"category":"B","severity":2,"offending":"","proposed":"b"}',
      '{"line_num":18,"category":"B","severity":2,"offending":"a",',
      '```',
    ].join('\n');
    const parsed = advisor.parseAdvisorFindings(text);
    check(parsed.rawCount === 8, `rawCount menghitung 8 objek (dapat ${parsed.rawCount})`);
    check(parsed.findings.length === 1 && parsed.findings[0].id === 'a1' && parsed.findings[0].severity === 3,
      'alias severity string & lowercase category dinormalisasi');
    const reasons = parsed.rejected.map(r => r.reason);
    check(reasons.includes('c_sev1_dropped'), 'kategori C severity 1 dibuang');
    check(reasons.includes('bad_category'), 'kategori E (redline) ditolak');
    check(reasons.includes('bad_severity'), 'severity di luar 1-3 ditolak');
    check(reasons.includes('no_change'), 'proposed == offending ditolak');
    check(reasons.includes('bad_line_num'), 'line_num 0 ditolak');
    check(reasons.includes('missing_field'), 'offending kosong ditolak');
    check(reasons.includes('bad_json') && parsed.rejected.some(r => r.detail?.includes('"a",')), 'baris JSON terpotong dilaporkan bad_json');

    const arr = advisor.parseAdvisorFindings('{"findings":[{"text_index":5,"current":"a","fix":"b","sev":2,"cat":"B"}]}');
    check(arr.findings.length === 1 && arr.findings[0].line_num === 5 && arr.findings[0].offending === 'a' && arr.findings[0].proposed === 'b',
      'format JSON {findings:[]} + alias text_index/current/fix diterima');
  }

  // 2. Priority sort & prompt construction
  section('Urutan prioritas dan prompt glosarium/style');
  {
    seedLines(rt, [
      { num: 10, trans_message: 'Dia pura-pura tidak tahu.' },
      { num: 11, trans_message: 'Aku pergi sekarang.', human_locked: true },
      { num: 12, trans_message: 'Hujan turun deras sekali malam ini.' },
    ]);
    const prompt = advisor.buildAdvisorPrompt({
      changedLines: [12, 10, 11, 10],
      glossary: 'GLOSS_UNIK_AOI',
      styleGuide: 'STYLE_UNIK_SANTAI',
    });
    check(prompt.includes('GLOSS_UNIK_AOI') && prompt.includes('STYLE_UNIK_SANTAI'), 'prompt memuat glosarium dan style guide');
    check(prompt.includes('"line_num":10') && prompt.includes('"line_num":12') && !prompt.includes('"line_num":11'),
      'prompt hanya memuat baris berubah non-locked dan terurut');
    check(prompt.includes('Tidak') === false && prompt.includes('human_locked'), 'prompt menjelaskan aturan human_locked');

    const mk = (id, sev, cat, line, conf = 0.5) => ({ id, severity: sev, category: cat, line_num: line, confidence: conf, offending: 'x', proposed: 'y', reason: 'r' });
    const sorted = advisor.sortAdvisorFindings([
      mk('c1', 2, 'C', 1),
      mk('b2', 2, 'B', 2, 0.9),
      mk('a1', 3, 'A', 9),
      mk('b1', 3, 'B', 3),
      mk('a2', 2, 'A', 4),
      mk('b0', 2, 'B', 1, 0.8),
    ]).map(f => f.id);
    assert.deepEqual(sorted, ['a1', 'b1', 'a2', 'b2', 'b0', 'c1']);
    check(true, 'prioritas severity 3>2>1, lalu A>B>C, lalu confidence, lalu line_num');
  }

  // 3. Mechanical gate: human_locked, stale, ambiguous, out_of_scope, dedupe
  section('Gate mekanis TS: human_locked, basi, ambigu, scope');
  {
    seedLines(rt, [
      { num: 20, trans_message: 'Dia tidak tahu apa-apa.' },
      { num: 21, trans_message: 'bukan bukan' },
      { num: 22, trans_message: 'Sudah terkunci pengguna.', human_locked: true },
      { num: 23, trans_message: 'Tidak dibahas advisor.' },
    ]);
    const jsonl = [
      { id: 'ok', line_num: 20, category: 'A', severity: 3, offending: 'tidak tahu', proposed: 'tidak mengerti', reason: 'ok' },
      { id: 'stale', line_num: 20, category: 'A', severity: 3, offending: 'pura-pura', proposed: 'berpura-pura', reason: 'basi' },
      { id: 'amb2', line_num: 21, category: 'B', severity: 2, offending: 'bukan', proposed: 'tak', reason: 'ambigu' },
      { id: 'lock', line_num: 22, category: 'A', severity: 3, offending: 'terkunci', proposed: 'terbuka', reason: 'lock' },
      { id: 'out', line_num: 23, category: 'B', severity: 2, offending: 'dibahas', proposed: 'direview', reason: 'out' },
      { id: 'unk', line_num: 99, category: 'B', severity: 2, offending: 'x', proposed: 'y', reason: 'unknown' },
      { id: 'dup', line_num: 20, category: 'A', severity: 2, offending: 'tidak tahu', proposed: 'tidak mengerti', reason: 'duplikat persis' },
    ].map(j).join('\n');

    let appliedArg = null;
    const p = advisor.runAdvisorReview({
      changedLines: [20, 21, 22, 99],
      complete: async () => jsonl,
      onApply: sel => { appliedArg = sel; return true; },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'), 1000, 'kartu advisor muncul');
    const card = gateArea.querySelector('.gate-advisor-review');
    const checksEls = card.querySelectorAll('.advisor-finding-check');
    check(checksEls.length === 1 && checksEls[0].dataset.findingId === 'ok',
      'hanya temuan valid unik non-locked dalam scope yang tampil (ok saja)');
    check(card.querySelector('.gate-desc')?.textContent.includes('Lolos cek teks'), 'kartu menjelaskan pemeriksaan yang dipakai');
    const rejectedRows = card.querySelectorAll('.advisor-rejected-item').map(el => el.textContent).join('\n');
    check(rejectedRows.includes('offending sudah tidak ada') && rejectedRows.includes('>1 kali') && rejectedRows.includes('human_locked'),
      'ringkasan alasan temuan dibuang tampil di kartu');

    card.querySelector('[data-advisor-action="apply"]').click();
    const res = await p;
    check(res.status === 'applied' && appliedArg?.length === 1 && appliedArg[0].id === 'ok', 'onApply menerima tepat 1 temuan valid');
    const rById = Object.fromEntries(res.rejected.map(r => [r.id || r.reason, r.reason]));
    check(rById.stale === 'stale(0)', 'temuan basi ditolak stale(0)');
    check(rById.amb2 === 'ambiguous(2)', `temuan multi-match ditolak ambiguous(2) (dapat ${rById.amb2})`);
    check(rById.lock === 'human_locked', 'temuan human_locked ditolak human_locked');
    check(rById.out === 'out_of_scope', 'temuan di luar changedLines ditolak out_of_scope');
    check(rById.unk === 'unknown_line', 'temuan line_num tak dikenal ditolak');
    check(rById.dup === 'duplicate', 'duplikat rentang yang sama dibuang');
    check(state.lineByNum.get(20).trans_message === 'Dia tidak tahu apa-apa.', 'modul tidak menulis trans_message sendiri');
    check(gateArea.querySelector('.gate-advisor-review') === null, 'kartu hilang setelah apply');
  }

  // 4. Priority order in card DOM + default selection + selection toggling + overlap
  section('Urutan DOM kartu, default severity >=2, dan overlap');
  {
    seedLines(rt, [
      { num: 30, trans_message: 'dia tidak tahu jalan pulang' },
      { num: 31, trans_message: 'kalimat agak kaku sekali' },
      { num: 32, trans_message: 'nama  Aoi muncul' },
    ]);
    const rows = [
      { id: 'low-b', line_num: 31, category: 'B', severity: 1, offending: 'agak', proposed: 'sedikit', reason: 'minor' },
      { id: 'sev3-b', line_num: 31, category: 'B', severity: 3, offending: 'kaku', proposed: 'kering', reason: 'kaku b' },
      { id: 'sev3-a', line_num: 30, category: 'A', severity: 3, offending: 'dia tidak tahu', proposed: 'ia mengerti', reason: 'makna salah' },
      { id: 'overlap', line_num: 30, category: 'B', severity: 2, offending: 'tidak tahu', proposed: 'tidak paham', reason: 'tumpang tindih' },
    ].map(j).join('\n');

    const p = advisor.runAdvisorReview({
      changedLines: [30, 31, 32],
      complete: async () => rows,
      onApply: sel => { globalThis.__lastSel = sel; return true; },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    const card = gateArea.querySelector('.gate-advisor-review');
    const cbs = card.querySelectorAll('.advisor-finding-check');
    check(cbs.map(c => c.dataset.findingId).join(',') === 'sev3-a,sev3-b,overlap,low-b',
      `checkbox terurut prioritas (dapat ${cbs.map(c => c.dataset.findingId).join(',')})`);
    check(cbs.map(c => c.checked).join(',') === 'true,true,true,false', 'default checked severity >=2 saja');

    // Uncheck sev3-a: overlap can now apply.
    cbs[0].checked = false;
    cbs[0].dispatch('change');
    card.querySelector('[data-advisor-action="apply"]').click();
    const res = await p;
    check(res.selected.map(f => f.id).join(',') === 'sev3-b,overlap',
      `setelah uncheck sev3-a, overlap terpilih diteruskan (dapat ${res.selected.map(f => f.id).join(',')})`);

    // Now both overlapping checked: higher priority wins, second skipped.
    const p2 = advisor.runAdvisorReview({
      changedLines: [30, 31],
      complete: async () => [
        { id: 'p1', line_num: 30, category: 'A', severity: 3, offending: 'dia tidak tahu', proposed: 'ia mengerti', reason: 'r1' },
        { id: 'p2', line_num: 30, category: 'B', severity: 2, offending: 'tidak tahu', proposed: 'paham', reason: 'r2' },
      ].map(j).join('\n'),
      onApply: sel => sel.map(f => f.id),
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    gateArea.querySelector('.gate-advisor-review [data-advisor-action="apply"]').click();
    const res2 = await p2;
    check(res2.status === 'applied' && res2.selected.map(f => f.id).join(',') === 'p1',
      'dua temuan overlap pada baris sama: prioritas tertinggi menang, sisanya tidak diteruskan');
    check(res2.rejected.some(r => r.id === 'p2' && r.reason === 'stale(0)'), 'overlap yang kalah dilaporkan stale(0)');
  }

  // 5. Revalidation at click time: stale after card shown, human_locked added, literal $&
  section('Revalidasi saat klik dan penggantian literal $&');
  {
    seedLines(rt, [
      { num: 40, trans_message: 'Harga buku sepuluh ribu.' },
      { num: 41, trans_message: 'Dia pergi ke pasar pagi ini.' },
      { num: 42, trans_message: 'Semua orang diam mendengarkan.' },
    ]);
    let received = null;
    const p = advisor.runAdvisorReview({
      changedLines: [40, 41, 42],
      complete: async () => [
        { id: 'a', line_num: 40, category: 'B', severity: 3, offending: 'sepuluh ribu', proposed: '$& harga', reason: 'literal $' },
        { id: 'b', line_num: 41, category: 'A', severity: 2, offending: 'ke pasar', proposed: 'ke toko', reason: 'sumber' },
        { id: 'c', line_num: 42, category: 'B', severity: 2, offending: 'mendengarkan', proposed: 'menyimak', reason: 'diksi' },
      ].map(j).join('\n'),
      onApply: sel => {
        received = sel;
        const { updates } = advisor.computeAdvisorUpdates(sel);
        for (const u of updates) state.lineByNum.get(u.num).trans_message = u.newText;
        return true;
      },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    // External edits happen while user reads the gate.
    state.lineByNum.get(41).trans_message = 'Dia sudah berangkat tadi.';
    state.lineByNum.get(42).human_locked = true;
    gateArea.querySelector('.gate-advisor-review [data-advisor-action="apply"]').click();
    const res = await p;
    check(res.status === 'applied' && received.length === 1 && received[0].id === 'a',
      'temuan yang jadi basi / human_locked setelah kartu tampil tidak diteruskan');
    check(state.lineByNum.get(40).trans_message === 'Harga buku $& harga.', 'proposed "$&" disisipkan literal, bukan pola replace');
    check(res.rejected.some(r => r.id === 'b' && r.reason === 'stale(0)') && res.rejected.some(r => r.id === 'c' && r.reason === 'human_locked'),
      'temuan gugur saat klik tercatat di rejected hasil akhir');

    // computeAdvisorUpdates returns one merged update per line.
    const merged = advisor.computeAdvisorUpdates([
      { id: 'm1', line_num: 40, category: 'B', severity: 3, offending: '$& harga', proposed: 'sepuluh ribu', reason: 'r' },
      { id: 'm2', line_num: 40, category: 'B', severity: 2, offending: 'Harga buku', proposed: 'Buku ini', reason: 'r2' },
    ]);
    check(merged.updates.length === 1 && merged.updates[0].newText === 'Buku ini sepuluh ribu.' && merged.applicable.length === 2,
      'computeAdvisorUpdates menggabungkan beberapa patch non-overlap menjadi satu newText per baris');
  }

  // 6. Coexistence with real mutation gate card + defer button
  section('Kartu advisor hidup berdampingan dengan kartu mutasi di #agentGateArea');
  {
    seedLines(rt, [{ num: 50, trans_message: 'Baris lima puluh.' }]);
    const mutPromise = agentReview.gateMutation(
      'editLines',
      Array.from({ length: 12 }, (_, i) => ({ num: 100 + i, oldText: 'lama', newText: 'baru' })),
      { threshold: 10, isCancelled: () => false },
    );
    await waitFor(() => gateArea.querySelector('.agent-mutation-card'), 1000, 'kartu mutasi muncul');
    const beforeMut = gateArea.querySelector('.agent-mutation-card');

    let deferOnApply = false;
    const advPromise = advisor.runAdvisorReview({
      changedLines: [50],
      complete: async () => j({ id: 'd1', line_num: 50, category: 'B', severity: 2, offending: 'lima puluh', proposed: '50', reason: 'angka' }),
      onApply: () => { deferOnApply = true; return true; },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    check(beforeMut.parentNode === gateArea && gateArea.querySelector('.gate-advisor-review').parentNode === gateArea,
      'kartu advisor dan kartu mutasi keduanya anak langsung #agentGateArea');
    check(gateArea.hidden === false && gateArea.style.display === 'flex', '#agentGateArea terlihat');
    check(rt.getOpenChatHookCalls() > 0, 'hook __cstlOpenChatForGate dipanggil');

    gateArea.querySelector('.gate-advisor-review [data-advisor-action="defer"]').click();
    const res = await advPromise;
    check(res.status === 'deferred' && res.selected.length === 0 && res.findings.length === 1, 'tombol defer mengembalikan status deferred + findings, selected kosong');
    check(deferOnApply === false, 'defer tidak memanggil onApply');
    check(gateArea.querySelector('.gate-advisor-review') === null && gateArea.querySelector('.agent-mutation-card') !== null,
      'menutup kartu advisor tidak menghapus kartu mutasi');
    check(gateArea.hidden === false && gateArea.style.display === 'flex', '#agentGateArea tetap terbuka karena kartu mutasi masih ada');

    const mutCard = gateArea.querySelector('.agent-mutation-card');
    const approveBtn = mutCard.querySelectorAll('button').find(b => b.textContent.startsWith('Terapkan ('));
    approveBtn.click();
    const approved = await mutPromise;
    check(approved === true, 'kartu mutasi tetap bisa disetujui normal setelah advisor selesai');
    // Remove answered mutation card immediately to test area hiding on advisor finish.
    mutCard.remove();
    gateArea.hidden = true;
    gateArea.style.display = 'none';
  }

  // 7. Full onApply -> real gateMutation (>10 lines) -> simulated batch apply
  section('Alur onApply melalui gate diff >10 baris nyata');
  {
    seedLines(rt, Array.from({ length: 12 }, (_, i) => ({
      num: 200 + i,
      trans_message: `Baris ${i} tidak tahu jalan.`,
    })));
    const p = advisor.runAdvisorReview({
      changedLines: Array.from({ length: 12 }, (_, i) => 200 + i),
      complete: async () => Array.from({ length: 12 }, (_, i) => j({
        id: `f${i}`, line_num: 200 + i, category: 'A', severity: 2,
        offending: 'tidak tahu', proposed: 'tidak mengerti', reason: 'makna',
      })).join('\n'),
      onApply: async selected => {
        const { updates } = advisor.computeAdvisorUpdates(selected);
        const ok = await agentReview.gateMutation('advisor', updates, { threshold: 10, isCancelled: () => false });
        if (!ok) return false;
        for (const u of updates) state.lineByNum.get(u.num).trans_message = u.newText;
        return true;
      },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    gateArea.querySelector('.gate-advisor-review [data-advisor-action="apply"]').click();
    await waitFor(() => gateArea.querySelector('.agent-mutation-card'), 1000, 'diff gate muncul dari onApply');
    check(state.lineByNum.get(200).trans_message === 'Baris 0 tidak tahu jalan.', 'belum ada perubahan sebelum diff gate disetujui');
    check(gateArea.querySelectorAll('.gate-card').length === 2, 'kartu advisor dan kartu diff gate tampil bersamaan tanpa saling menimpa');
    const diffCard = gateArea.querySelector('.agent-mutation-card');
    diffCard.querySelectorAll('button').find(b => b.textContent.startsWith('Terapkan (')).click();
    const res = await p;
    check(res.status === 'applied' && res.selected.length === 12, 'runAdvisorReview menyelesaikan status applied setelah diff gate disetujui');
    check(state.lineByNum.get(200).trans_message === 'Baris 0 tidak mengerti jalan.' && state.lineByNum.get(211).trans_message === 'Baris 11 tidak mengerti jalan.',
      'onApply menerapkan 12 baris perubahan');
    check(gateArea.querySelector('.gate-advisor-review') === null, 'kartu advisor bersih setelah diff gate selesai');
    diffCard.remove(); // cleanup immediate (agent-review defers 1.8s)
    gateArea.hidden = true;
    gateArea.style.display = 'none';
  }

  // 8. onApply returns false -> deferred, nothing applied
  {
    seedLines(rt, [{ num: 60, trans_message: 'teks asli enam puluh' }]);
    const p = advisor.runAdvisorReview({
      changedLines: [60],
      complete: async () => j({ line_num: 60, category: 'B', severity: 2, offending: 'asli', proposed: 'baru', reason: 'r' }),
      onApply: () => false,
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    gateArea.querySelector('.gate-advisor-review [data-advisor-action="apply"]').click();
    const res = await p;
    check(res.status === 'deferred' && state.lineByNum.get(60).trans_message === 'teks asli enam puluh',
      'onApply mengembalikan false -> status deferred, teks baris tidak berubah');
  }

  // 9. Cancellation matrix
  section('Pembatalan: sebelum complete, saat complete, saat gate terbuka, AbortSignal, ganti proyek');
  {
    seedLines(rt, [{ num: 70, trans_message: 'kalimat pembatalan uji' }]);
    const findingJson = j({ line_num: 70, category: 'B', severity: 2, offending: 'pembatalan', proposed: 'penghentian', reason: 'r' });

    // a) already cancelled
    let calls = 0;
    let r = await advisor.runAdvisorReview({
      changedLines: [70], isCancelled: () => true,
      complete: async () => { calls++; return findingJson; },
      onApply: () => { throw new Error('tidak boleh'); },
    });
    check(r.status === 'cancelled' && calls === 0, 'batal sebelum mulai: complete tidak dipanggil');

    // b) cancelled while complete is pending (complete resolves late, never unhandled)
    let cancelFlag = false;
    let releaseComplete;
    const slowComplete = new Promise(res => { releaseComplete = res; });
    const pCancelMid = advisor.runAdvisorReview({
      changedLines: [70], isCancelled: () => cancelFlag,
      complete: () => slowComplete,
      onApply: () => { throw new Error('tidak boleh'); },
      pollIntervalMs: 15,
    });
    await tick(20);
    cancelFlag = true;
    const midRes = await Promise.race([pCancelMid, tick(500).then(() => 'TIMEOUT')]);
    check(midRes !== 'TIMEOUT' && midRes.status === 'cancelled' && gateArea.querySelector('.gate-advisor-review') === null,
      'batal saat complete masih menunggu langsung resolve cancelled tanpa menunggu complete');
    releaseComplete(findingJson);
    await tick(20);

    // c) cancelled while card open via isCancelled predicate; other gate card preserved
    const otherCard = documentCreateSection(dom, 'gate-card gate-skill-approval');
    gateArea.appendChild(otherCard);
    let flagC = false;
    let onApplyCalled = false;
    const pC = advisor.runAdvisorReview({
      changedLines: [70], isCancelled: () => flagC,
      complete: async () => findingJson,
      onApply: () => { onApplyCalled = true; },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    check(advisor.getPendingAdvisorReviewCount() === 1, 'getPendingAdvisorReviewCount menghitung kartu aktif');
    flagC = true;
    const rC = await Promise.race([pC, tick(600).then(() => 'TIMEOUT')]);
    check(rC !== 'TIMEOUT' && rC.status === 'cancelled' && !onApplyCalled, 'Stop (isCancelled) menutup kartu dan resolve cancelled tanpa apply');
    check(gateArea.querySelector('.gate-advisor-review') === null && otherCard.parentNode === gateArea,
      'kartu gate lain tetap utuh saat advisor dibatalkan');

    // d) AbortSignal + external cancelPendingAdvisorReviews + project switch
    const ac = new AbortController();
    const pD = advisor.runAdvisorReview({
      changedLines: [70], signal: ac.signal,
      complete: async () => findingJson,
      onApply: () => { throw new Error('tidak boleh'); },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    ac.abort();
    const rD = await pD;
    check(rD.status === 'cancelled' && advisor.getPendingAdvisorReviewCount() === 0, 'AbortSignal membatalkan kartu terbuka');

    const pE = advisor.runAdvisorReview({
      changedLines: [70],
      complete: async () => findingJson,
      onApply: () => { throw new Error('tidak boleh'); },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    check(advisor.cancelPendingAdvisorReviews() === 1, 'cancelPendingAdvisorReviews menutup 1 kartu dan mengembalikan jumlah');
    const rE = await pE;
    check(rE.status === 'cancelled', 'cancelPendingAdvisorReviews resolve status cancelled');

    const pF = advisor.runAdvisorReview({
      changedLines: [70],
      complete: async () => findingJson,
      onApply: () => { throw new Error('tidak boleh'); },
      pollIntervalMs: 15,
    });
    await waitFor(() => gateArea.querySelector('.gate-advisor-review'));
    state.currentProjectId = 'proj-lain';
    const rF = await pF;
    check(rF.status === 'cancelled' && gateArea.querySelector('.gate-advisor-review') === null, 'pindah proyek membatalkan gate advisor milik proyek lama');
    state.currentProjectId = 'proj-advisor-test';
    otherCard.remove();
    check(gateArea.children.length === 0, 'semua kartu gate bersih setelah skenario batal');
  }

  // 10. Nonblocking modes (A/C)
  section('Mode nonblokir (Mode A/C): tanpa kartu gate blokir');
  {
    seedLines(rt, [
      { num: 80, trans_message: 'Dia tidak tahu apa-apa soal itu.' },
      { num: 81, trans_message: 'Kalimat kaku sekali disini.' },
    ]);
    const otherCard = documentCreateSection(dom, 'gate-card');
    gateArea.appendChild(otherCard);

    let nbArg = null;
    let applyCalled = false;
    const res = await advisor.runAdvisorReview({
      changedLines: [80, 81], nonblocking: true,
      complete: async () => [
        { id: 'nb2', line_num: 81, category: 'C', severity: 2, offending: 'kaku', proposed: 'alami', reason: 'gaya' },
        { id: 'nb3', line_num: 80, category: 'A', severity: 3, offending: 'tidak tahu', proposed: 'tak mengerti', reason: 'makna' },
      ].map(j).join('\n'),
      onNonblocking: (findings) => { nbArg = findings.map(f => f.id); },
      onApply: () => { applyCalled = true; },
      pollIntervalMs: 15,
    });
    check(res.status === 'nonblocking' && res.blocking === false && nbArg?.join(',') === 'nb3,nb2' && !applyCalled,
      'nonblocking memanggil onNonblocking dengan temuan terurut dan tidak memanggil onApply');
    check(gateArea.querySelector('.gate-advisor-review') === null && otherCard.parentNode === gateArea,
      'nonblocking tidak memasang kartu gate baru dan tidak menyentuh gate lain');
    otherCard.remove();

    // Default fallback into harness needsReview when onNonblocking omitted.
    const resDefault = await advisor.runAdvisorReview({
      changedLines: [80], nonblocking: true,
      complete: async () => j({ id: 'def1', line_num: 80, category: 'B', severity: 2, offending: 'apa-apa', proposed: 'sesuatu', reason: 'diksi' }),
      pollIntervalMs: 15,
    });
    const nr = state.harness.needsReview.find(x => x.kind === 'advisor');
    check(resDefault.status === 'nonblocking' && nr?.line_num === 80 && state.lineByNum.get(80).needs_review === true,
      'tanpa onNonblocking, temuan nonblokir masuk state.harness.needsReview dan menandai baris');
    await tick(20);
    check(rt.getAutoSaveCalls() > 0, 'needsReview / logDecision memicu queueAutoSave lewat harness-state');
  }

  // 11. Optional Python review pre bridge + fallback
  section('Integrasi review pre opsional dan fallback TS');
  {
    seedLines(rt, [
      { num: 90, trans_message: 'Dia memegang pedang panjang.' },
      { num: 91, trans_message: 'Dia membuka pintu perlahan.' },
    ]);
    const raw = [
      { id: 'k1', line_num: 90, category: 'B', severity: 2, offending: 'pedang panjang', proposed: 'katana panjang', reason: 'r1' },
      { id: 'k2', line_num: 91, category: 'B', severity: 2, offending: 'membuka pintu', proposed: 'membuka gerbang', reason: 'r2' },
      { id: 'lock-k', line_num: 90, category: 'B', severity: 3, offending: 'memegang', proposed: 'menggenggam', reason: 'r3' },
    ].map(j).join('\n');

    const res = await advisor.runAdvisorReview({
      changedLines: [90, 91], nonblocking: true,
      complete: async () => raw,
      reviewPre: async findings => {
        // Simulate Python review pre rejecting name_touch k1; k2 locks during gate.
        state.lineByNum.get(90).human_locked = true;
        return { acceptedIds: ['k1'], rejected: [{ id: 'k2', reason: 'name_touch' }] };
      },
      onNonblocking: () => {},
      pollIntervalMs: 15,
    });
    check(res.gateMode === 'python-review-pre' && res.findings.length === 0 && res.rejected.some(r => r.id === 'k2' && r.reason === 'review_pre:name_touch'),
      'verdict review pre diterapkan dan human_locked dicek ulang setelah review pre');

    state.lineByNum.get(90).human_locked = false;
    const resNull = await advisor.runAdvisorReview({
      changedLines: [90, 91], nonblocking: true,
      complete: async () => j({ id: 't1', line_num: 90, category: 'B', severity: 2, offending: 'pedang', proposed: 'gada', reason: 'x' }),
      reviewPre: async () => null,
      pollIntervalMs: 15,
    });
    check(resNull.gateMode === 'ts-fallback' && resNull.findings.length === 1, 'review pre mengembalikan null -> fallback TS gate jalan');

    const resThrow = await advisor.runAdvisorReview({
      changedLines: [90], nonblocking: true,
      complete: async () => j({ id: 't2', line_num: 90, category: 'B', severity: 2, offending: 'pedang', proposed: 'gada', reason: 'x' }),
      reviewPre: async () => { throw new Error('python tidak ditemukan'); },
      pollIntervalMs: 15,
    });
    check(resThrow.gateMode === 'ts-fallback' && resThrow.findings.length === 1, 'review pre melempar error (python absen) -> fallback TS gate jalan');
  }

  // 12. Disabled / empty / no card host
  section('Enabled toggle, baris kosong, respons kosong, tanpa #agentGateArea');
  {
    seedLines(rt, [{ num: 100, trans_message: 'baris normal seratus' }]);
    let calls = 0;
    const complete = async () => { calls++; return ''; };
    const rDis = await advisor.runAdvisorReview({ enabled: false, changedLines: [100], complete });
    check(rDis.status === 'disabled' && calls === 0, 'enabled:false mengembalikan disabled tanpa memanggil complete');

    const rNoLines = await advisor.runAdvisorReview({ changedLines: [], complete });
    check(rNoLines.status === 'empty' && calls === 0, 'changedLines kosong mengembalikan empty tanpa memanggil complete');

    const rEmptyOut = await advisor.runAdvisorReview({ changedLines: [100], complete });
    check(rEmptyOut.status === 'empty' && calls === 1 && gateArea.querySelector('.gate-advisor-review') === null,
      'model menjawab kosong -> status empty tanpa kartu gate');

    const savedArea = dom.getElementById('agentGateArea');
    dom.allElements = dom.allElements.filter(el => el !== savedArea);
    // Override getElementById temporarily for this check.
    const origGet = dom.getElementById.bind(dom);
    dom.getElementById = id => (id === 'agentGateArea' ? null : origGet(id));
    const rNoHost = await advisor.runAdvisorReview({
      changedLines: [100],
      complete: async () => j({ line_num: 100, category: 'B', severity: 2, offending: 'normal', proposed: 'wajar', reason: 'r' }),
      onApply: () => { throw new Error('tidak boleh auto-apply tanpa host'); },
      pollIntervalMs: 15,
    });
    check(rNoHost.status === 'deferred' && rNoHost.findings.length === 1, 'tanpa #agentGateArea resolve deferred aman (tidak pernah auto-apply)');
    dom.getElementById = origGet;
  }

  // 13. Model completion errors propagate (caller owns provider/abort error UI)
  section('Error dari complete diteruskan ke caller');
  {
    seedLines(rt, [{ num: 101, trans_message: 'baris seratus satu' }]);
    let caught = null;
    try {
      await advisor.runAdvisorReview({
        changedLines: [101],
        complete: async () => { throw new Error('quota habis'); },
      });
    } catch (e) { caught = e; }
    check(caught && caught.message === 'quota habis', 'error complete tidak ditelan diam-diam');
  }

  section('Tidak ada ketergantungan runtime pada ai-client / fetch');
  check(!rt.loaded.includes('ai-client'), 'ai-client tidak pernah dimuat oleh VM loader untuk advisor-review');
  check(rt.getFetchCalls() === 0, 'tidak ada pemanggilan fetch dari modul');

  console.log(`\n${checks - failures}/${checks} pemeriksaan lulus.`);
  if (failures > 0) process.exit(1);
}

function documentCreateSection(dom, cls) {
  const el = dom.createElement('section');
  el.className = cls;
  return el;
}

main().then(() => {
  // Allow agent-review's 1.8s answered-card cleanup timer to finish or exit cleanly.
  process.exit(failures > 0 ? 1 : 0);
}).catch(err => {
  console.error(err);
  process.exit(1);
});
