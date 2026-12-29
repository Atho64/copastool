// Deterministic synthetic project fixture for performance and Rust/JS parity
// measurements. Writes .copas files into <out>/storage plus a manifest.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const JP_SENTENCES = [
  'おはよう、今日もいい天気だね。',
  '鳥白島へようこそ、ゆっくりしていって。',
  'その本はどこで買ったの？',
  '明日の朝、駅で待ち合わせよう。',
  '風が気持ちいいから、少し歩かない？',
  '彼女は小さく笑って、うなずいた。',
  'こんな静かな夜は久しぶりだ。',
  'もう一度、最初から説明してくれる？',
  '空を見上げると、星がきれいに見えた。',
  '私たちの夏は、まだ終わらない。',
  'ここで何をしているんですか？',
  '約束は必ず守るって言ったよね。',
  '鳥白島の海は今日も青く澄んでいる。',
  '手紙が届いたのは、雨の日の午後だった。',
  '答えを急がなくてもいいよ。',
  'あの日見た夢の続きを、まだ覚えている。',
  '少しだけ休んでから行こう。',
  '君の声が聞こえた気がした。',
  '祭りの準備はもう始まっているのかな。',
  '忘れ物をしないように気をつけて。',
];

const ID_SENTENCES = [
  'Halo, selamat pagi. Cuacanya bagus sekali hari ini.',
  'Halo, selamat datang di pulau. Santai saja di sini.',
  'Dari mana kamu membeli buku itu?',
  'Besok pagi kita bertemu di stasiun, ya.',
  'Anginnya sejuk, mau jalan sebentar?',
  'Dia tersenyum kecil lalu mengangguk.',
  'Sudah lama aku tidak merasakan malam yang tenang seperti ini.',
  'Bisa jelaskan lagi dari awal?',
  'Saat menatap langit, bintangnya terlihat indah.',
  'Musim panas kita belum berakhir.',
  'Kamu sedang melakukan apa di sini?',
  'Kamu bilang janji pasti akan ditepati, kan?',
  'Laut di pulau ini tetap biru jernih hari ini.',
  'Surat itu tiba pada suatu sore di hari hujan.',
  'Tidak perlu terburu-buru menjawab.',
  'Aku masih ingat lanjutan mimpi yang kulihat hari itu.',
  'Istirahat sebentar sebelum pergi, yuk.',
  'Sepertinya aku mendengar suaramu.',
  'Persiapan festival sudah dimulai, ya?',
  'Hati-hati jangan sampai ada yang tertinggal.',
];

const NAMES = ['詩桜', '朝日', '葵', '結衣', '陽菜', '美咲'];
const TRANS_NAMES = ['Shio', 'Asahi', 'Aoi', 'Yui', 'Hina', 'Misaki'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateLines({ lineCount, fileCount = 10, seed = 1 }) {
  const rand = mulberry32(seed);
  const perFile = Math.max(1, Math.ceil(lineCount / fileCount));
  const files = Array.from({ length: fileCount }, (_, i) => `ch${String(i + 1).padStart(2, '0')}.json`);
  const lines = [];
  const english = 'The morning sun is very bright and the wind is soft today.';
  const long = 'Halo, ini kalimat terjemahan yang sengaja dibuat jauh lebih panjang daripada teks aslinya supaya pemeriksaan rasio panjang mendeteksi pelanggaran.';

  for (let i = 1; i <= lineCount; i++) {
    const fileIndex = Math.min(fileCount - 1, Math.floor((i - 1) / perFile));
    const file = files[fileIndex];
    const speakerIndex = Math.floor(rand() * NAMES.length);
    let name = speakerIndex % 5 === 4 ? null : NAMES[speakerIndex];
    let message = JP_SENTENCES[(i + speakerIndex) % JP_SENTENCES.length];
    if (i % 25 === 0) message += ' 鳥白島の話をしよう。';
    if (i % 19 === 0) message += '\\nまた明日。';

    const translated = i % 10 < 6;
    let transName = null;
    let transMessage = null;
    if (translated) {
      if (name) {
        if (i % 29 === 0) transName = null;
        else if (i % 23 === 0) transName = name;
        else if (i % 17 === 0) transName = TRANS_NAMES[speakerIndex];
        else transName = TRANS_NAMES[(speakerIndex + 1) % TRANS_NAMES.length];
      }
      transMessage = ID_SENTENCES[(i + speakerIndex) % ID_SENTENCES.length];
      if (i % 5 === 0) transMessage = transMessage.replace('Halo', 'HALO');
      if (i % 7 === 0) transMessage = transMessage.replace('Halo', 'halo');
      if (i % 37 === 0) transMessage += ' こんにちは';
      if (i % 41 === 0) transMessage += '。';
      if (i % 47 === 0) transMessage += ' [?]';
      if (i % 53 === 0) transMessage = message;
      if (i % 59 === 0) transMessage += '\\n';
      if (i % 61 === 0) transMessage = `${transMessage} ${long}`;
      if (i % 67 === 0) transMessage = english;
      if (i % 31 === 0) transMessage = '';
      if (i % 43 === 0) transMessage = null;
    }

    const line = {
      line_num: i,
      file,
      name,
      message,
      trans_name: transName,
      trans_message: transMessage,
      is_translated: translated,
    };
    if (i % 211 === 0 && translated) line.human_locked = true;
    if (i % 313 === 0) line._hidden = true;
    lines.push(line);
  }

  return { files, lines };
}

export function generateProject({ id, name, lineCount, fileCount = 10, seed = 1, extra = {} }) {
  const { files, lines } = generateLines({ lineCount, fileCount, seed });
  return {
    version: '0.1.16',
    projectName: name,
    projectType: 'json',
    source_lang: 'Japanese',
    target_lang: 'Indonesian',
    updatedAt: 1767000000000 + seed * 1000,
    imported_files: files,
    file_order: files,
    disable_empty_line_validation: false,
    check_kana_residue: true,
    check_similarity: true,
    check_linebreak: true,
    check_length_ratio: true,
    check_language: true,
    check_punctuation: true,
    check_uncertain: false,
    check_untrans_name: true,
    similarity_threshold: 0.7,
    length_ratio_threshold: 2.5,
    glossary_text: '鳥白島: Torishirojima',
    lines,
    ...extra,
  };
}

export const PERF_CONFIG = {
  glossary: [{ source: '鳥白島', target: 'Torishirojima' }],
  qaOptions: {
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
  },
  proofreadSearches: [
    { name: 'type_H', query: { query: 'H', is_regex: false, is_case: false, is_exact: false, only_trans: true, is_jump: false, scope: 'all' } },
    { name: 'type_Ha', query: { query: 'Ha', is_regex: false, is_case: false, is_exact: false, only_trans: true, is_jump: false, scope: 'all' } },
    { name: 'type_Hal', query: { query: 'Hal', is_regex: false, is_case: false, is_exact: false, only_trans: true, is_jump: false, scope: 'all' } },
    { name: 'type_Halo', query: { query: 'Halo', is_regex: false, is_case: false, is_exact: false, only_trans: true, is_jump: false, scope: 'all' } },
    { name: 'case_sensitive_Halo', query: { query: 'Halo', is_regex: false, is_case: true, is_exact: false, only_trans: true, is_jump: false, scope: 'all' } },
    { name: 'regex_halo', query: { query: 'h[a-z]+o', is_regex: true, is_case: false, is_exact: false, only_trans: true, is_jump: false, scope: 'all' } },
    { name: 'orig_message_halo', query: { query: 'Halo', is_regex: false, is_case: false, is_exact: false, only_trans: false, is_jump: false, scope: 'message' } },
  ],
  proofreadReplace: {
    query: 'halo',
    replacement: 'hai',
    is_regex: false,
    is_case: false,
    is_exact: false,
    preserve_case: true,
    only_trans: true,
    scope: 'all',
    excluded_line_nums: [2, 4, 6, 8, 10],
  },
};

export function writeFixture(outDir, { bigLines = 50000, mediumLines = 5000, mediumProjects = 8 } = {}) {
  const storageDir = path.join(outDir, 'storage');
  fs.mkdirSync(storageDir, { recursive: true });

  const big = generateProject({ id: 'perf_big.copas', name: 'Perf Big', lineCount: bigLines, fileCount: 10, seed: 11 });
  fs.writeFileSync(path.join(storageDir, 'perf_big.copas'), JSON.stringify(big));

  const projects = [{ id: 'perf_big.copas', name: 'Perf Big', lineCount: bigLines, fileCount: 10 }];
  for (let n = 1; n <= mediumProjects; n++) {
    const id = `perf_med_${String(n).padStart(2, '0')}.copas`;
    const proj = generateProject({ id, name: `Perf Medium ${n}`, lineCount: mediumLines, fileCount: 5, seed: 100 + n });
    fs.writeFileSync(path.join(storageDir, id), JSON.stringify(proj));
    projects.push({ id, name: proj.projectName, lineCount: mediumLines, fileCount: 5 });
  }

  const customId = 'perf_custom.copas';
  const custom = generateProject({ id: customId, name: 'Perf Custom', lineCount: 100, fileCount: 1, seed: 7, extra: { projectType: 'custom', custom_parser_id: 'test-parser' } });
  fs.writeFileSync(path.join(storageDir, customId), JSON.stringify(custom));
  fs.writeFileSync(path.join(storageDir, 'perf_custom_custom_src.json'), JSON.stringify({
    customRawFiles: { 'script.txt': 'Halo dunia custom source' },
    customRawBuffers: { 'asset.bin': Buffer.from([1, 2, 3, 4, 250, 251, 252]).toString('base64') },
  }));
  projects.push({ id: customId, name: custom.projectName, lineCount: 100, fileCount: 1 });

  fs.writeFileSync(path.join(storageDir, 'perf_corrupt.copas'), '{not valid json');

  const damaged = JSON.stringify(big, null, 0);
  fs.writeFileSync(path.join(storageDir, 'perf_damaged.copas'), damaged.slice(0, Math.floor(damaged.length * 0.63)));

  const manifest = {
    generatedAt: new Date().toISOString(),
    bigLines,
    mediumLines,
    mediumProjects,
    storageDir,
    config: PERF_CONFIG,
    bigProject: { id: 'perf_big.copas', name: 'Perf Big', lineCount: bigLines, fileCount: 10 },
    projects,
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const out = process.argv[2];
  if (!out) {
    console.error('Usage: node scripts/perf/fixture.mjs <outDir> [bigLines]');
    process.exit(2);
  }
  const bigLines = Number(process.argv[3]) || 50000;
  const started = performance.now();
  const manifest = writeFixture(out, { bigLines });
  console.log(JSON.stringify({ out, elapsedMs: Math.round(performance.now() - started), ...manifest }, null, 2));
}
