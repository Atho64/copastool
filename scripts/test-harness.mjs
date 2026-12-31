// Automated checks for the chat-first Copas-Skill workflow: mechanical
// validation, native builtin installation, guarded Python helpers with project
// sync, MCP core handlers, and old-project normalization.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const nativeConstants = await import('../src/constants.ts');
const nativeStrings = await import('../src/string-utils.ts');
const nativeSpeakers = await import('../src/speaker-name.ts');
const nativeJsonRepair = await import('../src/json-repair.ts');
const markedPackage = await import('marked');
// Sanitization is exercised in Chromium; Node only needs the marked parser boundary.
const dompurifyPackage = { sanitize: html => html };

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
function readTree(dir, prefix = '') {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__' || entry.name === '.git') continue;
      Object.assign(out, readTree(full, rel));
    } else if (entry.isFile() && entry.name !== '.gitignore') {
      out[rel] = fs.readFileSync(full, 'utf8');
    }
  }
  return out;
}

const TEST_STORAGE = fs.mkdtempSync(path.join(os.tmpdir(), 'copas-harness-test-'));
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
let fetchImpl = async () => { throw new Error('Fetch mock belum diatur.'); };
function loadTs(name, extraModules = {}, globals = {}) {
  const key = './' + name;
  if (modules[key] && Object.keys(extraModules).length === 0) return modules[key];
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
    URLSearchParams,
    Response,
    Headers,
    AbortController,
    fetch: (...args) => fetchImpl(...args),
    localStorage: mockLocalStorage,
    ...globals,
    require(id) {
      if (id in extraModules) return extraModules[id];
      if (id in modules) return modules[id];
      throw new Error(`Unexpected import "${id}" while loading ${name}.ts`);
    },
  }, { filename: name + '.ts' });
  if (!modules[key]) modules[key] = exports;
  return exports;
}

// ---------------------------------------------------------------------------
// Core modules and mocks
// ---------------------------------------------------------------------------
const harnessTypes = loadTs('harness-types');
const stateModule = loadTs('state', {
  './constants': nativeConstants,
  './string-utils': nativeStrings,
  './harness-types': harnessTypes,
});
const { state } = stateModule;

let queueSaves = 0;
let refreshCount = 0;
let lastHint = '';
const renderMock = {
  pushUndoSnapshot: () => { refreshCount++; },
  refreshWorkspaceFast: () => {},
  refreshAll: () => {},
  flashHint: msg => { lastHint = String(msg); },
};
const projectMock = {
  projectIsClosing: () => false,
  queueAutoSave: () => { queueSaves++; },
  closeProject: async () => {},
  fetchProjectData: async () => ({}),
  openProject: async () => {},
  isProjectFile: name => /\.(copas|cstl)$/i.test(String(name)),
  stripProjectExt: name => String(name).replace(/\.(copas|cstl)$/i, ''),
  buildProjectPersistenceSnapshot: () => ({
    version: '0.1.16',
    projectName: state.projectName,
    projectType: 'json',
    source_lang: state.sourceLang,
    target_lang: state.targetLang,
    use_dialogue_tags: true,
    disable_empty_line_validation: false,
    glossary_text: state.glossaryText,
    lines: state.lines,
  }),
};
modules['./state'] = stateModule;
modules['./constants'] = nativeConstants;
modules['./string-utils'] = nativeStrings;
modules['./harness-types'] = harnessTypes;
modules['./render'] = renderMock;
modules['./project'] = projectMock;
modules['./selection'] = {
  getDisplayOrderedLines: () => state.lines.filter(l => !l._hidden),
  scrollPreviewToLine: () => {},
};
modules['./line-label'] = { getLineDisplayName: l => l.name || 'Narasi' };
modules['./file-list'] = {};

const validation = loadTs('harness-validation', { './string-utils': nativeStrings });
modules['./harness-validation'] = validation;

const harnessState = loadTs('harness-state', {
  './state': stateModule,
  './harness-types': harnessTypes,
});
modules['./harness-state'] = harnessState;

const skillsFormat = loadTs('skills-format');
modules['./skills-format'] = skillsFormat;

let chatLang = 'id';
const chatEnglish = { ...loadTs('i18n/dict/ui').UI_EN, ...loadTs('i18n/dict/runtime').RUNTIME_EN };
modules['./i18n'] = {
  getLang: () => chatLang,
  t: (text, args) => (chatLang === 'en' ? chatEnglish[text] || text : text)
    .replace(/\{(\w+)\}/g, (s, key) => String(args?.[key] ?? s)),
};
loadTs('agent-plan');
const skillApproval = loadTs('skill-approval');
modules['./skill-approval'] = skillApproval;

// Native storage mock writes to a real temp folder so Python helpers run for real.
function storagePath(name) {
  const norm = String(name || '').replace(/\\/g, '/');
  if (!norm || norm.startsWith('/') || norm.includes('..') || /^[A-Za-z]:/.test(norm)) {
    throw new Error(`Path storage tidak valid: ${name}`);
  }
  return path.join(TEST_STORAGE, norm);
}
let nextMarkdownArtifact = null;
const nativeHarnessMock = {
  async nativeWriteStorageText(name, content) {
    const target = storagePath(name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(content), 'utf8');
    return true;
  },
  async nativeReadStorageText(name) {
    try { return fs.readFileSync(storagePath(name), 'utf8'); } catch { return null; }
  },
  async nativeDeleteStorageEntry(name) {
    try { fs.rmSync(storagePath(name), { recursive: true, force: true }); return true; } catch { return false; }
  },
  async nativeRunSkillTool(req) {
    const skillDir = path.join(TEST_STORAGE, '_skills', req.skillId);
    const workDir = path.join(TEST_STORAGE, '_skill_work', req.projectId);
    fs.mkdirSync(workDir, { recursive: true });
    const args = req.args.slice();
    if (args[0] !== '-m' && args[0] && fs.existsSync(path.join(skillDir, args[0]))) {
      args[0] = path.join(skillDir, args[0]);
    }
    const res = spawnSync(req.program === 'python' ? 'python' : req.program, args, {
      cwd: workDir,
      input: req.stdin,
      encoding: 'utf8',
      timeout: req.timeoutMs,
      env: {
        ...process.env,
        PYTHONPATH: path.join(skillDir, 'scripts'),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        COPAS_SKILL_DIR: skillDir,
        COPAS_PROJECT_DIR: workDir,
      },
    });
    const markdownFile = nextMarkdownArtifact;
    nextMarkdownArtifact = null;
    if (markdownFile) {
      const target = path.join(workDir, markdownFile.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, markdownFile.content, 'utf8');
    }
    return {
      exit_code: res.status,
      stdout: res.stdout || '',
      stderr: res.stderr || (res.error ? res.error.message : ''),
      truncated: false,
      timed_out: false,
      markdown_files: markdownFile ? [markdownFile] : [],
    };
  },
};
modules['./native-harness'] = nativeHarnessMock;

let tauriFlag = true;
let androidFlag = false;
modules['./native-storage'] = { isTauri: () => tauriFlag };
modules['./platform'] = { isAndroidPlatform: () => androidFlag };

const honorificFiles = {
  'SKILL.md': fs.readFileSync(path.join(ROOT, 'builtin-skills/honorific-jp-id/SKILL.md'), 'utf8'),
  'scripts/check_honorifics.py': fs.readFileSync(path.join(ROOT, 'builtin-skills/honorific-jp-id/scripts/check_honorifics.py'), 'utf8'),
};
modules['./builtin-skills'] = {
  BUILTIN_HONORIFIC_SKILL_ID: 'builtin-honorific-jp-id',
  BUILTIN_SKILL_IDS: ['builtin-honorific-jp-id'],
  BUILTIN_HONORIFIC_FILES: honorificFiles,
};
const copasTranslateFiles = readTree(path.join(ROOT, 'builtin-skills/copas-skill/Copas-Translate-Skill'));
const copasBundles = {
  'builtin-copas-translate': {
    id: 'builtin-copas-translate',
    name: 'Copas-Translate-Skill',
    version: 'dcf092a.5',
    files: copasTranslateFiles,
  },
};
modules['./builtin-copas-skill'] = {
  COPAS_TRANSLATE_SKILL_ID: 'builtin-copas-translate',
  COPAS_SKILL_VERSION: 'dcf092a.5',
  loadCopasBuiltinSkills: async () => copasBundles,
  getCachedCopasBuiltinFiles: id => copasBundles[id]?.files || null,
};

const skillsModule = loadTs('skills', {
  './state': stateModule,
  './skills-format': skillsFormat,
  './builtin-skills': modules['./builtin-skills'],
  './builtin-copas-skill': modules['./builtin-copas-skill'],
  './native-storage': modules['./native-storage'],
  './platform': modules['./platform'],
  './native-harness': nativeHarnessMock,
  './harness-state': harnessState,
  './skill-approval': skillApproval,
});
modules['./skills'] = skillsModule;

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
  formatGlossaryEntry(source, entry) {
    if (typeof entry === 'string') return `${source} = ${entry}`;
    return `[${entry.type || 'term'}] ${source} = ${entry.target}${entry.desc ? ` {${entry.desc}}` : ''}`;
  },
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
modules['./glossary'] = glossaryMock;

loadTs('skill-work-queue');
loadTs('model-roles');
const copasRuntime = loadTs('copas-skill-runtime', {
  './state': stateModule,
  './string-utils': nativeStrings,
  './skills': skillsModule,
  './native-harness': nativeHarnessMock,
  './project': projectMock,
  './render': renderMock,
  './harness-state': harnessState,
  './glossary': glossaryMock,
});
modules['./copas-skill-runtime'] = copasRuntime;

loadTs('agent-mutations');
// Run the actual commit logic so its lock checks cannot drift from the app.
const translationWriter = loadTs('translate', {
  './ai-format': {}, './increment': {}, './glossary': glossaryMock,
  './render': { ...renderMock, syncCheckboxUI() {} },
});

let gateCalls = [];
let gateApprove = true;
modules['./agent-review'] = {
  ...loadTs('agent-review'),
  gateMutation: async (kind, items) => {
    if (items.length <= 10) return true;
    gateCalls.push({ kind, count: items.length });
    return gateApprove;
  },
};

const mcpTools = loadTs('mcp-tools', {
  './state': stateModule,
  './project': projectMock,
  './harness-state': harnessState,
  './harness-validation': validation,
  './selection': modules['./selection'],
  './translate': translationWriter,
  './glossary': glossaryMock,
  './string-utils': nativeStrings,
  './skill-approval': skillApproval,
  './skills': skillsModule,
  './agent-review': modules['./agent-review'],
});
modules['./mcp-tools'] = mcpTools;

const apiRequestOptions = loadTs('api-request-options', { './state': stateModule });
modules['./api-request-options'] = apiRequestOptions;
modules['./http-fetch'] = { httpFetch: (...args) => fetchImpl(...args) };
const modelCatalog = loadTs('model-catalog');
modules['./model-catalog'] = modelCatalog;
const historyStore = loadTs('agent-history-store');
loadTs('agent-memory');
const subagentStore = loadTs('agent-subagent-store');
modules['./agent-subagent-store'] = subagentStore;
const aiCache = loadTs('ai-cache');
modules['./ai-cache'] = aiCache;
const aiClient = loadTs('ai-client', {
  './state': stateModule,
  './api-request-options': apiRequestOptions,
  './ai-cache': aiCache,
  './http-fetch': modules['./http-fetch'],
});
modules['./ai-client'] = aiClient;
const agentContext = loadTs('agent-context', { './state': stateModule });
modules['./agent-context'] = agentContext;
modules['./agent-plan'] = {
  restorePlan() {},
  getPlanSnapshot: () => [],
  getPlanPromptSection: () => '',
  failActivePlanStep() {},
  drainSteerMessages: () => null,
  beginPlanActivity: () => () => {},
  setAgentRunning() {},
  isAgentRunning: () => false,
  toolSetPlan: () => 'Rencana dibuat.',
  toolUpdatePlanStep: () => 'Rencana diperbarui.',
  toolCompletePlan: () => 'Rencana selesai.',
};
modules['./agent-sessions'] = {
  getActiveSessionPointer: () => '',
  writeSessionPointer() {},
  getSessionData: () => null,
  getSessionMeta: () => undefined,
  deleteSessionData() {},
  deriveSessionName: text => String(text || 'Sesi baru').slice(0, 32),
  legacyChatKey: () => 'test_agent_chat',
  persistActiveSession() {},
  renderSessionList() {},
  renameSession() {},
};
modules['./speaker-name'] = nativeSpeakers;
loadTs('ai-format');
loadTs('stream-rules');
modules['./vndb-anilist'] = {};
modules['marked'] = markedPackage;
modules['dompurify'] = dompurifyPackage;
const agentToolsSchema = loadTs('agent-tools-schema');
modules['./agent-tools-schema'] = agentToolsSchema;
modules['./agent-stop'] = loadTs('agent-stop');
loadTs('advisor-review');
loadTs('agent-advisor');
const aiAgent = loadTs('ai-agent', {
  './ai-format': modules['./ai-format'],
  './glossary': glossaryMock,
  'marked': markedPackage,
  'dompurify': dompurifyPackage,
  './state': stateModule,
  './selection': modules['./selection'],
  './agent-sessions': modules['./agent-sessions'],
  './translate': translationWriter,
  './project': projectMock,
  './render': renderMock,
  './vndb-anilist': modules['./vndb-anilist'],
  './ai-client': aiClient,
  './json-repair': nativeJsonRepair,
  './string-utils': nativeStrings,
  './i18n': modules['./i18n'],
  './skills': skillsModule,
  './copas-skill-runtime': copasRuntime,
});
modules['./ai-agent'] = aiAgent;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeLine(num, opts = {}) {
  return {
    line_num: num,
    file: opts.file ?? 'scene.json',
    name: opts.name ?? null,
    message: opts.message ?? 'テスト文',
    trans_name: opts.trans_name ?? null,
    trans_message: opts.trans_message ?? '',
    is_translated: opts.is_translated ?? !!opts.trans_message,
    ...(opts.extra || {}),
  };
}

function setupProject(lines, opts = {}) {
  state.currentProjectId = opts.id ?? 'proj_test.copas';
  state.projectName = opts.name ?? 'Proyek Test';
  state.sourceLang = 'Japanese';
  state.targetLang = 'Indonesian';
  state.disableEmptyLineValidation = false;
  state.lines = lines;
  state.lineByNum = new Map(lines.map(l => [l.line_num, l]));
  state.glossaryText = opts.glossary ?? '';
  state.harness = harnessTypes.createEmptyHarnessState();
}

function makeCandidate(num, trans_message, extra = {}) {
  return { line_num: num, trans_message, ...extra };
}

// ---------------------------------------------------------------------------
// 1. Mechanical validation
// ---------------------------------------------------------------------------
section('Mechanical validation');
{
  const lines = [
    makeLine(1, { name: 'スピカ', message: 'おはよう' }),
    makeLine(2, { message: '朝になった。' }),
    makeLine(3, { name: '先輩', message: '待って' }),
    makeLine(4, { message: '<i>大事</i>なこと' }),
  ];
  const issues = validation.validateBatchTranslations(lines, [
    makeCandidate(1, 'Selamat pagi', { trans_name: 'Spica' }),
    makeCandidate(1, 'Dobel'),
    makeCandidate(2, 'Pagi telah tiba.', { trans_name: 'Narator' }),
    makeCandidate(3, '先輩, tunggu'),
    makeCandidate(4, 'Hal penting'),
    makeCandidate(9, 'Lihat?'),
  ], { glossaryText: '[character] スピカ = Spica' });
  const kinds = new Set(issues.map(i => i.kind));
  check(kinds.has('duplicate_line'), 'duplicate line detected');
  check(kinds.has('unexpected_line'), 'unexpected line detected');
  check(kinds.has('speaker_missing'), 'missing translated speaker detected');
  check(kinds.has('speaker_unexpected'), 'unexpected narration speaker detected');
  check(kinds.has('kana_kanji_residue'), 'kana/kanji residue detected');
  check(kinds.has('tag_mismatch'), 'missing control tag detected');

  const emptyIssues = validation.validateBatchTranslations(
    [makeLine(5, { message: 'これは長い文章です。' })],
    [makeCandidate(5, '')],
  );
  check(emptyIssues.some(i => i.kind === 'empty_translation'), 'empty candidate detected');

  const missing = validation.validateBatchTranslations(lines.slice(0, 2), [
    makeCandidate(1, 'Selamat pagi', { trans_name: 'Spica' }),
  ]);
  check(missing.some(i => i.kind === 'missing_line'), 'missing line detected');

  const exceptions = validation.validateBatchTranslations(
    [makeLine(1, { message: 'おはよう' }), makeLine(2, { message: '<i>大事</i>なこと' })],
    [makeCandidate(1, 'おはよう'), makeCandidate(2, 'Hal penting')],
    {
      exceptions: {
        allowKanaKanjiOnLines: [1],
        tagExceptions: { 2: ['<i>', '</i>'] },
      },
    },
  );
  check(!exceptions.some(i => i.kind === 'kana_kanji_residue'), 'allowKanaKanjiOnLines bypasses residue');
  check(!exceptions.some(i => i.kind === 'tag_mismatch'), 'tagExceptions bypasses tag check');

  const existing = validation.validateExistingTranslations([
    makeLine(1, { name: 'スピカ', message: 'おはよう', trans_name: 'Spica', trans_message: 'Selamat pagi' }),
    makeLine(2, { message: '朝', trans_message: 'Pagi 朝' }),
  ]);
  check(existing.some(i => i.kind === 'kana_kanji_residue' && i.line_num === 2), 'existing translation validation catches residue');
  check(validation.hasBlockingIssues(existing), 'blocking issues helper works');

  const longLines = [makeLine(6, { message: '短い文です。' })];
  const longCandidate = [makeCandidate(6, 'Ini terjemahan yang sengaja dibuat jauh lebih panjang daripada teks aslinya supaya batas rasio panjang maksimal terlewati dengan jelas.')];
  const ratioOn = validation.validateBatchTranslations(longLines, longCandidate, { lengthRatioThreshold: 2.5 });
  check(ratioOn.some(i => i.kind === 'suspicious_length_long'), 'length ratio limit applies by default');
  const ratioExplicitOn = validation.validateBatchTranslations(longLines, longCandidate, { checkLengthRatio: true, lengthRatioThreshold: 2.5 });
  check(ratioExplicitOn.some(i => i.kind === 'suspicious_length_long'), 'length ratio limit applies when toggle on');
  const ratioOff = validation.validateBatchTranslations(longLines, longCandidate, { checkLengthRatio: false, lengthRatioThreshold: 2.5 });
  check(!ratioOff.some(i => i.kind === 'suspicious_length_long'), 'length ratio limit skipped when toggle off');
}

// ---------------------------------------------------------------------------
// 2. Native Copas-Translate-Skill + builtins
// ---------------------------------------------------------------------------
section('Native skills and prompts');
let installedBuiltins = [];
await (async () => {
  installedBuiltins = await skillsModule.ensureBuiltinSkillsInstalled();
  check(installedBuiltins.length === 2, 'two builtin skills installed (Copas Translate + honorific)');
  const copas = installedBuiltins.find(s => s.id === 'builtin-copas-translate');
  const honorific = installedBuiltins.find(s => s.id === 'builtin-honorific-jp-id');
  check(!!copas && copas.name === 'copas-translate-skill', 'Copas-Translate-Skill metadata parsed from vendored SKILL.md');
  check(copas.source === 'builtin' && copas.tools.some(t => t.name === 'copas_translate' && t.outputMode === 'text'), 'Copas builtin declares copas_translate text tool');
  check((copas.files || []).length >= 30, `Copas builtin contains references/scripts (${(copas.files || []).length} files)`);
  check(!!honorific && honorific.source === 'builtin', 'honorific example still installed');
  check(fs.existsSync(path.join(TEST_STORAGE, '_skills/builtin-copas-translate/SKILL.md')), 'Copas SKILL.md written to native skill storage');
  check(fs.existsSync(path.join(TEST_STORAGE, '_skills/builtin-copas-translate/scripts/cstl_translate/explore.py')), 'Copas Python helper written to native skill storage');
  check(!fs.existsSync(path.join(TEST_STORAGE, '_skills/builtin-copas-reverse')), 'reverse skill is not installed');
  check(skillsModule.isSkillEnabled('builtin-copas-translate'), 'Copas skill enabled by default');
  check(skillsModule.getActiveSkills()[0].id === 'builtin-copas-translate', 'Copas skill sorted first as primary');

  skillsModule.enableSkillForCurrentProject('builtin-copas-translate', false);
  check(!skillsModule.isSkillEnabled('builtin-copas-translate'), 'skill can be disabled per project');
  check(!skillsModule.getActiveSkills().some(s => s.id === 'builtin-copas-translate'), 'disabled skill excluded from active list');
  skillsModule.enableSkillForCurrentProject('builtin-copas-translate', true);
  check(skillsModule.isSkillEnabled('builtin-copas-translate'), 'skill can be re-enabled per project');

  // Legacy project saved an explicit list without the new primary builtin.
  state.harness.enabledSkills = ['builtin-honorific-jp-id'];
  state.harness.disabledSkills = [];
  check(skillsModule.isSkillEnabled('builtin-copas-translate'), 'primary builtin stays enabled for legacy project lists');
  state.harness.disabledSkills = ['builtin-copas-translate'];
  check(!skillsModule.isSkillEnabled('builtin-copas-translate'), 'explicit disabledSkills wins over primary default');
  state.harness.enabledSkills = undefined;
  state.harness.disabledSkills = [];
})();

{
  const prompt = skillsModule.buildAgentSkillPromptSection();
  check(prompt.includes('WORKFLOW UTAMA: COPAS-TRANSLATE-SKILL'), 'agent prompt marks Copas workflow as primary');
  check(prompt.includes('copas_translate'), 'agent prompt names native CLI tool');
  check(prompt.includes('Mode H, A, B, dan C'), 'agent prompt says modes are chosen in chat');
  check(prompt.includes('Tidak ada mode copy-paste'), 'agent prompt removes copy-paste');
  check(prompt.includes('references/review_taxonomy.md'), 'agent prompt lists skill references');
  check(prompt.includes('SKILL'), 'agent prompt includes skill instructions marker');
  check(prompt.includes('delegateAgents'), 'agent prompt exposes parallel subagents');
  const agentSchema = loadTs('agent-tools-schema');
  const toolNames = agentSchema.AGENT_TOOL_SCHEMAS.map(t => t.name);
  for (const name of ['copas_translate', 'readSkillFile', 'readSkillWorkFile', 'writeSkillWorkFile', 'editSkillWorkFile', 'delegateAgents']) {
    check(toolNames.includes(name), `agent tool schema includes ${name}`);
  }
  check(!toolNames.includes('copas_reverse'), 'agent tool schema omits reverse skill');
  const compact = skillsModule.buildAgentSkillPromptSection({ compact: true });
  check(compact.includes('readSkillFile') && compact.length < prompt.length, 'compact prompt is shorter and mentions readSkillFile');
  const ref = await skillsModule.readSkillFileText('Copas-Translate-Skill', 'references/copastool_workflows.md');
  check(ref.includes('CopasTool workflows'), 'readSkillFileText returns vendored reference');
  let traversalErr = '';
  try { await skillsModule.readSkillFileText('Copas-Translate-Skill', '../SKILL.md'); } catch (e) { traversalErr = String(e?.message || e); }
  check(/tidak valid/.test(traversalErr), 'readSkillFileText rejects traversal');

  const honorificRun = await skillsModule.runSkillTool('builtin-honorific-jp-id', 'check_honorifics', {
    lines: [
      { line_num: 1, source: '先輩、おはよう', translation: 'Selamat pagi, Senpai.' },
      { line_num: 2, source: 'スピカちゃん、待って', translation: 'Spica, tunggu!' },
    ],
  });
  check(honorificRun.ok === true, 'honorific builtin Python tool runs');
  const hr = honorificRun.result;
  check(hr && hr.checked === 2 && Array.isArray(hr.findings) && hr.findings.some(f => f.line_num === 2 && f.kind === 'honorific_dropped'), 'honorific tool reports dropped honorific');
}

// ---------------------------------------------------------------------------
// 3. Copas CLI runtime and project sync
// ---------------------------------------------------------------------------
section('Copas CLI runtime and project sync');
{
  const lines = [
    makeLine(1, { name: 'スピカ', message: 'おはよう' }),
    makeLine(2, { message: '朝になった。', trans_message: 'Lama sekali', is_translated: true, extra: { human_locked: true } }),
    makeLine(3, { message: '待って', name: '先輩' }),
  ];
  setupProject(lines, { glossary: '[character] スピカ = Spica' });

  // Pure diff honors human_locked and concurrent edits.
  const before = {
    lines: new Map(lines.map(l => [l.line_num, {
      num: l.line_num,
      trans_message: l.trans_message || '',
      trans_name: l.trans_name ?? null,
      is_translated: !!l.is_translated,
    }])),
    glossaryText: state.glossaryText,
  };
  const after = {
    glossary_text: '[character] スピカ = Spica\n[item] 炬燵 = kotatsu',
    lines: [
      { line_num: 1, trans_name: 'Spika', trans_message: 'Selamat pagi', is_translated: true },
      { line_num: 2, trans_message: 'Tidak boleh', is_translated: true },
      { line_num: 3, trans_name: 'Senpai', trans_message: 'Tunggu', is_translated: true },
    ],
  };
  const pure = copasRuntime.computeCopasProjectSync(before, after, state.lines, state.glossaryText);
  check(pure.updates.length === 2, 'sync diff returns changed unlocked lines');
  check(pure.updates.find(u => u.num === 1)?.trans_message === 'Selamat pagi', 'sync diff maps line 1');
  check(pure.skippedLocked.includes(2), 'sync diff skips human_locked line');
  check(pure.glossaryText === after.glossary_text, 'sync diff returns changed glossary');

  const concurrentGlossary = copasRuntime.computeCopasProjectSync(before, after, lines, 'User text');
  check(!concurrentGlossary.glossaryText && concurrentGlossary.glossaryConflict, 'manual glossary changes win over concurrent helper output');
  const sameGlossary = copasRuntime.computeCopasProjectSync(before, after, lines, after.glossary_text);
  check(!sameGlossary.glossaryConflict && !sameGlossary.glossaryText, 'identical glossary changes do not conflict');

  // Real Python state command through native runner + synced workdir.
  const stateRun = await copasRuntime.runCopasCliTool('copas_translate', {
    module: 'cstl_translate.state',
    args: ['show', 'project.copas'],
  });
  check(stateRun.includes('human_locked 1'), 'state show counts editor locks from the snapshot');
  check(stateRun.includes('conventions') && !stateRun.startsWith('Error:'), 'copas_translate runs real Python state helper');
  check(fs.existsSync(path.join(TEST_STORAGE, '_skill_work/proj_test.copas/project.copas')), 'project.copas exported into skill workdir');

  // Work file helpers.
  const fixes = [
    { line_num: 1, trans_name: 'Spika', trans_message: 'Selamat pagi' },
    { line_num: 2, trans_message: 'Coba timpa' },
    { line_num: 3, trans_name: 'Senpai', trans_message: 'Tunggu' },
  ].map(x => JSON.stringify(x)).join('\n') + '\n';
  const writeRes = await copasRuntime.writeSkillWorkFile('fixes.jsonl', fixes);
  check(writeRes.includes('fixes.jsonl'), 'writeSkillWorkFile writes work file');
  const readBack = await copasRuntime.readSkillWorkFile('fixes.jsonl');
  check(readBack.includes('Selamat pagi'), 'readSkillWorkFile reads work file');
  let projectWriteErr = '';
  try { await copasRuntime.writeSkillWorkFile('project.copas', '{}'); } catch (e) { projectWriteErr = String(e?.message || e); }
  check(/Jangan menulis project\.copas/.test(projectWriteErr), 'direct write to project.copas rejected');

  refreshCount = 0;
  queueSaves = 0;
  const applyRun = await copasRuntime.runCopasCliTool('copas_translate', {
    module: 'cstl_translate.batch',
    args: ['apply', 'project.copas', 'fixes.jsonl', '--source', 'editor', '--reason', 'test'],
  });
  check(applyRun.includes('sinkronisasi proyek'), 'batch apply reports project sync');
  check(state.lineByNum.get(1).trans_message === 'Selamat pagi', 'batch apply syncs line 1 translation');
  check(state.lineByNum.get(1).trans_name === 'Spika', 'batch apply syncs line 1 trans_name');
  check(state.lineByNum.get(2).trans_message === 'Lama sekali', 'batch apply never overwrites human_locked line 2');
  check(state.lineByNum.get(3).trans_message === 'Tunggu', 'batch apply syncs line 3');
  check(queueSaves > 0, 'project sync triggers autosave');
  check(refreshCount > 0, 'project sync refreshes workspace');

  check(applyRun.includes('applied 2 of 3; rejected 1') && applyRun.includes('rejected #2: human_locked'),
    'Python recognizes editor locks and reports only committed rows');
  const provenance = await copasRuntime.readSkillWorkFile('project.copas.provenance.jsonl');
  check(provenance.trim().split('\n').length === 2, 'Python records provenance only for the two accepted rows');
  const batch = file => copasRuntime.runCopasCliTool('copas_translate', {
    module: 'cstl_translate.batch', args: ['apply', 'project.copas', file, '--source', 'editor', '--reason', 'test'],
  });
  const show = () => copasRuntime.runCopasCliTool('copas_translate', { module: 'cstl_translate.state', args: ['show', 'project.copas'] });
  await copasRuntime.writeSkillWorkFile('partial.jsonl', [
    { line_num: 1, trans_name: 'Spica', trans_message: 'Partial good' },
    { line_num: 999999, trans_message: 'Unknown' },
  ].map(x => JSON.stringify(x)).join('\n'));
  const roles = modules['./model-roles'];
  const originalAdvisorCompletion = aiClient.chatCompletionText;
  roles.setAdvisorEnabled(true);
  let reviewRequest;
  try {
    await copasRuntime.writeSkillWorkFile('decisions.json', JSON.stringify({ conventions: { mode: 'A', status: 'approved' } }));
    await copasRuntime.writeSkillWorkFile('STYLE_GUIDE.md', 'Gunakan kalimat ringkas.');
    await copasRuntime.writeSkillWorkFile('advisor-wave.jsonl', JSON.stringify({ line_num: 3, trans_message: 'Tunggulah sebentar.' }));
    const finding = { id: 'f1', line_num: 3, category: 'B', severity: 2, offending: 'Tunggulah', proposed: 'Tunggu', reason: 'Akhiran tidak diperlukan.' };
    aiClient.chatCompletionText = async (prompt, opts) => {
      reviewRequest = { prompt, role: opts.role };
      return [finding, { ...finding, id: 'locked', line_num: 2, offending: 'Lama' }].map(row => JSON.stringify(row)).join('\n');
    };
    const wave = await batch('advisor-wave.jsonl');
    check(reviewRequest?.role === 'review' && reviewRequest.prompt.includes('Gunakan kalimat ringkas.')
      && reviewRequest.prompt.includes('Tunggulah sebentar.') && !reviewRequest.prompt.includes('Lama sekali'), 'Copas wave passes only changed lines and style guide to the review role');
    check(wave.includes('Temuan masuk Perlu ditinjau') && state.harness.needsReview.some(item => item.kind === 'advisor' && item.line_num === 3)
      && lines[2].trans_message === 'Tunggulah sebentar.' && lines[1].trans_message === 'Lama sekali', 'mode A records findings after native preflight without applying or blocking');
    check(state.harness.decisionLog.some(item => item.type === 'advisor_review' && item.data?.gateMode === 'python-review-pre'),
      'advisor wave uses the real Python review pre gate');
    const applied = await copasRuntime.applyAdvisorBatch(state.currentProjectId, [
      { num: 3, oldText: 'Tunggulah sebentar.', newText: 'Tunggu sebentar.' },
      { num: 2, oldText: 'Lama sekali', newText: 'Jangan timpa' },
    ], () => false);
    check(applied === 1 && lines[2].trans_message === 'Tunggu sebentar.' && lines[1].trans_message === 'Lama sekali', 'selected advisor fixes use native batch apply without replacing locked rows');
  } finally {
    roles.setAdvisorEnabled();
    aiClient.chatCompletionText = originalAdvisorCompletion;
  }
  const mixed = await batch('partial.jsonl');
  check(mixed.includes('exit_code: 3') && mixed.includes('rejected #999999') && lines[0].trans_message === 'Partial good',
    'mixed Python apply syncs only successful rows and reports rejected IDs');
  await show();
  const readProject = async () => JSON.parse(await copasRuntime.readSkillWorkFile('project.copas', 40000));
  check((await readProject()).lines[0].trans_message === 'Partial good', 'next export retains accepted rows');

  const runNative = nativeHarnessMock.nativeRunSkillTool;
  try {
    let resume, started;
    const hold = new Promise(resolve => { resume = resolve; });
    const entered = new Promise(resolve => { started = resolve; });
    const events = [];
    nativeHarnessMock.nativeRunSkillTool = async req => {
      events.push(req.args[2]);
      const result = await runNative(req);
      if (req.args.includes('race.jsonl')) { started(); await hold; }
      return result;
    };
    await copasRuntime.writeSkillWorkFile('race.jsonl', JSON.stringify({ line_num: 1, trans_message: 'Race demo' }));
    const worker = batch('race.jsonl');
    await entered;
    const observer = show();
    await new Promise(resolve => setTimeout(resolve, 30));
    check(events.length === 1, 'second worker waits until first import finishes');
    resume();
    await Promise.all([worker, observer]);
    check(events.length === 2 && lines[0].trans_message === 'Race demo' && (await readProject()).lines[0].trans_message === 'Race demo',
      'parallel state show cannot overwrite a successful Python update');

    nativeHarnessMock.nativeRunSkillTool = async () => {
      const snapshot = JSON.parse(fs.readFileSync(storagePath('_skill_work/proj_test.copas/project.copas'), 'utf8'));
      snapshot.lines[0].trans_message = 'failed write';
      await nativeHarnessMock.nativeWriteStorageText('_skill_work/proj_test.copas/project.copas', JSON.stringify(snapshot));
      return { exit_code: 1, stdout: 'applied 1 of 2; rejected 1', stderr: 'failed' };
    };
    await batch('partial.jsonl');
    check(lines[0].trans_message === 'Race demo', 'ordinary helper failures never import a changed snapshot');
  } finally { nativeHarnessMock.nativeRunSkillTool = runNative; }

  const badModule = await copasRuntime.runCopasCliTool('copas_translate', { module: 'copas_reverse.detect', args: [] });
  check(badModule.startsWith('Error:'), 'wrong module namespace rejected');

  androidFlag = true;
  const androidRes = await copasRuntime.runCopasCliTool('copas_translate', { module: 'cstl_translate.audit', args: ['project.copas'] });
  check(androidRes.includes('exit_code: 0') && skillsModule.buildAgentSkillPromptSection().includes('Python 3.11'),
    'native Android takes the Python path and advertises the embedded interpreter');
  tauriFlag = false;
  check(!skillsModule.skillCodeToolsAvailable(), 'Android browser/PWA cannot run scripts');
  tauriFlag = true;
  const original = skillApproval.requestSkillApproval;
  try {
    let approvals = 0;
    skillApproval.requestSkillApproval = async () => { approvals++; return { approved: true }; };
    const install = code => skillsModule.installSkillFromFiles([
      { relativePath: 'SKILL.md', text: '---\nname: SampleSkill\ndescription: Greet someone\ntools:\n  - name: hello\n    command: python scripts/hello.py\n    schema: {"type":"object","required":["who"]}\n---\nUse this to greet someone.' },
      { relativePath: 'scripts/hello.py', text: code },
    ]);
    const invoke = () => aiAgent.executeTool('runSkillTool', {skill:'SampleSkill', tool:'hello', input:{who:'世界'}});
    const sample = await install('import json,sys\nprint(json.dumps({"hello":json.load(sys.stdin)["who"]},ensure_ascii=False))');
    check(skillsModule.buildAgentSkillPromptSection({compact:true}).includes('tool="hello"'), 'custom tools are discoverable by subagents');
    check((await invoke()).includes('世界') && (await invoke()).includes('世界') && approvals === 1, 'chat invokes installed Python script with JSON stdin after first approval');
    await install('print(123)');
    check((await invoke()) === '123' && approvals === 2, 'same-size skill reinstall refreshes code and requires new approval');
    skillsModule.enableSkillForCurrentProject(sample.id, false);
    check((await invoke()).startsWith('Error:'), 'chat cannot invoke a disabled skill');
    skillsModule.enableSkillForCurrentProject(sample.id, true);
    const write = nativeHarnessMock.nativeWriteStorageText;
    try {
      nativeHarnessMock.nativeWriteStorageText = async (name, data) => name.endsWith('/SKILL.md') ? false : write(name, data);
      const failed = await install('print(456)').then(() => false, () => true);
      check(failed && (await invoke()).startsWith('Error:'), 'interrupted reinstall cannot run partially replaced code with an old approval');
    } finally {
      nativeHarnessMock.nativeWriteStorageText = write;
    }
    await skillsModule.uninstallSkill(sample.id);
    const files = readTree(path.join(ROOT, 'examples/word-count'));
    const example = await skillsModule.installSkillFromFiles(Object.entries(files).map(([relativePath, text]) => ({ relativePath, text })));
    const result = await aiAgent.executeTool('runSkillTool', { skill:'word-count', tool:'count_words', input:{text:'Hello 世界'} });
    check(JSON.parse(result).words === 2, 'word-count example works through chat');
    await skillsModule.uninstallSkill(example.id);
  } finally { skillApproval.requestSkillApproval = original; }
  androidFlag = false;
}

// ---------------------------------------------------------------------------
// 4. MCP core tools (no legacy workflow engine)
// ---------------------------------------------------------------------------
section('Copilot human decisions');
{
  const lines = [
    makeLine(114, { message: '白だ。', trans_message: 'Putih, putih. Teh tawar, ya.' }),
    makeLine(115, { message: '朝だ。', trans_message: 'Sudah pagi.' }),
    makeLine(116, { message: 'またね。', trans_message: 'Sampai nanti.' }),
  ];
  setupProject(lines, { id: 'proj_copilot.copas' });
  state.harness.skillToolApprovals['builtin-copas-translate:copas_translate'] = 'approved';
  const run = (...args) => copasRuntime.runCopasCliTool('copas_translate', { module: 'cstl_translate.copilot', args });
  const sheet = 'HUMAN_QUESTIONS.md';
  const save = content => copasRuntime.writeSkillWorkFile(sheet, content);
  const resolve = (...args) => run('resolve', 'project.copas', sheet, ...args);
  const untouched = () => lines.every(l => !l.human_locked) &&
    !fs.existsSync(storagePath('_skill_work/proj_copilot.copas/project.copas.decisions.json')) &&
    !fs.existsSync(storagePath('_skill_work/proj_copilot.copas/project.copas.provenance.jsonl'));
  const uncertain = [
    { line_num: 114, chosen: 'A', options: { A: 'harfiah polos: Putih, putih.', B: { translation: 'Putih. Teh tawar, ya.', note: 'Keep it short.' } } },
    { line_num: 115, chosen: 'A', options: { A: { translation: 'Pagi sudah tiba.' } } },
    { line_num: 116, chosen: 'A', options: { A: { translation: 'Sampai nanti.' } } },
  ];
  await copasRuntime.writeSkillWorkFile('wave/uncertain_1.jsonl', uncertain.map(x => JSON.stringify(x)).join('\n'));
  await run('checkpoint', 'project.copas', '--par-dir', 'wave', '--range', '114-115', '--out', 'wave.md');
  const scoped = await copasRuntime.readSkillWorkFile(sheet);
  check(scoped.includes('Line #114') && !scoped.includes('Line #116'), 'checkpoint questions honor the wave range');
  await run('questions', 'project.copas', 'wave/uncertain_1.jsonl', '--out', sheet);
  const pending = await copasRuntime.readSkillWorkFile(sheet);
  const choose = (...keys) => pending.replace(/- \*\*Decision\*\*: .+/g, () => '- **Decision**: ' + (keys.shift() || 'pending'));
  check((pending.match(/Decision\*\*: .pending./g) || []).length === 3 && pending.includes('Note A') && pending.includes('Worker suggestion'),
    'chosen A is advisory and legacy option strings become notes');
  check((await resolve()).includes('locked=0') && untouched(), 'untouched worksheet writes no translations, provenance or locks');
  await save('### Q1 — Line #114\n  - `A`: `harfiah polos: Putih.`\n- **Decision**: `A`');
  check((await resolve()).includes('legacy or stale') && untouched(), 'old prefilled worksheets cannot lock decision notes');
  await save(choose('A', 'A'));
  check((await resolve()).includes('notes cannot be applied') && untouched() && lines[1].trans_message === 'Sudah pagi.',
    'a note selection blocks the whole sheet including valid siblings');
  await save(choose('B', 'Z'));
  check((await resolve()).includes('rejected #115') && untouched(), 'unknown option does not become literal text');
  await save(choose('B', 'text: <b>Pagi tiba.</b>'));
  const invalidBatch = await resolve('--dry-run');
  check(invalidBatch.includes('rejected #115') && untouched(), 'dry run detects invalid translation tags');
  const rejected = await resolve('--expected-preview', 'stale');
  check(rejected.includes('preview changed') && untouched(), 'a preview mismatch rejects the whole batch');
  await save(choose('B', 'text: Pagi tiba.', 'keep'));
  check((await resolve('--dry-run')).includes('queued=3') && untouched(), 'dry run validates with no writes');
  check((await resolve()).includes('cancelled') && untouched(), 'missing review UI cannot auto-approve human locks');
  const previous = skillApproval.requestApprovalCard;
  try {
    let card;
    skillApproval.requestApprovalCard = async req => { card = req; return { approved: false }; };
    const denied = await resolve();
    check(denied.includes('cancelled') && untouched() && card.rows.length === 3 &&
      card.rows[0][1].includes('Putih. Teh tawar, ya.') && !card.rows[0][1].includes('Keep it short'),
      'approval previews full translations without notes and cancellation leaves no locks');
    skillApproval.requestApprovalCard = async () => { lines[0].trans_message = 'Manual'; return { approved: true }; };
    check((await resolve()).includes('cancelled') && untouched(), 'edits while approval is open cancel the write');
    check((await resolve()).includes('legacy or stale') && untouched(), 'stale worksheets cannot overwrite an editor change');
    lines[0].trans_message = 'Putih, putih. Teh tawar, ya.';
    skillApproval.requestApprovalCard = async () => {
      fs.writeFileSync(storagePath('_skill_work/proj_copilot.copas/' + sheet), choose('text: Replaced.', 'keep'));
      return { approved: true };
    };
    check((await resolve()).includes('preview changed') && untouched(), 'changing the worksheet mid-review invalidates approval');
    await save(choose('B', 'text: Pagi tiba.', 'keep'));
    skillApproval.requestApprovalCard = async () => ({ approved: true });
    const accepted = await resolve();
    check(accepted.includes('applied=2, locked=3') && lines.every(l => l.human_locked) &&
      lines[0].trans_message === 'Putih. Teh tawar, ya.' && lines[1].trans_message === 'Pagi tiba.' &&
      lines[2].trans_message === 'Sampai nanti.', 'approved option, custom text and keep sync to editor with locks');
    check((await resolve()).includes('locked=0'), 'replaying an approved sheet cannot relock or overwrite');
  } finally { skillApproval.requestApprovalCard = previous; }
}

section('Checkpoint files');
{
  // The bridge lists paths relative to a project. Read and write through the
  // same file handle interface as the desktop and OPFS implementations.
  const dir = root => ({
    getDirectoryHandle: async name => dir(path.join(root, name)),
    getFileHandle: async name => {
      const file = path.join(root, name);
      return {
        getFile: async () => new Blob([fs.readFileSync(file)]),
        createWritable: async () => ({
          async write(content) { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(file, content); },
          async close() {},
        }),
      };
    },
  });
  const work = loadTs('skill-work-backup', {
    './state': { getOpfsRoot: async () => dir(TEST_STORAGE) },
    './native-storage': { isTauri: () => true },
    '@tauri-apps/api/core': {
      async invoke(cmd, { projectId }) {
        if (cmd !== 'native_list_skill_work_files') throw new Error(cmd);
        const base = storagePath('_skill_work/' + projectId);
        return fs.readdirSync(base, { recursive: true }).filter(f => fs.statSync(path.join(base, f)).isFile())
          .map(f => f.replaceAll('\\', '/')).sort();
      },
    },
  });
  await copasRuntime.writeSkillWorkFile('work/VOICE_PREVIEW.md', 'Mio 静か 😀\r\n');
  await copasRuntime.writeSkillWorkFile('work/glossary.locked.json', '{}');
  await copasRuntime.writeSkillWorkFile('project.copas.decisions.json', '{}');
  const checkpoint = await work.captureCheckpoint(state.currentProjectId, () => ({}));
  const paths = checkpoint.skill_work_files.map(f => f.path);
  check(['work/VOICE_PREVIEW.md', 'work/glossary.locked.json', 'project.copas.decisions.json', 'project.copas.provenance.jsonl', 'progress.jsonl']
    .every(p => paths.includes(p)) && !paths.includes('project.copas') && !paths.includes('project.copas.lock'),
    'checkpoint includes nested notes and real Python sidecars, excluding scratch snapshots and locks');
  await work.restoreWorkData('proj_new.copas', checkpoint.skill_work_files);
  const copy = await work.captureCheckpoint('proj_new.copas', () => ({}));
  check(JSON.stringify(copy) === JSON.stringify(checkpoint), 'restored work files round-trip under an independent ID');
  for (const bad of ['../a.md', 'project.copas', 'helper.py', 'work\\other.md']) {
    let rejected = false;
    try { await work.restoreWorkData('bad.copas', [{ path: bad, content: 'oops' }]); } catch { rejected = true; }
    check(rejected, 'restore rejects invalid or non-data paths: ' + bad);
  }
}

section('Mechanical review queue');
{
  setupProject([
    makeLine(1, { message: 'Hello {name}', trans_message: 'Halo' }),
    makeLine(2, { message: '<b><i>Hello</i></b>', trans_message: '<b><i>Halo</b></i>' }),
    makeLine(3, { message: '<wait><b>{a} {b}</b><br/>', trans_message: '<wait><b>{b} {a}</b><br/>' }),
  ]);
  const validate = args => mcpTools.executeMcpTool('run_validation', args);
  const status = () => mcpTools.executeMcpTool('get_harness_status', {});
  const first = await validate({});
  check(first.error_count === 2 && first.issues.some(i => i.kind === 'tag_nesting'),
    'crossed tags fail while movable placeholders and standalone controls stay valid');
  const ids = state.harness.needsReview.map(r => r.id).join();
  await validate({});
  check((await status()).needs_review_count === 2 && ids === state.harness.needsReview.map(r => r.id).join(),
    'validation updates the live queue without duplicate entries');
  state.lines[0].trans_message = 'Halo {name}';
  await validate({ line_nums: [1] });
  check(!state.lines[0].needs_review && state.lines[1].needs_review && (await status()).needs_review_count === 1,
    'restricted revalidation only resolves corrected rows in scope');
  harnessState.recordNeedsReview({ line_num: 2, kind: 'manual', detail: 'Check the tone' });
  await mcpTools.executeMcpTool('apply_translations', { translations: [{ line_num: 2, trans_message: '<b><i>Halo</i></b>' }] });
  check((await status()).needs_review_count === 1 && state.lines[1].needs_review_reason === 'Check the tone',
    'a translation correction resolves the automatic finding and preserves manual review');
}

section('Mutation approvals');
{
  const element = () => ({
    children: [], dataset: {}, addEventListener() {}, querySelectorAll: () => [],
    appendChild(e) { this.children.push(e); }, append(...nodes) { this.children.push(...nodes); },
    contains(e) { return this.children.includes(e); },
  });
  const history = element();
  const timers = new Set();
  const realReview = loadTs('agent-review', { './state': { ...stateModule, ui: { agentChatHistory: history } } }, {
    document: { createElement: element }, setInterval: f => { timers.add(f); return f; }, clearInterval: f => timers.delete(f),
  });
  let cancelled = false;
  const gate = () => realReview.gateMutation('apply', [{ num: 1, oldText: 'a', newText: 'b' }],
    { forcePreview: true, isCancelled: () => cancelled });
  const a = gate(), b = gate();
  const answer = (n, value) => realReview.resolvePendingMutation(history.children[n].dataset.mutationId, value);
  answer(1, false);
  check(realReview.hasPendingMutation() && timers.size === 1, 'second answer leaves first preview pending');
  answer(0, true);
  check(await a && !await b && !realReview.hasPendingMutation() && !timers.size, 'parallel approvals settle separately and release both timers');
  const c = gate(), d = gate();
  cancelled = true;
  for (const tick of timers) tick();
  check(!await c && !await d && !realReview.hasPendingMutation() && !timers.size, 'Stop cancels every pending approval');

  const lines = Array.from({ length: 11 }, (_, i) => makeLine(i+1, { name: 'Mio', trans_name: 'Mio', trans_message: 'Old' }));
  setupProject(lines);
  const gateMock = modules['./agent-review'];
  const prev = gateMock.gateMutation;
  const updates = lines.map(l => ({ num: l.line_num, trans_name: 'Mia' }));
  try {
    gateMock.gateMutation = async (kind, items) => {
      check(items.length === 11 && items[0].newText.includes('Mia'), 'speaker-only edits count toward preview and show the change');
      lines[0].trans_message = 'manual'; lines[0].human_locked = true;
      lines[1].trans_message = 'concurrent';
      return true;
    };
    const report = await aiAgent.executeTool('applyTranslations', { updates });
    check(lines[0].trans_message === 'manual' && lines[1].trans_message === 'concurrent' && lines[2].trans_name === 'Mia' && lines[2].trans_message === 'Old'
      && report.includes('human_locked') && report.includes('bersamaan'), 'approval skips locked and concurrently edited rows');
    check(!translationWriter.applyAgentTranslations([updates[0]]) && !translationWriter.clearAgentTranslations([1])
      && lines[0].trans_message === 'manual', 'production commit and clear both enforce editor locks');
    lines[0].human_locked = false;
    gateMock.gateMutation = async () => { lines[0].human_locked = true; lines[1].trans_name = 'Human'; return true; };
    await aiAgent.executeTool('editLines', { updates: lines.map(l => ({ line_num: l.line_num, fields: { trans_name: 'Other' } })) });
    check(lines[0].trans_name === 'Mio' && lines[1].trans_name === 'Human' && lines[2].trans_name === 'Other',
      'editLines rechecks locks and changed values after approval');
    gateMock.gateMutation = async () => { state.currentProjectId = 'different.copas'; return true; };
    const stale = await mcpTools.executeMcpTool('clear_translations', { line_nums: [3] });
    check(!stale.cleared && stale.skipped_concurrent.includes(3) && lines[2].trans_message === 'Old', 'stale MCP approval cannot clear another project');
  } finally { gateMock.gateMutation = prev; }
}

section('Remote MCP permissions');
{
  const lines = [makeLine(1, { message: '<b>Hi</b>', trans_message: 'Halo', is_translated: true })];
  setupProject(lines, { name: 'Shared Project' });
  let stopped = false;
  const remote = { writes: false, cancelled: () => stopped };
  const call = (name, args = {}) => mcpTools.executeMcpTool(name, args, remote);
  const denied = async name => {
    try { await call(name); return false; }
    catch (err) { return String(err).includes('unavailable for this share'); }
  };
  const initial = JSON.stringify([lines, state.harness]);
  check((await call('get_project_info')).info.name === 'Shared Project', 'Remote MCP reads the open project');
  check((await call('run_validation')).issue_count > 0 && initial === JSON.stringify([lines, state.harness]),
    'Remote validation reports issues without changing review flags, queue or log');
  for (const name of ['apply_translations', 'clear_translations', 'update_glossary']) {
    check(await denied(name), 'Read-only share blocks ' + name);
  }
  remote.writes = true;
  for (const name of ['list_projects', 'open_project', 'get_decision_log']) {
    check(await denied(name), 'Edit access still blocks ' + name);
  }
  const result = await call('apply_translations', { translations: [{ line_num: 1, trans_message: '<b>Halo</b>' }] });
  check(result.applied === 1, 'An editable share can apply project translations');
  const pending = call('clear_translations', { line_nums: [1] });
  stopped = true;
  check((await pending).cancelled && lines[0].trans_message === '<b>Halo</b>', 'Revocation cancels a pending remote edit');
  check(await denied('get_lines'), 'A stopped share cannot read lines');
}

section('MCP core tools');
{
  const names = mcpTools.MCP_TOOL_SCHEMAS.map(t => t.name);
  check(names.includes('get_harness_status') && names.includes('apply_translations'), 'MCP exposes status and mutation tools');
  check(!names.includes('run_workflow_stage') && !names.includes('get_pending_gates'), 'MCP no longer exposes old mode engine tools');

  const lines = [
    makeLine(1, { name: 'スピカ', message: 'おはよう' }),
    makeLine(2, { message: '朝になった。' }),
  ];
  setupProject(lines, { name: 'MCP Project', glossary: '[character] スピカ = Spica' });

  const info = await mcpTools.executeMcpTool('get_project_info', {});
  check(info.ok === true && info.info?.name === 'MCP Project' && info.info?.needs_review === 0, 'get_project_info returns project summary');
  const linesRes = await mcpTools.executeMcpTool('get_lines', { start: 1, end: 2 });
  check(linesRes.ok && linesRes.lines.length === 2, 'get_lines returns requested range');
  const context = await mcpTools.executeMcpTool('get_context', { line_num: 2, radius: 1 });
  check(context.ok && context.lines.length === 2, 'get_context returns neighbours');
  const search = await mcpTools.executeMcpTool('search_lines', { query: 'スピカ' });
  check(search.ok && search.count === 1 && search.lines[0].line_num === 1, 'search_lines finds source/speaker');
  const glossary = await mcpTools.executeMcpTool('get_glossary', {});
  check(glossary.ok && glossary.entries === 1, 'get_glossary reads entries');
  const val = await mcpTools.executeMcpTool('run_validation', {});
  check(val.ok && Array.isArray(val.issues), 'run_validation returns issue list');

  gateCalls = [];
  const small = await mcpTools.executeMcpTool('apply_translations', {
    translations: [{ line_num: 1, trans_name: 'Spica', trans_message: 'Selamat pagi' }],
  });
  check(small.ok && small.applied === 1 && gateCalls.length === 0, 'small MCP apply writes without gate');
  check(state.lineByNum.get(1).trans_message === 'Selamat pagi', 'MCP apply updates project line');

  state.lineByNum.get(2).human_locked = true;
  const locked = await mcpTools.executeMcpTool('apply_translations', {
    translations: [{ line_num: 1, trans_message: 'Halo' }, { line_num: 2, trans_message: 'Timpa' }],
  });
  check(locked.ok && locked.applied === 1 && locked.skipped_locked.includes(2), 'MCP apply skips human_locked lines');
  check(state.lineByNum.get(2).trans_message === '', 'human_locked line unchanged after MCP apply');

  for (let i = 101; i <= 112; i++) state.lineByNum.set(i, makeLine(i));
  const many = Array.from({ length: 12 }, (_, i) => ({ line_num: 101 + i, trans_name: 'Spica', trans_message: `Baris ${i}` }));
  gateApprove = false;
  gateCalls = [];
  const denied = await mcpTools.executeMcpTool('apply_translations', { translations: many });
  check(gateCalls.length === 1 && gateCalls[0].count === 12 && denied.cancelled === true, 'large MCP apply opens diff gate and respects rejection');
  gateApprove = true;
  for (const row of many) state.lineByNum.delete(row.line_num);

  const clearLocked = await mcpTools.executeMcpTool('clear_translations', { line_nums: [1, 2] });
  check(clearLocked.ok && clearLocked.cleared === 1 && clearLocked.skipped_locked.includes(2), 'MCP clear skips human_locked');

  let approvalApproved = false;
  const originalApprovalCard = skillApproval.requestApprovalCard;
  skillApproval.requestApprovalCard = async () => ({ approved: approvalApproved });
  const gDenied = await mcpTools.executeMcpTool('update_glossary', {
    mode: 'replace',
    text: '[character] スピカ = Spica\n[item] 炬燵 = kotatsu',
  });
  check(gDenied.cancelled === true, 'MCP glossary replace requires approval');
  approvalApproved = true;
  const gOk = await mcpTools.executeMcpTool('update_glossary', {
    mode: 'replace',
    text: '[character] スピカ = Spica\n[item] 炬燵 = kotatsu',
  });
  skillApproval.requestApprovalCard = originalApprovalCard;
  check(gOk.ok && gOk.changed === true && state.glossaryText.includes('kotatsu'), 'MCP glossary replace applies after approval');

  const status = await mcpTools.executeMcpTool('get_harness_status', {});
  check(status.ok && status.open === true && status.active_skills.some(s => s.id === 'builtin-copas-translate'), 'MCP status reports active Copas skill');
  check(status.progress.total_lines === 2, 'MCP status reports progress');
  check(Array.isArray(status.active_skills) && status.active_skills[0].primary === true, 'primary skill flagged in MCP status');

  await mcpTools.executeMcpTool('apply_translations', { translations: [{ line_num: 1, trans_name: 'Spica', trans_message: 'Catat' }] });
  harnessState.logDecision({ actor: 'mcp', type: 'mcp_test_event', summary: 'Kejadian uji' });
  const log = await mcpTools.executeMcpTool('get_decision_log', { limit: 10 });
  check(log.ok && log.entries.some(e => e.type === 'mcp_test_event'), 'get_decision_log returns logged events');

  // list_projects uses dashboard metadata / directory listing (never parses every file).
  const originalRoot = stateModule.getOpfsRoot;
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
  const list = await mcpTools.executeMcpTool('list_projects', {});
  const alpha = list.projects.find(p => p.id === 'proj_alpha.copas');
  const beta = list.projects.find(p => p.id === 'proj_beta.cstl');
  check(list.ok && list.projects.length === 2, 'list_projects lists only project files');
  check(alpha && alpha.name === 'Alpha Project' && alpha.total_lines === 42, 'list_projects uses dashboard metadata');
  check(beta && beta.indexed === false && beta.name === 'proj_beta', 'list_projects falls back to filename');
  stateModule.getOpfsRoot = originalRoot;
  state.dashboardProjects = originalProjects;
}

// ---------------------------------------------------------------------------
// 5. Chat artifacts and AI response recovery
// ---------------------------------------------------------------------------
section('Chat artifacts and AI response recovery');
{
  setupProject([makeLine(1, { message: 'おはよう' })]);
  state.harness.skillToolApprovals['builtin-copas-translate:copas_translate'] = 'approved';
  const directArtifacts = [];
  await aiAgent.executeTool('writeSkillWorkFile', {
    path: 'VOICE_PREVIEW.md',
    content: '# Voice Preview\nSpica: tenang dan hangat.',
  }, undefined, artifact => directArtifacts.push(artifact));
  check(directArtifacts.length === 1 && directArtifacts[0].kind === 'markdown', 'direct markdown write emits a chat artifact');
  check(directArtifacts[0].content.includes('Spica: tenang'), 'markdown artifact contains the full document');
  const doc = directArtifacts[0];
  const shortHtml = aiAgent.renderHarnessArtifactContent(doc, doc.content);
  check(!shortHtml.includes('<details') && shortHtml.includes('Spica'), 'short work notes remain visible in chat');
  const longMd = '| Name | Voice |\n|---|---|\n' + '| Mio | Quiet |\n'.repeat(40);
  const longReply = 'Reviewed all files.\n\n' + 'Evidence '.repeat(200) + 'End of report.';
  chatLang = 'en';
  const englishReport = aiAgent.renderHarnessArtifactContent(doc, longMd);
  check(englishReport.startsWith('<details') && englishReport.includes('Full report') && englishReport.includes('Mio'),
    'long Markdown reports collapse with their full table available in English');
  const reply = aiAgent.renderChatReply(longReply);
  check(reply.includes('Read more') && reply.includes('Reviewed all files.') && reply.includes('End of report.'),
    'long replies retain the outcome and full text in the expandable message');
  check(aiAgent.renderChatReply('Done.') === 'Done.', 'short replies do not add a disclosure');
  check(chatEnglish['Agent utama'] === 'Main agent' && chatEnglish['Sesi baru'] === 'New session'
    && chatEnglish['Kirim'] === 'Send', 'English chat controls are available');
  const savedCompletion = aiClient.chatCompletionStructured;
  try {
    aiClient.chatCompletionStructured = async messages => {
      const language = chatLang === 'en' ? 'English' : 'Indonesian';
      for (const prompt of [messages[0].content, aiAgent.buildSubagentSystemPrompt('QA')]) {
        check(prompt.includes('Use ' + language + ' for user-facing replies') && prompt.includes('under 80 words')
          && prompt.includes("project's target language"), language + ' prompt separates concise chat from project translation');
      }
      return { text: 'OK', toolCalls: [] };
    };
    await aiAgent.sendAgentMessage('Review', () => {});
    chatLang = 'id';
    await aiAgent.sendAgentMessage('Lanjutkan', () => {});
  } finally {
    chatLang = 'id';
    aiClient.chatCompletionStructured = savedCompletion;
    aiAgent.chatHistory.length = 0;
  }
  check(aiAgent.renderChatReply(longReply).includes('Baca selengkapnya'), 'Indonesian reply controls restored after language change');
  const notePath = 'work/STYLE_GUIDE.md';
  const initialNote = '# Voice\r\nSpica: calm\r\nQuiet\r\nQuiet\r\nEnd';
  await copasRuntime.writeSkillWorkFile(notePath, initialNote);
  const editNote = (old_text, new_text, extra = {}) => aiAgent.executeTool('editSkillWorkFile',
    { path: notePath, old_text, new_text, ...extra }, undefined, artifact => directArtifacts.push(artifact));
  for (const [oldText, newText, extra] of [
    ['Quiet', 'ambiguous'], ['missing', 'stale'], ['', 'accidental insert'], ['End', undefined],
    ['End', 'End'], ['Quiet', 'bad flag', { replace_all: 'false' }], ['End', 'x'.repeat(400001)],
    ['End', 'invalid', { path: 'missing.md' }], ['End', 'invalid', { path: '../notes.md' }],
    ['End', 'invalid', { path: 'PROJECT.COPAS' }],
    ['End', 'invalid', { path: [notePath] }], ['End', 'invalid', { path: ' ' }],
  ]) {
    check((await editNote(oldText, newText, extra)).startsWith('Error:'), 'reject invalid edit: ' + (extra?.path || oldText));
  }
  check(await copasRuntime.readSkillWorkFile(notePath) === initialNote && directArtifacts.length === 1,
    'rejected edits preserve the source and publish nothing');
  await editNote('# Voice\nSpica: calm', '# Voice\nSpica: $& $1');
  check(directArtifacts.at(-1).edited && directArtifacts.at(-1).content === initialNote.replace('calm', () => '$& $1'),
    'multiline edit accepts LF, preserves CRLF, and treats dollar signs literally');
  check(aiAgent.renderHarnessArtifactContent(directArtifacts.at(-1), directArtifacts.at(-1).content).includes('<details'),
    'revised notes are available without expanding the entire document in chat');
  check((await editNote('Quiet', 'Soft', { replace_all: true })).includes('2 penggantian'), 'explicit replace-all reports the match count');
  const concurrent = await Promise.all([editNote('Spica', 'Mio'), editNote('End', ''), editNote('Spica', 'Stale')]);
  check(concurrent[2].startsWith('Error:') && await copasRuntime.readSkillWorkFile(notePath) === '# Voice\r\nMio: $& $1\r\nSoft\r\nSoft\r\n',
    'simultaneous edits retain independent changes and reject an obsolete anchor');
  check(state.harness.decisionLog.filter(d => d.type === 'skill_work_edit').length === 4, 'successful edits are logged once each');
  const editDsml = '<||DSML||invoke name="editSkillWorkFile"><||DSML||parameter name="old_text" string="true">  Indent\n</||DSML||parameter><||DSML||parameter name="new_text" string="true"></||DSML||parameter></||DSML||invoke>';
  const editArgs = aiAgent.parseToolCalls(editDsml)?.calls[0].arguments;
  check(editArgs?.old_text === '  Indent\n' && editArgs.new_text === '', 'DSML edits preserve indentation, newlines and explicit deletions');
  const longNote = 'a'.repeat(29999) + '😀' + 'Tail marker';
  await copasRuntime.writeSkillWorkFile('long.md', longNote);
  const firstPage = await aiAgent.executeTool('readSkillWorkFile', { path: 'long.md', max_chars: 30000 });
  const offset = Number(firstPage.match(/next_offset=(\d+)/)?.[1]);
  const lastPage = await aiAgent.executeTool('readSkillWorkFile', { path: 'long.md', offset });
  check(offset === 29999 && firstPage.slice(0, offset) + lastPage === longNote, 'continuations reconstruct the note without splitting Unicode pairs');
  const originalEditCompletion = aiClient.chatCompletionStructured;
  let editTurns = 0;
  aiClient.chatCompletionStructured = async messages => {
    editTurns++;
    if (editTurns === 1) return { text: '', toolCalls: [{ name: 'readSkillWorkFile', arguments: { path: 'long.md', max_chars: 31000 } }] };
    if (editTurns === 2) {
      check(messages.at(-1).content.endsWith('Tail marker'), 'main agent receives the requested page past the old 12K cap');
      return { text: '', toolCalls: [{ name: 'editSkillWorkFile', arguments: { path: 'long.md', old_text: 'Tail marker', new_text: 'Updated end' } }] };
    }
    return { text: 'Note updated.', toolCalls: [] };
  };
  try {
    await aiAgent.sendAgentMessage('Update the tail.', () => {});
  } finally { aiClient.chatCompletionStructured = originalEditCompletion; }
  check(await copasRuntime.readSkillWorkFile('long.md', 200, offset) === '😀Updated end', 'agent loop edits only the end of an existing long file');

  nextMarkdownArtifact = { path: 'reports/QA.md', content: '# QA\nTidak ada temuan.' };
  const helperArtifacts = [];
  await aiAgent.executeTool('copas_translate', {
    module: 'cstl_translate.state',
    args: ['show', 'project.copas'],
  }, undefined, artifact => helperArtifacts.push(artifact));
  check(helperArtifacts.some(a => a.name === 'reports/QA.md' && a.content.includes('Tidak ada temuan')), 'helper-generated markdown reaches the chat artifact handler');

  await aiAgent.executeTool('editGlossary', {
    new_glossary: '[character] スピカ = Spica\n[item] 炬燵 = kotatsu',
  }, undefined, artifact => helperArtifacts.push(artifact));
  check(helperArtifacts.some(a => a.kind === 'glossary' && a.content.includes('kotatsu')), 'glossary mutation emits its complete text');

  const dsmlText = `<|DSML| calls>
<|DSML| invoke name="copas_translate">
<|DSML| parameter name="arguments" string="false">{"module":"cstl_translate.explore","args":["split","project.copas","--target","1000"]}</|DSML| parameter>
</|DSML| invoke>
<|DSML| invoke name="readSkillWorkFile">
<|DSML| parameter name="path" string="true">work/explore/MECHANICAL_SCAN.md</|DSML| parameter>
<|DSML| parameter name="max_chars" string="false">8000</|DSML| parameter>
</|DSML| invoke>
</|DSML| calls>`;
  const dsmlParsed = aiAgent.parseToolCalls(dsmlText);
  check(dsmlParsed?.calls.length === 2 && dsmlParsed.calls[0].name === 'copas_translate', 'DSML parses multiple invoke blocks');
  check(dsmlParsed?.calls[0].arguments.module === 'cstl_translate.explore' && dsmlParsed.calls[0].arguments.args.length === 4, 'DSML arguments JSON maps to tool arguments');
  check(dsmlParsed?.calls[1].arguments.path === 'work/explore/MECHANICAL_SCAN.md' && dsmlParsed.calls[1].arguments.max_chars === 8000, 'DSML scalar parameters preserve string and non-string values');
  check(aiAgent.parseToolCalls('<|DSML| calls><|DSML| invoke name="copas_translate">') === null, 'truncated DSML is rejected instead of executing partial calls');
  check(aiAgent.isToolCallLikeResponse(dsmlText), 'DSML is detected as internal tool output');
  const dsmlArrayText = `<|DSML| calls>
<|DSML| invoke name="copas_translate">
<|DSML| parameter name="arguments" string="false">["vndb","project.copas","--vn","v1322","--max-spoiler","2","--out","work/glossary.vndb.json","--cast-out","work/vndb_cast.md","--matched-only"]</|DSML| parameter>
<|DSML| parameter name="module" string="true">cstl_translate.glossary</|DSML| parameter>
</|DSML| invoke>
</|DSML| calls>`;
  const dsmlArrayParsed = aiAgent.parseToolCalls(dsmlArrayText);
  check(dsmlArrayParsed?.calls[0].arguments.module === 'cstl_translate.glossary', 'DSML array form preserves the separate module parameter');
  check(dsmlArrayParsed?.calls[0].arguments.args.length === 11 && dsmlArrayParsed.calls[0].arguments.args[0] === 'vndb', 'DSML arguments array maps to copas_translate args');
  const spacedDsmlText = `< | DSML | calls>
< | DSML | invoke name="readSkillWorkFile">
< | DSML | parameter name="arguments" string="false">{"path":"work/explore/MECHANICAL_SCAN.md"}</ | DSML | parameter>
</ | DSML | invoke>
</ | DSML | calls>`;
  check(aiAgent.parseToolCalls(spacedDsmlText)?.calls[0].arguments.path === 'work/explore/MECHANICAL_SCAN.md', 'DSML markers with whitespace are normalized before parsing');
  const quotedDsmlText = `< | dsml | invoke name='getGlossary'>
< | dsml | parameter name='arguments' string='false'>{}</ | dsml | parameter>
</ | dsml | invoke>`;
  check(aiAgent.parseToolCalls(quotedDsmlText)?.calls[0].name === 'getGlossary', 'DSML supports case variations and single-quoted attributes');
  check(aiAgent.isToolCallLikeResponse(spacedDsmlText), 'spaced DSML is detected before streaming display');
  const fourthDsmlText = `< | DSML | calls>
< | DSML | invoke name="copas_translate">
< | DSML | parameter name="arguments" string="false">["split","project.copas","--target","1000","--context","25","--locked","work/glossary.locked.json","--out-dir","work/explore"]</ | DSML | parameter>
< | DSML | parameter name="module" string="true">cstl_translate.explore</ | DSML | parameter>
</ | DSML | invoke>
< | DSML | invoke name="readSkillWorkFile">
< | DSML | parameter name="arguments" string="false">{"path":"work/explore/MECHANICAL_SCAN.md"}</ | DSML | parameter>
</ | DSML | invoke>
< | DSML | invoke name="readSkillWorkFile">
< | DSML | parameter name="arguments" string="false">{"path":"work/glossary.locked.json"}</ | DSML | parameter>
</ | DSML | invoke>
< | DSML | invoke name="readSkillWorkFile">
< | DSML | parameter name="arguments" string="false">{"path":"work/vndb_cast.md"}</ | DSML | parameter>
</ | DSML | invoke>
</ | DSML | calls>`;
  const fourthParsed = aiAgent.parseToolCalls(fourthDsmlText);
  check(fourthParsed?.calls.length === 4 && fourthParsed.calls[0].arguments.args.length === 10, 'latest four-call DSML example parses completely');
  check(fourthParsed?.calls.slice(1).every(call => call.name === 'readSkillWorkFile'), 'latest example preserves every readSkillWorkFile invoke');
  const dsmlBar = '\uFF5C';
  const fullwidthDsmlText = `<${dsmlBar}DSML${dsmlBar} calls>
<${dsmlBar}DSML${dsmlBar} invoke name="readSkillWorkFile">
<${dsmlBar}DSML${dsmlBar} parameter name="arguments" string="false">{"path": "work/vndb_cast.md"}</${dsmlBar}DSML${dsmlBar} parameter>
</${dsmlBar}DSML${dsmlBar} invoke>
<${dsmlBar}DSML${dsmlBar} invoke name="readSkillWorkFile">
<${dsmlBar}DSML${dsmlBar} parameter name="arguments" string="false">{"path": "work/glossary.locked.json"}</${dsmlBar}DSML${dsmlBar} parameter>
</${dsmlBar}DSML${dsmlBar} invoke>
</${dsmlBar}DSML${dsmlBar} calls>`;
  const fullwidthParsed = aiAgent.parseToolCalls(fullwidthDsmlText);
  check(fullwidthParsed?.calls.length === 2 && fullwidthParsed.calls.every(call => call.name === 'readSkillWorkFile'), 'fullwidth DSML parses every invoke');
  check(fullwidthParsed?.calls[0].arguments.path === 'work/vndb_cast.md' && fullwidthParsed?.calls[1].arguments.path === 'work/glossary.locked.json', 'fullwidth DSML arguments JSON maps to tool arguments');
  check(aiAgent.isToolCallLikeResponse(fullwidthDsmlText), 'fullwidth DSML is detected before streaming display');
  check(!aiAgent.isToolCallLikeResponse(`<${dsmlBar}DSML`), 'an unfinished DSML token is not treated as a completed tool call');
  const compactFullwidth = `<${dsmlBar}DSML${dsmlBar}tool_calls><${dsmlBar}DSML${dsmlBar}invoke name="getGlossary"><${dsmlBar}DSML${dsmlBar}parameter name="arguments" string="false">{}</${dsmlBar}DSML${dsmlBar}parameter></${dsmlBar}DSML${dsmlBar}invoke></${dsmlBar}DSML${dsmlBar}tool_calls>`;
  check(aiAgent.parseToolCalls(compactFullwidth)?.calls[0].name === 'getGlossary', 'compact fullwidth DSML without spaces parses');

  const originalStructured = aiClient.chatCompletionStructured;
  const replies = [
    JSON.stringify({ tool_calls: [
      { name: 'writeSkillWorkFile', arguments: { path: 'CATATAN_CERITA.md', content: '# Catatan\nSpica tinggal di Tokyo.' } },
      { name: 'writeSkillWorkFile', arguments: { path: 'explore/exp_1_bundle.md', content: '# Bundle internal\nTidak perlu tampil di chat.' } },
    ] }),
    'Dokumen selesai dibuat.',
  ];
  const modelRequests = [];
  const updates = [];
  aiClient.chatCompletionStructured = async messages => {
    modelRequests.push(messages.map(m => ({ ...m })));
    return { text: replies.shift() || '', toolCalls: [] };
  };
  try {
    aiAgent.chatHistory.length = 0;
    await aiAgent.sendAgentMessage('Buat catatan cerita.', (msg, role, meta) => updates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(updates.some(u => u.meta?.artifact && u.msg.includes('Spica tinggal di Tokyo')), 'live chat receives generated markdown as a separate artifact message');
  const dsmlReplies = [
    '<|DSML| calls><|DSML| invoke name="getGlossary"><|DSML| parameter name="arguments" string="false">{}</|DSML| parameter></|DSML| invoke></|DSML| calls>',
    'Tool DSML selesai.',
  ];
  const dsmlUpdates = [];
  aiClient.chatCompletionStructured = async () => ({ text: dsmlReplies.shift() || '', toolCalls: [] });
  try {
    await aiAgent.sendAgentMessage('Jalankan tool DSML.', (msg, role, meta) => dsmlUpdates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(dsmlUpdates.at(-1)?.msg === 'Tool DSML selesai.' && dsmlUpdates.every(update => !update.msg.includes('<|DSML|')), 'DSML executes without leaking raw markup into chat');
  check(aiAgent.chatHistory.some(message => message._internal && message.content.includes('<|DSML|')), 'raw DSML remains internal in model history');
  const dsmlCopasReplies = [
    '<|DSML| calls><|DSML| invoke name="copas_translate"><|DSML| parameter name="arguments" string="false">["show","project.copas"]</|DSML| parameter><|DSML| parameter name="module" string="true">cstl_translate.state</|DSML| parameter></|DSML| invoke></|DSML| calls>',
    'Copas DSML array selesai.',
  ];
  const dsmlCopasUpdates = [];
  aiClient.chatCompletionStructured = async () => ({ text: dsmlCopasReplies.shift() || '', toolCalls: [] });
  try {
    await aiAgent.sendAgentMessage('Jalankan Copas dengan arguments array.', (msg, role, meta) => dsmlCopasUpdates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(dsmlCopasUpdates.at(-1)?.msg === 'Copas DSML array selesai.' && dsmlCopasUpdates.every(update => !update.msg.includes('<|DSML|')), 'copas arguments array executes without leaking DSML into chat');
  const spacedDsmlReplies = [spacedDsmlText.replace('work/explore/MECHANICAL_SCAN.md', 'fixes.jsonl'), 'DSML spasi selesai.'];
  const spacedDsmlUpdates = [];
  aiClient.chatCompletionStructured = async (_messages, options) => {
    const text = spacedDsmlReplies[0];
    if (text.includes('DSML')) options?.onDelta?.(text, text);
    return { text: spacedDsmlReplies.shift() || '', toolCalls: [] };
  };
  try {
    await aiAgent.sendAgentMessage('Baca file dengan DSML spasi.', (msg, role, meta) => spacedDsmlUpdates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(spacedDsmlUpdates.at(-1)?.msg === 'DSML spasi selesai.', 'spaced DSML executes through the agent loop');
  check(spacedDsmlUpdates.every(update => !/<\s*\/?\s*\|\s*DSML\s*\|/i.test(update.msg)), 'spaced DSML never leaks through streaming or final chat');
  check(aiAgent.chatHistory.some(message => message._internal && message.content.includes('< | DSML |')), 'original spaced DSML remains internal in model history');
  const fullwidthReplies = [fullwidthDsmlText, 'Berkas kerja terbaca.'];
  const fullwidthUpdates = [];
  aiClient.chatCompletionStructured = async (_messages, options) => {
    const text = fullwidthReplies[0];
    if (text.includes(dsmlBar)) {
      const partial = `<${dsmlBar}DSML`;
      options?.onDelta?.(partial, partial);
      options?.onDelta?.(text.slice(partial.length), text);
    }
    return { text: fullwidthReplies.shift() || '', toolCalls: [] };
  };
  try {
    await aiAgent.sendAgentMessage('Baca file dengan DSML fullwidth.', (msg, role, meta) => fullwidthUpdates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(fullwidthUpdates.some(update => update.role === 'system' && update.msg.includes('readSkillWorkFile("work/vndb_cast.md")') && update.msg.includes('readSkillWorkFile("work/glossary.locked.json")')), 'fullwidth DSML executes both readSkillWorkFile calls');
  check(fullwidthUpdates.at(-1)?.msg === 'Berkas kerja terbaca.', 'fullwidth DSML continues to the final reply');
  check(fullwidthUpdates.every(update => !update.msg.includes(dsmlBar)), 'fullwidth DSML never leaks through streaming or final chat');
  check(aiAgent.chatHistory.some(message => message._internal && message.content.includes(`${dsmlBar}DSML${dsmlBar}`)), 'original fullwidth DSML remains internal in model history');
  check(aiAgent.renderAgentMessageContent(fullwidthDsmlText) === '', 'renderer drops DSML markup instead of painting it');
  check(aiAgent.chatHistory.some(m => m._displayOnly && m._artifact?.name === 'CATATAN_CERITA.md'), 'artifact is persisted as a visible display-only message');
  check(modelRequests.length === 2 && modelRequests[1].every(m => !m._displayOnly), 'artifact content is excluded from the next model request');
  const savedChat = mockLocalStorage.getItem('test_agent_chat') || '';
  check(savedChat.includes('CATATAN_CERITA.md') && savedChat.includes('_artifact'), 'artifact metadata survives chat history persistence');
  check(!savedChat.includes('exp_1_bundle.md'), 'worker bundles stay out of the visible chat');
  const markdownHtml = aiAgent.renderAgentMarkdownContent('# Judul\n\n- satu\n- dua\n\n| A | B |\n|---|---|\n| 1 | 2 |');
  check(markdownHtml.includes('<h1>Judul</h1>') && markdownHtml.includes('<ul>'), 'markdown headings and lists render as HTML');
  check(markdownHtml.includes('<table>') && markdownHtml.includes('<td>1</td>'), 'markdown tables render as HTML');
  const doubleBarDsml = `< | | DSML | | calls>
< | | DSML | | invoke name="readSkillWorkFile">
< | | DSML | | parameter name="path" string="true">work/CATATAN_CERITA.md</ | | DSML | | parameter>
< | | DSML | | parameter name="max_chars" string="false">30000</ | | DSML | | parameter>
</ | | DSML | | invoke>
< | | DSML | | invoke name="readSkillWorkFile">
< | | DSML | | parameter name="path" string="true">work/explore_newterms.txt</ | | DSML | | parameter>
< | | DSML | | parameter name="max_chars" string="false">12000</ | | DSML | | parameter>
</ | | DSML | | invoke>
</ | | DSML | | calls>`;
  const doubleCalls = aiAgent.parseToolCalls(doubleBarDsml)?.calls;
  check(doubleCalls?.length === 2 && doubleCalls[0].arguments.max_chars === 30000
    && doubleCalls[1].arguments.path === 'work/explore_newterms.txt', 'double-bar DSML decodes both reads and their typed parameters');
  check(aiAgent.parseToolCalls(doubleBarDsml.replaceAll('| |', '｜｜'))?.calls.length === 2, 'double fullwidth delimiters parse');
  check(!aiAgent.parseToolCalls(doubleBarDsml.slice(0, doubleBarDsml.lastIndexOf('</'))), 'a truncated calls wrapper cannot run even a complete first invoke');
  const mixed = 'Saya baca catatan.\n' + doubleBarDsml + '\nLalu periksa istilah.';
  check(aiAgent.renderAgentMessageContent(mixed) === 'Saya baca catatan.<br><br>Lalu periksa istilah.', 'legacy mixed DSML retains surrounding prose');
  const mixedReplies = [
    { text: 'Saya cek proyek.', toolCalls: [{ id: 'stats', name: 'getProjectStats', arguments: {} }] },
    { text: mixed, toolCalls: [] },
    { text: 'Saya cek glosarium.\n```json\n{"tool_calls":[{"name":"getGlossary","arguments":{}}]}\n```', toolCalls: [] },
    { text: 'Sudah selesai.', toolCalls: [] },
  ];
  const mixedUpdates = [];
  const mixedRequests = [];
  const previousTurns = state.agentMaxTurns;
  state.agentMaxTurns = 6;
  aiClient.chatCompletionStructured = async (messages, options) => {
    mixedRequests.push(messages.slice());
    const reply = mixedReplies.shift();
    if (!reply) throw new Error('Unexpected extra request');
    if (!reply.toolCalls.length) {
      for (let i = 1; i <= reply.text.length; i++) options.onDelta(reply.text[i - 1], reply.text.slice(0, i));
    }
    return reply;
  };
  try {
    aiAgent.chatHistory.length = 0;
    await aiAgent.sendAgentMessage('Uji komentar.', (msg, role, meta) => mixedUpdates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
    state.agentMaxTurns = previousTurns;
  }
  const commits = mixedUpdates.filter(u => u.meta?.comment || u.meta?.toolActivity);
  check(commits.map(u => u.meta.comment ? u.msg : 'tool').join('|') === 'Saya cek proyek.|tool|Saya baca catatan.\n\nLalu periksa istilah.|tool|Saya cek glosarium.|tool',
    'native, DSML and fenced JSON comments commit once before separate tool rows');
  check(mixedUpdates.every(u => !/DSML|<\s*\||tool_calls|"arguments"/i.test(u.msg)), 'split tool tokens never appear in streamed comments');
  check(mixedRequests.every(ms => ms.every(m => !m._displayOnly)) && mixedRequests.at(-1).filter(m => m.content === mixed).length === 1,
    'display entries never duplicate the original model turn');
  const mixedSaved = JSON.parse(mockLocalStorage.getItem('test_agent_chat'));
  check(mixedSaved.filter(m => m._toolActivity).length === 3 && mixedSaved.every(m => !m.content.includes('DSML')) && mixedSaved.at(-1).content === 'Sudah selesai.',
    'saved transcript retains comments, tool descriptions and the final reply without DSML');
  const malformedDsmlReplies = ['<|DSML| calls><|DSML| invoke name="copas_translate">', 'Format diperbaiki.'];
  const malformedDsmlUpdates = [];
  aiClient.chatCompletionStructured = async () => ({ text: malformedDsmlReplies.shift() || '', toolCalls: [] });
  try {
    aiAgent.chatHistory.length = 0;
    await aiAgent.sendAgentMessage('Perbaiki DSML malformed.', (msg, role, meta) => malformedDsmlUpdates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(malformedDsmlUpdates.at(-1)?.msg === 'Format diperbaiki.' && malformedDsmlUpdates.every(update => !update.msg.includes('<|DSML|')), 'malformed DSML triggers a corrective retry without raw chat output');

  const terminalUpdates = [];
  aiClient.chatCompletionStructured = async () => { throw new aiClient.AiEmptyResponseError('length'); };
  try {
    aiAgent.chatHistory.length = 0;
    await aiAgent.sendAgentMessage('Uji respons kosong permanen.', (msg, role, meta) => terminalUpdates.push({ msg, role, meta }));
  } finally {
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(terminalUpdates.at(-1)?.msg.includes('Naikkan Max Output Tokens'), 'persistent empty responses produce actionable guidance');
  check(!terminalUpdates.at(-1)?.msg.startsWith('Error:'), 'persistent empty responses no longer surface the generic chat error');

  mockLocalStorage.setItem('test_agent_chat', JSON.stringify([
    { role: 'assistant', content: dsmlText },
    { role: 'assistant', content: spacedDsmlText },
    { role: 'assistant', content: fullwidthDsmlText },
    { role: 'assistant', content: '**File harness: `explore/exp_1_bundle.md`**\n\n# Internal', _displayOnly: true },
    { role: 'assistant', content: '**File harness: `VOICE_PREVIEW.md`**\n\n# Voice\nIsi penting.', _displayOnly: true },
  ]));
  aiAgent.chatHistory.length = 0;
  aiAgent.loadChatHistory();
  check(aiAgent.chatHistory.length === 2 && aiAgent.chatHistory[1]._artifact?.name === 'VOICE_PREVIEW.md', 'legacy chat keeps only important markdown artifacts');

  const throttle = aiAgent.createStreamThrottle();
  const paints = [];
  throttle(() => paints.push('awal'));
  throttle(() => paints.push('status kedaluwarsa'));
  throttle.cancel();
  throttle(() => paints.push('jawaban final'));
  await new Promise(resolve => setTimeout(resolve, 70));
  check(paints.join(',') === 'awal,jawaban final', 'stream throttle cannot repaint stale status over the final answer');

  state.aiApiKey = 'test-key';
  state.aiBackupKeys = '';
  state.aiApiType = 'openai';
  state.aiApiUrl = 'https://example.test/v1/chat/completions';
  state.aiModel = 'gpt-test';
  state.aiStreaming = false;
  state.aiRpm = 0;
  state.aiRequestTimeoutMs = 0;
  state.aiThinkingMode = 'default';
  state.aiReasoningEffort = 'default';

  let providerBody = null;
  fetchImpl = async (_url, init) => {
    providerBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'Jawaban ' }, { type: 'output_text', text: 'valid' }] }, finish_reason: 'stop' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const validText = await aiClient.chatCompletion([
    { role: 'user', content: 'Uji format array.' },
    { role: 'assistant', content: 'ARTEFAK RAHASIA', _displayOnly: true },
  ]);
  check(validText === 'Jawaban valid', 'OpenAI content-part arrays produce visible text');
  check(providerBody.messages.every(m => m.content !== 'ARTEFAK RAHASIA'), 'provider request excludes display-only artifacts');

  state.aiStreaming = true;
  fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', function: { name: 'getGlossary', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }), {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  });
  const toolResult = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Baca glossary.' }], {
    tools: [{ name: 'getGlossary', description: 'Baca glossary', parameters: { type: 'object', properties: {} } }],
  });
  check(toolResult.toolCalls.length === 1 && toolResult.toolCalls[0].name === 'getGlossary', 'message tool calls survive gateways that label JSON as a stream');

  state.aiStreaming = false;
  state.aiFilterThinkingOutput = true;
  fetchImpl = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '<|think|>tagged</|think|>Jawaban', reasoning_content: 'native ' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16, completion_tokens_details: { reasoning_tokens: 3 } },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let streamedReasoning = '';
  const metadataResult = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Uji metadata.' }], {
    onReasoning: (_delta, full) => { streamedReasoning = full; },
  });
  check(metadataResult.text === 'Jawaban', 'structured OpenAI response keeps thinking out of final text');
  check(metadataResult.reasoning === 'native tagged' && streamedReasoning === 'native tagged', 'native and tagged OpenAI reasoning share one live channel');
  check(metadataResult.usage.inputTokens === 11 && metadataResult.usage.outputTokens === 5 && metadataResult.usage.reasoningTokens === 3, 'OpenAI usage and reasoning tokens remain provider-reported');

  state.aiStreaming = true;
  fetchImpl = async () => new Response(
    'data: {"choices":[{"delta":{"reasoning_content":"native "}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"<|think|>tag"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"ged</|think|>Final"},"finish_reason":"stop"}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":4,"total_tokens":11}}\n\n' +
    'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  const streamMetadata = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Uji stream metadata.' }]);
  check(streamMetadata.text === 'Final' && streamMetadata.reasoning === 'native tagged', 'OpenAI SSE assembles split reasoning and visible text independently');
  check(streamMetadata.usage.totalTokens === 11, 'OpenAI stream_options usage reaches the structured result');

  state.aiApiType = 'anthropic';
  fetchImpl = async () => new Response(
    'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":0}}}\n\n' +
    'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"analisis"}}\n\n' +
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Jawaban"}}\n\n' +
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  const anthropicMetadata = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Uji Anthropic.' }]);
  check(anthropicMetadata.text === 'Jawaban' && anthropicMetadata.reasoning === 'analisis', 'Anthropic thinking_delta streams into the thinking transcript');
  check(anthropicMetadata.usage.inputTokens === 20 && anthropicMetadata.usage.outputTokens === 7 && anthropicMetadata.usage.totalTokens === 27, 'Anthropic message_start and message_delta usage merge without losing input tokens');

  state.aiApiType = 'openai';
  state.aiStreaming = true;
  const toolDeltaText = [];
  const toolArg = JSON.stringify({ path: 'notes_1.json', content: '{"scene":1}' });
  const toolSse = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-file', function: { name: 'writeSkillWorkFile', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: toolArg } }] } }] },
    { choices: [{ finish_reason: 'tool_calls' }] },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  fetchImpl = async () => new Response(toolSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const streamedTool = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Tulis notes.' }], {
    tools: [{ name: 'writeSkillWorkFile', description: 'Tulis file', parameters: { type: 'object', properties: {} } }],
    onToolDelta: delta => toolDeltaText.push(delta.argumentsText),
  });
  check(toolDeltaText.some(text => text.includes('notes_1.json')) && streamedTool.toolCalls[0]?.arguments?.path === 'notes_1.json', 'file-write tool arguments stream before the provider finishes the call');

  state.aiApiType = 'gemini';
  state.aiStreaming = false;
  fetchImpl = async () => new Response(JSON.stringify({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'pertimbangan' }, { text: 'Hasil Gemini' }] } }],
    usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 3, totalTokenCount: 16 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const geminiMetadata = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Uji Gemini.' }]);
  check(geminiMetadata.text === 'Hasil Gemini' && geminiMetadata.reasoning === 'pertimbangan', 'Gemini thought parts stay separate from answer parts');
  check(geminiMetadata.usage.inputTokens === 9 && geminiMetadata.usage.reasoningTokens === 3 && geminiMetadata.usage.totalTokens === 16, 'Gemini usageMetadata preserves thought tokens');

  state.aiApiType = 'openai';
  state.aiModel = 'gpt-test';
  state.aiStreaming = false;
  state.aiContextWindow = 100;
  const compactableHistory = [
    { role: 'system', content: 'system' },
    { role: 'assistant', content: JSON.stringify({ tool_calls: [{ name: 'getGlossary' }] }), _internal: true },
    { role: 'user', content: 'Tool result: ' + 'a'.repeat(240), _internal: true },
    { role: 'assistant', content: 'b'.repeat(240), _internal: true },
    { role: 'user', content: 'c'.repeat(240), _internal: true },
    { role: 'assistant', content: 'Komentar', _displayOnly: true },
    { role: 'assistant', content: 'Tool · getGlossary', _displayOnly: true, _toolActivity: true },
    { role: 'assistant', content: 'd'.repeat(240), _internal: true },
  ];
  const compactionResult = await agentContext.compactAgentContextIfNeeded(compactableHistory, async () => 'ringkasan tool');
  check(compactionResult.compacted && compactableHistory.some(message => message.content.includes('ringkasan tool')), 'compaction summarizes token-heavy internal tool history');
  check(compactableHistory.at(-1).content === 'd'.repeat(240), 'compaction retains recent internal turns verbatim');
  const orderedTail = compactableHistory.slice(-4).map(m => m.content);
  check(orderedTail[0] === 'c'.repeat(240) && orderedTail[1] === 'Komentar' && orderedTail[2] === 'Tool · getGlossary',
    'summarization preserves the order of recent comments and tools');
  await agentContext.forceCompactAgentContext(compactableHistory, async () => '');
  check(compactableHistory.slice(-4).every((m, i) => m.content === orderedTail[i]), 'emergency compaction preserves transcript order');
  state.aiContextWindow = 0;

  state.aiStreaming = false;
  state.aiModel = 'o3-test';
  const recoveryBodies = [];
  fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    recoveryBodies.push(body);
    const empty = recoveryBodies.length === 1;
    return new Response(JSON.stringify({ choices: [{ message: empty ? { content: '', reasoning_content: 'analisis internal' } : { content: 'Jawaban pulih' }, finish_reason: 'stop' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const recovered = await aiClient.chatCompletion([{ role: 'user', content: 'Berikan jawaban final.' }]);
  check(recovered === 'Jawaban pulih', 'reasoning-only empty response recovers instead of reaching the chat error');
  check(recoveryBodies.length === 2 && recoveryBodies[1].messages.at(-1).content.includes('Respons sebelumnya tidak memiliki teks jawaban'), 'empty-response retry adds a final-answer instruction');
  check(recoveryBodies[1].stream === false && recoveryBodies[1].reasoning_effort === 'low', 'empty-response recovery disables streaming and minimizes reasoning');

  state.aiMaxTokens = 8192;
  state.aiThinkingMode = 'on';
  state.aiReasoningEffort = 'high';
  const anthropicOptions = {};
  apiRequestOptions.applyAnthropicOptions(anthropicOptions);
  check(anthropicOptions.max_tokens - anthropicOptions.thinking.budget_tokens >= 2048, 'Anthropic thinking budget reserves answer tokens');
  const geminiOptions = {};
  apiRequestOptions.applyGeminiOptions(geminiOptions, 'gemini-2.5-pro');
  check(geminiOptions.maxOutputTokens - geminiOptions.thinkingConfig.thinkingBudget >= 1024, 'Gemini thinking budget reserves answer tokens');
  const geminiRecoveryOptions = {};
  apiRequestOptions.applyGeminiOptions(geminiRecoveryOptions, 'gemini-3-pro', true, true);
  check(!geminiRecoveryOptions.thinkingConfig, 'Gemini recovery omits unsupported thinking configuration');

  const originalCompact = agentContext.compactAgentContextIfNeeded;
  const originalForceCompact = agentContext.forceCompactAgentContext;
  let forcedCompactions = 0;
  agentContext.compactAgentContextIfNeeded = async () => { throw new aiClient.AiEmptyResponseError('max_tokens'); };
  agentContext.forceCompactAgentContext = async () => { forcedCompactions++; };
  aiClient.chatCompletionStructured = async () => ({ text: 'Lanjut tanpa ringkasan AI.', toolCalls: [] });
  const compactionUpdates = [];
  try {
    aiAgent.chatHistory.length = 0;
    await aiAgent.sendAgentMessage('Lanjutkan setelah compaction.', (msg, role, meta) => compactionUpdates.push({ msg, role, meta }));
  } finally {
    agentContext.compactAgentContextIfNeeded = originalCompact;
    agentContext.forceCompactAgentContext = originalForceCompact;
    aiClient.chatCompletionStructured = originalStructured;
  }
  check(forcedCompactions === 1 && compactionUpdates.at(-1)?.msg === 'Lanjut tanpa ringkasan AI.', 'empty AI compaction falls back to deterministic compaction');

  const abortController = new AbortController();
  fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
  const abortableRequest = aiClient.chatCompletion([{ role: 'user', content: 'Stop hanya request ini.' }], { signal: abortController.signal });
  abortController.abort();
  await assert.rejects(abortableRequest, error => error.name === 'AiAbortError' && error.reason === 'user');

  const sessionIndex = [];
  const subagentLive = loadTs('agent-subagent', {
    './state': stateModule,
    './agent-sessions': { listSessions: () => sessionIndex, getActiveSessionPointer: () => '' },
  });
  const runId = subagentLive.openSubagentRun('Eksplorasi 1');
  subagentLive.noteSubagentRun(runId, 'readSkillWorkFile(path="work/vndb_cast.md")');
  const listed = subagentLive.listSubagentRuns();
  check(listed.length === 1 && listed[0].status === 'running' && listed[0].detail.includes('vndb_cast'), 'subagent board keeps the live action');
  subagentLive.closeSubagentRun(runId, 'done', 'Selesai');
  check(subagentLive.listSubagentRuns()[0]?.status === 'done', 'subagent board marks a finished run');
  subagentLive.clearFinishedSubagentRuns();
  check(subagentLive.listSubagentRuns().length === 0, 'finished subagent rows clear on explicit cleanup');

  const originalSubagentStructured = aiClient.chatCompletionStructured;
  const originalSubagentExecute = aiAgent.executeTool;
  check(subagentLive.isSubagentToolAllowed('editSkillWorkFile'), 'subagents can revise existing notes');
  await copasRuntime.writeSkillWorkFile('worker.md', 'x'.repeat(12500) + 'worker target');
  let workerEditTurn = 0;
  aiClient.chatCompletionStructured = async (messages, options) => {
    workerEditTurn++;
    if (workerEditTurn === 1) {
      check(options.tools.some(t => t.name === 'editSkillWorkFile'), 'native subagent tools include the edit schema');
      return { text: '', toolCalls: [{ name: 'readSkillWorkFile', arguments: { path: 'worker.md', max_chars: 15000 } }] };
    }
    if (workerEditTurn === 2) {
      check(messages.at(-1).content.endsWith('worker target'), 'subagent receives its whole requested page past 8K');
      return { text: '', toolCalls: [{ name: 'editSkillWorkFile', arguments: { path: 'worker.md', old_text: 'worker target', new_text: 'worker result' } }] };
    }
    return { text: 'FINAL: Teks worker.md sudah diganti.', toolCalls: [] };
  };
  try {
    await subagentLive.runSubagent('Edit worker.md', { emit: () => {}, isCancelled: () => false, startEpoch: aiClient.currentAbortEpoch() }, () => {}, 3);
    check((await copasRuntime.readSkillWorkFile('worker.md', 15000)).endsWith('worker result'), 'subagent edits a work file through real tool dispatch');
  } finally {
    aiClient.chatCompletionStructured = originalSubagentStructured;
    subagentLive.clearFinishedSubagentRuns();
  }
  let subagentRequest = 0;
  let activeReads = 0;
  let maxActiveReads = 0;
  aiAgent.executeTool = async name => {
    activeReads++;
    maxActiveReads = Math.max(maxActiveReads, activeReads);
    await new Promise(resolve => setTimeout(resolve, 12));
    activeReads--;
    return `${name} selesai`;
  };
  aiClient.chatCompletionStructured = async (_messages, options) => {
    subagentRequest++;
    options?.onReasoning?.('mempertimbangkan', 'mempertimbangkan');
    if (subagentRequest === 1) {
      options.onDelta('Saya cek dua sumber.', 'Saya cek dua sumber.');
      return {
        text: 'Saya cek dua sumber.',
        toolCalls: [{ name: 'getGlossary', arguments: {} }, { name: 'getProjectStats', arguments: {} }],
        reasoning: 'mempertimbangkan',
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, reasoningTokens: null, cachedInputTokens: null },
      };
    }
    options?.onDelta?.('FINAL: Laporan akhir', 'FINAL: Laporan akhir');
    return {
      text: 'FINAL: Laporan akhir',
      toolCalls: [],
      reasoning: 'mempertimbangkan',
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, reasoningTokens: null, cachedInputTokens: null },
    };
  };
  let subagentFinal = '';
  try {
    subagentFinal = await subagentLive.runSubagent('Periksa dua sumber', {
      emit: () => {},
      isCancelled: () => false,
      startEpoch: aiClient.currentAbortEpoch(),
      runTitle: 'Run transkrip uji',
    }, () => {}, 3);
  } finally {
    aiClient.chatCompletionStructured = originalSubagentStructured;
    aiAgent.executeTool = originalSubagentExecute;
  }
  const transcriptRun = subagentLive.listSubagentRuns().at(-1);
  check(subagentFinal === 'Laporan akhir' && transcriptRun.status === 'done', 'subagent returns and closes a streamed final report');
  check(maxActiveReads === 2, 'independent subagent read tools execute concurrently');
  check(transcriptRun.entries.filter(e => e.kind === 'assistant' && !e.hidden).map(e => e.text).join('|') === 'Saya cek dua sumber.|Laporan akhir',
    'subagent tool completion leaves the streamed comment visible before the final reply');
  check(transcriptRun.entries.some(entry => entry.kind === 'thinking') && transcriptRun.entries.filter(entry => entry.kind === 'tool').length === 2, 'subagent transcript retains thinking and both tool activities');
  check(transcriptRun.hasProviderUsage && transcriptRun.usage.inputTokens === 22 && transcriptRun.usage.totalTokens === 27, 'subagent aggregates provider usage across model turns');
  check(transcriptRun.contextWindow > 0 && transcriptRun.estimatedContextTokens > 0, 'subagent exposes live context estimates and model window');
  check(!subagentLive.steerSubagentRun(transcriptRun.id, 'terlambat'), 'finished subagents reject steering instead of losing messages');
  subagentLive.clearFinishedSubagentRuns();
  check(aiAgent.buildSubagentSystemPrompt('Hanya audit baris 2.').includes('Hanya audit baris 2.'), 'subagent system prompt pins the assigned slice');

  const prematureReplies = ['Saya akan menulis file hasil.', 'Saya masih menyusun JSON.', 'FINAL: File hasil ditulis dan diverifikasi.'];
  const prematureRequests = [];
  aiClient.chatCompletionStructured = async messages => {
    prematureRequests.push(messages.map(message => ({ ...message })));
    return { text: prematureReplies.shift() || '', toolCalls: [], reasoning: '', usage: null };
  };
  let prematureFinal = '';
  try {
    prematureFinal = await subagentLive.runSubagent('Tulis file hasil.', {
      emit: () => {}, isCancelled: () => false, startEpoch: aiClient.currentAbortEpoch(), runTitle: 'Cegah final dini',
    }, () => {}, 5);
  } finally {
    aiClient.chatCompletionStructured = originalSubagentStructured;
  }
  check(prematureFinal === 'File hasil ditulis dan diverifikasi.' && prematureRequests.length === 3, 'planning text cannot close a subagent before a FINAL response');
  check(prematureRequests[1].some(message => message.content.includes('belum menyelesaikan run')), 'non-final progress receives a corrective turn instead of completion');
  check(subagentLive.listSubagentRuns().at(-1)?.status === 'done', 'valid FINAL after progress closes the run normally');
  subagentLive.clearFinishedSubagentRuns();

  const emptyBlockedReplies = ['BLOCKED:', 'FINAL: Hasil valid setelah koreksi.'];
  aiClient.chatCompletionStructured = async () => ({ text: emptyBlockedReplies.shift(), toolCalls: [], reasoning: '', usage: null });
  const emptyBlockedFinal = await subagentLive.runSubagent('Validasi isi laporan.', {
    emit: () => {}, isCancelled: () => false, startEpoch: aiClient.currentAbortEpoch(), runTitle: 'Blocked kosong',
  }, () => {}, 4);
  check(emptyBlockedFinal === 'Hasil valid setelah koreksi.' && subagentLive.listSubagentRuns().at(-1)?.status === 'done', 'empty BLOCKED marker cannot complete a run or poison its final status');
  aiClient.chatCompletionStructured = originalSubagentStructured;
  subagentLive.clearFinishedSubagentRuns();

  const intentReplies = ['FINAL: Saya akan menulis file hasil.', 'FINAL: File hasil telah ditulis dan diverifikasi.'];
  let intentRequests = 0;
  aiClient.chatCompletionStructured = async () => {
    intentRequests++;
    return { text: intentReplies.shift(), toolCalls: [], reasoning: '', usage: null };
  };
  const intentFinal = await subagentLive.runSubagent('Tulis hasil, bukan rencana.', {
    emit: () => {}, isCancelled: () => false, startEpoch: aiClient.currentAbortEpoch(), runTitle: 'Final berisi niat',
  }, () => {}, 4);
  check(intentFinal === 'File hasil telah ditulis dan diverifikasi.' && intentRequests === 2, 'FINAL prefix cannot disguise a future plan as a completed result');
  aiClient.chatCompletionStructured = originalSubagentStructured;
  subagentLive.clearFinishedSubagentRuns();

  const previousAgentMaxTurns = state.agentMaxTurns;
  let unlimitedRequests = 0;
  state.agentMaxTurns = 0;
  aiClient.chatCompletionStructured = async () => {
    unlimitedRequests++;
    if (unlimitedRequests <= 25) {
      return {
        text: '',
        toolCalls: [{ id: `unlimited-${unlimitedRequests}`, name: 'getProjectStats', arguments: { iteration: unlimitedRequests } }],
        reasoning: '',
        usage: null,
      };
    }
    return { text: 'FINAL: 25 giliran unik selesai tanpa dipotong.', toolCalls: [], reasoning: '', usage: null };
  };
  aiAgent.executeTool = async () => 'statistik';
  let unlimitedFinal = '';
  try {
    unlimitedFinal = await subagentLive.runSubagent('Buktikan nol unlimited.', {
      emit: () => {}, isCancelled: () => false, startEpoch: aiClient.currentAbortEpoch(), runTitle: 'Unlimited setting',
    });
  } finally {
    state.agentMaxTurns = previousAgentMaxTurns;
    aiClient.chatCompletionStructured = originalSubagentStructured;
    aiAgent.executeTool = originalSubagentExecute;
  }
  check(unlimitedRequests === 26 && unlimitedFinal === '25 giliran unik selesai tanpa dipotong.', 'Agent Max Turns 0 allows runs beyond turn 24 without an explicit max_turns argument');
  subagentLive.clearFinishedSubagentRuns();

  aiClient.chatCompletionStructured = async () => ({ text: 'Saya masih membuat rencana.', toolCalls: [], reasoning: '', usage: null });
  await assert.rejects(
    subagentLive.runSubagent('Tugas yang tidak pernah diselesaikan.', {
      emit: () => {}, isCancelled: () => false, startEpoch: aiClient.currentAbortEpoch(), runTitle: 'Final invalid',
    }, () => {}, 2),
    /Subagent belum menyelesaikan tugas/,
  );
  check(subagentLive.listSubagentRuns().at(-1)?.status === 'error', 'invalid forced report marks the run failed instead of done');
  aiClient.chatCompletionStructured = originalSubagentStructured;
  subagentLive.clearFinishedSubagentRuns();

  const duplicateReplies = [
    { text: '', toolCalls: [{ id: 'repeat-call', name: 'getGlossary', arguments: {} }], reasoning: '', usage: null },
    { text: '', toolCalls: [{ id: 'repeat-call', name: 'getGlossary', arguments: {} }], reasoning: '', usage: null },
    { text: '', toolCalls: [{ id: 'repeat-call', name: 'getGlossary', arguments: {} }], reasoning: '', usage: null },
    { text: 'BLOCKED: Loop duplikat dihentikan; glossary sudah dibaca sekali.', toolCalls: [], reasoning: '', usage: null },
  ];
  const duplicateRequests = [];
  let duplicateExecutions = 0;
  aiClient.chatCompletionStructured = async messages => {
    duplicateRequests.push(messages.map(message => ({ ...message })));
    return duplicateReplies.shift();
  };
  aiAgent.executeTool = async () => { duplicateExecutions++; return 'glossary'; };
  let duplicateFinal = '';
  try {
    duplicateFinal = await subagentLive.runSubagent('Baca glossary tanpa loop.', {
      emit: () => {}, isCancelled: () => false, startEpoch: aiClient.currentAbortEpoch(), runTitle: 'Loop guard',
    }, () => {}, 8);
  } finally {
    aiClient.chatCompletionStructured = originalSubagentStructured;
    aiAgent.executeTool = originalSubagentExecute;
  }
  check(duplicateRequests.length === 4 && duplicateExecutions === 1, 'duplicate tool batches stop repeating and reach one forced report');
  check(duplicateRequests[1].some(message => message._toolCallId === 'repeat-call') && duplicateRequests[1].some(message => message._nativeToolCalls?.[0]?.id === 'repeat-call'), 'native assistant calls and tool responses retain matching ids');
  check(duplicateFinal.startsWith('BLOCKED:') && subagentLive.listSubagentRuns().at(-1)?.status === 'blocked', 'BLOCKED reports stay visible as blocked, never as done');
  subagentLive.clearFinishedSubagentRuns();

  state.aiApiType = 'openai';
  state.aiStreaming = false;
  let nativeHistoryBody = null;
  fetchImpl = async (_url, init) => {
    nativeHistoryBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'FINAL: native valid' }, finish_reason: 'stop' }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  await aiClient.chatCompletionStructured([
    { role: 'system', content: 'system' },
    { role: 'user', content: 'task' },
    { role: 'assistant', content: '', _nativeToolCalls: [{ id: 'native-1', name: 'getGlossary', arguments: {} }] },
    { role: 'user', content: 'Tool result: glossary', _toolCallId: 'native-1', _toolName: 'getGlossary' },
  ], { tools: [{ name: 'getGlossary', description: 'Baca glossary', parameters: { type: 'object', properties: {} } }] });
  const nativeAssistant = nativeHistoryBody.messages.find(message => message.role === 'assistant' && message.tool_calls);
  const nativeTool = nativeHistoryBody.messages.find(message => message.role === 'tool');
  check(nativeAssistant?.tool_calls[0].id === 'native-1' && nativeTool?.tool_call_id === 'native-1', 'OpenAI request serializes native assistant calls and tool responses with matching ids');

  const previousProjectId = state.currentProjectId;
  const previousAgentSessionId = aiAgent.getActiveSessionId();
  state.currentProjectId = 'qa-subagent-persistence';
  subagentLive.setSubagentSession('session-a');
  const persistedA = subagentLive.openSubagentRun('Run persist A');
  subagentLive.noteSubagentRun(persistedA, 'Bukti transkrip A');
  subagentLive.closeSubagentRun(persistedA, 'done', 'Bukti transkrip A');
  subagentLive.setSubagentSession('session-b');
  check(subagentLive.listSubagentRuns().length === 0, 'subagent tabs are isolated by parent chat session');
  const persistedB = subagentLive.openSubagentRun('Run aktif B');
  subagentLive.flushSubagentRunPersistence();
  state.currentProjectId = 'qa-other-project';
  subagentLive.setSubagentSession('other-session');
  state.currentProjectId = 'qa-subagent-persistence';
  subagentLive.setSubagentSession('session-a');
  const restoredA = subagentLive.listSubagentRuns().find(run => run.id === persistedA);
  check(restoredA?.status === 'done' && restoredA.detail.includes('Bukti transkrip A') && restoredA.entries.length > 0, 'completed subagent transcript and status restore after reopening');
  const persistenceKey = subagentStore.subagentRunsStorageKey('qa-subagent-persistence');
  const savedHistory = mockLocalStorage.getItem(persistenceKey);
  subagentStore.persistSubagentRunStorage(persistenceKey, 'qa-subagent-persistence', [], false);
  check(savedHistory && savedHistory !== '[]' && mockLocalStorage.getItem(persistenceKey) === savedHistory, 'empty runtime flush cannot erase saved subagent history');
  state.currentProjectId = 'qa-other-project';
  subagentLive.setSubagentSession('other-session');
  mockLocalStorage.removeItem(persistenceKey);
  check(subagentStore.restoreSubagentRunsToStorage('qa-subagent-persistence', savedHistory), 'project snapshot refills local history after storage loss');
  state.currentProjectId = 'qa-subagent-persistence';
  subagentLive.reloadSubagentRuns();
  subagentLive.setSubagentSession('session-a');
  check(subagentLive.listSubagentRuns().some(run => run.id === persistedA && run.entries.length > 0), 'reopening a project restores the subagent transcript from its snapshot');
  const persistedC = subagentLive.openSubagentRun('Run setelah restore');
  check(Number(persistedC.slice(2)) > Number(persistedB.slice(2)), 'restored run ids advance without overwriting older tabs');
  subagentLive.closeSubagentRun(persistedC, 'done', 'Selesai');
  subagentLive.setSubagentSession('session-b');
  const restoredB = subagentLive.listSubagentRuns().find(run => run.id === persistedB);
  check(restoredB?.status === 'error' && restoredB.detail.includes('terputus') && restoredB.entries.every(entry => !entry.streaming), 'active run restores as interrupted instead of falsely running or done');
  subagentLive.clearFinishedSubagentRuns();
  subagentLive.setSubagentSession('session-a');
  check(subagentLive.listSubagentRuns().some(run => run.id === persistedA), 'clearing one session does not delete other session history');
  subagentLive.clearFinishedSubagentRuns();
  check(subagentStore.parseSubagentRuns('{broken').length === 0, 'malformed persisted subagent data falls back safely');
  state.currentProjectId = 'qa-orphan-history';
  subagentLive.setSubagentSession('session-lama');
  const orphanId = subagentLive.openSubagentRun('Riwayat lama');
  subagentLive.closeSubagentRun(orphanId, 'done', 'Masih harus terlihat');
  sessionIndex.push({ id: 'session-baru', name: 'Sesi baru', updatedAt: Date.now(), messageCount: 1 });
  subagentLive.setSubagentSession('session-baru');
  check(subagentLive.listSubagentRuns().some(run => run.id === orphanId), 'history whose old session no longer exists is adopted by the current session');
  const filePreview = subagentLive.formatToolWritePreview('writeSkillWorkFile', '{"path":"notes_1.json","content":"{\\"scene\\":1}\\nbaris"}');
  check(filePreview.title.includes('notes_1.json') && filePreview.body.includes('scene'), 'file-write preview exposes the path and content instead of hiding the tool stream');
  sessionIndex.length = 0;
  state.currentProjectId = previousProjectId;
  subagentLive.setSubagentSession(previousAgentSessionId);

  modules['./agent-subagent'] = {
    runSubagent: async task => task.includes('kedua') ? 'B'.repeat(5500) + 'MARKER_AKHIR_SUBAGEN_KEDUA' : 'A'.repeat(5500),
  };
  const aggregateRequests = [];
  const aggregateReplies = [
    JSON.stringify({ tool_calls: [{ name: 'delegateAgents', arguments: { tasks: [{ task: 'bagian pertama' }, { task: 'bagian kedua' }] } }] }),
    'Agent utama menerima semua laporan.',
  ];
  aiClient.chatCompletionStructured = async messages => {
    aggregateRequests.push(messages.map(message => ({ ...message })));
    return { text: aggregateReplies.shift() || '', toolCalls: [] };
  };
  try {
    aiAgent.chatHistory.length = 0;
    await aiAgent.sendAgentMessage('Kumpulkan dua laporan panjang.', () => {});
  } finally {
    aiClient.chatCompletionStructured = originalSubagentStructured;
    modules['./agent-subagent'] = subagentLive;
  }
  check(aggregateRequests[1]?.some(message => message.content.includes('MARKER_AKHIR_SUBAGEN_KEDUA')), 'later subagent reports are not clipped before the main model reads them');

  modules['./agent-subagent'] = {
    runSubagent: async () => { throw new aiClient.AiEmptyResponseError('max_tokens'); },
  };
  const subagentResult = await aiAgent.executeTool('delegateAgent', { task: 'Uji empty subagent' });
  check(subagentResult.includes('Naikkan Max Output Tokens') && !subagentResult.includes('Respons AI kosong'), 'subagent preserves empty-response guidance');

  state.aiThinkingMode = 'default';
  state.aiReasoningEffort = 'default';
  state.aiApiType = 'openai';
  state.aiModel = 'gpt-test';
  state.aiStreaming = false;
  let blockedRequests = 0;
  fetchImpl = async () => {
    blockedRequests++;
    return new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  await assert.rejects(
    aiClient.chatCompletion([{ role: 'user', content: 'Uji blokir.' }]),
    error => error.emptyResponse && error.retryable === false && error.blockReason === 'CONTENT_FILTER',
  );
  check(blockedRequests === 1, 'content-filter responses are not retried or rotated');

  state.aiApiType = 'gemini';
  state.aiModel = 'gemini-2.5-pro';
  let geminiBlockedRequests = 0;
  fetchImpl = async () => {
    geminiBlockedRequests++;
    return new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  await assert.rejects(
    aiClient.chatCompletion([{ role: 'user', content: 'Uji safety.' }]),
    error => error.emptyResponse && error.retryable === false && error.blockReason === 'SAFETY',
  );
  check(geminiBlockedRequests === 1, 'Gemini safety blocks are not retried');

  state.aiApiType = 'openai';
  state.aiModel = 'gpt-test';
  let payloadErrorRequests = 0;
  fetchImpl = async () => {
    payloadErrorRequests++;
    return new Response(JSON.stringify({ error: { code: 400, message: 'Gateway menolak payload secara spesifik.' } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  await assert.rejects(aiClient.chatCompletion([{ role: 'user', content: 'Uji payload error.' }]), /Gateway menolak payload secara spesifik/);
  check(payloadErrorRequests === 1, 'HTTP-200 provider errors preserve their original message');

  state.aiStreaming = true;
  fetchImpl = async () => new Response(
    'data: {"choices":[{"delta":\n' +
    'data: {"content":"Halo SSE"},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  const multilineSse = await aiClient.chatCompletion([{ role: 'user', content: 'Uji SSE multiline.' }]);
  check(multilineSse === 'Halo SSE', 'multi-line SSE data events produce text instead of an empty response');

  state.aiStreaming = false;
  fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: null, function_call: { name: 'getGlossary', arguments: '{}' } }, finish_reason: 'function_call' }] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const legacyTool = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Baca glossary.' }], {
    tools: [{ name: 'getGlossary', description: 'Baca glossary', parameters: { type: 'object', properties: {} } }],
  });
  check(legacyTool.toolCalls[0]?.name === 'getGlossary', 'legacy OpenAI function_call is preserved');

  state.aiApiType = 'anthropic';
  fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'proxy_1', function: { name: 'getGlossary', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const anthropicProxyTool = await aiClient.chatCompletionStructured([{ role: 'user', content: 'Baca glossary.' }], {
    tools: [{ name: 'getGlossary', description: 'Baca glossary', parameters: { type: 'object', properties: {} } }],
  });
  check(anthropicProxyTool.toolCalls[0]?.name === 'getGlossary', 'Anthropic proxies preserve OpenAI-shaped tool calls');

  state.aiApiType = 'gemini';
  state.aiModel = 'gemini-2.5-pro';
  state.aiThinkingMode = 'on';
  state.aiReasoningEffort = 'high';
  const geminiRecoveryBodies = [];
  fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    geminiRecoveryBodies.push(body);
    const empty = geminiRecoveryBodies.length === 1;
    const data = empty
      ? { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ thought: true, text: 'reasoning' }] } }] }
      : { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Gemini pulih' }] } }] };
    return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const geminiRecovered = await aiClient.chatCompletion([
    { role: 'user', content: 'Instruksi pertama.' },
    { role: 'assistant', content: 'Baik.' },
    { role: 'user', content: 'Jawab sekarang.' },
  ]);
  check(geminiRecovered === 'Gemini pulih', 'Gemini empty response recovers with valid alternating roles');
  check(geminiRecoveryBodies[1].contents.map(content => content.role).join(',') === 'user,model,user', 'Gemini recovery merges consecutive user messages');
  check(geminiRecoveryBodies[1].contents.at(-1).parts.length === 2 && !geminiRecoveryBodies[1].generationConfig.thinkingConfig, 'Gemini recovery appends guidance without thinkingConfig');
}

// ---------------------------------------------------------------------------
// 6. Old project compatibility
// ---------------------------------------------------------------------------
section('Project chat history and context');
{
  const sessions = loadTs('agent-sessions', { './state': stateModule, './i18n': modules['./i18n'] });
  const plan = loadTs('agent-plan', { './state': stateModule });
  const chat = loadTs('ai-agent', { './agent-sessions': sessions, './agent-plan': plan, './json-repair': nativeJsonRepair });
  const id = 'history-original.copas';
  state.currentProjectId = id;
  state.aiContextWindow = 100000;
  state.agentMaxTurns = 8;
  mockLocalStorage.setItem(sessions.legacyChatKey(id), JSON.stringify([
    { role: 'user', content: 'Legacy' }, { role: 'assistant', content: 'Legacy reply' },
  ]));
  const archive = sessions.legacyArchive(id, '[]');
  let saves = 0;
  historyStore.bindArchive(id, archive, () => saves++);
  chat.loadChatHistory();
  const legacy = chat.getActiveSessionId();
  check(chat.chatHistory[1].content === 'Legacy' && legacy, 'legacy conversation migrates to a named session');
  chat.startNewSession();
  const active = chat.getActiveSessionId();
  const native = [{ id: 'pair1', name: 'getGlossary', arguments: {} }, { id: 'pair2', name: 'getProjectStats', arguments: {} }];
  const original = aiClient.chatCompletionStructured;
  let resume, ready;
  const inFlight = new Promise(resolve => { ready = resolve; });
  const requests = [];
  aiClient.chatCompletionStructured = async messages => {
    requests.push(messages.slice());
    if (requests.length === 1) {
      ready();
      await new Promise(resolve => { resume = resolve; });
      return { text: 'Checking both sources', toolCalls: native, reasoning: 'Shown thinking' };
    }
    return { text: 'Reply ' + requests.length, toolCalls: [] };
  };
  try {
    const sending = chat.sendAgentMessage('Question 1', () => {});
    await inFlight;
    chat.startNewSession();
    chat.clearChatHistory();
    chat.loadChatHistory();
    check(chat.switchToSession(legacy) === null && chat.getActiveSessionId() === active, 'active run locks all session changes');
    resume();
    await sending;
    sessions.renameSession(active, 'Kept name');
    check(!sessions.getSessionData(legacy).includes('Reply 2') && saves > 0, 'late reply stays with its originating session and triggers project save');
    const runs = Array.from({ length: 30 }, (_, i) => ({ id: 'sa' + i, title: 'Run', status: 'done', sessionId: active,
      entries: Array.from({ length: 120 }, (_, n) => ({ id: 'e' + n, kind: 'assistant', text: n ? 'OK' : 'A'.repeat(9000) })) }));
    subagentStore.persistSubagentRunStorage(subagentStore.subagentRunsStorageKey(id), id, runs);
    const backup = JSON.parse(JSON.stringify(historyStore.archiveFields(historyStore.activeArchive(id))));
    historyStore.releaseArchive(id);
    const copy = state.currentProjectId = 'history-copy.copas';
    historyStore.bindArchive(copy, await historyStore.readArchive(copy, backup), () => {});
    chat.loadChatHistory();
    const restored = subagentStore.parseSubagentRuns(subagentStore.readSubagentRuns(copy));
    check(restored.length === 30 && restored[0].entries.length === 120 && restored[0].entries[0].text.length === 9000, 'project archive retains every run, entry and long message');
    check(chat.getActiveSessionId() === active && sessions.listSessions().length === 2 && sessions.listSessions().some(s => s.name === 'Kept name'), 'restore preserves session names, selection and IDs under a different project');
    await chat.sendAgentMessage('Question 2', () => {});
    const replay = requests.at(-1);
    check(replay.filter(m => m.content === 'Checking both sources').length === 1 && !replay.some(m => m._displayOnly || m._thinking), 'visible comments are sent once, and thinking stays local');
    check(replay.some(m => m._nativeToolCalls?.length === 2) && replay.filter(m => m._toolCallId).map(m => m._toolCallId).join() === 'pair1,pair2', 'restored provider request retains both call/result IDs');
    const visible = () => chat.chatHistory.filter(m => !m._internal && m.role !== 'system').map(m => m.content).join('|');
    const before = visible();
    state.aiContextWindow = 10;
    await agentContext.compactAgentContextIfNeeded(chat.chatHistory, async () => 'Context summary');
    chat.saveChatHistory();
    chat.loadChatHistory();
    check(visible() === before && chat.chatHistory.some(m => m._internal && m.content.includes('Context summary')), 'visible history survives compaction and reload while summary stays private');
    await agentContext.forceCompactAgentContext(chat.chatHistory, async () => '');
    chat.saveChatHistory();
    chat.loadChatHistory();
    check(visible() === before, 'emergency compaction preserves the complete user transcript');
    const partial = [{ role: 'assistant', _internal: true, content: 'pending', _nativeToolCalls: native },
      { role: 'user', _internal: true, content: 'partial result', _toolCallId: 'pair1' }];
    sessions.persistActiveSession(active, 'Incomplete', JSON.stringify(partial), 0);
    chat.loadChatHistory();
    check(chat.chatHistory.length === 1, 'incomplete native batches cannot leave dangling provider call IDs');
  } finally {
    aiClient.chatCompletionStructured = original;
    historyStore.releaseArchive(state.currentProjectId);
  }
}

section('Auto AI Check human_locked guard');
{
  // Regression: the batch loop filter and the lint auto-fix loop in
  // onAutoAiCheck must both exclude human_locked lines, or lint fixes
  // silently overwrite locked translations.
  const autoSrc = fs.readFileSync(path.join(ROOT, 'src/auto-translate.ts'), 'utf8');
  const batchFilter = autoSrc.match(/const uncheckedLines = [^;]+;/);
  check(!!batchFilter && batchFilter[0].includes('!l.human_locked'), 'Auto AI Check batch excludes human_locked lines');
  check(autoSrc.includes('if (!line || line.human_locked) continue;'), 'lint auto-fix skips human_locked lines');
}

section('Old project compatibility');
{
  const normalized = harnessState.normalizeHarnessState({
    mode: 'H',
    status: 'completed',
    gates: [{ id: 'old', type: 'paste', status: 'pending' }],
    decisionLog: [{ id: 'd1', ts: 1, actor: 'user', type: 'old', summary: 'lama' }],
    needsReview: [{ line_num: 5, kind: 'kana', detail: 'sisa' }],
    enabledSkills: ['builtin-honorific-jp-id'],
    skillToolApprovals: { 'a:b': 'approved' },
    exceptions: { allowTerms: ['Spica'], allowKanaKanjiOnLines: [7] },
  });
  check(normalized.version === 2, 'legacy harness state normalized to version 2');
  check(!('mode' in normalized) && !('gates' in normalized), 'legacy mode/gates fields dropped');
  check(normalized.decisionLog.length === 1 && normalized.needsReview.length === 1, 'decision log and needs_review preserved');
  check(Array.isArray(normalized.disabledSkills) && normalized.disabledSkills.length === 0, 'disabledSkills defaulted');
  check(normalized.skillToolApprovals['a:b'] === 'approved', 'skill approvals preserved');
  check(normalized.exceptions.allowTerms.includes('Spica'), 'validation exceptions preserved');
  check(harnessState.normalizeHarnessState(undefined).version === 2, 'old project without harness field gets valid default');
}

section('Proofread engine human_locked guard');
{
  const engine = loadTs('proofread-engine', { './string-utils': nativeStrings });
  const lines = [
    makeLine(1, { trans_message: 'Halo terkunci', extra: { human_locked: true } }),
    makeLine(2, { trans_message: 'Halo normal' }),
    makeLine(3, { trans_message: 'Halo dikecualikan' }),
  ];
  const result = engine.replaceAllLinesJs(lines, {
    query: 'halo',
    replacement: 'hai',
    is_regex: false,
    is_case: false,
    is_exact: false,
    preserve_case: false,
    only_trans: true,
    scope: 'message',
    excluded_line_nums: [3],
  }, false);
  check(lines[0].trans_message === 'Halo terkunci', 'proofread engine leaves human_locked line unchanged');
  check(result.lockedSkipped === 1, 'proofread engine reports lockedSkipped for matching human_locked line');
  check(result.patches.length === 1 && result.patches[0].line_num === 2, 'proofread engine patches normal matching line');
  check(lines[1].trans_message === 'hai normal', 'proofread engine applies replacement to normal line');
  check(lines[2].trans_message === 'Halo dikecualikan' && result.patches.every(p => p.line_num !== 3), 'proofread engine still skips excluded line');
}

fs.rmSync(TEST_STORAGE, { recursive: true, force: true });
console.log(`\nHarness checks: ${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
