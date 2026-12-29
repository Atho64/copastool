// Behavior tests for harness polish: stop causes, scoped cancellation, retry
// backoff, gate resilience and human_locked safety. Runs real TS modules in a
// VM sandbox with a mock fetch and a minimal DOM (no network, no API keys).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
let checks = 0;
let failures = 0;

function check(cond, message) {
  checks++;
  if (cond) {
    console.log(`  PASS ${message}`);
  } else {
    failures++;
    console.error(`  FAIL ${message}`);
  }
}

function section(title) {
  console.log(`\n== ${title} ==`);
}

// ---------------------------------------------------------------------------
// Minimal DOM mock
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
    innerHTML: '',
    hidden: false,
    disabled: false,
    open: false,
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
        else this.appendChild(this._makeText(String(n)));
      }
    },
    _makeText(t) {
      return { tagName: '#text', textContent: t, children: [], parentNode: this };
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
    set innerHtmlSetter(_) {},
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
  // Handles tag, .class (multiple), [attr], [attr="val"], :not([attr])
  const tokens = part.match(/([a-zA-Z0-9_-]+|\*|\[[^\]]+\]|\.[^\s.#:[\]]+|:not\([^)]+\))/g) || [];
  for (const t of tokens) {
    if (t === '*') continue;
    if (t.startsWith('.')) {
      if (!String(el.className || '').split(/\s+/).includes(t.slice(1))) return false;
    } else if (t.startsWith(':not(')) {
      const inner = t.slice(5, -1);
      if (matchesCompound(el, inner)) return false;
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
  const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
  return parts.some(p => {
    const steps = p.split(/\s+/).filter(Boolean);
    if (!steps.length) return false;
    if (!matchesCompound(el, steps[steps.length - 1])) return false;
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
  doc.register(gateArea);
  const chatHistory = makeElement('div', doc);
  chatHistory.id = 'agentChatHistory';
  doc.register(chatHistory);
  return doc;
}

// ---------------------------------------------------------------------------
// VM module loader
// ---------------------------------------------------------------------------
function createRuntime(dom, { clock = Date, root } = {}) {
  const modules = new Map();
  const storage = new Map();
  const localStorage = {
    getItem: k => storage.get(k) ?? null,
    setItem: (k, v) => { storage.set(String(k), String(v)); },
    removeItem: k => { storage.delete(k); },
  };
  let fetchImpl = async () => { throw new Error('Fetch mock belum diset.'); };

  const renderMock = {
    pushUndoSnapshot() {},
    refreshWorkspaceFast() {},
    refreshAll() {},
    flashHint() {},
    renderPreviewRows() {},
    syncCheckboxUI() {},
  };
  const projectMock = {
    projectIsClosing: () => false,
    queueAutoSave() {},
    flushAutoSaveNow: async () => {},
    fetchProjectData: async () => ({}),
    openProject: async () => {},
    closeProject: async () => {},
    isProjectFile: name => /\.(copas|cstl)$/i.test(String(name)),
    stripProjectExt: name => String(name).replace(/\.(copas|cstl)$/i, ''),
    buildProjectPersistenceSnapshot: () => ({
      version: '0.1.16', projectName: state.projectName, projectType: 'json',
      glossary_text: state.glossaryText, lines: state.lines, source_lang: 'Japanese', target_lang: 'Indonesian',
    }),
  };
  const i18nMod = {
    getLang: () => 'id',
    t: (text, args) => String(text || '').replace(/\{(\w+)\}/g, (s, key) => String(args?.[key] ?? s)),
  };
  const overrides = new Map([
    ['./import-source', { importJsonFile: async () => {}, parsePluginFormat: () => null }],
    ['./storage-worker', { parseStoredProject: (b) => JSON.parse(new TextDecoder().decode(b)), stringifyAsync: async (o) => new TextEncoder().encode(JSON.stringify(o)), exportProjectAsync: async (o) => JSON.stringify(o) }],
    ['./epub-ruby', { stripRuby: s => s }],
    ['./i18n', i18nMod],
    ['./selection', { getDisplayOrderedLines: () => [], scrollPreviewToLine() {} }],
    ['./skills', {
      buildAgentSkillPromptSection: () => '',
      runAgentSkillTool: async () => 'Error: skill tool tidak tersedia dalam unit test.',
    }],
    ['./copas-skill-runtime', {
      runCopasCliTool: async () => 'Error: copas runtime tidak aktif dalam unit test.',
      readSkillFileForAgent: async () => 'Error: tidak tersedia',
      readSkillWorkFile: async () => 'Error: tidak tersedia',
      editSkillWorkFile: async () => 'Error: tidak tersedia',
      writeSkillWorkFile: async () => 'Error: tidak tersedia',
    }],
    ['./glossary', {
      parseGlossaryToMap: () => new Map(),
      mergeGlossaryEntries: () => ({ added: 0, updated: 0 }),
      formatGlossaryEntry: s => String(s),
      splitInlineGlossaryReply: text => ({ translation: text, glossary: '' }),
      renderGlossaryPreview() {},
    }],
    ['./render', renderMock],
    ['./project', projectMock],
    ['./vndb-anilist', {
      fetchVndbVnByName: async () => [], fetchVndbCharacters: async () => [],
      fetchAnilistMediaByName: async () => [], fetchAnilistMediaCharacters: async () => [],
      collectVndbGlossaryEntries: () => [], collectAnilistGlossaryEntries: () => [], applyVndbNameTranslations: () => 0,
    }],
    ['./native-harness', {
      nativeWriteStorageText: async () => true,
      nativeReadStorageText: async () => null,
      nativeDeleteStorageEntry: async () => true,
      nativeRunSkillTool: async () => null,
    }],
    ['./native-storage', { isTauri: () => true, getTauriNativeRoot: () => root }],
    ['./platform', { isAndroidPlatform: () => false }],
    ['./marked', { marked: { parse: t => t } }],
    ['./dompurify', { default: { sanitize: t => t } }],
  ]);

  function load(name) {
    const clean = name.replace(/\.ts$/, '');
    if (overrides.has('./' + clean)) return overrides.get('./' + clean);
    if (modules.has(clean)) return modules.get(clean);
    const file = path.join(ROOT, 'src', clean + '.ts');
    if (!fs.existsSync(file)) {
      const empty = {};
      modules.set(clean, empty);
      return empty;
    }
    const source = fs.readFileSync(file, 'utf8');
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} };
    modules.set(clean, mod.exports);
    const requireFn = (id) => {
      if (id.startsWith('./')) {
        const parentDir = path.posix.dirname(clean);
        const resolved = path.posix.normalize(path.posix.join(parentDir, id));
        return load(resolved);
      }
      if (id === 'marked' || id === 'dompurify') return overrides.get('./' + id);
      return {};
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
      Date: clock,
      Math,
      JSON,
      Error,
      Map,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      TypeError,
      DOMException,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Response,
      Request,
      Headers,
      AbortController,
      AbortSignal,
      fetch: (...args) => fetchImpl(...args),
      localStorage,
      document: dom,
      window: { addEventListener() {}, removeEventListener() {} },
      crypto: globalThis.crypto,
      performance: globalThis.performance,
      require: requireFn,
      structuredClone: globalThis.structuredClone,
      alert() {},
      confirm: () => true,
    };
    vm.runInNewContext(js, sandbox, { filename: clean + '.ts' });
    modules.set(clean, mod.exports);
    return mod.exports;
  }

  // Pre-load state so overrides can reference it.
  const stateMod = load('state');
  const state = stateMod.state;
  state.aiApiType = 'openai';
  state.aiApiKey = 'sk-secret-key-xyz';
  state.aiApiUrl = 'https://api.example.test/v1';
  state.aiModel = 'test-model';
  state.aiRpm = 0;
  state.aiMaxTokens = 8192;
  state.aiStreaming = true;
  state.aiRetryMaxAttempts = 3;
  state.aiRequestTimeoutMs = 120000;
  const initialAgentMaxTurns = state.agentMaxTurns;
  state.agentMaxTurns = 0;
  state.currentProjectId = 'proj_test.copas';
  state.projectName = 'Test Project';
  state.harness.decisionLog.length = 0;

  return {
    load,
    state,
    ui: stateMod.ui || null,
    setFetch: fn => { fetchImpl = fn; },
    localStorage,
    initialAgentMaxTurns,
  };
}

function makeLines(state, count = 5) {
  const lines = Array.from({ length: count }, (_, i) => ({
    line_num: i + 1, name: 'Mio', message: `JP line ${i + 1}`,
    trans_name: '', trans_message: '', is_translated: false, file: 'script.txt',
  }));
  state.lines = lines;
  state.lineByNum = new Map(lines.map(l => [l.line_num, l]));
  return lines;
}

function sseResponse(events) {
  const body = events.map(e => e === '[DONE]' ? 'data: [DONE]' : `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
async function main() {
  section('Backoff primitives');
  const dom = makeDocument();
  const rt = createRuntime(dom);
  const aiClient = rt.load('ai-client');
  const agentStop = rt.load('agent-stop');
  const state = rt.state;
  const uiObj = (rt.load('state').ui) || {};
  Object.assign(state, {});

  section('Agent Max Turns default');
  {
    const turns = rt.load('agent-max-turns');
    check(turns.DEFAULT_AGENT_MAX_TURNS === 0, 'default Agent Max Turns is 0 (unlimited)');
    check(rt.initialAgentMaxTurns === 0, `fresh state defaults to 0/unlimited (got ${rt.initialAgentMaxTurns})`);
    check(turns.normalizeAgentMaxTurns(undefined) === 0, 'missing stored Agent Max Turns resolves to 0/unlimited');
    check(turns.resolveStoredAgentMaxTurns(10, undefined) === 0,
      'legacy stored 10 without migration marker becomes 0/unlimited');
    check(turns.resolveStoredAgentMaxTurns(10, true) === 10,
      'deliberate 10 after migration is respected');
    check(turns.resolveStoredAgentMaxTurns(20, undefined) === 20,
      'stored positive limit other than legacy default is respected');
    check(turns.normalizeAgentMaxTurns(3) === 3 && turns.normalizeAgentMaxTurns(999) === 999,
      'positive Agent Max Turns limits stay valid');
  }


  check(aiClient.backoffDelayMs(1, null, () => 0) === 1500, 'backoff attempt 1 lower bound = 1500 ms');
  check(aiClient.backoffDelayMs(2, null, () => 0) === 3000, 'backoff attempt 2 doubles base');
  check(aiClient.backoffDelayMs(1, null, () => 0.5) === 1875, 'jitter factor 1.25 stays inside 1..1.5');
  check(aiClient.backoffDelayMs(20, null, () => 0) === 30000, 'backoff capped at 30s max');
  check(aiClient.backoffDelayMs(2, 90000, () => 0) === 60000, 'Retry-After honored and capped at 60s');

  section('Transport stream rules');
  {
    const env = createRuntime(makeDocument());
    const api = env.load('ai-client');
    const headers = { 'content-type': 'text/event-stream' };
    const invalid = '1. [N] Pagi.\n2. [N] Sisa です.\n';
    const clean = '1. [N] Pagi.\n2. [N] Sampai jumpa.\n';
    const event = content => ({ choices: [{ delta: { content } }] });
    const rules = { format: 'numbered', useDialogueTags: true };
    let cancelled = 0;
    const sent = [];
    env.setFetch(async (_url, opts) => {
      sent.push(JSON.parse(opts.body).messages);
      if (sent.length === 2) return sseResponse([event(clean), '[DONE]']);
      const bytes = new TextEncoder().encode(`data: ${JSON.stringify(event(invalid))}\n\n`);
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes); },
        cancel() { cancelled++; },
      }), { headers });
    });
    const shown = [];
    const retries = [];
    const out = await api.chatCompletionText('Terjemahkan dua baris.', {
      translationRules: rules, disableCache: true, idleTimeoutMs: 1000,
      onDelta: (_delta, full) => shown.push(full),
      onRetry: info => retries.push(info),
    }).catch(error => { throw new Error(`Stream recovery failed: ${retries.map(info => info.reason).join('; ')}`, { cause: error }); });
    check(out.trim() === clean.trim() && cancelled === 1 && sent.length === 2 && retries.length === 1
      && sent[1][0].content === sent[0][0].content && sent[1][1].content.includes('#2')
      && !shown.some(text => text.includes('です')),
      'invalid second line cancels open reader; clean retry uses original input plus correction');
    sent.length = 0;
    env.setFetch(async (_url, opts) => {
      sent.push(JSON.parse(opts.body));
      return sseResponse([event(invalid), '[DONE]']);
    });
    await assert.rejects(api.chatCompletionText('Masih salah', { translationRules: rules, disableCache: true }),
      { name: 'StreamRuleViolationError' });
    check(sent.length === 3, 'translation rule failures get at most two retries');
    const allowed = await api.chatCompletionText('Istilah diizinkan', {
      translationRules: { ...rules, exceptions: { allowTerms: ['です'] } }, disableCache: true,
    });
    check(allowed.includes('です'), 'configured terms pass transport validation');
  }

  section('Scoped abort isolation');
  {
    const started = Promise.withResolvers();
    const pending = [];
    rt.setFetch((_url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      const isAuto = JSON.parse(opts.body).messages.at(-1).content === 'auto';
      if (pending.length === 1) started.resolve();
      pending.push({
        isAuto,
        resolve: () => {
          resolve(sseResponse([
            { choices: [{ delta: { content: isAuto ? 'OK auto' : 'OK chat' }, finish_reason: 'stop' }] },
            '[DONE]',
          ]));
        },
      });
    }));
    const chatP = aiClient.chatCompletion([{ role: 'user', content: 'chat' }], { scope: 'chat' });
    const autoP = aiClient.chatCompletion([{ role: 'user', content: 'auto' }], { scope: 'auto-translate' }).then(
      v => ({ ok: true, v }), e => ({ ok: false, name: e.name, reason: e.reason }),
    );
    await started.promise;
    check(pending.length === 2, 'both scoped requests are in flight');
    const abortedAuto = aiClient.abortActiveRequests('auto-translate');
    const autoRes = await autoP;
    check(abortedAuto === 1 && autoRes.ok === false && autoRes.reason === 'user', 'Stop in auto-translate scope aborts only auto-translate request');
    pending.find(p => !p.isAuto).resolve();
    const chatText = await chatP;
    check(chatText === 'OK chat', 'chat request in chat scope survives auto-translate Stop');
  }

  section('Retry backoff and error classification');
  {
    let calls = 0;
    const retryInfos = [];
    const sleeps = [];
    rt.setFetch(async () => {
      calls++;
      if (calls <= 2) {
        return new Response('busy', { status: 503, headers: { 'retry-after': '2' } });
      }
      return sseResponse([{ choices: [{ delta: { content: 'pulih' }, finish_reason: 'stop' }] }, '[DONE]']);
    });
    const text = await aiClient.chatCompletionText('hello', {
      scope: 'chat',
      sleep: async ms => { sleeps.push(ms); },
      onRetry: info => retryInfos.push(info),
    });
    check(text === 'pulih' && calls === 3, '503 twice then 200 recovers after 2 retries (3 network calls)');
    check(sleeps.length === 2 && sleeps[0] === 2000 && sleeps[1] === 2000, 'Retry-After header drives exact backoff delay');
    check(retryInfos.length === 2 && retryInfos[0].attempt === 1 && retryInfos[1].attempt === 2 && retryInfos[0].maxRetries === 2,
      'onRetry callback exposes attempt count and max retries');

    // Exponential growth without Retry-After.
    calls = 0; sleeps.length = 0;
    rt.setFetch(async () => {
      calls++;
      if (calls <= 3) return new Response('err', { status: 502 });
      return sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, '[DONE]']);
    });
    const origRandom = Math.random;
    Math.random = () => 0; // deterministic jitter floor for assertion
    try {
      await aiClient.chatCompletionText('hello', { scope: 'chat', disableCache: true, maxAttempts: 4, sleep: async ms => { sleeps.push(ms); } });
    } finally { Math.random = origRandom; }
    check(sleeps.length === 3 && sleeps[0] === 1500 && sleeps[1] === 3000 && sleeps[2] === 6000, 'sleeps follow exponential backoff 1.5s -> 3s -> 6s');

    // Permanent 400 never retries on same key.
    calls = 0;
    rt.setFetch(async () => { calls++; return new Response('bad request body', { status: 400 }); });
    let err400 = null;
    try { await aiClient.chatCompletionText('bad', { scope: 'chat', sleep: async () => {} }); } catch (e) { err400 = e; }
    check(calls === 1 && err400?.status === 400, 'HTTP 400 is not retried on the same key');

    // 401 rotates to backup key without retrying 401 on primary.
    calls = 0;
    const modelsSeen = [];
    state.aiBackupKeys = 'sk-backup-key-2|https://api2.example.test/v1|backup-model';
    rt.setFetch(async (_u, opts) => {
      calls++;
      const body = JSON.parse(opts.body);
      modelsSeen.push(body.model);
      if (body.model === 'test-model') return new Response('unauthorized', { status: 401 });
      return sseResponse([{ choices: [{ delta: { content: 'backup ok' }, finish_reason: 'stop' }] }, '[DONE]']);
    });
    const fallbacks = [];
    const text401 = await aiClient.chatCompletionText('hi', { scope: 'chat', onFallback: i => fallbacks.push(i) });
    state.aiBackupKeys = '';
    check(text401 === 'backup ok' && calls === 2 && modelsSeen[0] === 'test-model' && modelsSeen[1] === 'backup-model',
      'HTTP 401 rotates once to backup model/key without retrying bad key');
    check(fallbacks.length === 1 && fallbacks[0].fromModel === 'test-model' && fallbacks[0].toModel === 'backup-model',
      'onFallback callback reports model switch from/to');

    // Non-numeric provider error code rate_limit_exceeded inside HTTP 200 JSON is retryable.
    calls = 0;
    rt.setFetch(async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'too fast' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return sseResponse([{ choices: [{ delta: { content: 'rate ok' }, finish_reason: 'stop' }] }, '[DONE]']);
    });
    const rateText = await aiClient.chatCompletionText('rl', { scope: 'chat', sleep: async () => {} });
    check(rateText === 'rate ok' && calls === 2, 'provider error code rate_limit_exceeded is classified transient and retried');

    // Abort during backoff cancels promptly without starting another request.
    calls = 0;
    rt.setFetch(async () => { calls++; return new Response('err', { status: 503 }); });
    const slowP = aiClient.chatCompletionText('slow', { scope: 'chat', maxAttempts: 5 }).then(
      () => 'resolved', e => ({ name: e.name, reason: e.reason }),
    );
    await new Promise(r => setTimeout(r, 30));
    aiClient.abortActiveRequests('chat');
    const cancelledBackoff = await Promise.race([
      slowP,
      new Promise(r => setTimeout(() => r({ timeout: true }), 1500)),
    ]);
    check(cancelledBackoff?.name === 'AiAbortError' && cancelledBackoff.reason === 'user' && calls === 1,
      'Stop during backoff cancels delay promptly without extra network calls');
  }

  section('Response cache and provider usage');
  {
    let now = Date.now(), disk = '', calls = 0;
    class Clock extends Date { static now() { return now; } }
    const written = Promise.withResolvers();
    const root = { getDirectoryHandle: async () => ({
      getFileHandle: async () => ({
        getFile: async () => ({ text: async () => disk }),
        createWritable: async () => ({ write: async text => { disk = text; }, close: async () => written.resolve() }),
      }),
      removeEntry: async () => { disk = ''; },
    }) };
    const make = () => createRuntime(makeDocument(), { clock: Clock, root });
    const env = make();
    const api = env.load('ai-client'), cache = env.load('ai-cache');
    cache.setAiCacheSettings({ ttlHours: 1 });
    const prompt = [{ role: 'user', content: 'private prompt' }];
    const args = { updates: [{ num: 1, trans_message: 'Usulan' }] };
    const opts = { disableStreaming: true, tools: [{ name: 'applyTranslations', description: 'apply', parameters: {} }] };
    const request = () => api.chatCompletionStructured(prompt, opts);
    let finish = 'tool_calls', text = 'Tinjau';
    env.setFetch(async () => {
      calls++;
      return Response.json({
        choices: [{ finish_reason: finish, message: { content: text, tool_calls: [
          { id: 't1', type: 'function', function: { name: 'applyTranslations', arguments: JSON.stringify(args) } },
        ] } }],
        usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 750 }, completion_tokens: 12 },
      });
    });
    const start = performance.now();
    const first = await request(), mid = performance.now();
    const second = await request(), end = performance.now();
    check(calls === 1 && second.fromCache && first.text === second.text && JSON.stringify(first.toolCalls) === JSON.stringify(second.toolCalls),
      `identical text + tools: 2 calls, ${calls} fetch, miss ${(mid-start).toFixed(2)} ms, hit ${(end-mid).toFixed(2)} ms`);
    check(cache.computeCacheHitRatePct(first.usage.inputTokens, first.usage.cachedInputTokens) === 75 && !second.usage,
      '750/1000 cached prompt tokens = 75%, no double counting on local hit');
    const line = makeLines(env.state, 1)[0];
    Object.assign(line, { human_locked: true, trans_message: 'Manual' });
    const result = await env.load('ai-agent').executeTool(second.toolCalls[0].name, second.toolCalls[0].arguments);
    check(line.trans_message === 'Manual' && result.includes('human_locked'), 'cached mutation rechecks human_locked');
    second.toolCalls[0].arguments.updates[0].trans_message = 'mutated';
    check((await request()).toolCalls[0].arguments.updates[0].trans_message === 'Usulan', 'hit returns isolated arguments');
    await written.promise;
    check(!disk.includes('private prompt') && !disk.includes(env.state.aiApiKey) && disk.includes('Usulan'), 'no prompt or key in storage');
    const reopened = make();
    check((await reopened.load('ai-client').chatCompletionStructured(prompt, opts)).fromCache, 'persistent cache survives restart');
    env.state.aiTemperature = 0.123; await request();
    env.state.aiModel = 'new-model'; await request();
    prompt[0].content = 'other'; await request();
    prompt.unshift({ role: 'assistant', content: '', _nativeToolCalls: first.toolCalls }); await request();
    first.toolCalls[0].arguments.updates[0].trans_message = 'other'; await request();
    check(calls === 6, 'model, parameters, prompt and native tool arguments invalidate the key');
    now += 3600000; await request();
    check(calls === 7, 'TTL expires at one hour');
    await cache.clearAiCache();
    check(!disk && !(await request()).fromCache && calls === 8, 'clear removes memory and disk entry');
    cache.setAiCacheSettings({ enabled: false });
    await request(); await request();
    check(calls === 10, 'disabled cache bypasses existing entry');
    cache.setAiCacheSettings({ enabled: true });
    prompt[0].content = 'skip';
    for (const [reason, output] of [['length', 'terpotong'], ['stop', env.state.aiApiKey], ['stop', 'x'.repeat(524288)]]) {
      finish = reason; text = output;
      await request();
      check(!(await request()).fromCache, `excluded response: ${reason}, ${output.length} chars`);
    }
    const logged = [];
    env.setFetch(async () => new Response(env.state.aiApiKey, { status: 401 }));
    await assert.rejects(api.chatCompletionText('error', { log: (...parts) => logged.push(parts) }), e => e.status === 401);
    check(!JSON.stringify(logged).includes(env.state.aiApiKey), 'provider error echo redacted in project log');
  }

  section('Per-role requests and cross-provider fallback');
  {
    const env = createRuntime(makeDocument());
    env.localStorage.setItem('cstl_api_profiles', JSON.stringify({
      Bulk: { aiApiType: 'openai', aiApiKey: 'bulktest-key', aiApiUrl: 'https://bulk.test/v1', aiModel: 'bulk', aiTemperature: 0.2 },
      Advisor: { aiApiType: 'anthropic', aiApiKey: 'reviewtest-key', aiApiUrl: 'https://api.anthropic.com/v1', aiModel: 'advisor', aiTemperature: 0.8 },
      Reserve: { aiApiType: 'gemini', aiApiKey: 'reservetest-key', aiApiUrl: 'https://gemini.test/v1beta', aiModel: 'gemini-reserve', aiTemperature: 0.4 },
    }));
    const roles = env.load('model-roles');
    roles.setModelRoleTargets('translate', ['Bulk', 'Reserve']);
    roles.setModelRoleTargets('review', ['Advisor']);
    const api = env.load('ai-client');
    const config = { disableCache: true, disableStreaming: true };
    const seen = [];
    let failure = 0;
    env.setFetch(async (url, opts) => {
      const body = JSON.parse(opts.body);
      seen.push({ url, body });
      if (url.includes('bulk.test')) {
        if (failure) return Response.json({ error: { code: failure === 429 ? 'insufficient_quota' : 'invalid_request' } }, { status: failure });
        return Response.json({ choices: [{ message: { content: 'terjemahan' }, finish_reason: 'stop' }] });
      }
      if (url.includes('anthropic.com')) return Response.json({ content: [{ type: 'text', text: 'review' }], stop_reason: 'end_turn' });
      return Response.json({ candidates: [{ content: { parts: [{ text: 'cadangan' }] }, finishReason: 'STOP' }] });
    });
    const results = await Promise.all([
      api.chatCompletionText('b', { ...config, role: 'translate' }),
      api.chatCompletionText('r', { ...config, role: 'review' }),
    ]);
    check(results.join() === 'terjemahan,review' && seen.find(e => e.body.model === 'bulk')?.body.temperature === 0.2
      && seen.find(e => e.body.model === 'advisor')?.body.temperature === 0.8 && env.state.aiModel === 'test-model',
    'concurrent translate/review use independent provider, model and temperature');
    const fallback = [];
    failure = 429;
    const history = [
      { role: 'system', content: 'Stable system instructions' },
      { role: 'user', content: 'Continue' },
      { role: 'assistant', content: '', _nativeToolCalls: [{ id: 't1', name: 'getLines', arguments: {} }] },
      { role: 'user', content: 'Line content', _toolCallId: 't1', _toolName: 'getLines' },
    ];
    check(await api.chatCompletion(history, { ...config, role: 'translate', onFallback: f => fallback.push(f) }) === 'cadangan'
      && seen.length === 4 && fallback[0]?.fromProvider === 'openai' && fallback[0]?.toProvider === 'gemini'
      && seen.at(-1).body.generationConfig.temperature === 0.4
      && seen.at(-1).body.contents[2].parts[0].functionResponse.response.result === 'Line content',
    'quota switches once to Gemini, preserving prior tool results and route settings');
    failure = 401;
    check(await api.chatCompletionText('auth', { ...config, role: 'translate' }) === 'cadangan' && seen.length === 6,
      'auth failure rotates without retrying the rejected key');
    failure = 400;
    await assert.rejects(api.chatCompletionText('invalid', { ...config, role: 'translate' }), e => e.status === 400);
    check(seen.length === 7 && fallback.length === 1, 'invalid request stops instead of switching provider');
  }

  section('Agent stop reasons and loop safety');
  const aiAgent = rt.load('ai-agent');
  const translationWriter = rt.load('translate');
  void translationWriter;
  makeLines(state, 10);

  const runAgent = async (prompt, mockStructured) => {
    const original = aiClient.chatCompletionStructured;
    if (mockStructured) aiClient.chatCompletionStructured = mockStructured;
    const updates = [];
    try {
      const summary = await aiAgent.sendAgentMessage(prompt, (msg, role, meta) => updates.push({ msg, role, meta }));
      return { summary, updates };
    } finally {
      aiClient.chatCompletionStructured = original;
    }
  };

  {
    // 1. Completed normal reply.
    aiAgent.chatHistory.length = 0;
    const r = await runAgent('hai', async () => ({ text: 'Jawaban normal.', toolCalls: [], finishReason: 'stop' }));
    check(r.summary.reason === 'completed' && r.summary.message === 'Selesai.', 'normal final reply yields reason completed');

    // 2. Timeout is reported as idle_timeout, not user cancel.
    state.aiRequestTimeoutMs = 40;
    state.aiRetryMaxAttempts = 1;
    rt.setFetch((_u, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }));
    aiAgent.chatHistory.length = 0;
    const to = await runAgent('lambat').catch(e => ({ summary: { reason: 'threw', detail: e.message }, updates: [] }));
    check(to.summary.reason === 'idle_timeout' && to.summary.message.includes('timeout provider') && !to.summary.message.startsWith('Dihentikan oleh pengguna'),
      `idle timeout classified as idle_timeout, not user cancel (got ${to.summary.reason})`);
    state.aiRequestTimeoutMs = 120000;
    state.aiRetryMaxAttempts = 3;

    // 3. Token limit with partial text is not treated as completed reply.
    aiAgent.chatHistory.length = 0;
    const tl = await runAgent('panjang', async () => ({ text: 'Kalimat yang belum selesai', toolCalls: [], finishReason: 'length' }));
    check(tl.summary.reason === 'token_limit' && tl.summary.message.includes('Max Output Tokens'),
      'finish_reason length with partial prose yields token_limit reason');

    // 4. Truncated native tool args never execute and stop at malformed_limit.
    aiAgent.chatHistory.length = 0;
    makeLines(state, 10);
    let toolExecuted = 0;
    const rBadArgs = await runAgent('edit', async () => ({
      text: '',
      toolCalls: [{ id: 'c1', name: 'applyTranslations', arguments: {}, argumentsInvalid: true }],
      finishReason: 'length',
    }));
    check(toolExecuted === 0 && rBadArgs.summary.reason === 'malformed_limit',
      `invalid/truncated tool args never loop forever (reason ${rBadArgs.summary.reason}, ${rBadArgs.summary.loopCount} loops)`);
    check(state.lines.every(l => !l.trans_message), 'no project lines modified by truncated tool arguments');

    // 5. Malformed text tool calls cap at 3 with agentMaxTurns=0 (unlimited).
    aiAgent.chatHistory.length = 0;
    state.agentMaxTurns = 0;
    let malformedCalls = 0;
    const rMal = await runAgent('mal', async () => { malformedCalls++; return { text: '{"tool_calls": [', toolCalls: [] }; });
    check(rMal.summary.reason === 'malformed_limit' && malformedCalls === 3,
      `unbounded agentMaxTurns still caps malformed tool calls at 3 (got ${malformedCalls})`);

    // 6. Iteration limit.
    aiAgent.chatHistory.length = 0;
    state.agentMaxTurns = 3;
    const rIt = await runAgent('iter', async () => ({ text: '', toolCalls: [{ name: 'getGlossary', arguments: {} }] }));
    state.agentMaxTurns = 0;
    check(rIt.summary.reason === 'iteration_limit' && rIt.summary.message.includes('batas 3 giliran'),
      'agentMaxTurns=3 yields iteration_limit reason with actionable message');

    // 7. User cancel via scoped abort during run yields user_cancelled.
    aiAgent.chatHistory.length = 0;
    const userCancelP = (async () => {
      const orig = aiClient.chatCompletionStructured;
      aiClient.chatCompletionStructured = async (_msgs, opts) => {
        // Simulate provider request aborted by user pressing Stop on chat scope.
        void opts;
        aiClient.abortActiveRequests('chat');
        throw new aiClient.AiAbortError('user');
      };
      try {
        return await aiAgent.sendAgentMessage('henti', () => {});
      } finally {
        aiClient.chatCompletionStructured = orig;
      }
    })();
    const uc = await userCancelP;
    check(uc.reason === 'user_cancelled' && uc.message === 'Dihentikan oleh pengguna.',
      'scoped chat Stop yields user_cancelled reason (not mislabelled as error or silent)');

    // 8. Cross-scope abort during agent run does NOT stop the agent.
    aiAgent.chatHistory.length = 0;
    let rounds = 0;
    const cross = await runAgent('lintas', async () => {
      rounds++;
      if (rounds === 1) {
        aiClient.abortActiveRequests('auto-translate');
        return { text: '', toolCalls: [{ name: 'getGlossary', arguments: {} }] };
      }
      return { text: 'Tetap jalan sampai selesai.', toolCalls: [], finishReason: 'stop' };
    });
    check(cross.summary.reason === 'completed' && cross.updates.some(u => u.msg === 'Tetap jalan sampai selesai.'),
      'abortActiveRequests(auto-translate) mid-chat does not stop chat agent');

    // 9. Content block reason reported explicitly.
    aiAgent.chatHistory.length = 0;
    const cb = await runAgent('blok', async () => { throw new aiClient.AiEmptyResponseError('content_filter'); });
    check(cb.summary.reason === 'content_block' && cb.summary.message.includes('memblokir jawaban'),
      'content_filter empty response yields content_block reason');

    const stopLogs = state.harness.decisionLog.filter(d => d.type === 'agent_stop');
    check(stopLogs.length >= 5 && stopLogs.every(d => d.data?.reason), 'abnormal stops recorded in harness decisionLog with reason code');
  }

  section('Stop actions and native tool pairing');
  {
    const env = createRuntime(makeDocument());
    const agent = env.load('ai-agent');
    const api = env.load('ai-client');
    const requests = [];
    const updates = () => {};
    api.chatCompletionStructured = async messages => {
      requests.push(JSON.parse(JSON.stringify(messages)));
      if (requests.length === 1) {
        return { text: '', toolCalls: [
          { name: 'getGlossary', id: 'known', arguments: {} },
          { name: 'getProjectStats', arguments: {} },
        ] };
      }
      if (requests.length === 2) throw new api.ApiHttpError(503, 'Unavailable');
      return { text: 'Lanjut tanpa mengulang tool.', toolCalls: [], finishReason: 'stop' };
    };
    const stop = await agent.sendAgentMessage('Periksa glosarium', updates);
    check(stop.action === 'retry' && requests[1].some(m => m.content.includes('Tool "getGlossary" result:'))
      && requests[1].every(m => !m._nativeToolCalls && !m._toolCallId),
      'one missing ID falls back for the whole native batch and retains every tool result');
    const retried = await agent.sendAgentMessage('', updates, { retry: true });
    check(retried.reason === 'completed' && JSON.stringify(requests[1]) === JSON.stringify(requests[2])
      && agent.chatHistory.filter(m => m.role === 'user' && !m._internal).length === 1,
      'transient retry resumes from the failed provider request without replaying tools or duplicating the prompt');
    for (const status of [401, 403, 400]) {
      api.chatCompletionStructured = async () => { throw new api.ApiHttpError(status, 'Rejected'); };
      const result = await agent.sendAgentMessage('Periksa API', updates);
      check(result.action === (status === 400 ? undefined : 'api_settings'), `HTTP ${status} exposes the appropriate stop action`);
    }
  }

  section('Compaction failure resilience');
  {
    state.aiContextWindow = 150; // tiny window forces >75% threshold
    aiAgent.chatHistory.length = 0;
    aiAgent.chatHistory.push({ role: 'system', content: 'sistem' });
    for (let i = 0; i < 8; i++) {
      aiAgent.chatHistory.push({ role: i % 2 ? 'assistant' : 'user', content: 'Pesan lama yang panjang sekali '.repeat(20) });
    }
    let sawFallbackMsg = false;
    const origCompact = aiClient.chatCompletion;
    const origStruct = aiClient.chatCompletionStructured;
    aiClient.chatCompletion = async () => { throw new aiClient.ApiHttpError(429, 'rate limit on summarizer'); };
    aiClient.chatCompletionStructured = async () => ({ text: 'Lanjut setelah compact darurat.', toolCalls: [], finishReason: 'stop' });
    try {
      aiAgent.chatHistory.length = 0;
      for (let i = 0; i < 10; i++) aiAgent.chatHistory.push({ role: i % 2 ? 'assistant' : 'user', content: 'Riwayat panjang untuk compaction '.repeat(15) });
      await aiAgent.sendAgentMessage('lanjut tugas', msg => { if (String(msg).includes('dipadatkan lokal')) sawFallbackMsg = true; });
    } finally {
      aiClient.chatCompletion = origCompact;
      aiClient.chatCompletionStructured = origStruct;
      state.aiContextWindow = 0;
    }
    check(sawFallbackMsg, 'failing AI summarizer falls back to local compaction and keeps run going');
  }

  section('Manual compaction and selective recall');
  {
    const env = createRuntime(makeDocument());
    const memory = env.load('agent-memory');
    const agent = env.load('ai-agent');
    const api = env.load('ai-client');
    memory.initAgentMemories({ projectId: env.state.currentProjectId });
    memory.upsertAgentMemory({ key: 'Spica', value: 'Gunakan sapaan Nona', category: 'character' });
    memory.upsertAgentMemory({ key: 'Catatan restoran', value: 'Resep ramen', category: 'note' });
    let sent;
    api.chatCompletionStructured = async messages => {
      sent = messages.map(m => m.content).join('\n');
      return { text: 'Saya akan periksa.', toolCalls: [], finishReason: 'stop' };
    };
    await agent.sendAgentMessage('Tinjau dialog Spica', () => {});
    check(sent.includes('Gunakan sapaan Nona') && !sent.includes('Resep ramen')
      && !agent.chatHistory.some(m => m.content.includes('Gunakan sapaan Nona')),
      'only relevant memory leaves chat and recall is not persisted');

    const addTurns = () => {
      for (let i = 0; i < 8; i++) agent.chatHistory.push({
        role: i % 2 ? 'assistant' : 'user', content: `Pesan ${i}: ${'naskah lama '.repeat(90)}`,
      });
    };
    const reports = [];
    await agent.compactActiveSession(m => reports.push(m));
    check(reports.at(-1).includes('Belum cukup riwayat'), 'manual compact skips short sessions');
    addTurns();
    api.chatCompletion = async (_messages, opts) => {
      if (opts.role !== 'compact') throw new Error('wrong role');
      return 'Ringkasan naskah lama.';
    };
    await agent.compactActiveSession(m => reports.push(m));
    check(reports.at(-1).includes('→') && agent.chatHistory.some(m => m._internal && m.content.includes('Ringkasan naskah lama'))
      && agent.chatHistory.some(m => m._displayOnly && m.content.startsWith('Pesan 0:')), 'manual compact bypasses threshold and preserves visible transcript');
    addTurns();
    const history = JSON.stringify(agent.chatHistory);
    api.chatCompletion = async () => {
      api.abortActiveRequests('chat');
      throw new api.AiAbortError('user');
    };
    await agent.compactActiveSession(m => reports.push(m));
    check(reports.at(-1).includes('dibatalkan') && JSON.stringify(agent.chatHistory) === history,
      'manual compact cancellation does not rewrite session');
  }

  section('Plan and session branches');
  {
    const env = createRuntime(makeDocument());
    const history = env.load('agent-history-store'), sessions = env.load('agent-sessions');
    const agent = env.load('ai-agent'), plan = env.load('agent-plan'), api = env.load('ai-client');
    const project = env.state.currentProjectId;
    history.bindArchive(project, { version: 1, revision: 0, activeId: '', sessions: [], runs: '[]' }, () => {});
    const parent = agent.createNewSession();
    plan.toolSetPlan(['Baca naskah', 'Terapkan gelombang']);
    plan.toolUpdatePlanStep(1, 'done');
    const first = { role: 'user', content: 'Baca bab 1' };
    agent.chatHistory.push(first,
      { role: 'assistant', content: '', _internal: true, _nativeToolCalls: [{ id: 'x', name: 'getLines', arguments: {} }] },
      { role: 'user', content: 'hasil lengkap', _internal: true, _toolCallId: 'x', _toolName: 'getLines' },
      { role: 'assistant', content: 'Cabang di sini' },
      { role: 'user', content: 'Hanya di asal' },
    );
    env.setFetch(async () => sseResponse([{ choices: [{ delta: { content: 'Terpotong' }, finish_reason: 'length' }] }, '[DONE]']));
    await agent.sendAgentMessage('Teruskan', () => {});
    check(plan.getPlanSnapshot().map(s => s.status).join() === 'done,failed', 'token limit fails active step without erasing completed work');
    const before = sessions.getSessionData(parent);
    const branch = agent.forkAgentSession(agent.chatHistory.find(m => m.content === 'Cabang di sini'));
    check(branch && sessions.getSessionMeta(branch)?.parentId === parent && sessions.getSessionData(parent) === before,
      'branch preserves original history and parent');
    const branchHistory = JSON.parse(sessions.getSessionData(branch));
    check(branchHistory[2]._toolCallId === 'x' && branchHistory.at(-1).content === 'Cabang di sini'
      && !branchHistory.some(m => m.content === 'Hanya di asal'), 'branch includes only prefix with complete tool exchange');
    agent.chatHistory.push({ role: 'user', content: 'Lanjut cabang' });
    agent.saveChatHistory();
    const persisted = JSON.parse(JSON.stringify(history.archiveFields(history.activeArchive(project))));
    history.releaseArchive(project);
    history.bindArchive(project, await history.readArchive(project, persisted), () => {});
    agent.loadChatHistory();
    check(agent.getActiveSessionId() === branch && sessions.getSessionMeta(branch)?.branchFromIndex === 3
      && agent.chatHistory.some(m => m.content === 'Lanjut cabang'), 'restart reopens branch and keeps branch point after save');
    agent.switchToSession(parent);
    check(agent.getLastAgentRunSummary()?.reason === 'token_limit' && plan.getPlanSnapshot()[1]?.status === 'failed',
      'original plan and stop reason are restored when switching back');
    void api;
  }

  section('Gate and question integrity');
  {
    // Ensure ai-client/ai-agent bindings restored cleanly by reloading check.
    const review = rt.load('agent-review');
    const gateArea = dom.getElementById('agentGateArea');
    const hist = dom.getElementById('agentChatHistory');

    const p = review.gateMutation('applyTranslations', Array.from({ length: 12 }, (_, i) => ({ num: i + 1, oldText: 'a', newText: 'b' })), { isCancelled: () => false });
    check(gateArea.children.length === 1 && hist.children.length === 0, 'mutation preview card mounts in #agentGateArea above chat');
    hist.innerHTML = '';
    await new Promise(r => setTimeout(r, 20));
    check(review.hasPendingMutation(), 'clearing chat history does not cancel pending gate in gate area');
    const card = gateArea.children[0];
    const buttons = card.querySelectorAll('button');
    check(buttons.length === 2, 'gate card has two action buttons');
    buttons[0].click();
    const approved = await p;
    check(approved === true && !review.hasPendingMutation(), 'clicking Terapkan resolves mutation gate true');

    // Cancel pending mutations via Stop helper.
    const p2 = review.gateMutation('editLines', [{ num: 1, oldText: 'a', newText: 'b' }], { forcePreview: true, isCancelled: () => false });
    review.cancelPendingMutations();
    check((await p2) === false && !review.hasPendingMutation(), 'cancelPendingMutations rejects pending gate without hanging');

    // Stale unknown question id must never answer a different pending question.
    const sub = rt.load('agent-subagent');
    let qSettled = null;
    const qp = sub.askUserMainThread('Pertanyaan A?', ['Ya', 'Tidak'], () => false).then(v => { qSettled = { answered: v }; }, e => { qSettled = { error: e.message }; });
    await new Promise(r => setTimeout(r, 20));
    sub.resolveSubagentQuestion('q-does-not-exist', 'Jawaban salah');
    await new Promise(r => setTimeout(r, 20));
    check(qSettled === null, 'resolveSubagentQuestion with unknown id does not answer another pending question');
    const cancelledCount = sub.cancelPendingQuestions();
    await qp;
    check(cancelledCount === 1 && qSettled?.error !== undefined, 'cancelPendingQuestions rejects pending question cleanly');
  }

  console.log(`\nHarness polish checks: ${checks} checks, ${failures} failures`);
  if (failures > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
