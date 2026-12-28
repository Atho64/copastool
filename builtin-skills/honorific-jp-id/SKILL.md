---
name: honorific-jp-id
description: Konvensi honorifik Jepang ke Indonesia dengan pemeriksa otomatis.
stages: [explore, translate, review]
tools:
  - name: check_honorifics
    command: python scripts/check_honorifics.py
    description: Periksa apakah honorifik Jepang (さん/ちゃん/くん/先輩/先生/様 dll) dipertahankan konsisten di terjemahan.
    timeout_ms: 12000
    max_output_bytes: 65536
    schema:
      type: object
      properties:
        lines:
          type: array
          items:
            type: object
            properties:
              line_num:
                type: number
              source:
                type: string
              translation:
                type: string
            required: [source, translation]
      required: [lines]
---
## Konvensi honorifik JP → ID

- Pertahankan honorifik Jepang dalam bentuk romanisasi yang sudah lazim: `-san`, `-chan`, `-kun`, `-sama`, `-senpai`, `-sensei`, `-dono`, `-shi`. Jangan menerjemahkannya menjadi gelar Indonesia seperti "Tuan", "Nyonya", "Nona", "Kak", atau "Mas" kecuali glosarium proyek atau konvensi yang disetujui menyebutkan lain.
- Sufiks honorifik menempel pada nama tanpa spasi untuk keluarga/nama panggilan: `Spica-chan`, `Mugi-kun`, `Hayakawa-san`. Untuk `senpai`/`sensei` boleh berdiri sendiri atau menempel (`senpai`, `Mugi-senpai`).
- Jangan menghilangkan honorifik dari dialog yang di sumbernya memakai honorifik, dan jangan menambahkannya ke baris sumber yang tidak memilikinya.
- Saat tahap translate/review berjalan, panggil tool `check_honorifics` dengan daftar baris (`line_num`, `source`, `translation`) untuk memeriksa kepatuhan sebelum finalisasi. Tindak lanjuti setiap temuan `honorific_dropped` atau `honorific_added`.
- Kekecualian: bila nama panggilan tanpa honorifik adalah bagian dari glosarium, atau tokoh memang sengaja berubah sapaan (mis. hubungan membaik), catat perubahan itu di catatan cerita, bukan diam-diam.
