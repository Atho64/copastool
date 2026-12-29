import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');
const ROLES_DIR = SRC_DIR;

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

// ---------------------------------------------------------------------------
// Minimal DOM mock (same conventions as scripts/test-harness-polish.mjs)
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
    checked: false,
    open: false,
    value: '',
    type: '',
    listeners: {},
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.parentNode.removeChild(child);
      this.children.push(child);
      child.parentNode = this;
      ownerDoc?.allElements?.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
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
      return this.children.some(c => (c.contains ? c.contains(node) : c === node));
    },
    querySelectorAll(selector) {
      const out = [];
      walk(this, child => { if (matchesSelector(child, selector)) out.push(child); });
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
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
  const tokens = part.match(/(#[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+|\*|\[[^\]]+\]|\.[^\s.#:[\]]+)/g) || [];
  for (const t of tokens) {
    if (t === '*') continue;
    if (t.startsWith('.')) {
      if (!String(el.className || '').split(/\s+/).includes(t.slice(1))) return false;
    } else if (t.startsWith('#')) {
      if (el.id !== t.slice(1) && el.getAttribute('id') !== t.slice(1)) return false;
    } else if (t.startsWith('[')) {
      const inner = t.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) {
        const key = inner.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        if (el.dataset?.[key] === undefined && el.attributes?.[inner] === undefined) return false;
      } else {
        const attr = inner.slice(0, eq).trim();
        const val = inner.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
        const actual = attr.startsWith('data-') ? el.getAttribute(attr) : el.getAttribute(attr);
        if (String(actual) !== val) return false;
      }
    } else if (el.tagName !== t.toUpperCase()) {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  return selector.split(',').some(part => matchesCompound(el, part.trim()));
}

function serializeDom(el) {
  if (!el) return '';
  const attrs = Object.entries(el.attributes || {}).map(([k, v]) => ` ${k}="${v}"`).join('');
  const kids = (el.children || []).map(serializeDom).join('');
  return `<${el.tagName}${attrs}>${el.textContent || ''}${kids}</${el.tagName}>`;
}

function makeDocument() {
  const doc = {
    allElements: [],
    createElement(tag) { return makeElement(tag, doc); },
    getElementById(id) { return doc.allElements.find(el => el.id === id) || null; },
    addEventListener() {},
    removeEventListener() {},
  };
  return doc;
}

// ---------------------------------------------------------------------------
// VM module loader
// ---------------------------------------------------------------------------
function createRuntime() {
  const dom = makeDocument();
  const modules = new Map();
  const storage = new Map();
  const localStorage = {
    getItem: k => storage.get(String(k)) ?? null,
    setItem: (k, v) => { storage.set(String(k), String(v)); },
    removeItem: k => { storage.delete(String(k)); },
  };

  function sourcePathFor(clean) {
    if (clean === 'model-roles' || clean === 'model-roles-ui') {
      return path.join(ROLES_DIR, `${clean}.ts`);
    }
    return path.join(SRC_DIR, `${clean}.ts`);
  }

  function load(name) {
    const clean = name.replace(/\.ts$/, '');
    if (modules.has(clean)) return modules.get(clean);
    const file = sourcePathFor(clean);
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
        return load(path.posix.normalize(path.posix.join(parentDir, id)));
      }
      return {};
    };
    const sandbox = {
      exports: mod.exports,
      module: mod,
      console,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      Promise,
      Date,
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
      localStorage,
      document: dom,
      window: { addEventListener() {}, removeEventListener() {} },
      globalThis: null,
      require: requireFn,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(js, sandbox, { filename: path.basename(file) });
    modules.set(clean, mod.exports);
    return mod.exports;
  }

  return { load, localStorage, storage, dom };
}

function seedProfiles(rt) {
  rt.localStorage.setItem('cstl_api_profiles', JSON.stringify({
    Alpha: {
      aiApiType: 'openai',
      aiApiUrl: 'https://alpha.example.test/v1',
      aiApiKey: 'sk-alpha-secret',
      aiModel: 'model-alpha',
      aiTemperature: 0.2,
      aiMaxTokens: 2048,
      aiBackupKeys: [
        'sk-alpha-bak1|https://bak1.example.test/v1|alpha-bak-model',
        '# baris komentar diabaikan',
        '',
        'sk-alpha-bak2',
        'sk-alpha-bak2',
        'dua kata|https://bad.example.test',
      ].join('\n'),
    },
    Beta: {
      aiApiType: 'anthropic',
      aiApiUrl: 'https://beta.example.test',
      aiApiKey: 'sk-beta-secret',
      aiModel: 'model-beta',
      aiThinkingMode: 'off',
    },
    Gamma: {
      aiApiKey: 'sk-gamma-secret',
      aiModel: 'model-gamma',
    },
  }));
}

async function main() {
  section('Pure routing module and api-request-options params contract');
  const rolesSource = fs.readFileSync(path.join(ROLES_DIR, 'model-roles.ts'), 'utf8');
  const transpiledRoles = ts.transpileModule(rolesSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  check(!/\brequire\s*\(/.test(transpiledRoles), 'model-roles.ts uses import type only (zero runtime require calls)');

  const rt = createRuntime();
  const roles = rt.load('model-roles');
  const stateMod = rt.load('state');
  const state = stateMod.state;

  Object.assign(state, {
    aiApiType: 'gemini',
    aiApiUrl: 'https://active.example.test/v1',
    aiApiKey: 'sk-live-active-secret',
    aiModel: 'model-active-live',
    aiTemperature: 0.7,
    aiTopP: 0.95,
    aiMaxTokens: 4096,
    aiFrequencyPenalty: 0.2,
    aiPresencePenalty: 0.3,
    aiSeed: 42,
    aiReasoningEffort: 'medium',
    aiThinkingMode: 'on',
    aiBackupKeys: '',
  });

  section('Default active and active settings source');
  rt.localStorage.setItem('cstl_api_settings', JSON.stringify({
    aiApiType: 'openai', aiApiUrl: 'https://persisted.example.test/v1',
    aiApiKey: 'sk-persisted-key', aiModel: 'model-persisted', aiMaxTokens: 3333,
  }));
  const persistedDefault = roles.resolveRoleTargets('agent');
  check(persistedDefault.length === 1 && persistedDefault[0].model === 'model-persisted'
    && persistedDefault[0].url === 'https://persisted.example.test/v1'
    && persistedDefault[0].params.aiMaxTokens === 3333,
  'without state provider, default active reads cstl_api_settings from localStorage');

  roles.setModelRolesStateProvider(() => state);
  for (const role of roles.MODEL_ROLES) {
    const targets = roles.resolveRoleTargets(role);
    check(targets.length === 1 && targets[0].key === 'sk-live-active-secret'
      && targets[0].url === 'https://active.example.test/v1'
      && targets[0].model === 'model-active-live' && targets[0].apiType === 'gemini',
    `empty role "${role}" resolves live default active target`);
  }
  const liveAgent = roles.resolveRoleTargets('agent')[0];
  check(liveAgent.params.aiTemperature === 0.7 && liveAgent.params.aiTopP === 0.95
    && liveAgent.params.aiMaxTokens === 4096 && liveAgent.params.aiFrequencyPenalty === 0.2
    && liveAgent.params.aiPresencePenalty === 0.3 && liveAgent.params.aiSeed === 42
    && liveAgent.params.aiReasoningEffort === 'medium' && liveAgent.params.aiThinkingMode === 'on',
  'params carry exact ai-prefixed generation values from live state');

  state.aiApiType = 'openai';

  seedProfiles(rt);

  section('Role chains, fallback order and backup order');
  roles.setModelRoleTargets('translate', ['Beta', 'Alpha']);
  const transChain = roles.resolveRoleTargets('translate');
  check(transChain.map(t => t.model).join(',') === 'model-beta,model-alpha,alpha-bak-model,model-alpha'
    && transChain[2].url === 'https://bak1.example.test/v1'
    && transChain[3].url === 'https://alpha.example.test/v1'
    && transChain[2].key !== transChain[3].key,
  'primary + fallback profiles resolve in order, each followed by deduped backups in order');
  check(transChain[0].apiType === 'anthropic' && transChain[0].params.aiThinkingMode === 'off'
    && transChain[0].params.aiMaxTokens === 4096,
  'profile params override active params and inherit omitted fields (aiMaxTokens, aiTopP)');
  check(transChain[1].params.aiTemperature === 0.2 && transChain[1].params.aiTopP === 0.95
    && transChain[1].aiApiType === undefined && transChain[1].apiType === 'openai',
  'profile partial params fall back to active generation settings without apiKey leaking into params');

  roles.setModelRoleTargets('agent', [roles.ACTIVE_ROLE_TARGET, 'Alpha']);
  state.aiBackupKeys = 'sk-active-bak|https://active-bak.test/v1|model-active-bak';
  const agentWithActive = roles.resolveRoleTargets('agent', state);
  check(agentWithActive.map(t => t.model).join(',') === 'model-active-live,model-active-bak,model-alpha,alpha-bak-model,model-alpha'
    && agentWithActive[1].url === 'https://active-bak.test/v1'
    && agentWithActive[4].key === 'sk-alpha-bak2',
  'ACTIVE_ROLE_TARGET inside a chain expands active target plus active backup keys in backup order (distinct backup keys on same model kept)');
  state.aiBackupKeys = '';

  roles.setModelRoleTargets('review', [roles.ACTIVE_ROLE_TARGET]);
  check(JSON.stringify(roles.getModelRoleTargets('review')) === '[]'
    && roles.resolveRoleTargets('review', state)[0].model === 'model-active-live',
  'explicit ACTIVE_ROLE_TARGET-only chain normalizes to empty (default active)');

  // Missing profiles skipped; all-missing falls back to default active.
  rt.localStorage.setItem('cstl_model_roles', JSON.stringify({
    version: 1, roles: { agent: ['GhostProf', 'Beta'], subagent: ['OnlyGhost'] },
  }));
  check(roles.resolveRoleTargets('agent', state).map(t => t.model).join(',') === 'model-beta',
    'deleted/missing profiles in stored chain are skipped without reordering survivors');
  const ghostFallback = roles.resolveRoleTargets('subagent', state);
  check(ghostFallback.length === 1 && ghostFallback[0].model === 'model-active-live',
    'role whose configured profiles all vanished falls back to default active instead of empty array');

  // Parallel role isolation / fresh objects.
  roles.setModelRoleTargets('agent', ['Alpha']);
  const a1 = roles.resolveRoleTargets('agent', state);
  a1[0].params.aiTemperature = 99;
  a1[0].key = 'mutated';
  const a2 = roles.resolveRoleTargets('agent', state);
  const b1 = roles.resolveRoleTargets('translate', state);
  check(a2[0].params.aiTemperature === 0.2 && a2[0].key === 'sk-alpha-secret'
    && b1[0].params.aiTemperature === 0.7,
  'mutating returned targets/params never affects later or parallel role resolutions');

  section('Role settings never persist API keys');
  roles.setModelRoleTargets('agent', ['sk-pasted-raw-key', { aiApiKey: 'sk-obj-key' }, 'Gamma', 'Alpha']);
  const rawRoleStorage = rt.localStorage.getItem('cstl_model_roles');
  check(!rawRoleStorage.includes('sk-') && JSON.parse(rawRoleStorage).roles.agent.join(',') === 'Gamma,Alpha',
    'setModelRoleTargets drops raw keys and non-string objects; storage holds only profile names');
  check(!rawRoleStorage.includes('sk-alpha-secret') && !rawRoleStorage.includes('sk-gamma-secret'),
    'persisted cstl_model_roles never contains profile API keys');

  section('Advisor default and explicit toggle persistence');
  rt.localStorage.removeItem('cstl_model_roles');
  check(roles.isAdvisorEnabled() === false && roles.isReviewSeparatelyConfigured() === false,
    'advisor default off when review role is empty');
  roles.setModelRoleTargets('review', ['Beta']);
  check(roles.isAdvisorEnabled() === true && roles.isReviewSeparatelyConfigured() === true,
    'advisor default on when review role has its own profile');
  roles.setAdvisorEnabled(false);
  check(roles.isAdvisorEnabled() === false, 'explicit advisor off overrides review-based default');
  roles.setModelRoleTargets('review', []);
  roles.setAdvisorEnabled(true);
  check(roles.isAdvisorEnabled() === true, 'explicit advisor on persists even after review reset');
  roles.setAdvisorEnabled(undefined);
  check(roles.isAdvisorEnabled() === false, 'setAdvisorEnabled(undefined) restores review-based default');
  rt.localStorage.setItem('cstl_model_roles', JSON.stringify({
    version: 1, roles: { review: ['MissingReviewProf'] },
  }));
  check(roles.isAdvisorEnabled() === false, 'review referencing only deleted profiles does not default-enable advisor');

  section('renderModelRoles UI: accessibility, immediate persistence, key safety');
  rt.localStorage.removeItem('cstl_model_roles');
  roles.setAdvisorEnabled(undefined);
  roles.setModelRolesStateProvider(() => state);
  const ui = rt.load('model-roles-ui');
  const host = makeElement('div', rt.dom);
  rt.dom.allElements.push(host);
  ui.renderModelRoles(host);

  const allRolesRendered = roles.MODEL_ROLES.every(r => !!host.querySelector(`[data-role-primary="${r}"]`));
  check(allRolesRendered, 'all five roles render primary profile selects');
  let labelsOk = true;
  for (const sel of host.querySelectorAll('select')) {
    const lbl = host.querySelectorAll('label').find(l => l.getAttribute('for') === sel.id);
    if (!lbl || !lbl.textContent.trim() || !String(sel.className).includes('text-input')) labelsOk = false;
  }
  check(labelsOk, 'every select has an associated label[for] and existing text-input class');

  const buttons = host.querySelectorAll('button');
  check(buttons.length > 0 && buttons.every(b => b.type === 'button' && (b.getAttribute('aria-label') || b.textContent.trim()))
    && buttons.every(b => String(b.className).includes('btn')),
  'all action buttons are type=button with accessible labels and existing btn classes');

  const advisorToggle = host.querySelector('#modelRolesAdvisorCheckbox');
  const advisorLabel = host.querySelectorAll('label').find(l => l.getAttribute('for') === 'modelRolesAdvisorCheckbox');
  check(!!advisorToggle && !!advisorLabel && String(advisorLabel.className).includes('checkbox-line')
    && advisorToggle.checked === false,
  'advisor toggle uses checkbox-line label and reflects default-off state');

  // Primary change persists immediately.
  const transPrimary = host.querySelector('#modelRolePrimary-translate');
  transPrimary.value = 'Beta';
  transPrimary.dispatch('change');
  check(JSON.stringify(roles.getModelRoleTargets('translate')) === '["Beta"]'
    && roles.resolveRoleTargets('translate')[0].model === 'model-beta',
  'primary profile choice persists immediately without Save button');

  // Add fallbacks.
  const transFallbackSel = host.querySelector('#modelRoleFallbackAdd-translate');
  const addBtn = host.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'Tambah fallback untuk Terjemahan otomatis');
  check(addBtn.disabled === true, 'add-fallback button disabled until a profile is chosen');
  transFallbackSel.value = 'Alpha';
  transFallbackSel.dispatch('change');
  addBtn.click();
  transFallbackSel.value = 'Gamma';
  transFallbackSel.dispatch('change');
  addBtn.click();
  check(JSON.stringify(roles.getModelRoleTargets('translate')) === '["Beta","Alpha","Gamma"]',
    'adding fallbacks appends in order and persists immediately');

  // Reorder down then up via accessible buttons.
  const downAlpha = host.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'Turunkan prioritas fallback Alpha untuk Terjemahan otomatis');
  downAlpha.click();
  check(JSON.stringify(roles.getModelRoleTargets('translate')) === '["Beta","Gamma","Alpha"]',
    'fallback down button reorders and persists chain');
  const upAlpha = host.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'Naikkan prioritas fallback Alpha untuk Terjemahan otomatis');
  upAlpha.click();
  check(JSON.stringify(roles.getModelRoleTargets('translate')) === '["Beta","Alpha","Gamma"]',
    'fallback up button restores order and persists chain');

  const removeAlpha = host.querySelectorAll('button').find(b => b.getAttribute('aria-label') === 'Hapus fallback Alpha dari Terjemahan otomatis');
  removeAlpha.click();
  check(JSON.stringify(roles.getModelRoleTargets('translate')) === '["Beta","Gamma"]',
    'fallback remove button removes entry and persists chain');

  // Primary back to Default aktif while keeping fallback.
  transPrimary.value = '';
  transPrimary.dispatch('change');
  const transTargets = roles.resolveRoleTargets('translate');
  check(transTargets[0].model === state.aiModel && transTargets[transTargets.length - 1].model === 'model-gamma',
    'Default aktif primary with fallback resolves active first then fallback profile');

  // Review profile change flips advisor default to on; manual toggle persists.
  const reviewPrimary = host.querySelector('#modelRolePrimary-review');
  reviewPrimary.value = 'Beta';
  reviewPrimary.dispatch('change');
  check(advisorToggle.checked === true && roles.isAdvisorEnabled() === true,
    'setting review profile updates advisor toggle to default-on automatically');
  advisorToggle.checked = false;
  advisorToggle.dispatch('change');
  check(roles.isAdvisorEnabled() === false, 'unchecking advisor toggle persists explicit off immediately');

  // Re-render cleanly and never expose keys in DOM.
  ui.renderModelRoles(host);
  ui.renderModelRoles(host);
  check(host.querySelectorAll('[data-role-primary="translate"]').length === 1
    && host.querySelector('#modelRolesAdvisorCheckbox').checked === false,
  'repeated renderModelRoles is idempotent and restores persisted advisor choice');

  const domDump = serializeDom(host) + host.querySelectorAll('select').map(s => s.innerHTML || '').join('');
  const secrets = ['sk-alpha-secret', 'sk-beta-secret', 'sk-gamma-secret', 'sk-alpha-bak1', 'sk-live-active-secret', 'sk-persisted-key'];
  check(secrets.every(s => !domDump.includes(s)) && !domDump.includes('key='),
    'rendered DOM contains no API keys or key-bearing query strings');

  console.log(`\nModel roles checks: ${checks} checks, ${failures} failures (dir: ${path.relative(ROOT, ROLES_DIR)})`);
  if (failures > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
