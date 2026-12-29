// Behavior tests for G6 stream rules (src/stream-rules.ts).
// Runs the real TS module together with real ai-format parsers,
// harness-validation, and copas-skill-runtime.computeCopasProjectSync inside a
// Node VM sandbox. Only UI/native IO modules are stubbed; no network or API keys.
// Can run both staged (.verify-dist/polish/stage/) and after integration (scripts/).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import vm from 'node:vm';

const HERE = path.resolve(import.meta.dirname);

function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'));
        if (parsed.name === 'copas-tool') return dir;
      } catch { /* keep walking */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Tidak menemukan root CopasTool dari ${start}`);
}

const ROOT = findRepoRoot(HERE);
const STAGED_MODULE = path.join(HERE, 'stream-rules.ts');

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

function decodeEntities(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// Minimal DOMParser for ai-format.parseTranslationXml in Node VM.
class MinimalDOMParser {
  parseFromString(source) {
    let xml = String(source || '').replace(/<\?xml[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '').trim();
    const tokens = xml.match(/<[^>]+>|[^<]+/g) || [];
    const root = { tag: '#root', attrs: {}, children: [], rawText: '' };
    const stack = [root];
    let parseError = '';
    const parseAttrs = (s) => {
      const out = {};
      const re = /([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
      for (const m of s.matchAll(re)) out[m[1]] = decodeEntities(m[3] ?? m[4] ?? '');
      return out;
    };
    for (const tok of tokens) {
      if (parseError) break;
      if (tok.startsWith('</')) {
        const name = tok.slice(2, -1).trim();
        if (stack.length <= 1 || stack[stack.length - 1].tag !== name) {
          parseError = `Tag penutup tidak cocok: ${name}`;
          break;
        }
        stack.pop();
      } else if (tok.startsWith('<')) {
        const selfClose = /\/\s*>$/.test(tok);
        const inner = tok.slice(1, tok.length - (selfClose ? 2 : 1)).trim();
        const m = inner.match(/^([A-Za-z_:][\w:.-]*)([\s\S]*)$/);
        if (!m) { parseError = 'Tag XML tidak valid'; break; }
        const node = { tag: m[1], attrs: parseAttrs(m[2]), children: [], rawText: '' };
        stack[stack.length - 1].children.push(node);
        if (!selfClose) stack.push(node);
      } else {
        stack[stack.length - 1].rawText += tok;
      }
    }
    if (stack.length !== 1 && !parseError) parseError = `Tag <${stack[stack.length - 1].tag}> tidak tertutup`;

    const textOf = (node) => node.rawText + node.children.map(textOf).join('');
    const wrap = (node) => ({
      getAttribute: (k) => (k in node.attrs ? node.attrs[k] : null),
      querySelector: (sel) => {
        for (const c of node.children) {
          if (c.tag === sel) return wrap(c);
          const sub = wrap(c).querySelector(sel);
          if (sub) return sub;
        }
        return null;
      },
      get textContent() { return decodeEntities(textOf(node)); },
    });

    const collect = (node, tag, out = []) => {
      for (const c of node.children) {
        if (c.tag === tag) out.push(wrap(c));
        collect(c, tag, out);
      }
      return out;
    };

    return {
      querySelector: (sel) => sel === 'parsererror' && parseError ? { textContent: parseError } : null,
      querySelectorAll: (sel) => collect(root, sel),
    };
  }
}

function createModuleRuntime() {
  const modules = new Map();
  const storage = new Map();
  const localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(String(k), String(v)); },
    removeItem: k => { storage.delete(k); },
  };

  let stateRef = null;
  const overrides = new Map([
    ['./render', {
      pushUndoSnapshot() {}, refreshWorkspaceFast() {}, refreshAll() {},
      flashHint() {}, renderPreviewRows() {}, syncCheckboxUI() {},
    }],
    ['./project', {
      queueAutoSave() {}, openModal() {}, closeModal() {},
      projectIsClosing: () => false,
      buildProjectPersistenceSnapshot: () => ({ lines: stateRef ? stateRef.lines : [] }),
    }],
    ['./platform', { isAndroidPlatform: () => false }],
    ['./i18n', { t: s => String(s || ''), getLang: () => 'id' }],
    ['./native-harness', {
      nativeWriteStorageText: async () => true,
      nativeReadStorageText: async () => null,
      nativeDeleteStorageEntry: async () => true,
      nativeRunSkillTool: async () => null,
    }],
    ['./native-storage', { isTauri: () => true }],
    ['./skill-approval', { requestApprovalCard: async () => true }],
    ['./skill-work-queue', { withSkillWork: async (_id, fn) => fn() }],
    ['./selection', { getDisplayOrderedLines: () => (stateRef ? stateRef.lines : []) }],
    ['./file-list', {}],
    ['./download-helper', { saveOrDownloadBlob: async () => false }],
    ['./skills', {
      COPAS_TRANSLATE_SKILL_ID: 'copas-translate-skill',
      COPAS_TRANSLATE_TOOL: 'copas_translate',
      approveSkillToolUse() {},
      ensureBuiltinSkillsInstalled: async () => {},
      isSkillEnabled: () => true,
      listInstalledSkills: () => [],
      readSkillFileText: async () => '',
      skillCodeToolsAvailable: () => false,
      skillCodeToolsUnavailableReason: () => 'mock',
    }],
  ]);

  function resolveFile(clean) {
    if (clean === 'stream-rules') {
      const integrated = path.join(ROOT, 'src', 'stream-rules.ts');
      if (fs.existsSync(integrated)) return integrated;
      if (fs.existsSync(STAGED_MODULE)) return STAGED_MODULE;
      return path.join(import.meta.dirname || HERE, '..', '.verify-dist', 'polish', 'stage', 'stream-rules.ts');
    }
    return path.join(ROOT, 'src', clean + '.ts');
  }

  function load(name) {
    const clean = String(name).replace(/\.ts$/, '');
    if (overrides.has('./' + clean)) return overrides.get('./' + clean);
    if (modules.has(clean)) return modules.get(clean);
    const file = resolveFile(clean);
    if (!fs.existsSync(file)) throw new Error(`Modul tidak ditemukan: ${file}`);
    const source = fs.readFileSync(file, 'utf8');
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} };
    modules.set(clean, mod.exports);
    const requireFn = (id) => {
      const reqClean = String(id).replace(/\.ts$/, '');
      if (reqClean.startsWith('./')) {
        const base = clean.includes('/') ? path.posix.dirname(clean) : '';
        const resolved = path.posix.normalize(path.posix.join(base, reqClean));
        return load(resolved);
      }
      if (reqClean === 'marked' || reqClean === 'dompurify') return { default: { sanitize: s => s } };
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
      JSON,
      Error,
      TypeError,
      DOMException,
      DOMParser: MinimalDOMParser,
      Map,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Math,
      Date,
      URL,
      TextEncoder,
      TextDecoder,
      localStorage,
      structuredClone: globalThis.structuredClone,
      alert() {},
      require: requireFn,
    };
    vm.runInNewContext(js, sandbox, { filename: file });
    modules.set(clean, mod.exports);
    if (clean === 'state' && !stateRef) stateRef = mod.exports.state;
    return mod.exports;
  }

  return { load, getState: () => stateRef || load('state').state };
}

function makeBatchLines(rt, specs) {
  const state = rt.getState();
  const lines = specs.map(s => ({
    line_num: s.num,
    file: s.file || 'script.scs',
    name: s.name ?? null,
    message: s.message || '',
    trans_name: s.trans_name ?? null,
    trans_message: s.trans_message ?? '',
    is_translated: !!s.is_translated,
    ...(s.human_locked ? { human_locked: true } : {}),
  }));
  state.lines = lines;
  state.lineByNum = new Map(lines.map(l => [l.line_num, l]));
  state.useDialogueTags = true;
  return lines;
}

function feedChunks(guard, text, chunkSize, onError) {
  let i = 0;
  while (i < text.length) {
    guard.push(text.slice(i, i + chunkSize));
    i += chunkSize;
  }
  guard.finish();
}

function expectViolation(fn, rule, message) {
  let thrown = null;
  try { fn(); } catch (err) { thrown = err; }
  assert.ok(thrown, `${message} (harus melempar error)`);
  assert.equal(thrown.name, 'StreamRuleViolationError', `${message} (name harus StreamRuleViolationError, dapat ${thrown.name})`);
  if (rule) assert.equal(thrown.rule, rule, `${message} (rule tidak cocok: ${thrown.rule} — ${thrown.message})`);
  assert.ok(typeof thrown.correctiveInstruction === 'string' && thrown.correctiveInstruction.length > 40,
    `${message} (correctiveInstruction wajib ada dan actionable)`);
  check(true, message);
  return thrown;
}

async function main() {
  const rt = createModuleRuntime();
  const sr = rt.load('stream-rules');
  const { createStreamGuard, StreamRuleViolationError, validateTranslation, MAX_STREAM_RULE_RETRIES } = sr;

  assert.equal(typeof StreamRuleViolationError, 'function');
  check(MAX_STREAM_RULE_RETRIES === 2, 'MAX_STREAM_RULE_RETRIES = 2 sesuai rencana G6');

  const baseBatch = makeBatchLines(rt, [
    { num: 12, name: 'スピカ', message: 'おはよう。' },
    { num: 13, name: null, message: '朝だ。' },
  ]);
  const numberedOpts = { mode: 'auto-translate', format: 'numbered', batchLines: baseBatch };

  // -------------------------------------------------------------------------
  section('Numbered stream guard: split chunks, residue, allowTerms');
  // -------------------------------------------------------------------------
  {
    const g = createStreamGuard(numberedOpts);
    const good = '```plaintext\n12. [D] Spica: Selamat pagi.\n13. [N] Sudah pagi.\n\n<summary>\nスピカ berangkat ke sekolah.\n</summary>\n<new_terms>\n[character] スピカ = Spica\n</new_terms>\n```';
    // Push 1 karakter per delta: tag, newline CRLF, dan istilah Jepang di summary tetap aman.
    feedChunks(g, good.replace(/\n/g, '\r\n'), 1);
    check(true, 'numbered bersih lolos meski dipecah 1 karakter per chunk dan summary berkana');

    const g2 = createStreamGuard(numberedOpts);
    g2.push('1');
    g2.push('2. [D]');
    g2.push(' Spica: Selamat ');
    g2.push('pagi.\n13. [N] Sudah');
    check(true, 'chunk parsial baris 13 belum divalidasi sebelum baris selesai');
    const err = expectViolation(() => g2.push(' pagi、でも 。\n3. belum'), 'kana_kanji_residue', 'kana di baris 2 langsung menghentikan push saat baris selesai');
    check(err.lineNum === 13, `lineNum error menunjuk baris item (#${err.lineNum})`);
    expectViolation(() => g2.push('13. [N] Bersih.\n'), null, 'push setelah pelanggaran tetap melempar error (tidak pulih parsial)');
    expectViolation(() => g2.finish(), null, 'finish setelah pelanggaran ikut gagal');

    // Residu pada baris terakhir tanpa newline terdeteksi di finish().
    const gLast = createStreamGuard(numberedOpts);
    gLast.push('12. [D] Spica: Pagi.\n13. [N] Malam です');
    expectViolation(() => gLast.finish(), 'kana_kanji_residue', 'residu di baris terakhir tanpa newline tertangkap di finish()');

    // allowTerms yang terpecah antar chunk tidak memicu false positive.
    const allowOpts = { ...numberedOpts, exceptions: { allowTerms: ['ゆきの結晶'] } };
    const gAllow = createStreamGuard(allowOpts);
    feedChunks(gAllow, '12. [D] Spica: Kristal ゆきの結晶 terang.\n13. [N] Hari yang indah.', 1);
    check(true, 'allowTerms yang terpecah per karakter lolos (dicek per baris selesai)');

    const gAllowBad = createStreamGuard(allowOpts);
    expectViolation(() => {
      gAllowBad.push('12. [D] Spica: ゆきの結晶 だけ。\n');
    }, 'kana_kanji_residue', 'allowTerms tidak melindungi karakter Jepang lain di luar istilah');

    const gLineEx = createStreamGuard({ ...numberedOpts, exceptions: { allowKanaKanjiOnLines: [12] } });
    gLineEx.push('12. [D] Spica: おはよう。\n');
    expectViolation(() => gLineEx.push('13. [N] まだ朝。\n'), 'kana_kanji_residue', 'allowKanaKanjiOnLines hanya melewati nomor baris yang terdaftar');

    // Istilah nama Jepang pada speaker juga ikut diperiksa bila tidak dikecualikan.
    const gName = createStreamGuard({ format: 'numbered', useDialogueTags: false });
    expectViolation(() => gName.push('12. スピカ: Selamat pagi\n'), 'kana_kanji_residue', 'kana pada prefix nama speaker turut terdeteksi');
  }

  // -------------------------------------------------------------------------
  section('Tag [D]/[N] dan drift format numbered');
  // -------------------------------------------------------------------------
  {
    expectViolation(() => createStreamGuard(numberedOpts).push('12. Spica: Pagi tanpa tag.\n'), 'format_drift', 'numbered tanpa [D]/[N] ditolak saat useDialogueTags aktif');
    expectViolation(() => createStreamGuard(numberedOpts).push('12. [N] Spica: Salah tag.\n'), 'format_drift', 'tag [N] pada baris dialog asli terdeteksi sebagai drift');

    const gNoTag = createStreamGuard({ ...numberedOpts, useDialogueTags: false });
    feedChunks(gNoTag, '12. Spica: Pagi hari.\n13. Jalan sepi.', 5);
    check(true, 'useDialogueTags=false menerima numbered tanpa tag');
    expectViolation(() => createStreamGuard({ ...numberedOpts, useDialogueTags: false }).push('12. [D] Spica: Pagi.\n'), 'format_drift', 'useDialogueTags=false menolak penanda [D]/[N]');

    expectViolation(() => createStreamGuard(numberedOpts).push('{"num":12,"text":"Halo"}\n'), 'format_drift', 'numbered menolak drift baris JSONL');
    expectViolation(() => createStreamGuard(numberedOpts).push('[line 12]\n'), 'format_drift', 'numbered menolak drift header [line N]');
    expectViolation(() => createStreamGuard(numberedOpts).push('<line num="12"><text>Halo</text></line>\n'), 'format_drift', 'numbered menolak drift elemen XML');
    expectViolation(() => createStreamGuard(numberedOpts).push('```json\n'), 'format_drift', 'fence ```json ditolak untuk format numbered');
    expectViolation(() => {
      const g = createStreamGuard(numberedOpts);
      g.push('```plaintext\n12. [D] Spica: Pagi.\n');
      g.finish();
    }, 'format_drift', 'fence utama yang tidak ditutup gagal di finish()');
    expectViolation(() => {
      const g = createStreamGuard(numberedOpts);
      g.push('```plaintext\n12. [D] Spica: Pagi.\n13. [N] Pagi.\n```\n```plaintext\n13. [N] Lagi.\n```');
      g.finish();
    }, 'format_drift', 'lebih dari satu fence utama setelah payload ditolak');

    // Marker [File:] yang diulang AI dan summary di akhir tetap diterima parser seperti apply biasa.
    const gFile = createStreamGuard({ format: 'numbered' });
    feedChunks(gFile, '```plaintext\n[File: script.scs]\n12. [D] Spica: Halo\n13. [N] Dunia\nRingkasan: mereka berangkat.\n```', 4);
    check(true, 'marker [File:] dan summary tak berlabel di akhir tidak memicu false positive drift');
  }

  // -------------------------------------------------------------------------
  section('Format jsonl, jsonarray, block, xml');
  // -------------------------------------------------------------------------
  {
    const gJsonl = createStreamGuard({ format: 'jsonl' });
    feedChunks(gJsonl, '```jsonl\n{"num":12,"speaker":"Spica","text":"Selamat pagi."}\n{"num":13,"text":"Pagi yang tenang."}\n```', 3);
    check(true, 'jsonl bersih lolos dengan chunk 3 karakter');

    expectViolation(() => createStreamGuard({ format: 'jsonl' }).push('12. [D] Spica: Halo\n'), 'format_drift', 'jsonl menolak baris numbered');
    expectViolation(() => createStreamGuard({ format: 'jsonl' }).push('{"num":12,"speaker":}\n'), 'format_drift', 'jsonl menolak objek JSON rusak pada baris selesai');
    expectViolation(() => createStreamGuard({ format: 'jsonl' }).push('{"num":12,"speaker":"Spica"}\n'), 'format_drift', 'jsonl menolak objek tanpa field text');
    expectViolation(() => createStreamGuard({ format: 'jsonl' }).push('{"num":12,"speaker":"Spica","text":"Pagi ね"}\n'), 'kana_kanji_residue', 'jsonl menolak kana residue pada field text');

    const gArr = createStreamGuard({ format: 'jsonarray' });
    feedChunks(gArr, '[12,"Spica","Pagi"]\n[13,"Tenang"]', 2);
    check(true, 'jsonarray bersih (2 dan 3 elemen) lolos tanpa trailing newline');
    expectViolation(() => createStreamGuard({ format: 'jsonarray' }).push('[12]\n'), 'format_drift', 'jsonarray menolak panjang array salah');
    expectViolation(() => createStreamGuard({ format: 'jsonarray' }).push('{"num":12,"text":"Halo"}\n'), 'format_drift', 'jsonarray menolak objek JSONL');
    expectViolation(() => createStreamGuard({ format: 'jsonarray' }).push('[13,"あさ"]\n'), 'kana_kanji_residue', 'jsonarray menolak kana pada teks array');

    const gBlock = createStreamGuard({ format: 'block', batchLines: baseBatch });
    const blockText = '[line 12]\nspeaker: Spica\ntext: Selamat pagi\nbaris lanjutan tenang\n\n[line 13]\ntext: Hari yang cerah\n';
    feedChunks(gBlock, blockText, 4);
    gBlock.finish();
    check(true, 'block bersih dengan field speaker/type dan lanjutan text lolos');

    expectViolation(() => createStreamGuard({ format: 'block' }).push('[line 12]\nfieldngawur: x\n'), 'format_drift', 'block menolak field rusak di luar speaker/text/type');
    expectViolation(() => createStreamGuard({ format: 'block' }).push('12. [D] Spica: Halo\n'), 'format_drift', 'block menolak baris numbered sebelum header');
    expectViolation(() => {
      const g = createStreamGuard({ format: 'block' });
      g.push('[line 12]\ntext: Pagi おはよう\n');
      g.push('[line 13]\n');
      g.finish();
    }, 'kana_kanji_residue', 'block memeriksa residue saat blok selesai/flushed');

    const gXml = createStreamGuard({ format: 'xml' });
    const xmlText = '<?xml version="1.0"?>\n```xml\n<lines>\n  <line num="12" speaker="Spica">\n    <text>Selamat pagi</text>\n  </line>\n  <line num="13"><text>Pagi yang tenang</text></line>\n</lines>\n```\n';
    feedChunks(gXml, xmlText, 3);
    gXml.finish();
    check(true, 'xml bersih dengan deklarasi + fence ```xml lolos parser nyata parseTranslationXml');

    expectViolation(() => createStreamGuard({ format: 'xml' }).push('12. [D] Spica: Pagi\n'), 'format_drift', 'xml menolak baris numbered');
    expectViolation(() => {
      const g = createStreamGuard({ format: 'xml' });
      g.push('<lines><line num="12"><text>Pagi あさ</text></line></lines>\n');
    }, 'kana_kanji_residue', 'xml menolak kana di dalam <text>');
    expectViolation(() => {
      const g = createStreamGuard({ format: 'xml' });
      g.push('<lines><line num="12"><text>&lt;ruby&gt;Star&lt;rt&gt;stella&lt;/ruby&gt;</text></line></lines>\n');
    }, 'ruby_unbalanced', 'xml mendekode entity lalu menolak ruby rusak');
  }

  // -------------------------------------------------------------------------
  section('Ruby balancing dan tag terpecah antar chunk');
  // -------------------------------------------------------------------------
  {
    const rubyOpts = { format: 'numbered', useDialogueTags: false, checkResidue: false };
    const okRuby2 = createStreamGuard(rubyOpts);
    feedChunks(okRuby2, '12. <ruby>漢字<rt>かんじ</rt></ruby> latihan\n13. <ruby>Spica<rt>su</rt></ruby> aman', 1);
    okRuby2.finish();
    check(true, 'tag <ruby>/<rt> yang terpecah antar chunk tidak memicu false positive');

    const cases = [
      ['<ruby>漢<rt>かん</ruby>', 'rt tidak ditutup sebelum ruby'],
      ['<ruby>漢<rt>かん</rt>', 'ruby tidak ditutup di akhir baris'],
      ['</rt>yatim', 'tag penutup </rt> yatim'],
      ['<rt> luar ruby</rt>', '<rt> di luar <ruby>'],
      ['<rt> dalam <rt> bersarang</rt></rt>', '<rt> bersarang langsung di <rt>'],
      ['<ruby>Stella<rt>star</ruby>', 'ruby latim dengan penutup salah'],
    ];
    for (const [frag, label] of cases) {
      const g = createStreamGuard(rubyOpts);
      expectViolation(() => g.push('12. ' + frag + '\n'), 'ruby_unbalanced', `ruby rusak terdeteksi: ${label}`);
    }

    // Tag ruby pendek tanpa penutup bracket pada baris selesai.
    expectViolation(() => createStreamGuard(rubyOpts).push('12. Teks <ruby\n'), 'ruby_unbalanced', 'tag <ruby tanpa > di ujung baris selesai terdeteksi');
  }

  // -------------------------------------------------------------------------
  section('Agent-translate JSON protocol (tool requests tidak divalidasi sebagai terjemahan)');
  // -------------------------------------------------------------------------
  {
    const toolResp = JSON.stringify({
      action: 'tool_calls',
      tool_calls: [
        { name: 'search_text', arguments: { query: 'ゆきの結晶 かんじ' } },
        { name: 'read_lines', arguments: { start: 10, count: 5 } },
      ],
    });
    const gTool = createStreamGuard({ mode: 'agent-translate', batchLines: baseBatch });
    feedChunks(gTool, toolResp, 3);
    gTool.finish();
    check(true, 'guard agent-translate tidak memvalidasi query Jepang pada tool_calls sebagai residue');
    const vTool = validateTranslation(toolResp, { mode: 'agent-translate' });
    check(vTool.ok && vTool.isToolRequest === true && vTool.action === 'tool_calls', 'validateTranslation menandai tool_calls sebagai isToolRequest=true');

    const gToolBad = createStreamGuard({ mode: 'agent-translate' });
    gToolBad.push('{"action":"tool_calls","tool_calls":[{"arguments":{"query":"x"}}]}');
    expectViolation(() => gToolBad.finish(), 'format_drift', 'tool_calls tanpa name ditolak sebagai protokol invalid (bukan residue)');

    const commitMeta = {
      action: 'commit',
      translations: [
        { id: 12, trans_name: 'Spica', trans_message: 'Selamat pagi.' },
        { id: 13, trans_name: null, trans_message: 'Hari masih pagi.' },
      ],
      rolling_context: 'スピカは学校に行った。',
      glossary_suggestions: [{ source: 'スピカ', target: 'Spica', note: 'nama tokoh' }],
      file_note: { note: '日本語のメモ' },
    };
    const commitStr = '```json\n' + JSON.stringify(commitMeta, null, 2) + '\n```';
    const gCommit = createStreamGuard({ mode: 'agent-translate', batchLines: baseBatch });
    feedChunks(gCommit, commitStr, 5);
    gCommit.finish();
    const vCommit = validateTranslation(commitStr, { mode: 'agent-translate', batchLines: baseBatch });
    check(vCommit.ok && !vCommit.isToolRequest, 'commit bersih dengan rolling_context/glossary Jepang lolos (hanya trans_message/trans_name yang dicek)');

    // Commit parsial (subset ID batch) diizinkan sesuai agent-translate.ts (1..batchIds.size).
    const partialCommit = JSON.stringify({ action: 'commit', translations: [{ id: 13, trans_message: 'Hanya sebagian.' }] });
    check(validateTranslation(partialCommit, { mode: 'agent-translate', batchLines: baseBatch }).ok, 'commit subset ID batch diterima sesuai perilaku agent-translate');

    // Residue pada trans_message terdeteksi segera saat string ditutup, sebelum seluruh JSON selesai.
    const badPrefix = '{"action":"commit","translations":[{"id":12,"trans_name":"Spica","trans_message":"Selamat';
    const badFull = JSON.stringify({ action: 'commit', translations: [
      { id: 12, trans_name: 'Spica', trans_message: 'Selamat おはよう 😊 " dikutip" \\n uji' },
      { id: 13, trans_name: null, trans_message: 'Belum dikirim ke guard.' },
    ] });
    const idxBadOpen = badFull.indexOf('"Selamat');
    const idxBadClose = (() => {
      let j = idxBadOpen + 1;
      while (j < badFull.length) {
        if (badFull[j] === '\\') { j += 2; continue; }
        if (badFull[j] === '"') return j + 1;
        j++;
      }
      return badFull.length;
    })();
    const gEarly = createStreamGuard({ mode: 'agent-translate', batchLines: baseBatch });
    gEarly.push(badFull.slice(0, idxBadOpen) + badFull.slice(idxBadOpen, idxBadClose - 3));
    check(true, 'trans_message berkana belum ditutup -> push belum melempar (tidak false positive pada potongan)');
    const earlyErr = expectViolation(() => gEarly.push(badFull.slice(idxBadClose - 3)), 'kana_kanji_residue', 'trans_message berkana langsung dihentikan begitu string JSON selesai');
    check(earlyErr.lineNum === 12, `guard agent-translate melacak id baris terdekat (${earlyErr.lineNum})`);
    void badPrefix;

    expectViolation(() => {
      const g = createStreamGuard({ mode: 'agent-translate' });
      feedChunks(g, JSON.stringify({ action: 'commit', translations: [{ id: 5, trans_message: 'Bintang <ruby>X<rt>y</ruby> rusak' }] }), 7);
      g.finish();
    }, 'ruby_unbalanced', 'ruby rusak pada trans_message agent-translate terdeteksi');

    for (const [label, payload] of [
      ['ID di luar batch', { action: 'commit', translations: [{ id: 999, trans_message: 'Nyasar.' }] }],
      ['ID duplikat', { action: 'commit', translations: [{ id: 12, trans_message: 'A.' }, { id: 12, trans_message: 'B.' }] }],
      ['trans_message kosong', { action: 'commit', translations: [{ id: 12, trans_message: '  ' }] }],
    ]) {
      const res = validateTranslation(JSON.stringify(payload), { mode: 'agent-translate', batchLines: baseBatch });
      check(!res.ok && res.errors.length > 0, `validateTranslation menolak commit ${label}`);
    }

    const gPlainText = createStreamGuard({ mode: 'agent-translate' });
    gPlainText.push('12. [D] Spica: Bukan JSON protocol');
    expectViolation(() => gPlainText.finish(), 'format_drift', 'output bukan JSON protocol gagal di finish()');
  }

  // -------------------------------------------------------------------------
  section('validateTranslation: pre-apply dan pre-sync computeCopasProjectSync + human_locked');
  // -------------------------------------------------------------------------
  {
    const vOk = validateTranslation('12. [D] Spica: Pagi.\n13. [N] Tenang.', { format: 'numbered', batchLines: baseBatch });
    check(vOk.ok && vOk.candidates.length === 2, 'validateTranslation menerima batch lengkap dan mem-parse kandidat');
    const vMissing = validateTranslation('12. [D] Spica: Pagi.', { format: 'numbered', batchLines: baseBatch });
    check(!vMissing.ok && vMissing.correctiveInstruction.length > 0, 'validateTranslation menolak baris hilang dan menyertakan instruksi retry');
    const vRuby = validateTranslation('12. [D] Spica: <ruby>A<rt>b</ruby>\n13. [N] Tenang.', { format: 'numbered' });
    check(!vRuby.ok && vRuby.issues.some(i => i.kind === 'ruby_unbalanced'), 'validateTranslation string menemukan ruby rusak');

    const lines = makeBatchLines(rt, [
      { num: 1, name: 'スピカ', message: 'おはよう', trans_message: 'Lama', trans_name: 'Spica', is_translated: true },
      { num: 2, name: null, message: '鍵付きの行。', trans_message: 'Terkunci 日本語', is_translated: true, human_locked: true },
      { num: 3, name: null, message: '待って', trans_message: '', is_translated: false },
    ]);
    const before = {
      lines: new Map(lines.map(l => [l.line_num, {
        num: l.line_num,
        trans_message: String(l.trans_message || ''),
        trans_name: l.trans_name ?? null,
        is_translated: !!l.is_translated,
      }])),
      glossaryText: '',
    };
    const afterBad = {
      glossary_text: '',
      lines: [
        { line_num: 1, trans_name: 'Spica', trans_message: 'Selamat pagi', is_translated: true },
        { line_num: 2, trans_message: 'Timpaan kunci こんにちは', trans_name: null, is_translated: true },
        { line_num: 3, trans_message: 'Tunggu です', trans_name: null, is_translated: true },
      ],
    };

    const { computeCopasProjectSync } = rt.load('copas-skill-runtime');
    const validateDiff = (after, exceptions) => validateTranslation({
      sync: computeCopasProjectSync(before, after, lines, ''),
      appLines: lines,
    }, { exceptions });
    const preBad = validateDiff(afterBad);
    check(!preBad.ok, 'pre-sync menolak diff bila baris bebas terkunci memiliki residue kana');
    check(preBad.sync && preBad.sync.skippedLocked.includes(2) && preBad.sync.updates.every(u => u.num !== 2), 'human_locked masuk skippedLocked dan tidak ada di updates yang akan diterapkan');
    check(!preBad.issues.some(i => i.line_num === 2), 'pre-sync tidak pernah memvalidasi/menggagalkan isi baris human_locked');

    const afterLockedOnly = {
      glossary_text: '',
      lines: [
        { line_num: 1, trans_name: 'Spica', trans_message: 'Selamat pagi', is_translated: true },
        { line_num: 2, trans_message: 'Timpaan kunci こんにちは', trans_name: null, is_translated: true },
        { line_num: 3, trans_message: 'Tunggu sebentar', trans_name: null, is_translated: true },
      ],
    };
    const preOk = validateDiff(afterLockedOnly, { allowTerms: [] });
    check(preOk.ok && preOk.sync.updates.length === 2 && preOk.sync.skippedLocked.includes(2), 'pre-sync lolos untuk baris bersih dan tetap melewati human_locked walau berkana');

    const afterAllow = {
      glossary_text: '',
      lines: [
        ...afterBad.lines.slice(0, 2),
        { line_num: 3, trans_message: 'Tunggu です', trans_name: null, is_translated: true },
      ],
    };
    const preAllow = validateDiff(afterAllow, { allowTerms: ['です'] });
    check(preAllow.ok, 'pre-sync menghormati exceptions.allowTerms');

    const afterRuby = {
      glossary_text: '',
      lines: [{ line_num: 3, trans_message: '<ruby>X<rt>y</ruby> rusak', trans_name: null, is_translated: true }],
    };
    const preRuby = validateDiff(afterRuby);
    check(!preRuby.ok && preRuby.issues.some(i => i.kind === 'ruby_unbalanced'), 'pre-sync menolak ruby rusak pada baris yang akan diperbarui');

    // Custom syncResult yang (keliru) memuat baris human_locked tetap difilter sebelum divalidasi.
    const customSync = {
      updates: [
        { num: 2, trans_message: 'こんにちは', trans_name: null, is_translated: true },
        { num: 3, trans_message: 'Bersih', trans_name: null, is_translated: true },
      ],
      glossaryText: null, glossaryConflict: false, skippedLocked: [2], skippedConcurrent: [],
    };
    const preCustom = validateTranslation({ sync: customSync, appLines: lines }, { mode: 'sync' });
    check(preCustom.ok && preCustom.sync.updates.every(u => u.num !== 2), 'validateTranslation mode sync memfilter ulang human_locked dari custom syncResult');
  }

  // -------------------------------------------------------------------------
  section('Simulasi reader SSE terputus + retry dengan instruksi aturan');
  // -------------------------------------------------------------------------
  {
    const makeSseText = (deltas) => deltas.map(d => `data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
    const readSseWithGuard = (sseText, guard, reader) => {
      // Simulasikan pemotongan TCP network chunk 17 byte pada string SSE.
      const chunks = [];
      for (let i = 0; i < sseText.length; i += 17) chunks.push(sseText.slice(i, i + 17));
      let sseBuf = '';
      let fullText = '';
      let consumed = 0;
      let cancelled = false;
      try {
        for (const chunk of chunks) {
          sseBuf += chunk;
          let nl;
          while ((nl = sseBuf.indexOf('\n\n')) !== -1) {
            const frame = sseBuf.slice(0, nl);
            sseBuf = sseBuf.slice(nl + 2);
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (payload === '[DONE]') continue;
              const delta = JSON.parse(payload).choices[0].delta.content;
              if (!delta) continue;
              consumed++;
              guard.push(delta);
              fullText += delta;
            }
          }
        }
        guard.finish();
        return { ok: true, fullText, consumed };
      } catch (err) {
        cancelled = true;
        if (reader) reader.cancelled = true;
        return { ok: false, err, fullText, consumed, cancelled };
      }
    };

    const dirtyDeltas = [];
    const dirtyText = '12. [D] Spica: Selamat pagi.\n13. [N] Sudah 朝 da.\n14. [N] Baris ketiga yang tidak boleh dipakai.\n';
    for (let i = 0; i < dirtyText.length; i += 2) dirtyDeltas.push(dirtyText.slice(i, i + 2));
    // Tambahkan banyak event ekor untuk membuktikan stream berhenti jauh sebelum selesai.
    const totalEvents = dirtyDeltas.length + 60;
    const sse1 = makeSseText([...dirtyDeltas, ...Array(60).fill('x')]);
    const guard1 = createStreamGuard({ format: 'numbered', useDialogueTags: false });
    const r1 = readSseWithGuard(sse1, guard1, {});
    check(!r1.ok && r1.err && r1.err.name === 'StreamRuleViolationError', 'SSE dengan kana pada baris ke-2 dilempar sebagai StreamRuleViolationError');
    check(r1.cancelled && r1.consumed < totalEvents / 2, `stream dihentikan sebelum selesai (event terkonsumsi ${r1.consumed}/${totalEvents}) dan reader dibatalkan`);
    check(!r1.fullText.includes('Baris ketiga'), 'hasil parsial tidak pernah mengandung sisa stream setelah titik pelanggaran');

    // Retry kedua menyuntikkan correctiveInstruction dari titik input yang sama.
    const originalPrompt = 'User: terjemahkan batch 12..14';
    const retryMessages = [originalPrompt, r1.err.correctiveInstruction];
    check(retryMessages[1].includes('numbered') && retryMessages[1].length > 80, 'instruksi koreksi siap disuntikkan ke pesan retry dari input yang sama');

    const cleanText = '12. Spica: Selamat pagi.\n13. Sudah pagi.\n14. Baris ketiga bersih.';
    const cleanDeltas = [];
    for (let i = 0; i < cleanText.length; i += 5) cleanDeltas.push(cleanText.slice(i, i + 5));
    const guard2 = createStreamGuard({ format: 'numbered', useDialogueTags: false });
    const r2 = readSseWithGuard(makeSseText(cleanDeltas), guard2, {});
    check(r2.ok && r2.fullText === cleanText, 'retry kedua dengan instruksi aturan menghasilkan stream bersih yang lolos push + finish');
  }

  console.log(`\nHasil: ${checks - failures}/${checks} pemeriksaan lolos.`);
  if (failures > 0) process.exit(1);
}

main().catch(err => {
  console.error('Unhandled error:', err);
  process.exit(1);
});
