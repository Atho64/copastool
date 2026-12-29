// @module agent-tools-schema.ts: declarative tool schemas for native function
// calling (OpenAI tools / Anthropic tools / Gemini functionDeclarations). The same
// JSON Schema shape works for all three providers.

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, any>; // JSON Schema object
}

const S = (name: string, description: string, parameters: Record<string, any>): ToolSchema => ({
  name, description, parameters,
});

const obj = (properties: Record<string, any>, required: string[] = []): Record<string, any> => ({
  type: 'object',
  properties,
  required,
});

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const bool = (description: string) => ({ type: 'boolean', description });
const arr = (description: string, items: any) => ({ type: 'array', description, items });

/** All tools available to the MAIN agent via native function calling. */
export const AGENT_TOOL_SCHEMAS: ToolSchema[] = [
  S('getProjectStats', 'Ringkasan progress, jumlah baris, daftar file proyek.', obj({})),
  S('getLines', 'Ambil teks asli + terjemahan untuk rentang baris.', obj({
    start: num('Nomor baris awal'),
    end: num('Nomor baris akhir (inklusif)'),
  }, ['start', 'end'])),
  S('getContext', 'Baris di sekitar baris target.', obj({
    line_num: num('Nomor baris target'),
    radius: num('Jumlah baris di atas & bawah (default 3)'),
  }, ['line_num'])),
  S('searchLines', 'Cari kata kunci di teks asli, terjemahan, atau nama karakter.', obj({
    query: str('Kata kunci pencarian'),
  }, ['query'])),
  S('getCharacterNames', 'Daftar nama karakter + deteksi inkonsistensi.', obj({})),
  S('analyzeQuality', 'Cek baris belum diterjemahkan, terjemahan terlalu pendek, nama tidak konsisten.', obj({
    limit: num('Maks baris dilaporkan (default 20, maks 50)'),
  })),
  S('getProgressReport', 'Laporan progress terjemahan per file.', obj({})),
  S('applyTranslations', 'Terapkan terjemahan ke proyek. >10 baris memunculkan preview konfirmasi user.', obj({
    updates: arr('Daftar {num, trans_message, trans_name?}. Untuk mengubah nama saja, kirim {num, trans_name}.', obj({
      num: num('Nomor baris'),
      trans_message: str('Teks terjemahan'),
      trans_name: str('Nama karakter terjemahan (opsional)'),
    })),
  }, ['updates'])),
  S('editLine', 'Edit satu baris (semua field: message, name, trans_message, trans_name, dll).', obj({
    line_num: num('Nomor baris'),
    fields: obj({}, []),
  }, ['line_num', 'fields'])),
  S('editLines', 'Edit beberapa baris sekaligus. >10 baris menampilkan preview konfirmasi.', obj({
    updates: arr('Daftar {line_num, fields}', obj({
      line_num: num('Nomor baris'),
      fields: obj({}, []),
    })),
  }, ['updates'])),
  S('clearTranslations', 'Hapus terjemahan untuk baris tertentu.', obj({
    line_nums: arr('Nomor baris', { type: 'number' }),
  }, ['line_nums'])),
  S('undoLastAction', 'Batalkan aksi terakhir.', obj({})),
  S('redoLastAction', 'Kembalikan aksi yang dibatalkan.', obj({})),
  S('getGlossary', 'Daftar glosarium dari pengguna.', obj({})),
  S('editPrompt', 'Edit prompt terjemahan/glosarium/AI check/agent.', obj({
    prompt_type: str('translation | glossary | ai_check | agent'),
    new_prompt: str('Teks prompt baru'),
  }, ['prompt_type', 'new_prompt'])),
  S('editGlossary', 'Edit teks glosarium (satu baris per entri).', obj({
    new_glossary: str('Teks glosarium lengkap'),
  }, ['new_glossary'])),
  S('listSettings', 'Daftar setting yang bisa diubah.', obj({})),
  S('toggleSetting', 'Ubah/toggle setting aplikasi.', obj({
    setting_name: str('Nama setting (lihat listSettings)'),
    value: { description: 'Nilai baru (boolean/number/string sesuai tipe setting)' },
  }, ['setting_name', 'value'])),
  S('getMemory', 'Ambil memori agent (opsional filter kategori).', obj({
    category: str('Filter kategori (opsional)'),
  })),
  S('listMemory', 'Semua memori agent.', obj({})),
  S('saveMemory', 'Simpan/update memori (global/project).', obj({
    key: str('Kunci memori'),
    value: str('Isi memori'),
    category: str('Kategori: style | terminology | character | preference | note'),
    scope: str('global | project (opsional)'),
  }, ['key', 'value', 'category'])),
  S('deleteMemory', 'Hapus memori berdasarkan kunci dan lingkup.', obj({
    key: str('Kunci memori'),
    scope: str('global | project (opsional; pilih lingkup bila kunci sama)'),
  }, ['key'])),
  S('webSearch', 'Cari web: wikipedia, jisho (kamus JP), vndb, tavily, auto.', obj({
    query: str('Query pencarian'),
    source: str('wikipedia | jisho | vndb | tavily | auto (opsional)'),
  }, ['query'])),
  S('delegateTranslate', 'Terjemahkan kumpulan baris spesifik via subagent.', obj({
    lineNums: arr('Nomor baris', { type: 'number' }),
    instruction: str('Instruksi tambahan (opsional)'),
  }, ['lineNums'])),
  S('delegateAnalyze', 'Analisis kualitas terjemahan via subagent.', obj({
    lineNums: arr('Nomor baris', { type: 'number' }),
    focus: str('Fokus analisis (opsional)'),
  }, ['lineNums'])),
  S('delegateParallelTranslate', 'Terjemahkan rentang baris via subagent paralel; untuk rentang besar (>30 baris).', obj({
    startLine: num('Baris awal'),
    endLine: num('Baris akhir'),
    instruction: str('Instruksi tambahan (opsional)'),
  }, ['startLine', 'endLine'])),
  S('delegateGlossaryExtract', 'Ekstrak glosarium paralel dari beberapa VN/anime.', obj({
    queries: arr('Nama VN/anime', { type: 'string' }),
    source: str('vndb | anilist (default vndb)'),
  }, ['queries'])),
  S('delegateAgent', 'Spawn subagent otonom untuk satu tugas dengan deliverable jelas. Budget mengikuti Agent Max Turns; laporan wajib FINAL: atau BLOCKED:. Subagent bisa bertanya ke user dan mengirim progress.', obj({
    task: str('Deskripsi tugas lengkap dan jelas'),
    max_turns: num('Timpa Agent Max Turns untuk run ini; 0 = unlimited'),
  }, ['task'])),
  S('delegateAgents', 'Spawn beberapa subagent otonom paralel untuk tugas riset/eksplorasi/terjemahan terpisah. Kembalikan semua laporan setelah selesai.', obj({
    tasks: arr('Daftar tugas subagent (maks 6)', obj({
      title: str('Label singkat tugas (opsional)'),
      task: str('Deskripsi tugas lengkap dan jelas'),
      max_turns: num('Timpa Agent Max Turns untuk run ini; 0 = unlimited'),
    }, ['task'])),
  }, ['tasks'])),
  S('runAdvisorReview', 'Minta model kedua meninjau baris terjemahan yang baru berubah.', obj({
    line_nums: arr('Nomor baris terjemahan yang berubah', { type: 'integer' }),
  }, ['line_nums'])),
  S('copas_translate', 'Jalankan helper Python Copas-Translate-Skill pada proyek aktif. Proyek sudah tersedia di project.copas pada folder kerja; argumen path relatif terhadap folder kerja.', obj({
    module: str('Modul Python: cstl_translate.explore, cstl_translate.batch, cstl_translate.state, cstl_translate.glossary, cstl_translate.verify, cstl_translate.scan, cstl_translate.audit, cstl_translate.copilot, cstl_translate.review, cstl_translate.export, dll.'),
    args: arr('Argumen CLI setelah modul, mis. ["scan","project.copas"]', { type: 'string' }),
  }, ['module'])),
  S('runSkillTool', 'Run a declared Python tool of an enabled skill with JSON input.', obj({
    skill: str('Installed skill name or ID'),
    tool: str('Declared tool name'),
    input: { type: 'object', description: 'JSON input matching the tool schema', additionalProperties: true },
  }, ['skill', 'tool', 'input'])),
  S('readSkillFile', 'Baca SKILL.md atau file referensi skill aktif (mis. references/review_taxonomy.md).', obj({
    skill: str('Nama atau id skill, mis. Copas-Translate-Skill'),
    path: str('Path relatif di dalam skill, mis. references/copastool_workflows.md'),
  }, ['skill', 'path'])),
  S('readSkillWorkFile', 'Baca file di folder kerja proyek (mis. hasil bundle explore atau laporan QA).', obj({
    path: str('Path relatif terhadap folder kerja proyek'),
    max_chars: num('Batas karakter opsional (default 12000, maks 40000)'),
    offset: num('Posisi awal, default 0. Lanjutkan dari next_offset untuk file panjang.'),
  }, ['path'])),
  S('editSkillWorkFile', 'Edit bagian tertentu dari file kerja yang sudah ada. Baca dahulu. Jangan mengedit project.copas.', obj({
    path: str('Path relatif file kerja, mis. work/CATATAN_CERITA.md'),
    old_text: str('Kutip teks persis termasuk spasi dan baris baru. Sertakan konteks agar unik.'),
    new_text: str('Pengganti literal. Gunakan string kosong untuk menghapus bagian ini.'),
    replace_all: bool('Default false. Gunakan true hanya untuk mengganti semua kemunculan.'),
  }, ['path', 'old_text', 'new_text'])),
  S('writeSkillWorkFile', 'Buat atau ganti seluruh file kerja. Gunakan editSkillWorkFile untuk revisi. Jangan menulis project.copas langsung.', obj({
    path: str('Path relatif terhadap folder kerja proyek'),
    content: str('Isi file'),
  }, ['path', 'content'])),
  S('askUser', 'Tanya user lewat kartu pertanyaan interaktif (tombol pilihan). Loop berhenti sampai user menjawab. Wajib untuk keputusan penting.', obj({
    question: str('Pertanyaan'),
    options: arr('Maks 6 pilihan singkat; kosongkan untuk jawaban bebas', { type: 'string' }),
  }, ['question'])),
  S('setPlan', 'Tampilkan rencana sebagai checklist live. Wajib di awal tugas multi-langkah.', obj({
    steps: arr('Langkah 1-6, ringkas & konkret', { type: 'string' }),
  }, ['steps'])),
  S('updatePlanStep', 'Update status langkah rencana.', obj({
    step: num('Nomor langkah (1-based)'),
    status: str('pending | active | done | failed'),
  }, ['step', 'status'])),
  S('completePlan', 'Tandai semua langkah selesai.', obj({})),
  S('searchVn', 'Cari VN/anime by nama (vndb/anilist).', obj({
    query: str('Nama VN/anime'),
    source: str('vndb | anilist (default vndb)'),
  }, ['query'])),
  S('extractGlossary', 'Ekstrak glosarium dari karakter VN/anime.', obj({
    query: str('Nama VN/anime'),
    source: str('vndb | anilist (default vndb)'),
  }, ['query'])),
];

/**
 * Filter schemas by name (subagents expose a subset); unknown names are ignored.
 */
export function filterToolSchemas(names: string[] | null): ToolSchema[] {
  if (!names) return AGENT_TOOL_SCHEMAS;
  const set = new Set(names);
  return AGENT_TOOL_SCHEMAS.filter(t => set.has(t.name));
}
