// Standalone checks for agent-memory.ts: legacy migration, scope-aware CRUD,
// .copas snapshot round-trips across project ID changes, and selective recall.
// Loads the real TS module in a VM sandbox using the project test pattern.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.resolve(HERE, '../src/agent-memory.ts');
const GLOBAL_KEY = 'cstl_agent_memory_global';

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

function makeStorage(seed = {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, String(v)]));
  return {
    map,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: k => { map.delete(k); },
  };
}

function loadModule(defaultStorage) {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const quietConsole = Object.create(console, { warn: { value() {} } });
  const sandbox = {
    module: mod,
    exports: mod.exports,
    console: quietConsole,
    localStorage: defaultStorage || makeStorage(),
  };
  vm.runInNewContext(js, sandbox, { filename: 'agent-memory.ts' });
  return mod.exports;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

const mod = loadModule();

// ---------------------------------------------------------------------------
section('Migrasi dari localStorage lama');
{
  const legacyKey = 'cstl_agent_memory_proj-1';
  const legacyRaw = JSON.stringify([
    { key: 'spica', value: 'Spica lama', category: 'character', scope: 'project', created: 5, updated: 30 },
    { key: 'spica', value: 'Spica baru', category: 'character', scope: 'project', created: 5, updated: 40 },
    { key: 'kosong', value: '  ', category: 'note', scope: 'project', created: 5, updated: 50 },
    { key: 'tone', value: 'school life romantis', category: 'tidak-dikenal', scope: 'project', created: 8, updated: 9 },
  ]);
  const storage = makeStorage({
    [GLOBAL_KEY]: JSON.stringify([
      { key: 'gaya', value: 'Terjemahan natural', category: 'style', scope: 'global', created: 10, updated: 20 },
    ]),
    [legacyKey]: legacyRaw,
  });

  const res = mod.initAgentMemories({ data: { projectName: 'VN A' }, projectId: 'proj-1', storage, now: 1000 });
  check(res.migratedFromLegacy && res.needsAutoSave, 'migrasi menandai perubahan dan meminta queueAutoSave');
  check(res.globalCount === 1 && res.projectCount === 2, 'memuat 1 global dari localStorage dan 2 proyek unik dari legacy');
  const spica = res.memories.find(m => m.key === 'spica' && m.scope === 'project');
  check(spica?.value === 'Spica baru', 'duplikat legacy digabung dengan updated terbaru menang');
  check(res.memories.find(m => m.key === 'tone')?.category === 'note', 'kategori legacy tidak dikenal dinormalisasi ke note');
  const withoutSave = mod.initAgentMemories({ data: {}, projectId: 'proj-1', storage, now: 1000 });
  check(withoutSave.projectCount === 2 && withoutSave.needsAutoSave, 'buka ulang setelah save gagal tetap membaca memori lama');
  check(storage.getItem(legacyKey) === legacyRaw, 'key legacy tidak dirusak saat migrasi');

  const liveRef = mod.getAgentMemories();
  check(liveRef === res.memories, 'state.agentMemories dapat menunjuk array live yang sama');

  const snap = mod.buildAgentMemorySnapshot();
  check(snap.version === 1 && snap.items.length === 2 && snap.items.every(m => m.scope === 'project'),
    'snapshot .copas berisi version 1 dan hanya scope project');
  snap.items[0].value = 'UBAH DI SNAPSHOT';
  check(mod.getAgentMemories().find(m => m.scope === 'project' && m.key === snap.items[0].key).value !== 'UBAH DI SNAPSHOT',
    'snapshot berupa salinan (deep copy) dari state internal');

  // ID proyek berubah di tengah sesi: CRUD proyek tetap tidak menyentuh key localStorage per-ID.
  const saveRes = mod.upsertAgentMemory(
    { key: 'spica', value: 'Spica setelah pindah ID', category: 'character', scope: 'project' },
    { storage, now: 2000 },
  );
  check(saveRes.ok && saveRes.needsAutoSave && saveRes.changed, 'upsert proyek meminta queueAutoSave');
  check(storage.getItem(legacyKey) === legacyRaw, 'upsert proyek tidak lagi menulis ke cstl_agent_memory_<id>');
  check(liveRef.length === mod.getAgentMemories().length && liveRef === mod.getAgentMemories(),
    'array live tetap referensi yang sama setelah CRUD');

  // Deletion tidak boleh muncul lagi dari legacy key yang masih ada.
  mod.deleteAgentMemory('spica', 'project', { storage });
  mod.deleteAgentMemory('tone', 'project', { storage });
  const afterDeleteSnap = plain(mod.buildAgentMemorySnapshot());
  check(afterDeleteSnap.items.length === 0, 'penghapusan tercermin di snapshot proyek');

  const reopened = mod.initAgentMemories({
    data: { agent_memories: afterDeleteSnap },
    projectId: 'proj-1',
    storage,
  });
  check(reopened.projectCount === 0 && !reopened.migratedFromLegacy && !reopened.needsAutoSave,
    'buka ulang dengan field agent_memories tidak menghidupkan lagi memori terhapus dari legacy');

  // Sama tetapi ID proyek baru saat restore/import .copas.
  const dirtyStorage = makeStorage({
    [GLOBAL_KEY]: storage.getItem(GLOBAL_KEY),
    [legacyKey]: legacyRaw,
    cstl_agent_memory_proj_baru: JSON.stringify([
      { key: 'milik-proyek-lain', value: 'Jangan ikut', category: 'note', scope: 'project', created: 1, updated: 1 },
    ]),
  });
  const nonemptySnap = plain({
    version: 1,
    items: [{ key: 'istilah-r', value: '魔導具 = artefak sihir', category: 'terminology', scope: 'project', created: 11, updated: 22 }],
  });
  const reopenedNewId = mod.initAgentMemories({
    data: { agent_memories: nonemptySnap },
    projectId: 'proj_baru',
    legacyProjectIds: ['proj-1'],
    storage: dirtyStorage,
  });
  check(reopenedNewId.projectCount === 1 && reopenedNewId.memories.some(m => m.key === 'istilah-r'),
    'memori proyek dari .copas bertahan walau projectId berubah');
  check(!reopenedNewId.memories.some(m => m.key === 'milik-proyek-lain' || m.key === 'spica'),
    'field agent_memories authoritative dan mengabaikan legacy key proyek lama/baru');
  check(reopenedNewId.memories.some(m => m.key === 'gaya' && m.scope === 'global'),
    'memori global tetap dimuat dari localStorage global saat ID berubah');

  const withoutLegacy = mod.initAgentMemories({ data: {}, projectId: 'proyek-bersih', storage, now: 5000 });
  check(withoutLegacy.projectCount === 0 && !withoutLegacy.needsAutoSave,
    'proyek tanpa memori lama tidak meminta penyimpanan');

  // Field kosong eksplisit tidak memicu migrasi.
  const explicitEmpty = mod.initAgentMemories({
    data: { agent_memories: { version: 1, items: [] } },
    projectId: 'proj_baru',
    storage: makeStorage({ cstl_agent_memory_proj_baru: legacyRaw }),
  });
  check(explicitEmpty.projectCount === 0 && !explicitEmpty.needsAutoSave,
    'agent_memories.items kosong dianggap sudah bermigrasi (bukan field absen)');

  // Legacy key ID lama via legacyProjectIds saat field belum ada.
  const viaOldId = mod.initAgentMemories({
    data: null,
    projectId: 'id-baru',
    legacyProjectIds: ['id-lama'],
    storage: makeStorage({ 'cstl_agent_memory_id-lama': legacyRaw }),
  });
  check(viaOldId.projectCount === 2 && viaOldId.needsAutoSave && viaOldId.migratedFromLegacy,
    'legacyProjectIds membantu migrasi ketika ID berubah sebelum .copas punya field');
}

// ---------------------------------------------------------------------------
section('CRUD scope, kontrak tool dan UI');
{
  const storage = makeStorage();
  const ref = mod.getAgentMemories();
  mod.initAgentMemories({ data: { agent_memories: { version: 1, items: [] } }, projectId: 'p-scope', storage });
  check(mod.getAgentMemories() === ref && ref.length === 0, 're-init memperbarui array live in place');

  const emptyKey = mod.saveMemoryText('', 'isi', 'note', 'project', { storage });
  const emptyVal = mod.saveMemoryText('k', '  ', 'note', 'project', { storage });
  const badCat = mod.saveMemoryText('k', 'v', 'foo', 'project', { storage });
  check(emptyKey === 'Error: key tidak boleh kosong.', 'pesan error key kosong cocok dengan tool lama');
  check(emptyVal === 'Error: value tidak boleh kosong.', 'pesan error value kosong cocok dengan tool lama');
  check(badCat.startsWith('Error: category tidak valid: "foo". Pilihan: style, terminology, character, preference, note.'),
    'pesan error kategori invalid cocok dengan tool lama');

  const gSave = mod.upsertAgentMemory(
    { key: 'nama-utama', value: 'Global Hero', category: 'character', scope: 'global' },
    { storage, now: 100 },
  );
  const pSave = mod.upsertAgentMemory(
    { key: 'nama-utama', value: 'Project Hero', category: 'character', scope: 'project' },
    { storage, now: 200 },
  );
  check(gSave.ok && !gSave.needsAutoSave && pSave.ok && pSave.needsAutoSave,
    'flag needsAutoSave hanya true untuk scope proyek');
  check(mod.getAgentMemories().filter(m => m.key === 'nama-utama').length === 2,
    'key sama boleh ada di global dan proyek sekaligus');
  check(JSON.parse(storage.getItem(GLOBAL_KEY)).length === 1 && JSON.parse(storage.getItem(GLOBAL_KEY))[0].value === 'Global Hero',
    'memori global tersimpan di localStorage global');

  const upd = mod.upsertAgentMemory(
    { key: 'nama-utama', value: 'Project Hero Baru', category: 'preference', scope: 'project' },
    { storage, now: 500 },
  );
  const updItem = mod.getAgentMemories().find(m => m.key === 'nama-utama' && m.scope === 'project');
  check(upd.ok && updItem.value === 'Project Hero Baru' && updItem.category === 'preference' && updItem.created === 200 && updItem.updated === 500,
    'update key+scope mempertahankan created dan memperbarui value/category/updated');
  check(mod.getAgentMemories().find(m => m.key === 'nama-utama' && m.scope === 'global').value === 'Global Hero',
    'update scope proyek tidak mengubah item global dengan key sama');

  check(mod.getMemoryText('CHARACTER').includes('[global/character]') && !mod.getMemoryText('CHARACTER').includes('[project/character]'),
    'getMemoryText filter kategori tidak sensitif huruf');
  check(mod.getMemoryText('style') === 'Tidak ada memori yang tersimpan.', 'getMemoryText mengembalikan pesan kosong yang cocok');
  check(mod.listMemoryText().includes('Global Hero') && mod.listMemoryText().includes('Project Hero Baru'),
    'listMemoryText mengambil semua memori global dan proyek');

  const delProj = mod.deleteAgentMemory('nama-utama', 'project', { storage });
  check(delProj.ok && delProj.needsAutoSave, 'delete scope project mengembalikan needsAutoSave true');
  check(!mod.getAgentMemories().some(m => m.key === 'nama-utama' && m.scope === 'project')
    && mod.getAgentMemories().some(m => m.key === 'nama-utama' && m.scope === 'global'),
    'delete project tidak menghapus global dengan key sama');

  const delMissingInScope = mod.deleteAgentMemory('nama-utama', 'project', { storage });
  check(!delMissingInScope.ok && delMissingInScope.message === 'Error: memori "nama-utama" tidak ditemukan.',
    'delete scope yang salah melaporkan tidak ditemukan tanpa menghapus scope lain');

  const delGlobal = mod.deleteMemoryText('nama-utama', 'global', { storage });
  check(delGlobal === 'Memori "nama-utama" berhasil dihapus.' && JSON.parse(storage.getItem(GLOBAL_KEY)).length === 0,
    'deleteMemoryText dengan scope menghapus global dan memperbarui localStorage');

  mod.saveMemoryText('sama', 'versi proyek', 'note', 'project', { storage });
  mod.saveMemoryText('sama', 'versi global', 'note', 'global', { storage });
  const delNoScope = mod.deleteMemoryText('sama', undefined, { storage });
  check(delNoScope === 'Memori "sama" berhasil dihapus.' && mod.getAgentMemories().filter(m => m.key === 'sama').length === 1,
    'deleteMemoryText tanpa scope tetap kompatibel dengan signature tool lama');

  // Rename dan perpindahan scope lewat modal UI.
  mod.upsertAgentMemory({ key: 'catatan-rename', value: 'lama', category: 'note', scope: 'project' }, { storage });
  const ren = mod.upsertAgentMemory(
    { key: 'nama-baru', value: 'pindah ke global', category: 'note', scope: 'global' },
    { originalKey: 'catatan-rename', originalScope: 'project', storage, now: 700 },
  );
  check(ren.ok && ren.needsAutoSave && !mod.getAgentMemories().some(m => m.key === 'catatan-rename')
    && mod.getAgentMemories().some(m => m.key === 'nama-baru' && m.scope === 'global'),
    'UI rename + ubah scope membersihkan entri lama dan menandai save proyek');
  check(JSON.parse(storage.getItem(GLOBAL_KEY)).some(m => m.key === 'nama-baru'),
    'entri hasil ubah scope ke global ikut tersimpan di localStorage');

  // Batas 50 total.
  const limitStorage = makeStorage();
  mod.initAgentMemories({ projectId: 'p-limit', data: { agent_memories: { version: 1, items: [] } }, storage: limitStorage });
  for (let i = 0; i < mod.MAX_AGENT_MEMORIES; i++) {
    const r = mod.upsertAgentMemory(
      { key: `item-${i}`, value: `v${i}`, category: 'note', scope: i % 2 ? 'global' : 'project' },
      { storage: limitStorage },
    );
    if (!r.ok) throw new Error(`Gagal mengisi memori ke-${i}: ${r.message}`);
  }
  const capAdd = mod.upsertAgentMemory({ key: 'lebih', value: 'x', category: 'note', scope: 'project' }, { storage: limitStorage });
  const capUi = mod.upsertAgentMemory({ key: 'lebih-global', value: 'x', category: 'note', scope: 'global' }, { storage: limitStorage });
  const capUpdate = mod.upsertAgentMemory({ key: 'item-0', value: 'update-ok', category: 'note', scope: 'project' }, { storage: limitStorage });
  check(!capAdd.ok && !capUi.ok && capAdd.message.includes('(50)'),
    'batas maksimum 50 total ditegakkan untuk jalur tool maupun jalur UI');
  check(capUpdate.ok && mod.getAgentMemories().find(m => m.key === 'item-0').value === 'update-ok',
    'update entri lama tetap diizinkan saat batas 50 tercapai');

  // Kegagalan localStorage tidak menghentikan CRUD in-memory.
  const failingStorage = {
    getItem: () => null,
    setItem: (k) => { if (k === GLOBAL_KEY) throw new Error('QuotaExceeded'); },
  };
  mod.initAgentMemories({ projectId: null, data: null, storage: failingStorage });
  const failWrite = mod.upsertAgentMemory({ key: 'g-tahan', value: 'tetap ada', category: 'note', scope: 'global' }, { storage: failingStorage });
  check(failWrite.ok && failWrite.storageError === 'QuotaExceeded' && mod.getAgentMemories().length === 1,
    'kegagalan tulis localStorage dilaporkan lewat storageError tanpa melempar');
}

// ---------------------------------------------------------------------------
section('Selective recall dan injeksi sementara');
{
  const storage = makeStorage();
  mod.initAgentMemories({ projectId: 'p-recall', data: { agent_memories: { version: 1, items: [] } }, storage });
  const seeds = [
    ['panggilan', 'Jangan pakai kata ganti orang kedua untuk Spica, gunakan namanya', 'style', 'global'],
    ['スピカ', 'スピカ adalah putri kerajaan; gunakan nama Spica', 'character', 'project'],
    ['魔導具', '魔導具 adalah artefak sihir kuno', 'terminology', 'project'],
    ['resep ramen', 'Ramen kuah shoyu dengan chashu dan nori', 'note', 'project'],
    ['warna ui', 'Pengguna menyukai tema gelap bernuansa ungu', 'preference', 'global'],
  ];
  for (const [key, value, category, scope] of seeds) {
    mod.saveMemoryText(key, value, category, scope, { storage });
  }

  const picked = mod.selectAgentMemories(
    { userMessage: 'Tolong periksa dialog スピカ di file spica_route.txt', speakerNames: ['スピカ'], activeFile: 'spica_route.txt' },
    { storage },
  );
  const keys = picked.map(m => m.key);
  check(keys.includes('スピカ') && keys.includes('panggilan'), 'recall memasukkan memori karakter dan gaya yang relevan dengan Spica');
  check(!keys.includes('resep ramen') && !keys.includes('warna ui') && !keys.includes('魔導具'),
    'recall melewatkan memori yang tidak relevan');

  const ramenPicked = mod.selectAgentMemories({ userMessage: 'Beri tahu bahan resep ramen kuah shoyu' }).map(m => m.key);
  check(ramenPicked.includes('resep ramen') && !ramenPicked.includes('スピカ'), 'recall berbeda mengikuti topik pesan pengguna');

  const none = mod.selectAgentMemories({ userMessage: 'Lanjutkan proses sekarang' });
  check(none.length === 0 && mod.buildAgentMemoryRecallBlock({ userMessage: 'Lanjutkan proses sekarang' }) === '',
    'query tanpa kecocokan menghasilkan daftar kosong dan blok kosong');

  const manyKeys = [];
  for (let i = 0; i < 20; i++) {
    mod.saveMemoryText(`catatan spica ${i}`, `Detail tambahan ${i} tentang スピカ`, 'note', 'project', { storage });
    manyKeys.push(`catatan spica ${i}`);
  }
  check(mod.MAX_AGENT_MEMORIES === 50 && mod.getAgentMemories().length === 25, 'pengujian recall berada di bawah batas 50');
  const cappedList = mod.selectAgentMemories({ userMessage: 'スピカ', speakerNames: ['スピカ'] }, { maxItems: 5 });
  check(cappedList.length === 5 && cappedList.every(m => manyKeys.includes(m.key) || m.key === 'スピカ' || m.key === 'panggilan'),
    'selectAgentMemories membatasi jumlah hasil sesuai maxItems');
  const boundedBlock = mod.buildAgentMemoryRecallBlock(
    { userMessage: 'スピカ', speakerNames: ['スピカ'] },
    { maxItems: 8, maxChars: 230 },
  );
  check(boundedBlock.length > 0 && boundedBlock.length <= 230, `blok recall dibatasi karakter (panjang ${boundedBlock.length} <= 230)`);

  const history = [
    { role: 'system', content: 'SYSTEM STABIL' },
    { role: 'user', content: 'スピカ bicara apa?' },
  ];
  const m1 = mod.withAgentMemoryRecall(history, { userMessage: history[1].content, speakerNames: ['スピカ'] });
  const m2 = mod.withAgentMemoryRecall(history, { userMessage: history[1].content, speakerNames: ['スピカ'] });
  check(history.length === 2 && m1.length === 3 && m2.length === 3,
    'withAgentMemoryRecall tidak memutasi riwayat dan tidak menumpuk blok');
  check(m1[m1.length - 1].role === 'system' && m1[m1.length - 1].content.includes('MEMORI RELEVAN') && m1[0].content === 'SYSTEM STABIL',
    'blok recall disisipkan setelah pesan stabil pada salinan keluaran');
  const noBlockMsgs = mod.withAgentMemoryRecall(history, { userMessage: 'zzzzqqqq' });
  check(noBlockMsgs.length === history.length,
    'tanpa recall relevan pesan keluar tidak ditambah');

  check(mod.getMemoryText().includes('resep ramen') && mod.getMemoryText().includes('warna ui'),
    'tool getMemory/listMemory tetap dapat mengambil semua memori di luar recall');

  const aiCheckBlock = mod.buildAiCheckAgentMemoryRecall([
    { name: 'スピカ', trans_name: 'Spica', file: 'chapter1.txt', message: '私はスピカです', trans_message: 'Aku adalah Spica' },
    { name: null, trans_name: null, file: 'chapter1.txt', message: '今日はいい天気です', trans_message: 'Hari ini cerah' },
  ]);
  check(aiCheckBlock.includes('スピカ') && !aiCheckBlock.includes('resep ramen'),
    'AI Check recall memakai nama pembicara dalam batch dan melewatkan memori tak relevan');
}

// ---------------------------------------------------------------------------
section('Fallback globalThis.localStorage');
{
  const defaultLs = makeStorage({
    [GLOBAL_KEY]: JSON.stringify([
      { key: 'from-default-ls', value: 'global ok', category: 'preference', scope: 'global', created: 1, updated: 2 },
    ]),
  });
  const vmMod = loadModule(defaultLs);
  const res = vmMod.initAgentMemories({ projectId: null, data: null });
  check(res.globalCount === 1 && res.memories[0].key === 'from-default-ls' && res.projectCount === 0,
    'tanpa opsi storage modul membaca globalThis.localStorage di sandbox');
  vmMod.saveMemoryText('g2', 'ditulis default', 'note', 'global');
  check(JSON.parse(defaultLs.getItem(GLOBAL_KEY)).length === 2,
    'CRUD global tanpa opsi storage menulis ke globalThis.localStorage');
}

console.log(`\nAgent memory checks: ${checks} checks, ${failures} failures`);
if (failures > 0) process.exit(1);
