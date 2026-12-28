// Automated tests for the harness core: mechanical validation, sheet
// export/import, skill frontmatter + builtin Python tool, and workflow modes
// H/A/B/C with mocked AI responses (no network / API key needed).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const nativeConstants = await import('../src/constants.ts');
const nativeStrings = await import('../src/string-utils.ts');
const nativeSpeakers = await import('../src/speaker-name.ts');
const nativeJsonRepair = await import('../src/json-repair.ts');

let checks = 0;
let failures = 0;
function check(cond, message) {
  checks++;
  if (cond) return;
  failures++;
  console.error('FAIL:', message);
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

// ---------------------------------------------------------------------------
// Minimal TS module loader (same pattern as test-translation-pipeline.mjs)
// ---------------------------------------------------------------------------
const mockLocalStorage = (() => {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: k => { map.delete(String(k)); },
    clear: () => { map.clear(); },
  };
})();
const modules = {};
function loadTs(name, extraModules = {}) {
  if (modules['./' + name]) return modules['./' + name];
  const source = fs.readFileSync(path.join(ROOT, 'src', name + '.ts'), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, {
    exports,
    module: { exports },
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
    TextEncoder,
    TextDecoder,
    URL,
    localStorage: mockLocalStorage,
    require(id) {
      if (id in extraModules) return extraModules[id];
      if (id in modules) return modules[id];
      throw new Error(`Unexpected import "${id}" while loading ${name}.ts`);
    },
  }, { filename: name + '.ts' });
  modules['./' + name] = exports;
  return exports;
}

const harnessTypes = loadTs('harness-types');
const stateModule = loadTs('state', {
  './constants': nativeConstants,
  './string-utils': nativeStrings,
  './harness-types': harnessTypes,
});
const { state } = stateModule;

const selectionMock = {
  getDisplayOrderedLines: () => state.lines.filter(l => !l._hidden),
  recordSelectionHistory: () => {},
};
const renderMock = {
  pushUndoSnapshot: () => {},
  refreshWorkspaceFast: () => {},
  flashHint: () => {},
};
const projectMock = {
  queueAutoSave: () => {},
  closeProject: async () => {},
  fetchProjectData: async () => ({}),
  openProject: async () => {},
  isProjectFile: name => /\.(copas|cstl)$/i.test(String(name)),
  stripProjectExt: name => String(name).replace(/\.(copas|cstl)$/i, ''),
};
const stringMock = nativeStrings;
const speakerMock = nativeSpeakers;
const lineLabelMock = { getLineDisplayName: l => l.name || 'Narasi' };
const fileListMock = {};

const aiFormat = loadTs('ai-format', {
  './state': stateModule,
  './constants': nativeConstants,
  './string-utils': stringMock,
  './line-label': lineLabelMock,
  './selection': selectionMock,
  './speaker-name': speakerMock,
  './file-list': fileListMock,
});

// Mocked AI client so tests can script API responses.
const aiMock = {
  handler: null,
  async chatCompletionStructured(chat, _options) {
    if (!aiMock.handler) return { text: '{}', toolCalls: [] };
    const text = chat.map(m => m.content).join('\n\n');
    const out = await aiMock.handler(text, chat);
    return { text: String(out ?? ''), toolCalls: [] };
  },
  currentAbortEpoch: () => 0,
  abortActiveRequests: () => 0,
};
const skillsMock = {
  getSkillToolBindings: () => [],
  buildSkillPromptSection: () => '',
  formatSkillToolResultForModel: () => '',
  runSkillTool: async () => ({ ok: false, error: 'not mocked' }),
  skillCodeToolsUnavailableReason: () => '',
};
const translateMock = {
  applyAgentTranslations(updates) {
    if (!Array.isArray(updates) || !updates.length) return 0;
    if (updates.some(u => !state.lineByNum.has(u.num))) return 0;
    let applied = 0;
    for (const u of updates) {
      const l = state.lineByNum.get(u.num);
      if (!l) continue;
      l.trans_message = nativeStrings.escapeStoredNewlines(String(u.trans_message ?? '').replace(/<br>/gi, '\\n'));
      l.is_translated = !!l.trans_message || !!state.disableEmptyLineValidation;
      if (u.trans_name) l.trans_name = String(u.trans_name);
      applied++;
    }
    return applied;
  },
  clearAgentTranslations(nums) {
    let n = 0;
    for (const num of nums || []) {
      const l = state.lineByNum.get(num);
      if (!l) continue;
      l.trans_message = '';
      l.trans_name = null;
      l.is_translated = false;
      n++;
    }
    return n;
  },
};
const glossaryMock = {
  parseGlossaryToMap(text) {
    const out = new Map();
    for (const raw of String(text || '').split(/\r?\n/)) {
      let line = raw.trim();
      if (!line) continue;
      let type = 'term';
      const tm = line.match(/^\[([^\]]+)\]\s*/);
      if (tm) { type = tm[1].trim() || 'term'; line = line.slice(tm[0].length); }
      let idx = line.indexOf('=');
      if (idx < 0) idx = line.indexOf(':');
      if (idx <= 0) continue;
      const source = line.slice(0, idx).trim();
      let target = line.slice(idx + 1).trim();
      let desc = '';
      const dm = target.match(/\s*\{([^{}]+)\}\s*$/);
      if (dm) { desc = dm[1].trim(); target = target.slice(0, dm.index).trim(); }
      if (source) out.set(source, { target, type, desc });
    }
    return out;
  },
  serializeGlossaryMap(map) {
    return [...map.entries()].map(([source, e]) => `[${e.type || 'term'}] ${source} = ${e.target}${e.desc ? ` {${e.desc}}` : ''}`).join('\n');
  },
  renderGlossaryPreview() {},
  mergeGlossaryEntries(entries) {
    const current = glossaryMock.parseGlossaryToMap(state.glossaryText);
    let added = 0;
    let updated = 0;
    for (const [source, value] of entries) {
      if (current.has(source)) updated++;
      else added++;
      current.set(source, { target: value.target, type: value.type || 'term', desc: value.desc || '' });
    }
    state.glossaryText = glossaryMock.serializeGlossaryMap(current);
    return { added, updated };
  },
};

modules['./state'] = stateModule;
modules['./constants'] = nativeConstants;
modules['./string-utils'] = stringMock;
modules['./harness-types'] = harnessTypes;
modules['./selection'] = selectionMock;
modules['./render'] = renderMock;
modules['./project'] = projectMock;
modules['./ai-format'] = aiFormat;
modules['./line-label'] = lineLabelMock;
modules['./file-list'] = fileListMock;
modules['./speaker-name'] = speakerMock;
modules['./json-repair'] = nativeJsonRepair;
modules['./skills'] = skillsMock;
modules['./ai-client'] = aiMock;
modules['./translate'] = translateMock;
modules['./glossary'] = glossaryMock;
modules['./download-helper'] = { saveOrDownloadBlob: async () => {} };

const validation = loadTs('harness-validation', {
  './string-utils': stringMock,
});
const sheet = loadTs('harness-sheet', { './string-utils': stringMock });
const harnessState = loadTs('harness-state', {
  './state': stateModule,
  './harness-types': harnessTypes,
});
const gates = loadTs('harness-gates', {
  './harness-state': harnessState,
  './harness-types': harnessTypes,
  './string-utils': stringMock,
  './state': stateModule,
});
const prompts = loadTs('harness-prompts', {
  './state': stateModule,
  './harness-types': harnessTypes,
  './harness-validation': validation,
  './skills': skillsMock,
  './ai-format': aiFormat,
  './json-repair': nativeJsonRepair,
  './string-utils': stringMock,
  './constants': nativeConstants,
});
const engine = loadTs('harness-engine', {
  './state': stateModule,
  './harness-types': harnessTypes,
  './harness-state': harnessState,
  './harness-validation': validation,
  './harness-sheet': sheet,
  './harness-gates': gates,
  './harness-prompts': prompts,
  './translate': translateMock,
  './glossary': glossaryMock,
  './skills': skillsMock,
  './ai-client': aiMock,
  './selection': selectionMock,
  './string-utils': stringMock,
  './download-helper': modules['./download-helper'],
  './render': renderMock,
});
const skillsFormat = loadTs('skills-format');

// Real skills.ts loaded with mocked platform/native runner and embedded builtin.
let mockAndroid = false;
const builtinMdText = fs.readFileSync(path.join(ROOT, 'builtin-skills/honorific-jp-id/SKILL.md'), 'utf8');
const builtinPyText = fs.readFileSync(path.join(ROOT, 'builtin-skills/honorific-jp-id/scripts/check_honorifics.py'), 'utf8');
const nativeHarnessMock = {
  async nativeWriteStorageText() { return true; },
  async nativeDeleteStorageEntry() { return true; },
  async nativeRunSkillTool(req) {
    if (req.program === 'python' && Array.isArray(req.args) && req.args.some(a => String(a).includes('check_honorifics.py'))) {
      const res = spawnSync('python', [path.join(ROOT, 'builtin-skills/honorific-jp-id/scripts/check_honorifics.py')], {
        input: req.stdin,
        encoding: 'utf8',
        cwd: ROOT,
      });
      return {
        exit_code: res.status,
        stdout: res.stdout || '',
        stderr: res.stderr || '',
        truncated: false,
        timed_out: false,
      };
    }
    return { exit_code: 1, stdout: '', stderr: 'program tidak dikenal di mock', truncated: false, timed_out: false };
  },
};
Object.assign(modules, {
  './skills-format': skillsFormat,
  './builtin-skills': {
    BUILTIN_HONORIFIC_SKILL_ID: 'builtin-honorific-jp-id',
    BUILTIN_SKILL_IDS: ['builtin-honorific-jp-id'],
    BUILTIN_HONORIFIC_FILES: { 'SKILL.md': builtinMdText, 'scripts/check_honorifics.py': builtinPyText },
  },
  './native-storage': { isTauri: () => true },
  './platform': { isAndroidPlatform: () => mockAndroid },
  './native-harness': nativeHarnessMock,
  './harness-gates': gates,
  './harness-state': harnessState,
});
const previousSkillsMock = modules['./skills'];
delete modules['./skills'];
const skillsModule = loadTs('skills', {
  './state': stateModule,
  './skills-format': skillsFormat,
  './builtin-skills': modules['./builtin-skills'],
  './native-storage': modules['./native-storage'],
  './platform': modules['./platform'],
  './native-harness': nativeHarnessMock,
  './harness-state': harnessState,
  './harness-gates': gates,
});
modules['./skills'] = previousSkillsMock;


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeLine(num, opts = {}) {
  const name = opts.name ?? null;
  const message = opts.message ?? 'テスト文';
  return {
    line_num: num,
    file: opts.file ?? 'scene.json',
    name,
    message,
    trans_name: null,
    trans_message: '',
    is_translated: false,
    ...(opts.extra || {}),
  };
}

function setupLines(count, opts = {}) {
  state.currentProjectId = 'proj_test.copas';
  state.projectName = 'Test Project';
  state.projectType = 'json';
  state.sourceLang = 'Japanese';
  state.targetLang = 'Indonesian';
  state.importedFiles = ['scene.json'];
  state.fileOrder = ['scene.json'];
  state.lines = Array.from({ length: count }, (_, i) => makeLine(i + 1, opts.lineFactory ? opts.lineFactory(i + 1) : {}));
  state.lineByNum = new Map(state.lines.map(l => [l.line_num, l]));
  state.glossaryText = opts.glossary || '';
  state.aiInstructionHeader = nativeConstants.DEFAULT_PROMPT_HEADER_NUMBERED;
  state.aiTranslationFormat = 'numbered';
  state.aiApiType = 'openai';
  state.aiApiUrl = 'http://example.invalid';
  state.aiApiKey = opts.apiKey ?? 'test-key';
  state.aiBackupKeys = '';
  state.aiModel = 'test-model';
  state.useDialogueTags = true;
  state.ignorePasteNames = false;
  state.disableEmptyLineValidation = false;
  state.checkLengthRatio = false;
  state.lengthRatioThreshold = 2.5;
  state.enableUncertainMarking = false;
  state.enableBackgroundChaining = false;
  state.glossaryInLoop = false;
  state.postReplaceRules = '';
  state.preReplaceRules = '';
  state.harness = harnessTypes.createEmptyHarnessState();
  state.harness.skillToolApprovals = {};
  state.harness.enabledSkills = [];
  translateRequests = [];
  explorePrompts = [];
  reviewPrompts = [];
  aiScenario = {};
  aiMock.handler = handleAi;
}

let translateRequests = [];
let explorePrompts = [];
let reviewPrompts = [];
let aiScenario = {};
let originalFetch = globalThis.fetch;

function setAiHandler(fn) {
  aiMock.handler = fn;
}

function extractPayloadLines(promptText) {
  const start = promptText.lastIndexOf('<lines>');
  const end = start >= 0 ? promptText.indexOf('</lines>', start) : -1;
  if (start < 0 || end < 0) return [];
  const body = promptText.slice(start + '<lines>'.length, end).trim();
  const lines = [];
  for (const raw of body.split(/\r?\n/)) {
    const m = raw.match(/^(\d+)\.\s+(?:\[(D|N)\]\s+)?(.*)$/);
    if (!m) continue;
    const num = Number(m[1]);
    const tag = m[2] || null;
    let rest = m[3] || '';
    let name = null;
    let message = rest;
    if (tag === 'D') {
      const idx = rest.indexOf(': ');
      if (idx > 0) {
        name = rest.slice(0, idx);
        message = rest.slice(idx + 2);
      }
    }
    lines.push({ num, tag, name, message });
  }
  return lines;
}

function defaultTranslateLine(line) {
  return { trans_message: `Teks ${line.num}.`, trans_name: line.name ? `Nama${line.num}` : null };
}

function formatTranslationResponse(payloadLines, translateFn) {
  const out = [];
  for (const line of payloadLines) {
    const tr = translateFn(line);
    const parts = [`${line.num}.`];
    if (state.useDialogueTags && line.tag) parts.push(`[${line.tag}]`);
    if (line.tag === 'D' || line.name) {
      if (tr.trans_name) parts.push(`${tr.trans_name}:`);
    }
    parts.push(tr.trans_message);
    out.push(parts.join(' '));
  }
  return out.join('\n');
}

function exploreJson(firstLine, idx) {
  return JSON.stringify({
    summary: `Ringkasan chunk ${idx + 1} mulai baris ${firstLine}.`,
    characters: [],
    terms: aiScenario.exploreTerms ?? [{ source: 'テスト', target: 'Tes', type: 'term', desc: 'test term' }],
    style: {
      tone: 'Netral',
      register: 'Santai',
      honorifics: 'Pertahankan honorifik Jepang.',
      sfx: 'Natural Indonesia',
      pronouns: [{ from: '私', to: 'aku', form: 'aku' }],
    },
    voice_preview: [{ line_num: firstLine, speaker: 'Narasi', source: 'テスト文', proposed: 'Teks' }],
    questions: aiScenario.exploreQuestions ?? [],
    uncertain: [],
    callbacks: [],
  });
}

async function handleAi(text) {
  if (text.includes('story-exploration stage')) {
    explorePrompts.push(text);
    const first = Number((text.match(/^\[(\d+)\]/m) || [])[1] || 1);
    return exploreJson(first, explorePrompts.length - 1);
  }
  if (text.includes('review stage of CopasTool')) {
    reviewPrompts.push(text);
    const nums = [...text.matchAll(/\[line (\d+)\]/g)].map(m => Number(m[1]));
    const findings = aiScenario.review ? aiScenario.review(nums, reviewPrompts.length - 1) : [];
    return JSON.stringify({ findings: findings || [] });
  }
  if (text.includes('translation stage of CopasTool')) {
    const payload = extractPayloadLines(text);
    translateRequests.push(payload.map(l => l.num));
    const isCorrection = text.includes('VALIDATION FINDINGS TO FIX');
    if (aiScenario.beforeTranslate) aiScenario.beforeTranslate({ payload, isCorrection, count: translateRequests.length });
    let trFn = aiScenario.translate || defaultTranslateLine;
    if (!isCorrection && aiScenario.firstTranslationBad && translateRequests.length === 1) {
      trFn = line => ({ trans_message: `テ${line.num}`, trans_name: line.name ? `Nama${line.num}` : null });
    }
    if (aiScenario.badKanaAlways) {
      trFn = line => ({ trans_message: `テSalah ${line.num}`, trans_name: line.name ? `Nama${line.num}` : null });
    }
    let response = formatTranslationResponse(payload, trFn);
    const meta = typeof aiScenario.meta === 'function' ? aiScenario.meta({ payload, isCorrection, count: translateRequests.length }) : aiScenario.meta;
    if (meta) response += `\n=== HARNESS_META ===\n${JSON.stringify(meta)}`;
    return response;
  }
  return '{}';
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(cond, label, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await sleep(3);
  }
  throw new Error(`Timeout waiting for ${label}; status=${state.harness.status} stage=${state.harness.stage} lastError=${state.harness.lastError}`);
}

function pendingGate(type) {
  return state.harness.gates.find(g => g.type === type && g.status === 'pending');
}

async function resolveNextGate(type, decisionOrFn) {
  await waitFor(() => !!pendingGate(type), `gate ${type}`);
  const gate = pendingGate(type);
  const decision = typeof decisionOrFn === 'function' ? decisionOrFn(gate) : decisionOrFn;
  gates.resolveHarnessGate(gate.id, decision);
  return gate;
}

function approveConventions(gate, overrides = {}) {
  const conv = gate.payload.conventions;
  return {
    approved: true,
    conventions: {
      storySummary: conv.storySummary,
      styleGuide: conv.styleGuide,
      honorificPolicy: conv.honorificPolicy,
      pronounPolicy: conv.pronounPolicy,
      sfxPolicy: conv.sfxPolicy,
      terms: overrides.terms ?? conv.terms,
      voicePreview: conv.voicePreview,
      openQuestions: conv.openQuestions,
    },
  };
}

function displayTrans(line) {
  return nativeStrings.unescapeStoredNewlines(String(line?.trans_message || ''));
}

// ---------------------------------------------------------------------------
// 1. Mechanical validation
// ---------------------------------------------------------------------------
section('Mechanical validation');
{
  const lines = [
    makeLine(1, { name: 'ニノ', message: 'おはよう。' }),
    makeLine(2, { message: '静かな朝。' }),
    makeLine(3, { name: 'スピカ', message: '先輩、待って。' }),
  ];
  const glossary = '[character] ニノ = Nino\n[character] スピカ = Spica';
  const valid = [
    { line_num: 1, trans_name: 'Nino', trans_message: 'Selamat pagi.', tag: 'D' },
    { line_num: 2, trans_name: null, trans_message: 'Pagi yang tenang.', tag: 'N' },
    { line_num: 3, trans_name: 'Spica', trans_message: 'Senpai, tunggu.', tag: 'D' },
  ];
  let issues = validation.validateBatchTranslations(lines, valid, { glossaryText: glossary, useDialogueTags: true, lengthRatioThreshold: 2.5 });
  check(!validation.hasBlockingIssues(issues), 'valid batch has no blocking issues: ' + JSON.stringify(issues));

  // missing + unexpected + duplicate
  issues = validation.validateBatchTranslations(lines, valid.slice(0, 2), { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'missing_line' && i.line_num === 3), 'missing line detected');
  issues = validation.validateBatchTranslations(lines, [...valid, { line_num: 99, trans_message: 'X' }], { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'unexpected_line' && i.line_num === 99), 'unexpected line detected');
  issues = validation.validateBatchTranslations(lines, [...valid, { ...valid[0] }], { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'duplicate_line' && i.line_num === 1), 'duplicate line detected');

  // type / speaker / glossary name
  issues = validation.validateBatchTranslations(lines, [
    { ...valid[0], trans_name: null },
    valid[1],
    valid[2],
  ], { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'speaker_missing' && i.line_num === 1), 'missing speaker detected');
  issues = validation.validateBatchTranslations(lines, [
    valid[0],
    { ...valid[1], trans_name: 'Narator' },
    valid[2],
  ], { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'speaker_unexpected' && i.line_num === 2), 'unexpected speaker detected');
  issues = validation.validateBatchTranslations(lines, [
    { ...valid[0], trans_name: 'Nino Salah' },
    valid[1],
    valid[2],
  ], { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'glossary_name_mismatch' && i.line_num === 1), 'glossary name mismatch detected');
  issues = validation.validateBatchTranslations(lines, [
    { ...valid[0], tag: 'N' },
    valid[1],
    valid[2],
  ], { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'dialogue_type_changed' && i.line_num === 1), 'dialogue type change detected');

  // kana/kanji residue + exception
  issues = validation.validateBatchTranslations(lines, [
    { ...valid[0], trans_message: 'Selamat pagi, 先輩.' },
    valid[1],
    valid[2],
  ], { glossaryText: glossary, useDialogueTags: true });
  check(issues.some(i => i.kind === 'kana_kanji_residue' && i.line_num === 1), 'kana/kanji residue detected');
  issues = validation.validateBatchTranslations(lines, [
    { ...valid[0], trans_message: 'Selamat pagi, 先輩.' },
    valid[1],
    valid[2],
  ], { glossaryText: glossary, useDialogueTags: true, exceptions: { allowTerms: ['先輩'] } });
  check(!issues.some(i => i.kind === 'kana_kanji_residue' && i.line_num === 1), 'allowed term exception suppresses residue');
  issues = validation.validateBatchTranslations(lines, [
    { ...valid[0], trans_message: 'Selamat pagi, 先輩.' },
    valid[1],
    valid[2],
  ], { glossaryText: glossary, useDialogueTags: true, exceptions: { allowKanaKanjiOnLines: [1] } });
  check(!issues.some(i => i.kind === 'kana_kanji_residue'), 'per-line exception suppresses residue');

  // tags/ruby/control
  const rubyLine = [makeLine(10, { message: '<ruby>強敵<rt>とも</rt></ruby>だ。' })];
  issues = validation.validateBatchTranslations(rubyLine, [{ line_num: 10, trans_message: 'Musuh kuat.' }], {});
  check(issues.some(i => i.kind === 'tag_mismatch' && i.line_num === 10), 'dropped ruby tag detected');
  issues = validation.validateBatchTranslations(rubyLine, [{ line_num: 10, trans_message: '<ruby>musuh kuat<rt>rival</ruby>' }], {});
  check(issues.some(i => i.kind === 'tag_mismatch'), 'unbalanced ruby tag detected');
  issues = validation.validateBatchTranslations(rubyLine, [{ line_num: 10, trans_message: '<ruby>musuh kuat<rt>rival</ruby>.' }], { exceptions: { tagExceptions: { 10: ['</rt>'] } } });
  check(!issues.some(i => i.kind === 'tag_mismatch'), 'tag exception suppresses matching mismatch token');
  issues = validation.validateBatchTranslations(rubyLine, [{ line_num: 10, trans_message: '<ruby>musuh kuat<rt>rival</ruby>.' }], { exceptions: { tagExceptions: { 10: ['<rt>とも</rt>'] } } });
  check(issues.some(i => i.kind === 'tag_mismatch'), 'tag exception only ignores listed tokens');
  const placeholderLine = [makeLine(11, { message: 'Halo {name}, %s!' })];
  issues = validation.validateBatchTranslations(placeholderLine, [{ line_num: 11, trans_message: 'Halo teman!' }], {});
  check(issues.some(i => i.kind === 'tag_mismatch'), 'missing placeholder detected');

  // empty + length
  issues = validation.validateBatchTranslations([makeLine(20, { message: 'テスト' })], [{ line_num: 20, trans_message: '   ' }], {});
  check(issues.some(i => i.kind === 'empty_translation'), 'empty translation detected');
  issues = validation.validateBatchTranslations([makeLine(21, { message: '短い。' })], [{ line_num: 21, trans_message: 'Ini terjemahan yang sangat panjang sekali sampai mencurigakan ' + 'x'.repeat(120) }], { lengthRatioThreshold: 2.5 });
  check(issues.some(i => i.kind === 'suspicious_length_long' && i.severity === 'warning'), 'suspicious long translation warning');
}

// ---------------------------------------------------------------------------
// 2. Sheet export/import
// ---------------------------------------------------------------------------
section('Wave sheet export/import');
{
  const lines = [
    makeLine(1, { name: 'スピカ', message: 'おはよう。', extra: { trans_message: 'Selamat pagi.', is_translated: true } }),
    makeLine(2, { message: '静かな朝。', extra: { trans_message: 'Pagi yang tenang.', is_translated: true } }),
  ];
  const md = sheet.serializeWaveSheet(2, lines);
  check(md.includes('## Line 1 — スピカ') && md.includes('```text'), 'sheet has headings and text fences');
  const parsed = sheet.parseWaveSheet(md);
  check(parsed.get(1) === 'Selamat pagi.' && parsed.get(2) === 'Pagi yang tenang.', 'sheet round-trip parses translations');
  parsed.set(1, 'Selamat pagi, semuanya.');
  // simulate unchanged line 2 plus unknown line 99
  parsed.set(99, 'Abaikan.');
  const map = new Map(lines.map(l => [l.line_num, l]));
  const res = sheet.applyWaveSheetEdits(map, parsed, {});
  check(res.changed.length === 1 && res.changed[0] === 1, 'only edited line changed');
  check(res.unchanged.includes(2), 'unchanged line reported');
  check(res.unknown.includes(99), 'unknown line reported');
  check(lines[0].human_locked === true, 'changed sheet line becomes human_locked');
  check(!lines[1].human_locked, 'unchanged sheet line is not locked');
  check(displayTrans(lines[0]) === 'Selamat pagi, semuanya.', 'edited sheet translation stored');
}

// ---------------------------------------------------------------------------
// 3. Skill format + builtin Python checker
// ---------------------------------------------------------------------------
section('Skill frontmatter + builtin Python tool');
{
  const skillMd = fs.readFileSync(path.join(ROOT, 'builtin-skills/honorific-jp-id/SKILL.md'), 'utf8');
  const doc = skillsFormat.parseSkillMarkdown(skillMd);
  check(doc.name === 'honorific-jp-id', 'builtin skill name parsed');
  check(doc.stages.includes('explore') && doc.stages.includes('translate') && doc.stages.includes('review'), 'builtin skill stages parsed');
  check(doc.tools.length === 1 && doc.tools[0].name === 'check_honorifics', 'builtin tool parsed');
  check(doc.tools[0].command === 'python scripts/check_honorifics.py', 'builtin tool command parsed');
  check(doc.tools[0].schema.type === 'object' && Array.isArray(doc.tools[0].schema.required), 'builtin tool schema parsed');
  check(doc.tools[0].timeoutMs === 12000, 'tool timeout parsed');
  check(doc.instructions.includes('Konvensi honorifik'), 'instructions body parsed');

  const py = spawnSync('python', [path.join(ROOT, 'builtin-skills/honorific-jp-id/scripts/check_honorifics.py')], {
    input: JSON.stringify({
      lines: [
        { line_num: 1, source: '先輩、おはよう', translation: 'Selamat pagi, Senpai.' },
        { line_num: 2, source: 'スピカちゃん、待って', translation: 'Spica, tunggu!' },
      ],
    }),
    encoding: 'utf8',
  });
  check(py.status === 0, 'builtin Python checker exits 0: ' + py.stderr);
  let pyOut = null;
  try { pyOut = JSON.parse(py.stdout); } catch (err) { check(false, 'Python output is JSON: ' + err.message); }
  check(pyOut && pyOut.ok === true && pyOut.checked === 2, 'Python checker reports checked=2');
  check(pyOut && pyOut.findings.some(f => f.line_num === 2 && f.kind === 'honorific_dropped'), 'Python checker flags dropped -chan');
  check(pyOut && !pyOut.findings.some(f => f.line_num === 1 && f.kind === 'honorific_dropped'), 'Python checker accepts preserved senpai');

  const badPy = spawnSync('python', [path.join(ROOT, 'builtin-skills/honorific-jp-id/scripts/check_honorifics.py')], {
    input: 'not json', encoding: 'utf8',
  });
  check(badPy.status === 2, 'invalid stdin exits 2');
  let badOut = null;
  try { badOut = JSON.parse(badPy.stdout); } catch { /* checked below */ }
  check(badOut && badOut.ok === false, 'invalid stdin returns JSON error');

  let multilineOk = true;
  try {
    const parsed = skillsFormat.parseSkillMarkdown(`---
name: custom-skill
description: "Skill contoh"
stages: [translate, review]
tools:
  - name: lint
    command: node scripts/lint.mjs
    description: Lint teks
    schema: {"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}
---
Instruksi custom.
`);
    multilineOk = parsed.name === 'custom-skill' && parsed.description === 'Skill contoh'
      && parsed.stages.join(',') === 'translate,review' && parsed.tools[0].name === 'lint'
      && parsed.tools[0].schema.required[0] === 'text' && parsed.instructions === 'Instruksi custom.';
  } catch (err) {
    multilineOk = false;
    console.error(err);
  }
  check(multilineOk, 'custom skill frontmatter with inline JSON schema parsed');
  let threw = false;
  try { skillsFormat.parseSkillMarkdown('no frontmatter'); } catch { threw = true; }
  check(threw, 'SKILL.md without frontmatter rejected');
}

// ---------------------------------------------------------------------------
// 4. Workflow: Mode H (checkpoint, sheet import, review selection, resume)
// ---------------------------------------------------------------------------
section('Mode H: conventions, checkpoint, sheet, review selection, resume');
await (async () => {
  setupLines(100);
  aiScenario = {
    translate: defaultTranslateLine,
    review: (nums, callIdx) => {
      if (callIdx === 0) {
        return [
          { line_num: 3, category: 'B', severity: 2, issue: 'Pilihan kata kurang natural.', suggestion: 'Teks 3 diperbaiki.' },
          { line_num: 4, category: 'C', severity: 1, issue: 'Perlu keputusan manusia.' },
        ];
      }
      return [];
    },
  };
  const startPromise = engine.startHarness({ mode: 'H', waveSize: 50, batchSize: 25 });
  const convGate = await resolveNextGate('conventions', g => approveConventions(g));
  check(convGate.payload.conventions.terms.length === 1, 'conventions carry proposed term');
  const convRes = await startPromise;
  check(convRes.status === 'waiting_conventions', 'Mode H blocks at conventions gate before translation');

  await waitFor(() => !!pendingGate('checkpoint'), 'checkpoint wave 1');
  const cp1 = pendingGate('checkpoint');
  check(cp1.payload.wave === 1 && cp1.payload.lineCount === 50, 'checkpoint payload wave 1 / 50 lines');
  check(cp1.payload.findings.length === 2, 'two review findings held in checkpoint');
  check(state.lineByNum.get(1).is_translated, 'wave 1 translated before checkpoint');

  // Export/import sheet: edit line 1 manually => human_locked
  const sheetInfo = engine.buildSheetForWave(1);
  const editedSheet = sheetInfo.markdown.replace('Teks 1.', 'Teks 1 manual.');
  check(editedSheet !== sheetInfo.markdown, 'sheet edit changed markdown');
  const importRes = await engine.importWaveSheetText(1, editedSheet);
  check(importRes.changed === 1 && importRes.unknown === 0, 'sheet import changed one line');
  check(state.lineByNum.get(1).human_locked === true, 'sheet import locks edited line');
  check(displayTrans(state.lineByNum.get(1)) === 'Teks 1 manual.', 'sheet import stores edited translation');
  check(state.harness.decisionLog.some(e => e.type === 'sheet_import'), 'sheet import logged to decision log');

  // Resolve checkpoint: accept term, select only first finding (line 3), leave second rejected
  const finding3 = cp1.payload.findings.find(f => f.line_num === 3);
  const finding4 = cp1.payload.findings.find(f => f.line_num === 4);
  gates.resolveHarnessGate(cp1.id, {
    action: 'continue',
    terms: cp1.payload.terms,
    answers: {},
    selectedFindings: [finding3.id],
  });
  await waitFor(() => state.harness.completedWaves.length >= 1, 'wave 1 completed');
  check(state.harness.completedWaves[0].index === 1, 'wave 1 recorded complete');
  const appliedF = state.harness.reviewFindings.find(f => f.id === finding3.id);
  const rejectedF = state.harness.reviewFindings.find(f => f.id === finding4.id);
  check(appliedF.status === 'applied', 'selected review finding applied');
  check(displayTrans(state.lineByNum.get(3)) === 'Teks 3 diperbaiki.', 'selected finding suggestion written');
  check(state.lineByNum.get(3).human_locked === true, 'selected review line locked');
  check(rejectedF.status === 'rejected', 'unselected review finding rejected');
  check(state.glossaryText.includes('テスト = Tes'), 'accepted term merged into glossary');
  check(state.harness.decisionLog.some(e => e.type === 'review_finding_applied'), 'applied finding logged');
  check(state.harness.decisionLog.some(e => e.type === 'review_finding_rejected'), 'rejected finding logged');

  // Wave 2 checkpoint arrives; resolve it to finish
  await waitFor(() => !!pendingGate('checkpoint') && pendingGate('checkpoint').payload.wave === 2, 'checkpoint wave 2');
  const cp2 = pendingGate('checkpoint');
  gates.resolveHarnessGate(cp2.id, { action: 'continue', terms: [], answers: {}, selectedFindings: [] });
  await waitFor(() => state.harness.status === 'completed', 'Mode H completed');
  check(state.harness.completedWaves.length === 2, 'both waves recorded complete');
  check(state.harness.decisionLog.some(e => e.type === 'harness_completed'), 'completion logged');

  // Resume from persisted checkpoint: only wave 2 lines should be translated, locked line untouched.
  const snapshot = JSON.parse(JSON.stringify(state.harness));
  snapshot.completedWaves = snapshot.completedWaves.filter(w => w.index === 1);
  snapshot.status = 'paused';
  snapshot.stage = 'translate';
  snapshot.gates = [];
  snapshot.lastError = null;
  state.harness = harnessState.normalizeHarnessState(snapshot);
  const lockedLine = state.lineByNum.get(51);
  lockedLine.trans_message = nativeStrings.escapeStoredNewlines('Terkunci 51.');
  lockedLine.is_translated = true;
  lockedLine.human_locked = true;
  for (let n = 52; n <= 100; n++) {
    const l = state.lineByNum.get(n);
    l.trans_message = '';
    l.trans_name = null;
    l.is_translated = false;
    l.needs_review = false;
    delete l.needs_review_reason;
  }
  translateRequests = [];
  const resumeSummary = await engine.resumeHarness();
  check(resumeSummary.status === 'waiting_checkpoint', 'resume stops at wave-2 checkpoint');
  check(translateRequests.length > 0 && translateRequests.every(nums => nums.every(n => n >= 52)), 'resume skips completed wave 1 and locked line 51');
  check(displayTrans(state.lineByNum.get(51)) === 'Terkunci 51.' && state.lineByNum.get(51).human_locked, 'human_locked line preserved on resume');
  check(displayTrans(state.lineByNum.get(3)) === 'Teks 3 diperbaiki.', 'wave 1 output preserved on resume');
  const cp2b = pendingGate('checkpoint');
  check(cp2b && cp2b.payload.wave === 2, 'resumed checkpoint is wave 2');
  gates.resolveHarnessGate(cp2b.id, { action: 'continue', terms: [], answers: {}, selectedFindings: [] });
  await waitFor(() => state.harness.status === 'completed', 'resumed run completed');
  check(state.harness.completedWaves.length === 2, 'resumed run completed both waves');
})();

// ---------------------------------------------------------------------------
// 5. Workflow: Mode B (batch approval before write)
// ---------------------------------------------------------------------------
section('Mode B: batch approval before write');
await (async () => {
  setupLines(10);
  aiScenario = { translate: defaultTranslateLine, review: () => [] };
  const startPrompt = engine.startHarness({ mode: 'B', waveSize: 50, batchSize: 5 });
  await resolveNextGate('conventions', g => approveConventions(g));
  await startPrompt;
  await waitFor(() => !!pendingGate('batch_approval'), 'batch approval 1');
  const b1 = pendingGate('batch_approval');
  check(b1.payload.items.length === 5 && b1.payload.items[0].line_num === 1, 'batch 1 covers lines 1-5');
  check(!state.lineByNum.get(1).is_translated, 'batch not written before approval');
  gates.resolveHarnessGate(b1.id, { approved: true });
  await waitFor(() => !!pendingGate('batch_approval') && pendingGate('batch_approval').id !== b1.id, 'batch approval 2');
  check(state.lineByNum.get(1).is_translated, 'batch 1 written after approval');
  check(!state.lineByNum.get(6).is_translated, 'batch 2 not written before approval');
  const b2 = pendingGate('batch_approval');
  check(b2.payload.items[0].line_num === 6, 'batch 2 covers lines 6-10');
  gates.resolveHarnessGate(b2.id, { approved: true });
  await waitFor(() => state.harness.status === 'completed', 'Mode B completed');
  check(state.lineByNum.get(10).is_translated, 'batch 2 written after approval');
  check(state.harness.decisionLog.filter(e => e.type === 'gate_batch_approval').length === 2, 'both batch approvals logged');
  check(state.harness.decisionLog.some(e => e.type === 'wave_completed'), 'Mode B wave checkpoint saved');
})();

// ---------------------------------------------------------------------------
// 6. Workflow: Mode A (auto + validation retry + auto review apply)
// ---------------------------------------------------------------------------
section('Mode A: validation retry + auto review');
await (async () => {
  setupLines(5);
  aiScenario = {
    translate: defaultTranslateLine,
    firstTranslationBad: true,
    review: () => [{
      line_num: 1,
      category: 'A',
      severity: 3,
      issue: 'Kurang tepat.',
      suggestion: 'Teks 1 revisi.',
    }],
  };
  const startPrompt = engine.startHarness({ mode: 'A', waveSize: 50, batchSize: 5 });
  await resolveNextGate('conventions', g => approveConventions(g));
  await startPrompt;
  await waitFor(() => state.harness.status === 'completed', 'Mode A completed');
  check(translateRequests.length >= 2, 'validation failure triggered correction retry');
  check(state.harness.decisionLog.some(e => e.type === 'validation_retry'), 'validation retry logged');
  check(displayTrans(state.lineByNum.get(1)) === 'Teks 1 revisi.', 'auto review suggestion applied');
  check(!state.lineByNum.get(1).human_locked, 'auto-applied review does not lock line');
  const finding = state.harness.reviewFindings[0];
  check(finding && finding.status === 'applied', 'auto review finding marked applied');
  check(state.harness.decisionLog.some(e => e.type === 'review_finding_applied'), 'auto review apply logged');
  check(!state.harness.gates.some(g => g.status === 'pending'), 'no pending gates after Mode A completion');
})();

// ---------------------------------------------------------------------------
// 7. Workflow: Mode C (unattended explicit confirm + needs_review + explore 100%)
// ---------------------------------------------------------------------------
section('Mode C: explicit opt-in, explore 100%, needs_review');
await (async () => {
  setupLines(60);
  aiScenario = {};
  const rejected = await engine.startHarness({ mode: 'C' });
  check(rejected.status === 'error' && /eksplisit|unattended/i.test(rejected.message || ''), 'Mode C without explicit confirm is rejected');
  check(state.harness.status === 'idle', 'rejected Mode C does not start');

  aiScenario = {
    translate: defaultTranslateLine,
    badKanaAlways: true,
    meta: {
      new_terms: [{ source: 'テスト', target: 'Tes', type: 'term' }],
      questions: [],
      uncertain: [{ line_num: 1, reason: 'Pilihan istilah ragu antara Tes dan Uji.' }],
    },
    review: () => [],
  };
  const res = await engine.startHarness({ mode: 'C', confirmUnattended: true, waveSize: 50, batchSize: 60, exploreChunkLines: 50 });
  check(res.status === 'completed', 'Mode C completed without human gates');
  check(state.harness.exploreChunks.length === 2, 'Mode C explored 100% lines in 2 chunks');
  check(state.harness.decisionLog.filter(e => e.type === 'explore_chunk').length === 2, 'both explore chunks logged');
  check(state.harness.conventionsStatus === 'approved' && state.harness.conventionsApprovedBy === 'auto', 'Mode C auto-approves conventions');
  check(state.harness.decisionLog.some(e => e.type === 'conventions_approved' && e.actor === 'auto'), 'auto approval logged as auto');
  check(state.harness.completedWaves.length === 2, 'Mode C saved both wave checkpoints');
  check(state.harness.needsReview.some(n => n.kind === 'kana_kanji_residue'), 'validation failure recorded to needs_review');
  check(state.harness.needsReview.some(n => n.kind === 'uncertain'), 'uncertain choice recorded to needs_review');
  check(state.lineByNum.get(1).needs_review === true && !!state.lineByNum.get(1).needs_review_reason, 'line flagged needs_review');
  check(translateRequests.filter(nums => nums.includes(1)).length >= 3, 'Mode C retried validation before yielding to needs_review');
  check(!state.harness.gates.some(g => g.status === 'pending'), 'Mode C left no pending human gates');
})();

// ---------------------------------------------------------------------------
// 8. Copy-paste path (paste gates)
// ---------------------------------------------------------------------------
section('Copy-paste path: paste gates for explore/translate/review');
await (async () => {
  setupLines(5, { apiKey: '' });
  aiScenario = { review: () => [] };
  const runPromise = engine.startHarness({ mode: 'C', confirmUnattended: true, aiPath: 'paste', waveSize: 50, batchSize: 5 });
  let pasteGates = 0;
  while (true) {
    await waitFor(() => !!pendingGate('paste') || state.harness.status === 'completed' || state.harness.status === 'error', 'paste gate or completion');
    if (state.harness.status === 'completed') break;
    if (state.harness.status === 'error') throw new Error('Copy-paste run error: ' + state.harness.lastError);
    const gate = pendingGate('paste');
    pasteGates++;
    const prompt = String(gate.payload?.prompt || '');
    let response;
    if (prompt.includes('story-exploration stage')) {
      response = exploreJson(1, 0);
    } else if (prompt.includes('translation stage of CopasTool')) {
      const payload = extractPayloadLines(prompt);
      response = formatTranslationResponse(payload, defaultTranslateLine);
    } else if (prompt.includes('review stage of CopasTool')) {
      response = '{"findings":[]}';
    } else {
      throw new Error('Unexpected paste gate prompt');
    }
    gates.resolveHarnessGate(gate.id, { text: response });
    await sleep(2);
  }
  const summary = await runPromise;
  check(summary.status === 'completed', 'copy-paste Mode C completed');
  check(pasteGates >= 3, 'paste gates used for explore, translate and review');
  check(state.lineByNum.get(5).is_translated, 'copy-paste translation written');
  check(state.harness.decisionLog.filter(e => e.type === 'gate_paste').length === pasteGates, 'paste gate decisions logged');
})();

// ---------------------------------------------------------------------------
// 8a. MCP core tools (shared handlers used by the MCP bridge)
// ---------------------------------------------------------------------------
const mutationCalls = [];
const agentReviewMock = {
  async gateMutation(kind, items, _opts) {
    mutationCalls.push({ kind, items });
    if (items.length <= 10) return true;
    const decision = await gates.requestRuntimeGate({
      type: 'mcp_approval',
      title: `Pratinjau diff ${kind} (${items.length} baris)`,
      payload: { kind, items },
    });
    const rec = decision && typeof decision === 'object' ? decision : {};
    return rec.approved === true;
  },
};
Object.assign(modules, {
  './harness-engine': engine,
  './harness-validation': validation,
  './harness-gates': gates,
  './agent-review': agentReviewMock,
});
const mcpTools = loadTs('mcp-tools', {
  './state': stateModule,
  './project': projectMock,
  './harness-state': harnessState,
  './harness-validation': validation,
  './selection': selectionMock,
  './translate': translateMock,
  './glossary': glossaryMock,
  './string-utils': stringMock,
  './harness-engine': engine,
  './harness-gates': gates,
  './agent-review': agentReviewMock,
});

// ---------------------------------------------------------------------------
// 8b. Skill runtime: activation, prompt injection, first-call approval, Android
// ---------------------------------------------------------------------------
section('Skill runtime: per-project activation, approval gate, Android disable');
await (async () => {
  mockLocalStorage.clear();
  setupLines(2);
  state.harness.enabledSkills = undefined; // default: all installed skills active
  mockAndroid = false;
  const installed = await skillsModule.ensureBuiltinSkillInstalled();
  check(installed.id === 'builtin-honorific-jp-id' && skillsModule.listInstalledSkills().length === 1, 'builtin skill installed');
  check(skillsModule.isSkillEnabled(installed.id), 'builtin skill enabled by default');
  const promptSection = skillsModule.buildSkillPromptSection('translate');
  check(promptSection.includes('SKILL INSTRUCTIONS: honorific-jp-id') && promptSection.includes('check_honorifics'), 'skill instructions + tool injected into translate prompt');
  check(!skillsModule.buildSkillPromptSection('explore').includes('END SKILL INSTRUCTIONS') === false, 'stage injection includes builtin stages');

  const badInput = { lines: [
    { line_num: 1, source: '先輩、おはよう', translation: 'Selamat pagi, Senpai.' },
    { line_num: 2, source: 'スピカちゃん、待って', translation: 'Spica, tunggu!' },
  ] };
  const pending = skillsModule.runSkillTool('builtin-honorific-jp-id', 'check_honorifics', badInput);
  await waitFor(() => !!pendingGate('skill_tool'), 'skill approval gate');
  const gate = pendingGate('skill_tool');
  check(gate.payload.skillName === 'honorific-jp-id' && gate.payload.toolName === 'check_honorifics', 'approval gate shows skill/tool');
  check(!state.harness.skillToolApprovals['builtin-honorific-jp-id:check_honorifics'], 'not approved before user decision');
  gates.resolveHarnessGate(gate.id, { approved: true, remember: true });
  const firstRun = await pending;
  check(firstRun.ok === true && firstRun.result.checked === 2, 'approved skill tool returns JSON result');
  check(firstRun.result.findings.some(f => f.line_num === 2 && f.kind === 'honorific_dropped'), 'skill tool finds dropped honorific');
  check(state.harness.skillToolApprovals['builtin-honorific-jp-id:check_honorifics'] === 'approved', 'approval remembered for project');
  check(state.harness.decisionLog.some(e => e.type === 'skill_tool_approved'), 'tool approval logged');
  check(state.harness.decisionLog.some(e => e.type === 'skill_tool_call'), 'tool call logged');

  // Second call must not ask for approval again.
  const secondRun = await skillsModule.runSkillTool('builtin-honorific-jp-id', 'check_honorifics', {
    lines: [{ line_num: 1, source: '先輩、おはよう', translation: 'Selamat pagi, Senpai.' }],
  });
  check(secondRun.ok === true && secondRun.result.findings.length === 0, 'second call runs without approval gate');
  check(!pendingGate('skill_tool'), 'no extra approval gate on second call');

  // Per-project disable stops both injection and tool execution.
  skillsModule.enableSkillForCurrentProject('builtin-honorific-jp-id', false);
  check(!skillsModule.isSkillEnabled('builtin-honorific-jp-id'), 'skill disabled per project');
  check(skillsModule.buildSkillPromptSection('translate') === '', 'disabled skill not injected');
  const deniedByInactive = await skillsModule.runSkillTool('builtin-honorific-jp-id', 'check_honorifics', badInput);
  check(deniedByInactive.ok === false && /tidak aktif/i.test(deniedByInactive.error), 'disabled skill tool rejected');
  skillsModule.enableSkillForCurrentProject('builtin-honorific-jp-id', true);

  // Android: text instructions still active, code tools disabled with clear message.
  mockAndroid = true;
  check(skillsModule.skillCodeToolsAvailable() === false, 'code tools unavailable on Android');
  const androidPrompt = skillsModule.buildSkillPromptSection('translate');
  check(androidPrompt.includes('Tool kode skill nonaktif'), 'Android prompt notes code tools disabled');
  const androidRunner = await skillsModule.runSkillTool('builtin-honorific-jp-id', 'check_honorifics', { text: 'x' });
  check(androidRunner.ok === false && /nonaktif di Android/i.test(androidRunner.error), 'Android tool call returns clear disabled message');
  mockAndroid = false;

  // Custom skill install from a folder (metadata + tool list).
  const custom = await skillsModule.installSkillFromFiles([
    { relativePath: 'my-skill/SKILL.md', text: '---\nname: custom-skill-test\ndescription: Uji custom\nstages: [translate]\ntools:\n  - name: echo\n    command: python scripts/echo.py\n    description: Echo JSON\nschema: {type: object}\n---\nIkuti instruksi custom.' },
    { relativePath: 'my-skill/scripts/echo.py', text: 'print("{}")\n' },
  ]);
  check(custom.id === 'skill_custom-skill-test' && custom.tools.length === 1, 'custom skill installed from folder');
  check(skillsModule.isSkillEnabled(custom.id), 'newly installed skill enabled for current project');
  check(skillsModule.buildSkillPromptSection('translate').includes('custom-skill-test'), 'custom skill injected on translate');
  check(!skillsModule.buildSkillPromptSection('review').includes('custom-skill-test'), 'custom skill respects declared stages');
  await skillsModule.uninstallSkill(custom.id);
  check(!skillsModule.listInstalledSkills().some(s => s.id === custom.id), 'custom skill removed');
})();

// ---------------------------------------------------------------------------
// 8c. MCP tool handlers: read lines/context, glossary, validation, apply/clear
// ---------------------------------------------------------------------------
section('MCP core tools: read, glossary, validation, mutation approval');
await (async () => {
  setupLines(20);
  state.harness.enabledSkills = undefined;
  mutationCalls.length = 0;
  const info = await mcpTools.executeMcpTool('get_project_info', {});
  check(info.ok === true && info.info.total_lines === 20 && info.info.name === 'Test Project', 'get_project_info returns project stats');
  const gl = await mcpTools.executeMcpTool('update_glossary', {
    entries: [{ source: 'テスト', target: 'Tes', type: 'term', desc: 'uji' }],
    mode: 'merge',
  });
  check(gl.ok === true && state.glossaryText.includes('テスト = Tes'), 'update_glossary merge updates project glossary');
  const glRead = await mcpTools.executeMcpTool('get_glossary', {});
  check(glRead.ok === true && glRead.glossary_text.includes('テスト = Tes') && glRead.entries === 1, 'get_glossary reads project glossary');
  const linesRes = await mcpTools.executeMcpTool('get_lines', { start: 1, end: 5, limit: 3 });
  check(linesRes.ok === true && linesRes.count === 3 && linesRes.lines[0].line_num === 1 && linesRes.lines[0].message === 'テスト文', 'get_lines returns range with limit');
  const ctxRes = await mcpTools.executeMcpTool('get_context', { line_num: 10, radius: 2 });
  check(ctxRes.ok === true && ctxRes.lines.length === 5 && ctxRes.lines.some(l => l.target && l.line_num === 10), 'get_context returns neighbors and target marker');
  const searchRes = await mcpTools.executeMcpTool('search_lines', { query: 'テスト', limit: 4 });
  check(searchRes.ok === true && searchRes.count === 4, 'search_lines searches source lines');

  // Validation on existing translations
  state.lineByNum.get(1).trans_message = 'Teks 1.';
  state.lineByNum.get(1).is_translated = true;
  state.lineByNum.get(2).trans_message = 'テSalah 2.';
  state.lineByNum.get(2).is_translated = true;
  const valRes = await mcpTools.executeMcpTool('run_validation', { line_nums: [1, 2] });
  check(valRes.ok === true && valRes.checked_lines === 2, 'run_validation checks requested lines');
  check(valRes.issues.some(i => i.line_num === 2 && i.kind === 'kana_kanji_residue'), 'run_validation reports kana residue');

  // Small apply (<=10): no gate.
  const beforeMutations = mutationCalls.length;
  const applySmall = await mcpTools.executeMcpTool('apply_translations', {
    translations: [
      { line_num: 3, trans_message: 'Teks 3.' },
      { line_num: 4, trans_message: 'Teks 4.' },
    ],
  });
  check(applySmall.ok === true && applySmall.applied === 2, 'apply_translations applies small batch');
  check(mutationCalls.length === beforeMutations + 1 && mutationCalls.at(-1).items.length === 2, 'small apply goes through shared gateMutation helper');
  check(displayTrans(state.lineByNum.get(3)) === 'Teks 3.', 'small apply writes line');

  // Large apply (>10): requires user approval diff gate before writing.
  const updates12 = Array.from({ length: 12 }, (_, i) => ({ line_num: 5 + i, trans_message: `Bulk ${5 + i}.` }));
  const beforeLarge = mutationCalls.length;
  const applyPromise = mcpTools.executeMcpTool('apply_translations', { translations: updates12 });
  await waitFor(() => !!pendingGate('mcp_approval'), 'mcp large mutation gate');
  check(!state.lineByNum.get(5).is_translated, 'large MCP mutation waits before writing');
  const mcpGate = pendingGate('mcp_approval');
  check(mcpGate.payload.items.length === 12, 'mutation gate carries 12-item diff preview');
  gates.resolveHarnessGate(mcpGate.id, { approved: true });
  const applyLarge = await applyPromise;
  check(applyLarge.ok === true && applyLarge.applied === 12, 'large apply writes after approval');
  check(mutationCalls.length === beforeLarge + 1, 'large apply used one shared mutation gate');
  check(displayTrans(state.lineByNum.get(16)) === 'Bulk 16.', 'large apply wrote last line');

  // Human-locked lines are skipped (not overwritten by automated MCP calls).
  const l5 = state.lineByNum.get(5);
  l5.human_locked = true;
  l5.trans_message = 'Manual terkunci.';
  const lockedApply = await mcpTools.executeMcpTool('apply_translations', {
    translations: [{ line_num: 5, trans_message: 'Timpa!' }, { line_num: 3, trans_message: 'Teks 3b.' }],
  });
  check(lockedApply.ok === true && lockedApply.applied === 1 && lockedApply.skipped_locked.includes(5), 'locked line skipped by MCP apply');
  check(displayTrans(l5) === 'Manual terkunci.', 'locked line translation preserved');

  // Clear translations also uses gate for >10 lines and skips locked.
  const clearNums = Array.from({ length: 12 }, (_, i) => 5 + i);
  const clearBefore = mutationCalls.length;
  const clearPromise = mcpTools.executeMcpTool('clear_translations', { line_nums: clearNums });
  await waitFor(() => !!pendingGate('mcp_approval'), 'mcp clear gate');
  const clearGate = pendingGate('mcp_approval');
  check(clearGate.payload.items.length === 11, 'clear gate skips locked line in preview (11 of 12)');
  gates.resolveHarnessGate(clearGate.id, { approved: true });
  const clearRes = await clearPromise;
  check(clearRes.ok === true && clearRes.cleared === 11 && clearRes.skipped_locked.includes(5), 'clear removes unlocked lines, skips locked');
  check(clearRes && mutationCalls.length === clearBefore + 1, 'clear used shared mutation gate');

  // Large glossary replace requires approval; small merge does not.
  const replacePromise = mcpTools.executeMcpTool('update_glossary', { text: '[term] テスト = Uji', mode: 'replace' });
  await waitFor(() => !!pendingGate('mcp_approval'), 'mcp glossary replace gate');
  const gGate = pendingGate('mcp_approval');
  gates.resolveHarnessGate(gGate.id, { approved: true });
  const replaceRes = await replacePromise;
  check(replaceRes.ok === true && state.glossaryText === '[term] テスト = Uji', 'approved glossary replace applies');

  const status = await mcpTools.executeMcpTool('get_harness_status', {});
  check(status.ok === true && status.mode === 'H' && status.progress.total_lines === 20, 'get_harness_status returns harness status/progress');
  const logRes = await mcpTools.executeMcpTool('get_decision_log', { limit: 100 });
  check(logRes.ok === true && logRes.entries.some(e => e.type === 'mcp_apply_translations'), 'get_decision_log returns MCP decisions');

  // list_projects uses dashboard metadata / directory listing instead of reading every project file.
  const originalGetOpfsRoot = stateModule.getOpfsRoot;
  const originalProjects = state.dashboardProjects;
  stateModule.getOpfsRoot = async () => ({
    async *entries() {
      yield ['proj_alpha.copas', { kind: 'file' }];
      yield ['_skills', { kind: 'directory' }];
      yield ['proj_beta.cstl', { kind: 'file' }];
    },
  });
  state.dashboardProjects = [{
    id: 'proj_alpha.copas', name: 'Alpha Project', projectType: 'json', totalLines: 42,
    translatedLines: 21, fileCount: 2, updatedAt: 111,
  }];
  const listRes = await mcpTools.executeMcpTool('list_projects', {});
  check(listRes.ok === true && listRes.projects.length === 2, 'list_projects lists project files only');
  const alpha = listRes.projects.find(p => p.id === 'proj_alpha.copas');
  const beta = listRes.projects.find(p => p.id === 'proj_beta.cstl');
  check(alpha && alpha.name === 'Alpha Project' && alpha.total_lines === 42 && alpha.translated_lines === 21, 'list_projects uses cached dashboard metadata');
  check(beta && beta.name === 'proj_beta' && beta.indexed === false, 'list_projects falls back to filename without reading file');
  stateModule.getOpfsRoot = originalGetOpfsRoot;
  state.dashboardProjects = originalProjects;
})();

// ---------------------------------------------------------------------------
// 9. Old project compatibility normalization (no harness field / old lines)
// ---------------------------------------------------------------------------
section('Old project compatibility');
{
  const normalized = harnessState.normalizeHarnessState(undefined);
  check(normalized.version === 1 && normalized.status === 'idle' && normalized.mode === 'H', 'missing harness field -> empty default state');
  const partial = harnessState.normalizeHarnessState({ mode: 'A', config: { waveSize: 99999 }, gates: null });
  check(partial.mode === 'A' && partial.config.waveSize === 10000 && Array.isArray(partial.gates), 'partial/invalid persisted harness normalized');
  const line = stateModule.normalizeLineDict({ line_num: 7, file: 'a.json', name: null, message: 'テスト', trans_message: 'Tes', is_translated: true, human_locked: true, needs_review: true, needs_review_reason: 'ragu' });
  check(line.human_locked === true && line.needs_review === true && line.needs_review_reason === 'ragu', 'normalizeLineDict preserves new optional lock/review fields');
  const oldLine = stateModule.normalizeLineDict({ line_num: 8, file: 'a.json', name: null, message: 'テスト', trans_message: null, is_translated: false });
  check(oldLine.human_locked === undefined && oldLine.needs_review === undefined, 'old line without new fields still loads cleanly');
}

if (originalFetch) globalThis.fetch = originalFetch;

console.log(`\nHarness checks: ${checks} checks, ${failures} failures`);
if (failures > 0) process.exit(1);
