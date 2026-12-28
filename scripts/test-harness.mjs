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
function loadTs(name, extraModules = {}) {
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
    localStorage: mockLocalStorage,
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
  flashHint: msg => { lastHint = String(msg); },
};
const projectMock = {
  queueAutoSave: () => { queueSaves++; },
  closeProject: async () => {},
  fetchProjectData: async () => ({}),
  openProject: async () => {},
  isProjectFile: name => /\.(copas|cstl)$/i.test(String(name)),
  stripProjectExt: name => String(name).replace(/\.(copas|cstl)$/i, ''),
  buildProjectPersistenceSnapshot: () => ({
    version: '0.1.15',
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
modules['./selection'] = { getDisplayOrderedLines: () => state.lines.filter(l => !l._hidden) };
modules['./line-label'] = { getLineDisplayName: l => l.name || 'Narasi' };
modules['./file-list'] = {};

const harnessState = loadTs('harness-state', {
  './state': stateModule,
  './harness-types': harnessTypes,
});
modules['./harness-state'] = harnessState;

const validation = loadTs('harness-validation', { './string-utils': nativeStrings });
modules['./harness-validation'] = validation;

const skillsFormat = loadTs('skills-format');
modules['./skills-format'] = skillsFormat;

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
    return {
      exit_code: res.status,
      stdout: res.stdout || '',
      stderr: res.stderr || (res.error ? res.error.message : ''),
      truncated: false,
      timed_out: false,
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
    version: 'dcf092a',
    files: copasTranslateFiles,
  },
};
modules['./builtin-copas-skill'] = {
  COPAS_TRANSLATE_SKILL_ID: 'builtin-copas-translate',
  COPAS_SKILL_VERSION: 'dcf092a',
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

const translateMock = {
  applyAgentTranslations(updates) {
    if (!Array.isArray(updates) || !updates.length) return 0;
    if (updates.some(u => !state.lineByNum.has(u.num))) return 0;
    let applied = 0;
    for (const u of updates) {
      const l = state.lineByNum.get(u.num);
      if (!l || l.human_locked) continue;
      l.trans_message = nativeStrings.escapeStoredNewlines(String(u.trans_message ?? '').replace(/<br>/gi, '\\n'));
      l.is_translated = !!l.trans_message || !!state.disableEmptyLineValidation;
      if (u.trans_name !== undefined) l.trans_name = u.trans_name || null;
      applied++;
    }
    return applied;
  },
  clearAgentTranslations(nums) {
    let n = 0;
    for (const num of nums || []) {
      const l = state.lineByNum.get(num);
      if (!l || l.human_locked) continue;
      l.trans_message = '';
      l.trans_name = null;
      l.is_translated = false;
      n++;
    }
    return n;
  },
};
modules['./translate'] = translateMock;

let gateCalls = [];
let gateApprove = true;
modules['./agent-review'] = {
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
  './translate': translateMock,
  './glossary': glossaryMock,
  './string-utils': nativeStrings,
  './skill-approval': skillApproval,
  './skills': skillsModule,
  './agent-review': modules['./agent-review'],
});
modules['./mcp-tools'] = mcpTools;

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
  for (const name of ['copas_translate', 'readSkillFile', 'readSkillWorkFile', 'writeSkillWorkFile', 'delegateAgents']) {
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

  // Real Python state command through native runner + synced workdir.
  const stateRun = await copasRuntime.runCopasCliTool('copas_translate', {
    module: 'cstl_translate.state',
    args: ['show', 'project.copas'],
  });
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

  const badModule = await copasRuntime.runCopasCliTool('copas_translate', { module: 'copas_reverse.detect', args: [] });
  check(badModule.startsWith('Error:'), 'wrong module namespace rejected');

  androidFlag = true;
  const androidRes = await copasRuntime.runCopasCliTool('copas_translate', { module: 'cstl_translate.audit', args: ['project.copas'] });
  check(androidRes.includes('nonaktif di Android'), 'Android reports code tools disabled');
  androidFlag = false;
}

// ---------------------------------------------------------------------------
// 4. MCP core tools (no legacy workflow engine)
// ---------------------------------------------------------------------------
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

  const many = Array.from({ length: 12 }, (_, i) => ({ line_num: 1, trans_name: 'Spica', trans_message: `Baris ${i}` }));
  gateApprove = false;
  gateCalls = [];
  const denied = await mcpTools.executeMcpTool('apply_translations', { translations: many });
  check(gateCalls.length === 1 && gateCalls[0].count === 12 && denied.cancelled === true, 'large MCP apply opens diff gate and respects rejection');
  gateApprove = true;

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
// 5. Old project compatibility
// ---------------------------------------------------------------------------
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

fs.rmSync(TEST_STORAGE, { recursive: true, force: true });
console.log(`\nHarness checks: ${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
