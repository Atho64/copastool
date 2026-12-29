// Proves native Rust proofread/QA/salvage/ZIP/backup results equal the JS
// fallback paths on edge cases. Builds the parity_runner example if needed.
//
// Usage: node scripts/test-native-parity.mjs [--cases-out <file>]

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import JSZip from 'jszip';
import { loadTsFile } from './perf/load-ts.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const isWin = process.platform === 'win32';
const exe = isWin ? '.exe' : '';

function findRunner() {
  const candidates = [
    process.env.PARITY_RUNNER_BIN,
    path.join(ROOT, 'src-tauri', 'target', 'debug', 'examples', `parity_runner${exe}`),
    path.join(ROOT, 'src-tauri', 'target', 'release', 'examples', `parity_runner${exe}`),
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) return found;
  const build = spawnSync('cargo', ['build', '--example', 'parity_runner'], {
    cwd: path.join(ROOT, 'src-tauri'),
    encoding: 'utf8',
    shell: isWin,
  });
  if (build.status !== 0) {
    console.error(build.stdout);
    console.error(build.stderr);
    throw new Error('Gagal build parity_runner');
  }
  return path.join(ROOT, 'src-tauri', 'target', 'debug', 'examples', `parity_runner${exe}`);
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

let checks = 0;
let failures = 0;
function check(cond, message) {
  checks++;
  if (cond) return;
  failures++;
  console.error('FAIL:', message);
}

function fmt(v) {
  const s = JSON.stringify(v);
  return s && s.length > 1500 ? s.slice(0, 1500) + '…' : s;
}

function deepEq(a, b) {
  try {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
    return true;
  } catch {
    return false;
  }
}

const { runQaJs } = loadTsFile(path.join(ROOT, 'src/qa-engine.ts'));
const { searchLineNumsJs, replaceAllLinesJs } = loadTsFile(path.join(ROOT, 'src/proofread-engine.ts'));
const { salvageJsonObject } = loadTsFile(path.join(ROOT, 'src/json-repair.ts'));
const { containsJapanese } = loadTsFile(path.join(ROOT, 'src/string-utils.ts'));

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

function line(overrides = {}) {
  return {
    line_num: 1,
    file: 'ch1.json',
    name: null,
    message: 'こんにちは',
    trans_name: null,
    trans_message: 'Halo dunia',
    is_translated: true,
    _hidden: false,
    human_locked: false,
    epub_img_src: null,
    ...overrides,
  };
}

function qaOpts(overrides = {}) {
  return {
    check_kana: true,
    check_sim: true,
    check_gloss: true,
    check_linebreak: true,
    check_length: true,
    check_language: true,
    check_punct: true,
    check_uncertain: true,
    check_untrans_name: true,
    disable_empty_line_validation: false,
    sim_threshold: 0.7,
    length_threshold: 2.5,
    ...overrides,
  };
}

const qaEdgeLines = [
  line({ line_num: 1, name: '詩桜', message: '鳥白島へようこそ\\n今日はいい天気。', trans_name: '詩桜', trans_message: 'Selamat datang di pulau。 [?] こんにちは' }),
  line({ line_num: 2, name: null, message: 'おはよう', trans_message: 'The morning sun is very bright today', trans_name: null }),
  line({ line_num: 3, name: '葵', message: '朝', trans_name: '', trans_message: 'Pagi' }),
  line({ line_num: 4, name: '葵', message: '朝', trans_name: '葵', trans_message: 'Pagi' }),
  line({ line_num: 5, name: '葵', message: '朝', trans_name: 'Aoi', trans_message: 'Pagi' }),
  line({ line_num: 6, name: '葵', message: '朝', trans_name: 'Aoi葵', trans_message: 'Pagi' }),
  line({ line_num: 7, message: 'こんにちは', trans_message: null, is_translated: true }),
  line({ line_num: 8, message: 'こんにちは', trans_message: '   ', is_translated: true }),
  line({ line_num: 9, message: 'こんにちは', trans_message: '[Ilustrasi]', is_translated: true, epub_img_src: 'img/1.jpg' }),
  line({ line_num: 10, message: '[Ilustrasi]', trans_message: 'Halo', is_translated: false, epub_img_src: 'img/2.jpg' }),
  line({ line_num: 11, message: '😀a', trans_message: '😀b', is_translated: true }),
  line({ line_num: 12, message: 'abcdefghij', trans_message: 'abcdefghijklmnopqrstuvwxyz', is_translated: true }),
  line({ line_num: 13, message: 'こんにちは', trans_message: 'He took the book and looked at it', is_translated: true }),
  line({ line_num: 14, message: 'こんにちは', trans_message: '😀ing the is of to', is_translated: true }),
  line({ line_num: 15, message: 'こんにちは', trans_message: 'यह एक वाक्य है। the sun is bright', is_translated: true }),
  line({ line_num: 16, message: 'こんにちは', trans_message: 'Halo Halo halo', trans_name: 'HALO', is_translated: true }),
  line({ line_num: 17, message: '鳥白島と魔法', trans_message: 'Pulau dan café', trans_name: 'Penyihir', is_translated: true }),
  line({ line_num: 18, message: '鳥白島と魔法', trans_message: 'Pulau dan Haloé', trans_name: null, is_translated: true }),
  line({ line_num: 19, message: 'こんにちは\\n今日はいい天気<BR>だよ', trans_message: 'Halo\\nsemua<br>apa kabar', is_translated: true }),
  line({ line_num: 20, message: 'こんにちは', trans_message: 'Halo [?] dunia', trans_name: '詩桜[?]', is_translated: true }),
  line({ line_num: 21, message: 'こんにちは', trans_message: 'Halo。、。', trans_name: '詩桜', is_translated: true }),
  line({ line_num: 22, message: 'こんにちは', trans_message: 'the\u0085cat\u0085sat', is_translated: true }),
  line({ line_num: 23, message: 'abcd', trans_message: 'abcdefghijklm', is_translated: true }),
  line({ line_num: 24, message: 'magic', trans_message: 'caſe', is_translated: true }),
  line({ line_num: 25, message: 'abcdefghijklmnopqrst', trans_message: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789a', is_translated: true }),
];

const qaCases = [
  {
    name: 'all-nine-checks-edge-lines',
    lines: qaEdgeLines,
    glossary: [
      { source: '鳥白島', target: 'Torishirojima' },
      { source: '魔法', target: 'café' },
      { source: 'magic', target: 'case' },
      { source: '', target: 'abaikan' },
      { source: 'kosong', target: '' },
    ],
    options: qaOpts(),
  },
  {
    name: 'disable-empty-line-validation',
    lines: qaEdgeLines,
    glossary: [{ source: '鳥白島', target: 'Torishirojima' }],
    options: qaOpts({ disable_empty_line_validation: true }),
  },
  {
    name: 'custom-thresholds',
    lines: qaEdgeLines,
    glossary: [{ source: '鳥白島', target: 'Torishirojima' }],
    options: qaOpts({ sim_threshold: 0.3, length_threshold: 1.2 }),
  },
  {
    name: 'default-thresholds-zero',
    lines: qaEdgeLines,
    glossary: [],
    options: qaOpts({ sim_threshold: 0, length_threshold: 0, check_gloss: true }),
  },
];

const searchLines = [
  line({ line_num: 1, name: 'Shio', message: 'こんにちは', trans_name: 'Shio', trans_message: 'Halo dunia' }),
  line({ line_num: 2, name: '詩桜', message: 'おはよう HALO', trans_name: '詩桜', trans_message: 'halo pagi', is_translated: true }),
  line({ line_num: 3, name: 'Halo', message: 'こんにちは', trans_name: 'Halo', trans_message: null, is_translated: true }),
  line({ line_num: 4, name: null, message: 'Halo dunia', trans_name: null, trans_message: 'Halo dunia', is_translated: false }),
  line({ line_num: 5, name: 'Hidden', message: 'Halo', trans_message: 'Halo', is_translated: true, _hidden: true }),
  line({ line_num: 6, name: null, message: '[Ilustrasi]', trans_message: 'Halo', is_translated: false, epub_img_src: 'img/1.jpg' }),
  line({ line_num: 7, name: '詩桜', message: 'café 123', trans_name: 'Café', trans_message: 'Café 456', is_translated: true }),
  line({ line_num: 8, name: 'Locked', message: 'ロック', trans_name: 'Locked', trans_message: 'Halo terkunci', is_translated: true, human_locked: true }),
  line({ line_num: 9, name: '詩桜', message: 'こんにちは', trans_name: 'Shio', trans_message: '   ', is_translated: true }),
  line({ line_num: 10, name: null, message: 'a', trans_name: null, trans_message: 'foox', is_translated: true }),
  line({ line_num: 11, name: null, message: 'a', trans_name: null, trans_message: 'ma\u0085h', is_translated: true }),
  line({ line_num: 13, name: null, message: 'a', trans_name: null, trans_message: 'ÉCOLE école École', is_translated: true }),
];
const jsFoldLines = [
  line({ line_num: 12, name: null, message: 'a', trans_name: null, trans_message: 'ſ', is_translated: true }),
  line({ line_num: 14, name: null, message: 'a', trans_name: null, trans_message: 'foobar', is_translated: true }),
];

function searchQuery(overrides = {}) {
  return {
    query: 'Halo',
    is_regex: false,
    is_case: false,
    is_exact: false,
    only_trans: true,
    is_jump: false,
    scope: 'all',
    ...overrides,
  };
}

const searchCases = [
  ['literal-insensitive-trans', searchQuery()],
  ['literal-sensitive-trans', searchQuery({ is_case: true })],
  ['literal-exact', searchQuery({ is_exact: true })],
  ['literal-exact-japanese', searchQuery({ query: 'こんにちは', is_exact: true, only_trans: false, scope: 'message' })],
  ['regex-class', searchQuery({ query: 'h[a-z]+o', is_regex: true })],
  ['regex-word-boundary', searchQuery({ query: '\\bHalo\\b', is_regex: true })],
  ['regex-word-class', searchQuery({ query: '\\w+', is_regex: true, only_trans: true, scope: 'message' })],
  ['regex-digits', searchQuery({ query: '\\d+', is_regex: true })],
  ['regex-alternation', searchQuery({ query: '(Halo|halo)', is_regex: true, is_case: true })],
  ['regex-dot-star', searchQuery({ query: 'Halo.*dunia', is_regex: true })],
  ['regex-anchor-start', searchQuery({ query: '^Halo', is_regex: true })],
  ['regex-anchor-end', searchQuery({ query: 'dunia$', is_regex: true })],
  ['regex-cafe', searchQuery({ query: '\\bcafé\\b', is_regex: true })],
  ['scope-name-only', searchQuery({ scope: 'name' })],
  ['scope-message-only', searchQuery({ scope: 'message' })],
  ['only-trans-false', searchQuery({ only_trans: false, scope: 'all' })],
  ['is-jump-name', searchQuery({ query: '1\\. Shio', is_regex: true, only_trans: true, scope: 'name', is_jump: true })],
  ['empty-query-returns-eligible', searchQuery({ query: '', only_trans: true })],
  ['query-null-trans-message-line', searchQuery({ query: 'Halo', only_trans: true })],
  ['regex-js-whitespace-nel', searchQuery({ query: 'a\\sb', is_regex: true, only_trans: true, scope: 'message' })],
  ['regex-js-whitespace-bom', searchQuery({ query: 'ma\\sb', is_regex: true, only_trans: true, scope: 'message' })],
  ['regex-js-non-whitespace', searchQuery({ query: 'the\\Scat', is_regex: true, only_trans: true, scope: 'message' })],
  ['invalid-inline-flag-rejected', searchQuery({ query: '(?i)halo', is_regex: true })],
  ['invalid-property-escape-rejected', searchQuery({ query: '\\pL', is_regex: true })],
  ['regex-unicode-escape', searchQuery({ query: '\\u0048alo', is_regex: true })],
].map(([name, query]) => ({ name, lines: searchLines, disableEmpty: false, query }));

// Cases where Rust rejects with REGEX_COMPILE_ERROR so the app falls back to JS.
const fallbackSearchCases = [
  ['fallback-lookahead', searchQuery({ query: 'Halo(?= dunia)', is_regex: true })],
  ['fallback-lookbehind', searchQuery({ query: '(?<=foo)bar', is_regex: true, only_trans: true, scope: 'message' })],
  ['fallback-in-class-negated-word', searchQuery({ query: '[\\W]', is_regex: true, only_trans: true, scope: 'message' })],
  ['fallback-class-rest-intersection', searchQuery({ query: '[a&&b]', is_regex: true, only_trans: true, scope: 'message' })],
  ['fallback-long-s-word-boundary', searchQuery({ query: '\\bs\\b', is_regex: true, only_trans: true, scope: 'message' })],
  ['fallback-exact-long-s', searchQuery({ query: 's', is_exact: true, only_trans: true, scope: 'message' })],
].map(([name, query]) => ({ name, lines: name.includes('long-s') || name.includes('lookbehind') ? jsFoldLines : searchLines, disableEmpty: false, query }));

function replaceQuery(overrides = {}) {
  return {
    query: 'halo',
    replacement: 'hai',
    is_regex: false,
    is_case: false,
    is_exact: false,
    preserve_case: true,
    only_trans: true,
    scope: 'all',
    excluded_line_nums: [],
    ...overrides,
  };
}

const replaceCases = [
  ['literal-preserve-case', replaceQuery()],
  ['literal-plain', replaceQuery({ preserve_case: false })],
  ['literal-case-sensitive', replaceQuery({ is_case: true, query: 'Halo' })],
  ['literal-exact', replaceQuery({ is_exact: true, query: 'halo', preserve_case: false })],
  ['regex-groups-reorder', replaceQuery({ is_regex: true, query: '(ha)(lo)', replacement: '$2$1', preserve_case: false })],
  ['regex-capture-preserve', replaceQuery({ is_regex: true, query: '(Halo)', replacement: '[$1]', preserve_case: true })],
  ['regex-whole-match', replaceQuery({ is_regex: true, query: '(halo)', replacement: '($&)', preserve_case: false })],
  ['regex-dollar-escape', replaceQuery({ is_regex: true, query: '(halo)', replacement: '$$-$1', preserve_case: false })],
  ['regex-ten-with-one-group', replaceQuery({ is_regex: true, query: '(halo)', replacement: '$10', preserve_case: false })],
  ['regex-ten-with-two-groups', replaceQuery({ is_regex: true, query: '(h)(alo)', replacement: '$10', preserve_case: false })],
  ['regex-leading-zero-one-group', replaceQuery({ is_regex: true, query: '(halo)', replacement: '$01', preserve_case: false })],
  ['regex-leading-zero-two-groups', replaceQuery({ is_regex: true, query: '(h)(alo)', replacement: '$02', preserve_case: false })],
  ['regex-invalid-leading-zero-nine', replaceQuery({ is_regex: true, query: '(halo)', replacement: '$09', preserve_case: false })],
  ['regex-dollar-zero', replaceQuery({ is_regex: true, query: '(halo)', replacement: '$0', preserve_case: false })],
  ['regex-dollar-backtick', replaceQuery({ is_regex: true, query: '(halo)', replacement: '$`', preserve_case: false })],
  ['regex-dollar-quote', replaceQuery({ is_regex: true, query: '(halo)', replacement: "$'", preserve_case: false })],
  ['regex-prefix-suffix-mid', replaceQuery({ is_regex: true, query: 'dunia', replacement: '($`|$&|$\')', preserve_case: false })],
  ['regex-named-group', replaceQuery({ is_regex: true, query: '(?<word>halo)', replacement: '[$<word>]', preserve_case: false })],
  ['regex-named-group-missing', replaceQuery({ is_regex: true, query: '(?<word>halo)', replacement: '[$<nope>]', preserve_case: false })],
  ['regex-named-syntax-without-named-group', replaceQuery({ is_regex: true, query: '(halo)', replacement: '$<word>', preserve_case: false })],
  ['regex-backslash-b-literal', replaceQuery({ query: '\\b', is_regex: false, replacement: 'X', preserve_case: false })],
  ['preserve-case-prefix-nonzero-offset', replaceQuery({ query: 'pagi', replacement: '$`', preserve_case: true })],
  ['preserve-case-suffix-nonzero-offset', replaceQuery({ query: 'pagi', replacement: "$'", preserve_case: true })],
  ['preserve-case-dollar-amp', replaceQuery({ query: 'halo', replacement: '$&', preserve_case: true })],
  ['preserve-case-context-sensitive', replaceQuery({ query: '(foo)\\B', is_regex: true, replacement: '$1Y', preserve_case: true })],
  ['regex-empty-replacement', replaceQuery({ query: 'halo', replacement: '', preserve_case: false })],
  ['same-as-match', replaceQuery({ query: 'halo', replacement: 'halo', preserve_case: false })],
  ['only-trans-false-original', replaceQuery({ only_trans: false, query: 'HALO', replacement: 'X', preserve_case: false, is_case: true })],
  ['scope-name-only', replaceQuery({ scope: 'name', query: 'Halo' })],
  ['excluded-and-locked', replaceQuery({ excluded_line_nums: [2], query: 'halo' })],
  ['hidden-still-replaced', replaceQuery({ query: 'Halo' })],
  ['japanese-exact-guard', replaceQuery({ query: 'こんにちは', is_exact: true, replacement: 'こんばんは', preserve_case: false })],
  ['unicode-preserve-case', replaceQuery({ query: 'école', replacement: 'école', preserve_case: true })],
  ['unicode-preserve-case-2', replaceQuery({ query: 'école', replacement: 'maison', preserve_case: true })],
  ['zero-length-regex', replaceQuery({ is_regex: true, query: 'x*', replacement: '-', preserve_case: false })],
].map(([name, query]) => ({ name, lines: searchLines, disableEmpty: false, query }));

const salvageCases = [
  JSON.stringify({ projectName: 'Demo', lines: [{ line_num: 1, file: 'a.json', message: 'hi' }] }),
  '{"projectName":"Demo","lines":[{"line_num":1,"file":"a.json","message":"hi"},{"line_num":2,"file":"a.json","message":"ok"},{"line_num":3,"file":"a.j',
  '{"projectName":"テスト \\"1\\"","lines":[{"line_num":1,"file":"s.json","message":"\\"Halo\\"\\nDunia"}]}',
  '{"a":1,"b":[1,2,3],"c":{"d":true,"e":null},"f":"\\u3042\\ud83d\\ude00"}',
  '{"a":1,"b":',
  '{"a":1, "b": [1, 2,',
  '{"a":"unterminated',
  '{"a":',
  '   {"a": 1, "b": "x"}   ',
  '[1,2,3]',
  '{}',
  '{invalid',
  '{"big":9007199254740993,"float":1.5,"neg":-2,"exp":1e3,"zero":-0}',
  '{"nested":{"x":[1,2,{"y":"z"}]},"after":1}',
  '{"dup":1,"dup":2}',
];

const zipEntries = [
  { path: 'hello.txt', text: 'Halo Rust!', store: false },
  { path: '日本語/テスト.json', text: '{"message":"こんにちは"}', store: false },
  { path: 'empty.txt', text: '', store: false },
  { path: 'stored.bin', base64: Buffer.from([0, 1, 2, 255, 254, 253]).toString('base64'), store: true },
  { path: 'nested/dir/data.dat', base64: Buffer.from('binary-data-123').toString('base64'), store: false },
];

const zipCases = [
  { name: 'mixed-entries-level-6', entries: zipEntries, compressionLevel: 6 },
  { name: 'store-all', entries: zipEntries.map((e) => ({ ...e, store: true })), compressionLevel: 0 },
  {
    name: 'duplicate-and-leading-slash',
    entries: [
      { path: '/abs.txt', text: 'A', store: false },
      { path: 'dup.txt', text: 'first', store: false },
      { path: 'other.txt', text: 'O', store: false },
      { path: 'dup.txt', text: 'second', store: false },
    ],
    compressionLevel: 6,
  },
];

// Small storage tree for native-vs-JS backup-all comparison.
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copas-backup-parity-'));
 const backupProjects = [
  { id: 'alpha.copas', name: 'Alpha/Project' },
  { id: 'beta.copas', name: 'Alpha/Project' },
  { id: 'gamma.copas', name: '😀' },
];
for (const [idx, p] of backupProjects.entries()) {
  fs.writeFileSync(path.join(backupDir, p.id), JSON.stringify({
    projectName: `Project ${idx + 1}`,
    projectType: idx === 1 ? 'custom' : 'json',
    updatedAt: 1700000000000 + idx,
    lines: [{ line_num: 1, file: 'a.json', message: 'こんにちは', trans_message: 'Halo', is_translated: true }],
  }));
}
 const customSidecarId = 'beta_custom_src.json';
 fs.writeFileSync(path.join(backupDir, customSidecarId), JSON.stringify({
   customRawFiles: { 'src.txt': 'Halo sidecar' },
   customRawBuffers: { 'bin.dat': Buffer.from([1, 2, 3]).toString('base64') },
 }));
fs.writeFileSync(path.join(backupDir, 'gamma.copas'), JSON.stringify({
  projectName: 'Gamma V2',
  projectType: 'custom',
  updatedAt: 1700000000002,
  lines: [],
}));
fs.mkdirSync(path.join(backupDir, '_custom_src_gamma'), { recursive: true });
fs.writeFileSync(path.join(backupDir, '_custom_src_gamma', 'text.txt'), 'Sumber teks v2');
fs.writeFileSync(path.join(backupDir, '_custom_src_gamma', 'bin.dat'), Buffer.from([9, 8, 7]));
fs.writeFileSync(path.join(backupDir, '_custom_src_index_gamma.json'), JSON.stringify({
  version: 2,
  files: ['text.txt', 'bin.dat'],
  bufferLens: { 'bin.dat': 3 },
}));
const backupCases = [{
  name: 'backup-all-collision-custom-sidecar',
  storageDir: backupDir,
  projects: backupProjects,
}];

// Rust receives the already-guarded is_exact flag that native-backend.ts sends.
function forRustQuery(q) {
  return { ...q, is_exact: q.is_exact && !containsJapanese(q.query) };
}

const cases = {
  salvage: salvageCases,
  qa: qaCases,
   proofreadSearch: searchCases.map((c) => ({ ...c, query: forRustQuery(c.query) })),
   proofreadReplace: replaceCases.map((c) => ({ ...c, query: forRustQuery(c.query) })),
   fallbackSearch: fallbackSearchCases.map((c) => ({ ...c, query: forRustQuery(c.query) })),
  zip: zipCases,
  backupAll: backupCases,
};

const runner = findRunner();
const casesFile = path.join(os.tmpdir(), `copas-parity-cases-${process.pid}.json`);
fs.writeFileSync(casesFile, JSON.stringify(cases));
const run = spawnSync(runner, [casesFile], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
fs.rmSync(casesFile, { force: true });
if (run.status !== 0) {
  console.error(run.stdout);
  console.error(run.stderr);
  throw new Error(`parity_runner exited ${run.status}`);
}
const rust = JSON.parse(run.stdout);

// ---------------------------------------------------------------------------
// Salvage parity
// ---------------------------------------------------------------------------
for (let i = 0; i < salvageCases.length; i++) {
  const js = salvageJsonObject(salvageCases[i]);
  check(deepEq(js, rust.salvage[i]),
    `salvage #${i} mismatch: js=${fmt(js)} rust=${fmt(rust.salvage[i])}`);
}

// ---------------------------------------------------------------------------
// QA parity
// ---------------------------------------------------------------------------
for (let i = 0; i < qaCases.length; i++) {
  const c = qaCases[i];
  const js = runQaJs(c.lines, c.glossary, c.options);
  const rr = rust.qa[i].result;
  try {
    assert.deepStrictEqual(rr, JSON.parse(JSON.stringify(js)));
    check(true, `qa ${c.name}`);
  } catch (err) {
    failures++;
    checks++;
    console.error(`FAIL: qa ${c.name}: ${err.message.split('\n').slice(0, 16).join('\n')}`);
  }
}

// ---------------------------------------------------------------------------
// Proofread search parity
// ---------------------------------------------------------------------------
for (let i = 0; i < searchCases.length; i++) {
  const c = searchCases[i];
  const rr = rust.proofreadSearch[i];
  let jsErr = null;
  let jsVal = null;
  try {
    jsVal = searchLineNumsJs(c.lines, c.query, c.disableEmpty);
  } catch (err) {
    jsErr = err;
  }
  if (jsErr && !rr.ok) {
    check(true, `search ${c.name} both reject`);
    continue;
  }
  if (!rr.ok) {
    check(false, `search ${c.name}: rust rejected (${rr.error}) but js=${fmt(jsVal)}`);
    continue;
  }
  if (jsErr) {
    check(false, `search ${c.name}: js rejected (${jsErr.message}) but rust=${fmt(rr.value)}`);
    continue;
  }
  check(deepEq(jsVal, rr.value),
    `search ${c.name} mismatch: js=${fmt(jsVal)} rust=${fmt(rr.value)}`);
}

// Cases where native must reject with REGEX_COMPILE_ERROR so the app falls back to JS.
for (let i = 0; i < fallbackSearchCases.length; i++) {
  const c = fallbackSearchCases[i];
  const rr = rust.fallbackSearch[i];
  let jsVal = null;
  let jsErr = null;
  try {
    jsVal = searchLineNumsJs(c.lines, c.query, c.disableEmpty);
  } catch (err) {
    jsErr = err;
  }
  const nativeFellBack = rr && !rr.ok && String(rr.error || '').includes('REGEX_COMPILE_ERROR');
  check(!jsErr && nativeFellBack,
    `fallback search ${c.name}: js=${jsErr ? jsErr.message : fmt(jsVal)} rust=${fmt(rr)}`);
}

// ---------------------------------------------------------------------------
// Proofread replace parity
// ---------------------------------------------------------------------------
const lineFields = ['line_num', 'name', 'message', 'trans_name', 'trans_message', 'is_translated', 'hidden', 'human_locked', 'epub_img_src'];
for (let i = 0; i < replaceCases.length; i++) {
  const c = replaceCases[i];
  const rr = rust.proofreadReplace[i];
  const jsLines = structuredClone(c.lines);
  let jsErr = null;
  let jsVal = null;
  try {
    jsVal = replaceAllLinesJs(jsLines, c.query, c.disableEmpty);
  } catch (err) {
    jsErr = err;
  }
  if (jsErr && !rr.ok) {
    check(true, `replace ${c.name} both reject`);
    continue;
  }
  if (!rr.ok) {
    check(false, `replace ${c.name}: rust rejected (${rr.error}) but js result=${fmt(jsVal)}`);
    continue;
  }
  if (jsErr) {
    check(false, `replace ${c.name}: js rejected (${jsErr.message}) but rust ok`);
    continue;
  }
  const rustVal = rr.value;
  check(deepEq(jsVal.patches, rustVal.patches),
    `replace ${c.name} patches mismatch: js=${fmt(jsVal.patches)} rust=${fmt(rustVal.patches)}`);
  check(jsVal.lockedSkipped === rustVal.lockedSkipped,
    `replace ${c.name} lockedSkipped mismatch: js=${jsVal.lockedSkipped} rust=${rustVal.lockedSkipped}`);
  const jsProjected = jsLines.map((l) => ({
    line_num: l.line_num,
    name: l.name ?? null,
    message: l.message ?? '',
    trans_name: l.trans_name ?? null,
    trans_message: l.trans_message ?? null,
    is_translated: !!l.is_translated,
    hidden: !!l._hidden,
    human_locked: !!l.human_locked,
    epub_img_src: l.epub_img_src ?? null,
  }));
  const rustProjected = rustVal.lines.map((l) => Object.fromEntries(lineFields.map((f) => [f, l[f] ?? null])));
  check(deepEq(jsProjected, rustProjected),
    `replace ${c.name} mutated lines mismatch:\njs=${fmt(jsProjected)}\nrust=${fmt(rustProjected)}`);
}

// ---------------------------------------------------------------------------
// ZIP content parity (not raw bytes: timestamps/deflater differ)
// ---------------------------------------------------------------------------
for (let i = 0; i < zipCases.length; i++) {
  const c = zipCases[i];
  const rr = rust.zip[i];
  check(rr.ok, `zip ${c.name} native ok (${rr.error || ''})`);
  if (!rr.ok) continue;
  const jsZip = new JSZip();
  for (const e of c.entries) {
    if (e.base64 !== undefined) jsZip.file(e.path, Buffer.from(e.base64, 'base64'));
    else jsZip.file(e.path, e.text ?? '');
  }
  const jsBytes = await jsZip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const jsArchive = await JSZip.loadAsync(jsBytes);
  const nativeArchive = await JSZip.loadAsync(Buffer.from(rr.base64, 'base64'));
  const jsNames = Object.keys(jsArchive.files);
  const rustNames = Object.keys(nativeArchive.files);
  check(rustNames.length === jsNames.length, `zip ${c.name} entry count: rust=${rustNames.length} js=${jsNames.length}`);
  for (const name of jsNames) {
    const inRust = nativeArchive.files[name];
    const inJs = jsArchive.files[name];
    check(!!inRust && !!inJs, `zip ${c.name} entry ${name} exists in both`);
    if (!inRust || !inJs) continue;
    const rb = await inRust.async('uint8array');
    const jb = await inJs.async('uint8array');
    check(Buffer.compare(Buffer.from(rb), Buffer.from(jb)) === 0, `zip ${c.name} content matches for ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Backup-all parity (content + custom sidecar; native omits empty archive fields)
// ---------------------------------------------------------------------------
for (let i = 0; i < backupCases.length; i++) {
  const c = backupCases[i];
  const rr = rust.backupAll[i];
  check(rr.ok, `backup ${c.name} native ok (${rr.error || ''})`);
  if (!rr.ok) continue;
  const jsZip = new JSZip();
  const used = new Set();
  for (const p of c.projects) {
    const raw = fs.readFileSync(path.join(c.storageDir, p.id), 'utf8');
    const obj = JSON.parse(raw);
    obj.agent_sessions = { version: 1, revision: 0, activeId: '', sessions: [] };
    obj.subagent_runs = '[]';
    if (obj.projectType === 'custom') {
      const base = p.id.replace(/\.(copas|cstl)$/, '');
      const sidecar = path.join(c.storageDir, base + '_custom_src.json');
      if (fs.existsSync(sidecar)) {
        const custom = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
        obj.customRawFiles = custom.customRawFiles || {};
        obj.customRawBuffers = custom.customRawBuffers || {};
      } else {
        const indexFile = path.join(c.storageDir, `_custom_src_index_${base}.json`);
        if (fs.existsSync(indexFile)) {
          const meta = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
          const rawFiles = {};
          const rawBuffers = {};
          const bufferLens = meta.bufferLens || {};
          for (const fname of meta.files || []) {
            const filePath = path.join(c.storageDir, `_custom_src_${base}`, fname);
            if (!fs.existsSync(filePath)) continue;
            const bytes = fs.readFileSync(filePath);
            if (Object.prototype.hasOwnProperty.call(bufferLens, fname)) {
              rawBuffers[fname] = bytes.toString('base64');
            } else {
              rawFiles[fname] = bytes.toString('utf8');
            }
          }
          obj.customRawFiles = rawFiles;
          obj.customRawBuffers = rawBuffers;
        }
      }
    }
    const safe = String(p.name || p.id).replace(/[^a-z0-9._-]/gi, '_').toLowerCase();
    let entry = `${safe}_backup.copas`;
    let suffix = 2;
    while (used.has(entry)) entry = `${safe}_${suffix++}_backup.copas`;
    used.add(entry);
    jsZip.file(entry, JSON.stringify(obj));
  }
  const jsBytes = await jsZip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const jsArchive = await JSZip.loadAsync(jsBytes);
  const nativeArchive = await JSZip.loadAsync(Buffer.from(rr.base64, 'base64'));
  const jsNames = Object.keys(jsArchive.files);
  const rustNames = Object.keys(nativeArchive.files);
  check(deepEq(rustNames, jsNames), `backup entries: rust=${fmt(rustNames)} js=${fmt(jsNames)}`);
  for (const name of jsNames) {
    const inRust = nativeArchive.file(name);
    if (!inRust) continue;
    const rustObj = JSON.parse(await inRust.async('string'));
    const jsObj = JSON.parse(await jsArchive.file(name).async('string'));
    delete jsObj.agent_sessions;
    delete jsObj.subagent_runs;
    delete rustObj.agent_sessions;
    delete rustObj.subagent_runs;
    check(deepEq(rustObj, jsObj), `backup entry ${name} JSON content matches (ignoring empty archive fields): rust=${fmt(rustObj)} js=${fmt(jsObj)}`);
  }
}

fs.rmSync(backupDir, { recursive: true, force: true });

console.log(`\nNative parity checks: ${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
