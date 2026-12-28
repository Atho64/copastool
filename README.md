# CopasTool

<div align="center">

  ![Version](https://img.shields.io/badge/Version-v0.1.15-purple?style=for-the-badge)
  ![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Android-blue?style=for-the-badge)
  ![Engine](https://img.shields.io/badge/Engine-Tauri%20v2-orange?style=for-the-badge)

</div>

[English](./README.en.md) · **Bahasa Indonesia**

Alat bantu terjemahan untuk visual novel dan novel EPUB. Berjalan sebagai aplikasi native Tauri v2 di Windows dan Android, dan sebagai PWA di browser.

Alur utamanya ada dua: kirim teks terpilih ke Web AI lewat clipboard lalu tempel hasilnya kembali, atau biarkan aplikasi yang memanggil API AI secara langsung. Sekalian diurus juga glosarium karakter, konteks cerita antar batch, dan ekspor balik ke format file aslinya.

---

## Fitur

### Impor
- **File / Folder**: impor `.json` atau `.epub` satu per satu atau sekaligus satu folder. Di Android, pemilih folder native membaca subfolder lewat Storage Access Framework.
- **ZIP**: impor banyak file dari satu arsip `.zip`.
- **Plugin / Parser**: impor format game yang didukung plugin terpasang, lewat menu khusus atau routing otomatis berdasarkan ekstensi dan magic signature.
- **Terjemahan**: gabungkan hasil terjemahan ke proyek yang sudah ada.

### Sistem plugin & parser
Format game yang belum didukung bisa ditambahkan lewat paket plugin `.zip` yang dipasang lewat menu **Setting → Plugin & Parser Manager** (`Alt + P`).

Yang bisa dipasang:

1. **Parser format game**: ekstraksi `extract` dan pengemasan ulang `pack`, termasuk format biner dan arsip multi-file.
2. **Tema visual**: `theme.css` dan `api.setTheme()` untuk palet dan watermark.
3. **Panel kustom**: widget tambahan di workspace lewat `panel(parentEl, api)`.
4. **Hook clipboard**: `onCopy` sebelum teks disalin, `onApply` sebelum terjemahan diterapkan.
5. **Perintah kustom**: terdaftar otomatis di Shortcut Keyboard Manager lewat `api.registerShortcut()`.

Izin plugin bersifat deklaratif, bukan sandbox. Runtime tidak menolak pemanggilan API yang izinnya belum dideklarasikan, jadi `permissions` adalah kontrak kepercayaan, bukan pengaman. Detail arsitektur, `manifest.json`, dan contoh kode ada di [PLUGIN_GUIDE.md](./PLUGIN_GUIDE.md) ([versi Inggris](./PLUGIN_GUIDE.en.md)).

### Terjemahan copy-paste
Pilih baris, salin ke AI, tempel balik hasilnya, terapkan. Aplikasi yang memetakan hasil AI ke nomor baris yang benar.

- Format prompt bisa dipilih: numbered list, block, XML, JSONL, atau JSON array.
- **Tag dialog opsional**: matikan **Gunakan tag [D]/[N] pada format nomor** di Pengaturan Proyek → Umum → Format & Eksternal untuk menyalin dan menerapkan baris bernomor tanpa tag (`12. Nama: dialog` / `13. Narasi`). Opsi ini juga tersedia di pengaturan bawaan dashboard untuk proyek baru, dan ikut disimpan dalam proyek serta backup. Validasi nomor baris dan nama tetap aktif; validasi tipe tag hanya berlaku saat tag diaktifkan.
- Grup nama dengan `&`, termasuk grup panjang dan gabungan koma/ampersand, diterima saat menerapkan hasil terjemahan yang ditempel.
- Secara bawaan, format numbered menandai file aktif dengan baris `[File: nama-file]` di awal batch dan setiap ganti file, plus tag `[D]` (dialogue) / `[N]` (narration) di tiap baris. Tag yang sama diulang AI di respons, dan apply menolak baris yang tipenya berubah. Prompt header bawaan lama otomatis diperbarui saat proyek dibuka.
- Prompt header bisa diedit sendiri, termasuk varian yang memakai tanda kutip Jepang (kagikakko).
- **AI Check**: salin terjemahan yang sudah ada untuk diperiksa ulang, lalu terapkan koreksinya. Alasan koreksi ditulis dalam bahasa target.
- Undo dan redo untuk setiap penerapan terjemahan.

### API global (AI)
Hubungkan aplikasi ke API AI supaya terjemahan, ekstraksi glosarium, AI Check, dan AI Agent berjalan tanpa copy-paste.

- **OpenAI Compatible** (GPT, Claude via OpenRouter, DeepSeek, LLM lokal), **Gemini API** (Google AI Studio), dan **Anthropic**.
- Daftar model bisa diambil langsung dari API lewat tombol fetch.
- **Thinking / Reasoning**: matikan atau nyalakan mode berpikir. Masing-masing provider memakai parameternya sendiri.
- **Filter `<think>`**: blok `<think>...</think>` dan part `thought: true` dari respons Gemini dibuang sebelum terjemahan diterapkan.
- **Parameter generasi global**: max output tokens, seed, frequency penalty, presence penalty, dan reasoning effort (`minimal` sampai `xhigh`). Dipakai konsisten oleh Auto Translate dan AI Agent.
- **Gemma 4**: model `gemma-4-*` dikenali otomatis, dan mode thinking off dikirim sebagai `thinkingLevel: "minimal"`.
- **Limit RPM** dengan jeda otomatis antar request.
- **Ulangi jika gagal**: batch yang gagal diulang otomatis dengan jeda RPM sampai dihentikan.

### Harness Terjemahan (Mode H / A / B / C)

Halaman **Chat** adalah permukaan utama harness dan AI Agent. Semua mode berbagi gerbang awal yang sama: **Explore 100%** seluruh baris → konvensi cerita + pratinjau suara diusulkan → disetujui (oleh manusia, atau otomatis khusus Mode C) → terjemahan dimulai. Gelombang, stage, dan decision log terlihat di sidebar Chat tanpa pindah halaman; gate tampil sebagai kartu di percakapan dan baris terkait bisa diklik untuk lompat ke Editor.

| Mode | Perilaku |
|---|---|
| **H — Human co-pilot** | Setelah konvensi disetujui, terjemahan berjalan per gelombang (default 1.500 baris, bisa diatur). Tiap gelombang berhenti di checkpoint: istilah baru, pertanyaan manusia (plesetan, lirik, istilah, sampel suara), ekspor/impor sheet edit manual per adegan, dan semua temuan review **A/B/C/D** ditahan untuk dipilih pengguna. Baris yang dipilih/diedit pengguna ditandai `human_locked` dan tidak ditimpa proses otomatis. |
| **A — Otomatis** | Setujui konvensi + pratinjau suara di awal, lalu terjemah + review berjalan otomatis sampai selesai. Temuan review yang aman diterapkan otomatis dan dicatat; yang tidak bisa diterapkan aman masuk `needs_review`. |
| **B — Batch approval** | Seperti Mode A, tetapi setiap batch ditampilkan sebagai kartu pratinjau dan baru ditulis setelah disetujui. |
| **C — Unattended** | Hanya bisa dimulai setelah pengguna memilih Mode C secara eksplisit dan mengonfirmasi dialog. Explore 100%, konvensi disetujui otomatis, tanpa gerbang manusia; pilihan ragu dan kegagalan validasi dicatat ke `needs_review` beserta decision log, bukan ditebak diam-diam. |

- **Validasi mekanis per batch** sebelum review manusia: jumlah/nomor baris, tipe dialog/narasi, nama konsisten dengan glosarium, sisa kana/kanji di luar pengecualian, tag ruby/kontrol utuh, terjemahan kosong, dan panjang mencurigakan. Temuan ditampilkan terstruktur (klik nomor baris untuk lompat). Kegagalan memicu retry koreksi otomatis terbatas; bila masih gagal di Mode H/B muncul kartu keputusan, di Mode A/C dicatat ke `needs_review`.
- **Review A/B/C/D**: A = salah terjemahan/fakta, B = cacat bahasa target, C = translationese/register/AI slop, D = inkonsistensi lintas baris.
- **Gelombang & resume**: ukuran gelombang dan batch bisa diatur di sidebar Chat. Checkpoint tiap gelombang disimpan di proyek (`harness.completedWaves`), jadi setelah aplikasi ditutup/dibuka lagi, tombol **Lanjutkan** melanjutkan dari gelombang yang belum selesai dan melewati baris yang sudah diterjemahkan/`human_locked`.
- **Jalur copy-paste**: bila tidak ada API key (atau jalur AI diatur ke Copy-paste), setiap panggilan AI menjadi kartu **Tempel hasil** berisi prompt (dengan tombol salin) dan kotak tempel jawaban. Gate tetap sama seperti jalur API.
- **Decision log**: setiap keputusan gate, istilah yang digabung, jawaban pertanyaan, temuan review yang diterapkan/ditolak, dan perubahan skill/MCP tercatat di proyek dan tampil di sidebar Chat.

### Skill Kustom

Pasang skill dari folder lewat **Setting → Skill & MCP → Pasang Skill dari Folder…**. Folder harus berisi `SKILL.md` dengan frontmatter dan isi instruksi; file `scripts/` boleh dideklarasikan sebagai tool.

```markdown
---
name: honorific-jp-id
description: Konvensi honorifik Jepang ke Indonesia
stages: [explore, translate, review] # opsional; default semua tahap
tools:
  - name: check_honorifics
    command: python scripts/check_honorifics.py
    description: Periksa honorifik di terjemahan
    timeout_ms: 12000
    max_output_bytes: 65536
    schema:
      type: object
      properties:
        lines:
          type: array
          items: { type: object }
      required: [lines]
---
Instruksi skill untuk model...
```

- Skill terpasang tampil di tab pengaturan dan bisa **diaktifkan/dinonaktifkan per proyek** (default aktif saat dipasang). Instruksi skill aktif disuntikkan ke prompt tahap yang relevan (`explore` / `translate` / `review`) dalam blok `=== SKILL INSTRUCTIONS: nama === … === END SKILL INSTRUCTIONS: nama ===`.
- Tool skill dipanggil model lewat native function calling saat tahap relevan berjalan. Aturannya: hanya skill aktif proyek; panggilan pertama tiap tool butuh persetujuan pengguna (kartu approval, keputusan dicatat); subprocess berjalan dengan working directory folder kerja proyek (`<app-data>/storage/_skill_work/<projectId>`), timeout dan batas ukuran output; input/output berupa JSON lewat stdin/stdout; setiap pemanggilan dicatat di decision log.
- Di **Android** dan browser/PWA tool kode nonaktif dengan pesan jelas; instruksi teks skill tetap dipakai.
- Skill contoh bawaan `honorific-jp-id` (konvensi honorifik JP→ID + skrip Python `check_honorifics.py`) dipasang otomatis untuk membuktikan mekanismenya. Tool contoh membutuhkan `python` (Python 3) tersedia di PATH desktop.
- **Model keamanan apa adanya**: kode skill adalah kode yang pengguna pasang sendiri. Harness membatasi cara menjalankannya (approval, cwd, timeout, batas output) — **bukan sandbox penuh**; proses berjalan dengan hak akses user yang sama seperti aplikasi.
- **`human_locked` tidak bisa ditimpa proses otomatis.** Baris yang dipilih/diedit pengguna dilewati/ditolak oleh harness, auto-translate, AI Agent, AI Check, mutasi MCP, dan jalur tool skill, dan alasannya dilaporkan.

### MCP Server

CopasTool menyediakan MCP server lokal (stdio) agar agent eksternal seperti Claude Code, Codex, atau OpenCode bisa mengendalikan proyek: membuka proyek, membaca baris + konteks, membaca/mengubah glosarium, menjalankan validasi mekanis, menerapkan terjemahan, menjalankan tahap workflow (`explore`/`translate`/`review`), serta melihat status gelombang dan decision log.

- Centang izin di **Setting → Skill & MCP → Aktifkan izin MCP server lokal**. **Mati secara bawaan**, hanya desktop (Android menampilkan pesan nonaktif). Toggle ini adalah **flag izin**, bukan tombol yang menyalakan server dari GUI.
- Server stdio **diluncurkan oleh klien MCP**, bukan dari aplikasi: klien menjalankan `CopasTool.exe --mcp` sebagai proses **headless tanpa jendela tampil**; stdout khusus JSON-RPC, log ke stderr. Saat diluncurkan, server memeriksa flag izin dari toggle; bila izin mati, server menolak jalan dengan pesan jelas di stderr dan exit non-zero.
- Contoh konfigurasi agent (Claude Code / Codex / OpenCode, format `mcpServers`):

```json
{
  "mcpServers": {
    "copastool": {
      "command": "C:\\Program Files\\CopasTool\\CopasTool.exe",
      "args": ["--mcp"]
    }
  }
}
```

- Tool MCP: `list_projects`, `open_project`, `get_project_info`, `get_lines`, `get_context`, `search_lines`, `get_glossary`, `update_glossary`, `run_validation`, `apply_translations`, `clear_translations`, `run_workflow_stage`, `get_harness_status`, `get_pending_gates`, `get_decision_log`.
- Tool MCP memakai inti yang sama dengan UI/harness (frontend tersembunyi mengeksekusi handler TS yang sama lewat event), bukan jalur logika kedua. Mutasi besar (terapkan banyak baris, hapus, timpa glosarium) melewati diff-preview + persetujuan pengguna dengan ambang yang sama seperti AI Agent internal (**>10 baris**, `PREVIEW_THRESHOLD` di `src/agent-review.ts`), dan baris `human_locked` dilewati/ditolak serta dilaporkan.
- Bukti protokol: `npm run test:mcp` menjalankan `scripts/test-mcp-protocol.mjs` terhadap biner hasil build (`cd src-tauri && cargo build` lebih dulu): memeriksa penolakan saat izin mati, `initialize`, `tools/list`, `tools/call` (`get_project_info`, `list_projects`, tool tak dikenal), stdout murni JSON-RPC, dan log stderr. Logika handler tool MCP diuji di `npm run test:harness`.

### AI Agent
Chat dengan AI yang punya akses langsung ke data proyek. Agent bisa membaca, menganalisis, dan mengubah terjemahan lewat percakapan. Permukaannya adalah halaman **Chat** layar penuh di navigasi utama workspace (tombol **Editor** / **Chat** di toolbar); riwayat percakapan disimpan per proyek dan bisa dibuka lagi dari sidebar Chat.

**Tool baca:**

| Tool | Fungsi |
|---|---|
| `getProjectStats()` | Ringkasan progress, jumlah baris, daftar file |
| `getLines(start, end)` | Teks asli dan terjemahan untuk rentang baris |
| `getContext(line_num, radius)` | Konteks sekitar satu baris, radius 1 sampai 20 |
| `searchLines(query)` | Cari di teks asli, terjemahan, dan nama karakter |
| `getCharacterNames()` | Daftar nama karakter, inkonsistensi ditandai |
| `analyzeQuality(limit)` | Baris belum diterjemahkan, terjemahan terlalu pendek, nama tidak konsisten |
| `getProgressReport()` | Progress per file |
| `getGlossary()` | Glosarium aktif |
| `listSettings()` | Semua setting yang bisa diubah |
| `getMemory(category?)` / `listMemory()` | Memori agent, dengan filter kategori opsional |
| `webSearch(query, source?)` | Cari di Wikipedia, Jisho, VNDB, atau Tavily (butuh API key) |
| `searchVn(query, source?)` | Cari VN/anime lewat VNDB atau AniList |
| `extractGlossary(query, source?)` | Ekstrak glosarium dari karakter VN/anime |

**Tool tulis:**

| Tool | Fungsi |
|---|---|
| `applyTranslations(updates)` | Terapkan terjemahan: `[{num, trans_message, trans_name?}]` |
| `editLine(line_num, fields)` | Edit satu baris |
| `editLines(updates)` | Edit beberapa baris sekaligus |
| `clearTranslations(line_nums)` | Hapus terjemahan baris tertentu |
| `undoLastAction()` / `redoLastAction()` | Batalkan atau kembalikan aksi terakhir |
| `editPrompt(prompt_type, new_prompt)` | Edit prompt translation, glossary, ai_check, atau agent |
| `editGlossary(new_glossary)` | Tulis ulang glosarium |
| `toggleSetting(setting_name, value)` | Ubah setting aplikasi |
| `saveMemory(key, value, category, scope?)` / `deleteMemory(key)` | Kelola memori agent |

**Tool delegasi dan alur kerja:**

| Tool | Fungsi |
|---|---|
| `delegateParallelTranslate(startLine, endLine, instruction?)` | Terjemahkan rentang besar lewat subagent paralel |
| `delegateTranslate(lineNums, instruction?)` | Terjemahkan kumpulan baris tertentu |
| `delegateAnalyze(lineNums, focus?)` | Analisis kualitas terjemahan |
| `delegateGlossaryExtract(queries, source?)` | Ekstrak glosarium dari beberapa VN/anime sekaligus |
| `delegateAgent(task, max_turns?)` | Subagent otonom dengan loop tool sendiri |
| `askUser(question, options?)` | Kartu pertanyaan interaktif; loop agent berhenti sampai dijawab |
| `setPlan(steps)` / `updatePlanStep(step, status)` / `completePlan()` | Checklist rencana yang tampil live di chat |

Mutasi lebih dari 10 baris menampilkan diff-preview dan menunggu konfirmasi.

### Glosarium
Nama karakter, tempat, dan istilah khusus supaya terjemahan konsisten.

- Editor glosarium built-in, dengan preview aktif di workspace.
- Salin seleksi teks ke AI untuk ekstraksi terminologi otomatis.
- Impor nama dari **VNDB** (ID VN) atau **AniList** (ID media).
- Ekstrak nama dari anotasi ruby di EPUB.
- Impor dan ekspor glosarium ke file teks.

### Proofread & Pencarian
- Cari di teks asli maupun terjemahan.
- Opsi regex, case-sensitive, dan exact match.
- Filter cakupan: semua baris, hanya baris terpilih, dan seterusnya.
- Replace All.

### Editor Baris
Klik baris mana pun untuk mengedit nama karakter, teks asli, terjemahan, dan status terjemahan. Di Android editor muncul sebagai panel dari bawah supaya tidak tertutup keyboard.

Spasi di akhir kalimat terjemahan disimpan apa adanya (dipakai untuk mengatur jarak teks di dalam game), dan nama karakter boleh memuat koma, mis. `123. Nino, Menoa, Ichito: halo` tetap terbaca sebagai satu nama saat menempel hasil AI berformat nomor.

### EPUB
- Gambar berdiri sendiri tampil sebagai ilustrasi di antara baris dan tidak menambah nomor baris.
- Gambar yang menyertai paragraf tetap tampil pada baris teksnya.

### Furigana
- Konversi furigana memakai Kuroshiro dan Kuromoji di Web Worker terpisah, jadi UI tidak ikut menunggu saat membaca naskah panjang.
- Format keluaran: Hiragana (default), Katakana, atau Romaji.
- Hasil konversi kanji di-cache, jadi scrolling berulang tidak mengulang perhitungan.

### Seleksi & auto-increment
- Pilih semua, pilih rentang, atau klik manual.
- Setelah terjemahan diterapkan, rentang "Dari - Sampai" otomatis maju dan rentang berikutnya langsung terpilih mengikuti ukuran Batch Translate.
- Undo untuk penerapan terakhir, plus progress bar.

### Pengaturan
- Bahasa sumber dan target.
- Jumlah baris per batch untuk terjemahan, glosarium, dan AI Check.
- Jumlah baris konteks yang ikut disalin ke AI, sebelum dan sesudah.
- Regex filter kustom dengan opsi case-sensitive.
- Tag HTML untuk parsing EPUB.
- Tab **Skill & MCP** untuk memasang/mengaktifkan skill per proyek dan menyalakan MCP server lokal (mati secara bawaan).

### Menu Tools
Menu **Tools** di workspace berisi:
- **Daftar File** dan **Validasi QC**.
- **Text Replacer**: penggantian teks massal di luar alur proofread.

### Penyimpanan
Proyek disimpan di penyimpanan aplikasi: filesystem native kalau berjalan sebagai aplikasi Tauri, atau OPFS kalau berjalan di browser. Proyek bisa di-backup dan dipulihkan lewat file `.copas`; format lama `.cstl` tetap didukung.

Data biner dan aset file disimpan terpisah dari metadata, jadi auto-save tetap ringan dan dashboard tidak perlu memuat seluruh isi proyek.

#### Backup ke folder

Tersedia di Chrome, Edge, Brave, Opera, aplikasi Windows, dan aplikasi Android. Desktop memakai File System Access API, aplikasi Windows memakai dialog pemilih folder native (`tauri-plugin-dialog`), Android memakai izin folder Storage Access Framework. Firefox, Safari, dan browser mobile lain memakai **Backup Semua ZIP**.

**Cara pakai:**
1. Klik **Backup ke Folder** di dashboard, lalu pilih folder.
2. Proyek ditulis sebagai `nama_proyek_backup.copas`, termasuk file EPUB asli dan aset pendukung. Backup berikutnya memperbarui file yang sama.
3. Klik **Pulihkan dari Folder** untuk memilih `.copas`, `.copas.zip`, atau `.cstl`. Pemulihan membuat proyek baru.

**Android:** folder boleh berada di penyimpanan perangkat atau penyedia dokumen seperti Google Drive. Berikan akses saat dialog memintanya.

**Desktop:** browser bisa meminta izin folder lagi setelah dimulai ulang. Pilih **Allow on every visit** kalau opsi itu muncul.

**Sinkron ke cloud:** folder tujuannya folder biasa, jadi bisa diarahkan ke folder milik aplikasi sinkron. Contoh: pilih folder di dalam `Drive saya` milik Google Drive for Desktop, atau jalankan `rclone sync D:\CSTLBackups drive:CSTL` lewat Task Scheduler. Dropbox, OneDrive, dan Syncthing bekerja dengan cara yang sama.

#### Folder simpan backup & export (aplikasi native)

Di aplikasi Windows dan Android, semua backup dan export (Backup, Backup Semua ZIP, Export, ekspor glosarium) ditulis ke satu folder simpan.

- Folder dipilih sekali lewat dialog native, lalu diingat untuk penyimpanan berikutnya.
- Kalau folder sudah tidak bisa ditulis (dipindah atau dihapus), pemilih folder muncul lagi otomatis.
- Di Android, membatalkan pemilihan folder membuat file tetap tersimpan ke folder **Download**.

**Mode "Selalu tanya lokasi simpan":** aktifkan opsi ini di *Pengaturan Dashboard* kalau ingin setiap penyimpanan memunculkan dialog Save As, seperti opsi "Ask where to save each file" di browser. Selama opsi aktif, folder simpan yang tersimpan diabaikan. Membatalkan dialog berarti penyimpanan dibatalkan.

### Shortcut keyboard
Semua pintasan bisa direkam ulang lewat menu **Shortcut Keyboard**.

| Kategori | Aksi | Bawaan |
|---|---|---|
| **Dashboard** | Fokus Kolom Cari Project | `/` |
| **Workspace** | Ekspor Terjemahan | `Alt + E` |
| | Buka Cari & Ganti (Proofread) | `Alt + R` |
| | Buka Tab Glosarium | `Alt + G` |
| | Buka Tab AI Check | `Alt + K` |
| | Buka Plugin & Parser Manager | `Alt + P` |
| | Buka Pengaturan Project | `Alt + S` |
| | Kembali ke Dashboard | `Alt + B` |
| | Buka Daftar Bookmark | `Alt + M` |
| | Jalankan Auto Translate | `Alt + T` |
| **Seleksi & Navigasi** | Pilih Semua Baris | `Alt + A` |
| | Batal Pilih Baris | `Alt + Q` |
| | Pilih Rentang Baris | `Alt + L` |
| | Batch Sebelumnya | `Alt + ↑` |
| | Batch Berikutnya | `Alt + ↓` |
| **Terjemahan & Undo** | Copy untuk AI | `Alt + C` |
| | Fokus Kolom Paste AI | `Alt + V` |
| | Terapkan Terjemahan | `Ctrl + Enter` |
| | Undo Terjemahan | `Alt + Z` |
| | Redo Terjemahan | `Alt + Y` |
| **Plugin** | Perintah Kustom | Didaftarkan plugin sendiri |

Untuk mengubah: buka menu **Shortcut Keyboard**, klik kombinasi pada aksi yang ingin diganti, lalu tekan kombinasi baru. `Backspace` menghapus pintasan, `Reset` mengembalikan ke setelan default.

---

## Tutorial

### Mulai proyek baru
Klik **Buat Project**, isi nama proyek, pilih tipe file yang akan diimpor (JSON atau EPUB), lalu klik **Buka**.

### Impor script
Di workspace, klik **Impor** di toolbar dan pilih file atau folder. Semua baris langsung muncul di tabel. File yang sudah pernah diimpor dilewati otomatis.

### Terjemahan manual (copy-paste)
1. Pilih baris satu per satu, atau pakai **Pilih Range** untuk memilih banyak sekaligus.
2. Klik **Copy Terjemahan**, lalu tempel ke ChatGPT, Gemini, atau AI lain.
3. Setelah AI selesai, salin seluruh responsnya dan tempel ke kotak **Paste Hasil AI**.
4. Klik **Terapkan**. CopasTool mem-parsing hasil dan mengisi terjemahan ke baris yang sesuai.

Kalau hasilnya meleset, klik **Undo**.

### Auto translate via API
1. Klik tombol pengaturan API di pojok kanan bawah workspace (ikon robot).
2. Pilih **Tipe API**: OpenAI Compatible, Gemini, atau Anthropic.
3. Isi **API Key** dan **Model**. Tombol ↻ mengambil daftar model langsung dari API.
4. Atur **RPM** sesuai limit akun, lalu klik **Simpan API**.
5. Pilih baris yang ingin diterjemahkan, klik **Jalankan Auto Translate**.

Untuk model thinking yang mengeluarkan blok `<think>...</think>`, aktifkan **Filter `<think>...</think>`** di pengaturan API.

### Glosarium
Isi glosarium sebelum mulai menerjemahkan banyak baris.
1. Buka tab **Glosarium** di workspace.
2. Ketik nama karakter, tempat, atau istilah khusus di editor.
3. Atau klik **Import VNDB/AniList** dan masukkan ID VN atau media.
4. Glosarium aktif ikut tersalin otomatis setiap kali kamu menyalin teks ke AI.

### AI Agent
1. Buka halaman **Chat** lewat tombol **Chat** di toolbar workspace (halaman penuh di navigasi utama, bukan bubble melayang).
2. Contoh permintaan:
   - *"Terjemahkan baris 1 sampai 10"*: agent mengambil teksnya, menerjemahkan, lalu menerapkan sendiri.
   - *"Cek konsistensi nama karakter"*: agent menganalisis dan melaporkan inkonsistensi.
   - *"Baris mana yang belum diterjemahkan?"*: agent memberi ringkasan progress.
   - *"Cari baris yang ada kata 'sayonara'"*: agent mencari dan menampilkan hasilnya.
3. Semua perubahan bisa di-undo dengan mengetik *"undo"* atau lewat tombol Undo.

### AI Check
1. Pilih baris yang sudah diterjemahkan.
2. Klik **Copy AI Check** untuk menyalin teks asli dan terjemahan dalam format khusus.
3. Tempel ke AI dan minta koreksi.
4. Salin hasilnya, tempel ke kotak **Paste AI Check**, lalu klik **Terapkan Koreksi**.

Yang ikut bekerja saat Auto Check:

- **Confidence scoring**: AI memberi tingkat keyakinan (high/medium/low) per koreksi. Koreksi high confidence (typo, grammar, nama salah, sisa aksara Jepang) diterapkan otomatis, sementara medium dan low masuk antrian review manual di tab AI Check. Opsi **Auto-apply koreksi high confidence** bisa dimatikan supaya semua koreksi direview manual.
- **Sanity gate lokal**: koreksi yang identik dengan teks sekarang dibuang. Rewrite yang mengubah lebih dari 60% token ditandai untuk review dan tidak diterapkan otomatis.
- **Linter lokal**: sisa tanda baca Jepang (。、・〜ー) dan spasi ganda diperbaiki tanpa AI. Sisa aksara CJK dan nama yang melanggar glosarium dikirim sebagai hint ke AI.
- **Konteks dua arah**: selain konteks baris sebelumnya, tersedia konteks baris sesudah dari Dashboard Settings.
- **Format JSON** untuk jalur API, dengan perbaikan JSON otomatis. Plaintext tetap didukung untuk hasil yang ditempel manual.
- **Memori penolakan**: koreksi yang kamu tolak dicatat sebagai entri `REJECTED`, jadi batch berikutnya tidak mengusulkan perubahan yang sama.
- **Deep Check**: dua pass per batch. Pass pertama fokus akurasi makna, pass kedua naturalness.
- Prompt bawaan menganut prinsip minimal edit: AI hanya mengubah bagian yang bermasalah.

### Proofread & replace
Buka tab **Proofread**. Aktifkan **Regex** kalau perlu pola kompleks, centang **Case Sensitive** atau **Exact Match** sesuai kebutuhan, lalu klik **Replace All**.

### Ekspor
Klik **Ekspor** di toolbar. File hasil terjemahan diunduh dalam format aslinya (`.json` atau `.epub`). Untuk format game lain, plugin parser terpasang yang menjalankan `pack()`, termasuk format biner dan arsip multi-file.

Untuk backup proyek beserta seluruh datanya, klik **Backup** di dashboard. File `.copas` bisa dipulihkan kapan pun lewat tombol **Pulihkan**.

---

## Format yang didukung

| Format | Impor | Ekspor | Catatan |
|--------|:-----:|:------:|---------|
| `.json` | ✅ | ✅ | |
| `.epub` | ✅ | ✅ | |
| `.zip` | ✅ | tidak | Berisi banyak file |
| `.copas` / `.cstl` | ✅ | ✅ | Backup proyek; `.cstl` adalah format lama |
| Plugin / Parser | ✅ | ✅ | Format tambahan lewat paket plugin `.zip` |

---

## Keamanan

CopasTool menjalankan seluruh UI di jendela utama; batas kepercayaannya diatur eksplisit.

- **Capability hanya untuk jendela utama.** `src-tauri/capabilities/default.json` hanya berlaku untuk `"windows": ["main"]`. Tidak ada jendela webview tambahan yang memuat halaman pihak ketiga atau overlay.
- **Setiap perintah native memeriksa pemanggilnya.** Command di `src-tauri/src/lib.rs` dan modul native lain menerima parameter `tauri::WebviewWindow` lalu memanggil `ensure_main_window`. Halaman lain tidak bisa menyentuh filesystem meskipun konfigurasi capability diubah.
- **`withGlobalTauri: false`.** `window.__TAURI__` tidak disuntikkan ke setiap webview. Frontend memakai import `@tauri-apps/api` yang di-bundle, dan deteksi runtime memakai `window.__TAURI_INTERNALS__`.
- **Path penyimpanan disanitasi.** `native_save_file`, `native_read_file`, `native_delete_file`, dan `native_list_files` menolak path absolut dan `..`, lalu memastikan target tetap di dalam folder data aplikasi.
- **Penulisan ke folder pilihan user dijaga.** `native_write_file_to`, `native_read_file_from`, dan `native_list_dir` hanya menerima folder absolut yang berasal dari dialog pemilih folder native. Izin `dialog:allow-open` hanya diberikan ke jendela `main`. Nama file disanitasi terhadap `..`, `:`, dan path absolut, dan path hasil harus tetap di dalam folder tersebut.
- **`csp: null` dipertahankan dengan sengaja.** CSP ketat akan membatasi inline style dan script, Web Worker, serta koneksi ke API AI pilihanmu. Batas keamanan sebenarnya ada pada capability dan guard Rust di atas.
- **Tool kode skill bukan sandbox.** Skill adalah kode yang dipasang pengguna sendiri; runner native hanya membatasi cwd, timeout, batas output, dan meminta persetujuan panggilan pertama. Proses berjalan dengan hak akses user yang sama.
- **MCP dimatikan secara bawaan dan dijalankan klien.** Toggle pengaturan hanya menulis flag izin; proses headless `--mcp` memeriksa flag itu saat diluncurkan dan menolak jalan bila mati. Server tidak membuka port jaringan; stdout hanya JSON-RPC dan event tool-call hanya dilayani jendela utama yang tersembunyi. Di Android MCP dan tool kode skill nonaktif.

---

## Stack

TypeScript dan Vite, dikompilasi ke vanilla JS tanpa runtime framework.

- **Tauri v2**: runtime desktop (NSIS dan MSI) dan mobile (APK).
- **@tauri-apps/plugin-clipboard-manager**: clipboard native yang tidak bergantung fokus jendela.
- **@tauri-apps/plugin-dialog**: pemilih folder native untuk folder simpan backup dan export, dipakai di Windows dan Android.
- **Web Worker storage**: `JSON.stringify` dan `JSON.parse` proyek berjalan di thread terpisah, jadi auto-save tidak membuat UI tersendat.
- **Android native bridge**: pemilih folder Storage Access Framework, penyimpanan ke `Download` lewat MediaStore, dan berbagi file.
- **JSZip**: parsing arsip `.zip` dan `.epub`.
- **Kuroshiro + Kuromoji**: konversi furigana.
- **Pako**: kompresi dan dekompresi.
- **OPFS dan IndexedDB**: penyimpanan lokal file dan database proyek.
- **vite-plugin-pwa**: PWA, install ke homescreen, dan cache offline.

---

## Pengembangan & build

### Prasyarat

- **Node.js 20+** dan npm.
- **Rust stable** plus dependensi Tauri.
- Untuk Android: **Android SDK**, **NDK 26.3.11579264**, dan **JDK 17**.

### Perintah

| Perintah | Fungsi |
|----------|--------|
| `npm run dev` | Vite dev server di port 5173 |
| `npm run build` | Type-check (`tsc`) lalu build produksi ke `dist/` |
| `npm run preview` | Pratinjau lokal build produksi |
| `npm run typecheck` | Type-check TypeScript tanpa emit |
| `npm run version:check` | Pastikan semua penanda versi sama dengan `package.json` |
| `npm run test:text` | Test parsing teks tempelan dan pipeline terjemahan |
| `npm run test:furigana` | Test keamanan HTML furigana |
| `npm run test:merge` | Test dependensi build yang dipatch |
| `npm run test:harness` | Test validasi mekanis, sheet, skill, alur Mode H/A/B/C + resume, copy-paste, dan handler tool MCP (AI diberi mock) |
| `npm run test:mcp` | Test protokol MCP headless `--mcp` end-to-end terhadap biner hasil build (gerbang izin, `initialize`, `tools/list`, `tools/call`, stdout murni) |
| `npm run tauri:dev` | Aplikasi desktop Tauri mode dev |
| `npm run tauri:build` | Build installer Windows (NSIS dan MSI) |
| `npm run android:init` | Scaffold Android di `src-tauri/gen/` lalu patch bridge |
| `npm run android:build` | Patch bridge Android lalu build APK |
| `scripts\build-and-install-android.ps1` | Build, align, sign, dan install ke HP lewat ADB |

`src-tauri/gen/` masuk `.gitignore`, jadi **clone baru wajib menjalankan `npm run android:init`** sebelum build Android. Kedua skrip Android di atas sudah memanggil `scripts/patch-android-bridge.mjs`, yang menyalin `AndroidBridge.kt` dari `src-tauri/android/` ke proyek hasil scaffold. Tanpa langkah itu, build akan jalan tetapi bridge native-nya kosong. Build desktop tidak butuh langkah ini.

### Versi aplikasi

`package.json → "version"` adalah satu-satunya sumber kebenaran. Saat build dan dev, `vite.config.ts` menginjeksi versi ke frontend sebagai `__APP_VERSION__` untuk badge dashboard dan status bar.

`npm run version:check` juga menjadi gate pertama di CI. Perintah ini memverifikasi `tauri.conf.json`, `Cargo.toml`, `Cargo.lock`, badge versi README, dan placeholder `__APP_VERSION__` di `index.html`. Untuk menaikkan versi, ubah keempat tempat itu sekaligus lalu jalankan ulang perintahnya.

### CI (`.github/workflows/build-tauri.yml`)

- `version-check`: verifikasi versi, jalankan `npm run test:text`, `npm run test:furigana`, dan `npm run test:merge`, lalu pastikan tag rilis cocok dengan `package.json`.
- `build-windows`: menghasilkan `CopasTool_<version>_x64-setup.exe` (NSIS) dan `CopasTool_<version>_x64_en-US.msi` (MSI).
- `build-android`: menghasilkan APK yang sudah di-align dan di-sign untuk `arm64-v8a`, `armeabi-v7a`, dan `x86_64`. Tiga arsitektur dibangun sebagai APK terpisah, bukan satu APK universal; setiap APK dinamai mengikuti target output Gradle, misalnya `app-arm64-release-unsigned-signed.apk`. Keystore release diambil dari repository secret. Kalau secret tidak tersedia, workflow membuat keystore sementara supaya build tetap hijau, tetapi APK hasilnya tidak bisa memperbarui instalasi CopasTool yang sudah ada.
- `publish-release`: mengunggah `.exe`, `.msi`, dan `.apk` ke GitHub Release saat tag `v*` di-push.

Cache yang dipakai: `Swatinem/rust-cache` untuk job Windows dan Android, `actions/cache` untuk `~/.gradle`, dan cache npm bawaan `actions/setup-node`. NDK tidak di-cache karena runner GitHub sudah menyediakannya.

Kamus Kuromoji di `public/dict/` berukuran sekitar 17 MB. Item ini tetap dibundle ke APK karena dibutuhkan furigana, tetapi tidak di-precache service worker. Pembukaan pertama hanya mengunduh shell aplikasi (sekitar 1 MB), dan kamus masuk cache saat furigana dipakai pertama kali.

---

## Platform & kompatibilitas

**Windows Desktop (native):**
- Windows 10 dan Windows 11, 64-bit.
- Installer tersedia dalam bentuk NSIS (`.exe`) dan Windows Installer (`.msi`).
- Penyimpanan memakai filesystem native tanpa batas kuota browser.

**Android (native):**
- `minSdk` 24, yaitu Android 7.0 (Nougat) ke atas.
- APK dibangun untuk `arm64-v8a`, `armeabi-v7a`, dan `x86_64`.
- Pemilih folder dan backup lewat Storage Access Framework, serta penyimpanan ke koleksi `Download` lewat MediaStore. Pada Android 10 ke atas, MediaStore tidak memerlukan izin storage tambahan.

**Browser dan PWA:**
- Bisa di-install sebagai PWA dengan cache offline.
- Penyimpanan memakai OPFS (`navigator.storage.getDirectory()`) dengan fallback ke IndexedDB.
- Chrome / Edge 102+ (disarankan), Firefox 111+, Safari 15.2+ (memakai fallback IndexedDB).

---

## Kredit

Dibuat oleh [Atho64](https://github.com/atho64), di-fork oleh [LuKazuu](https://github.com/LuKazuu), lalu di-fork balik dan dikembangkan lagi oleh [Atho64](https://github.com/atho64).

---

## Lisensi & atribusi pihak ketiga

CopasTool dirilis di bawah **[MIT License](./LICENSE)**.

Dependensi npm (JSZip, Kuroshiro, Kuromoji, Pako, path-browserify) berlisensi permisif. Kamus furigana memakai Kuromoji dan IPADIC (Apache 2.0 / NAIST). Tidak ada komponen copyleft atau non-komersial yang dibundel maupun dibutuhkan.

Daftar lengkap ada di **[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)**.
