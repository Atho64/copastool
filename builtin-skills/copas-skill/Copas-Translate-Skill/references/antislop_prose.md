# Anti-AI-Slop Prose Guide (VN & Book Localization)

Adapted for visual novel and fiction localization (`ja-id`, `en-id`, `ja-en`). Use alongside `translation_rules.md`, `language_pairs.md`, and `review_taxonomy.md`.

Two governing principles apply everywhere below:
1. **Never invent facts or drama.** Do not add sensory detail, emotional verdicts, or explanations that are not in the source line.
2. **Do not over-sterilize.** Scrubbing AI tells is only half the work. Flat, flavorless prose reads as machine-made too. Preserve each character's real voice, pacing, quirks, and deliberate imperfections from the source.

---

## 1. Punctuation & Typography

### Minimize Em Dashes (`—`) & Watch Out for Successors
- **Tell:** using `—` (or spaced ` — ` / `--`) as an all-purpose pause, aside, or connector in narration and dialogue.
- **Why it reads as AI:** em-dash saturation is one of the strongest machine-writing tells.
- **Fix (in rough order of preference):** replace with a period (`.`), a comma (`,`), an ellipsis (`...`) for spoken hesitation or trailing off, a colon (`:`), parentheses `(...)` for a true aside, or **restructure the sentence**.
- **Remediation discipline:** do not merely swap `—` for `,` while leaving a stiff sentence intact, and do not migrate the habit into **em-dash successors** such as colon-elaboration spam (`Intinya: X. Hasilnya: Y.`) or sudden spikes of semicolons (`;`). Rewrite the sentence so it flows naturally.
- **Before:** `Pintu itu — yang sudah lama terkunci — perlahan terbuka, menampakkan lorong gelap.`
- **After:** `Pintu yang sudah lama terkunci itu perlahan terbuka, menampakkan lorong gelap.`
- **Before:** `Aku tidak bermaksud begitu — hanya saja, waktunya kurang tepat.`
- **After:** `Aku tidak bermaksud begitu... Hanya saja, waktunya kurang tepat.`
- **Allowed narrow use:** abrupt mid-word or mid-sentence speech cut-offs explicitly present in the source (`「待って、それ──」` -> `"Tunggu, itu--"` or `"Tunggu, itu—"`), or when the user's explicit style guide asks for it.

### Plain Straight Quotes Default (`"..."` / `'...'`)
- **Tell:** curly/smart quotes (`“ ”` / `‘ ’`) creeping in as copy-paste artifacts when the VN uses standard straight ASCII quotes.
- **Fix:** normally use plain straight quotes `"..."` and `'...'` (unless the specific VN explicitly uses Japanese `「...」` / `『...』` or curly quotes by project policy). Also safer for classic CP932/Shift-JIS game fonts.

### Reduce Diacritics (Plain ASCII Latin)
- **Tell:** accented letters or macrons (`é`, `è`, `ê`, `ü`, `ñ`, `ā`, `ō`, `ū`) in Indonesian loanwords or Japanese romaji (`kafé`, `klisé`, `resumé`, `naïf`, `Tōkyō`, `shōjo`).
- **Fix:** write standard plain ASCII Latin (`kafe`, `klise`, `resume`, `naif`, `Tokyo`, `shojo`). This matches everyday Indonesian orthography and avoids missing glyphs (tofu/boxes) or CP932 encoding errors in VN engines.
- **Exception:** keep a diacritic only when a locked glossary entry or explicit proper noun requires it and the target engine supports it.

---

## 2. Prose & Rhythm Patterns (AI Slop Tells)

### Contrast Framing, False Dichotomy & Elevation Formulas
- **Tell:** `"Bukan sekadar X, melainkan Y"`, `"Tidak hanya X, tetapi juga Y"`, `"Bukan X, justru Y"`, `"Ini bukan soal X, ini soal Y"`, `"Pertanyaannya bukan X, melainkan Y"`, `"It's not just X, it's Y"`, false elevation (`"menjadi salah satu..."` when a direct statement fits), or clipped tag-ons (`"tanpa ragu"`, `"tanpa basa-basi"`) inserted when the source simply states Y.
- **Before:** `Ruangan itu bukan sekadar gelap, melainkan dipenuhi kesunyian yang mencekam.`
- **After:** `Ruangan itu gelap dan sunyi sekali.`
- **Before:** `Ini bukan soal menang atau kalah, melainkan soal harga diri.` (when source simply says "Harga diriku dipertaruhkan")
- **After:** `Harga diriku dipertaruhkan di sini.`

### Indonesian Relative Calques (`yang mana` / `di mana`)
- **Tell:** English/bureaucratic relative-clause calques in Indonesian narration or dialogue: `"rumah di mana dia tinggal"`, `"hal yang mana membuat kami ragu"`, `"saat di mana semuanya berubah"`.
- **Fix:** use `"tempat"`, `"ketika"`, `"saat"`, or plain `"yang"` (keep `di mana` / `yang mana` only as actual question words: `"Di mana dia?"`, `"Yang mana yang kamu pilih?"`).
- **Before:** `Itu adalah taman di mana kami pertama kali bertemu, yang mana kini sudah ditutup.`
- **After:** `Itu taman tempat kami pertama kali bertemu, dan kini sudah ditutup.`

### Participial / Interpretive Tack-Ons
- **Tell:** ending a plain descriptive sentence with a trailing clause that adds melodrama or an unstated verdict (`"..., menandakan tekadnya yang tak tergoyahkan."`, `"..., seolah menegaskan betapa pentingnya momen itu."`, `"..., highlighting her quiet resolve."`).
- **Before:** `Dia mengepalkan tangannya erat-erat, menandakan tekadnya yang tak tergoyahkan untuk melangkah maju.`
- **After:** `Dia mengepalkan tangannya erat-erat.` (Keep the extra clause only if the source actually states it.)

### Staccato Drama & Anaphora Stacks
- **Tell:** chopping normal source prose into theatrical fragments (`"Sunyi. Gelap. Kosong."`) or repeating the same sentence starter three times in a row (`"Dia berhenti. Dia menoleh. Dia tersenyum."`) when the source flows normally.
- **Before:** `Angin berhenti bertiup. Tidak ada suara. Tidak ada gerakan. Tidak ada siapa-siapa.`
- **After:** `Angin berhenti bertiup, dan tak ada suara ataupun gerakan di sekitar kami.`
- **Not a ban:** keep one short punchy sentence or genuine fragmentation when the source itself uses deliberate staccato for shock or rhythm.

### Aphorism Formulas & Mic-Drop Closers
- **Tell:** turning ordinary lines into fake-profound epigrams (`"Keheningan adalah bahasa dari..."`, `"Karena pada akhirnya, ..."`, `"Dan saat itulah segalanya berubah."`).
- **Before:** `Dia tersenyum kecil. Karena pada akhirnya, kenangan memang tidak pernah benar-benar pergi.`
- **After:** `Dia tersenyum kecil. Kenangan itu memang belum hilang.`

### Synonym Cycling
- **Tell:** swapping labels mechanically across consecutive lines just to avoid repeating a plain word (`"pemuda itu"` -> `"sosok tersebut"` -> `"pria muda itu"` -> `"figur di hadapanku"`).
- **Fix:** repeat the clearest natural word, name, or pronoun (`dia`, `Mugi`, or zero-pronoun in Indonesian) the way human fiction writers do.

### Nominalized Verbs & Copula Avoidance
- **Tell:** propping up an action noun with a weak verb (`"melakukan pengamatan terhadap"`, `"memberikan bantuan kepada"`, `"mengambil keputusan untuk"`) or replacing plain `adalah`/direct verbs with ceremonial substitutes (`"berfungsi sebagai"`, `"menjadi saksi bisu"`, `"berdiri sebagai"`).
- **Before:** `Gedung tua itu berdiri sebagai saksi bisu, sementara kami melakukan pemeriksaan terhadap setiap sudutnya.`
- **After:** `Kami memeriksa setiap sudut gedung tua itu.`

### Actorless Passive & Unwarranted Personification
- **Tell:** hiding a known character behind passive voice (`"Keputusan pun diambil untuk pergi"`) or giving abstractions a human mind (`"Keheningan itu seolah memahami perasaanku"`, `"Udara malam memutuskan untuk..."`) when the source did not personify them.
- **Fix:** name the actor (`"Kami memutuskan untuk pergi"`) and stick to concrete description unless the source itself is poetic/personifying.

### Inflated Formal/Bureaucratic Wording, Melodrama & Filler Adverbs
- **Tell:**
  - **Formal/Latinate inflation** where plain everyday Indonesian fits better: `memanfaatkan` -> `gunakan`/`pakai`, `melaksanakan` -> `lakukan`, `mengimplementasikan` -> `terapkan`, `memperoleh` -> `dapat`, `memfasilitasi` -> `bantu`, `mengoptimalkan` -> `perbaiki`, `krusial` -> `penting`.
  - **Bureaucratic connectors & padding:** `kendati demikian`, `terlepas dari hal tersebut`, `sehubungan dengan itu`, `berkenaan dengan`, `dalam rangka`, `guna mewujudkan`, `tidak dapat dipungkiri`, `selain itu / di sisi lain / oleh karena itu / dengan demikian` stacked back to back.
  - **Purple AI melodrama & significance clichés:** `menyulam`, `permadani`, `saksi bisu`, `menyelami`, `resonansi`, `bergema dalam jiwa`, `memainkan peran krusial`, `meninggalkan jejak yang tak terhapus`.
  - **Empty filler adverbs & stacked hedges:** `pada dasarnya`, `pada hakikatnya`, `sejatinya`, `nyatanya`, `secara signifikan`, `untuk dapat`, `dikarenakan fakta bahwa`, `mungkin saja bisa jadi`, `sepertinya agak sedikit`. Test: remove the adverb; if the line keeps the same meaning and emotion, drop it (keep genuine character intensifiers like `sungguh` or `benar-benar` when the source emphasizes them).
- **Fix:** match the source's actual intensity with clear, direct everyday words and short natural connectors (`dan`, `tapi`, `jadi`, `padahal`).

### Rhythm & Cadence Uniformity (Burstiness)
- **Tell:** every narration sentence locked into the same mid-length metronomic cadence (18–24 words) line after line.
- **Fix:** let prose breathe naturally by mixing crisp short sentences (3–8 words) with longer flowing ones matching the scene's pace.

### Scare Quotes, All-Caps & Exclamation Stacking
- **Tell:** putting ordinary words in quotation marks for fake irony/emphasis (`"perasaan"`, `"solusi"`), shouting whole clauses in ALL CAPS (`"KITA HARUS PERGI SEKARANG"`), or putting `!` on neutral lines sentence after sentence.
- **Fix:** keep quotes for actual dialogue, titles, or source-intended quotes; write urgency into word choice and pacing; reserve `!` and rare caps for genuine shouts matching the source.

---

## 3. What NOT to Flag (Preserve Human & Character Voice)

Look for **clusters of tells**, not isolated occurrences. Do not flatten legitimate literary or character style:
- **Source-faithful quirks:** a dramatic chuunibyou character, pompous noble, or archaic shrine maiden *should* sound theatrical or archaic when the source does.
- **Mixed casual and formal registers** when a character's voice genuinely shifts by mood or addressee.
- **One short emphatic sentence** or deliberate repetition that mirrors the source's cadence.
- **Natural variety in sentence length:** good fiction alternates crisp short lines with longer flowing sentences instead of locking into an even mid-length rhythm.
- **Concrete, specific source detail** and unresolved emotional tension (do not smooth messy human feelings into tidy AI moralizing).

---

## 4. Quick Self-Audit (Draft -> Audit -> Final)

Before finalizing a translated batch or review pass, mentally read key lines aloud and check:
1. **What here sounds like AI or translated prose?** Look for clusters of em dashes (or `:`/`;` spikes), `bukan sekadar X melainkan Y`, `yang mana`/`di mana` calques, trailing melodrama, or stiff `telah/adalah/yang`.
2. **Did I add anything not in the source?** Strip invented verdicts, filler, and unprompted dramatization.
3. **Typography check:** Are em dashes minimal, diacritics avoided, and quotes normalized to straight `""`/`''` (unless the VN policy uses otherwise)?
