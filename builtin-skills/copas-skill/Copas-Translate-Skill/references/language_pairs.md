# Language-Pair Localization Profiles

Primary focus: **Japanese → Indonesian (`ja-id`)**, with dedicated rules for **English → Indonesian (`en-id`)** and **Japanese → English (`ja-en`)**. Saved project prompts (`prompt_header`, `ai_check_prompt`) and confirmed glossaries still govern when present; these profiles fill in defaults and guide human/agent review.

---

## `#ja-id` Japanese → Indonesian (Primary)

### 1. Pronouns & Address Matrix (Speaker × Addressee)
Never impose one global `aku/kamu` or `saya/Anda` pair. Track each speaker-addressee pair in `CATATAN_CERITA.md`:
- **Zero-pronoun preference**: omit subjects/objects when Indonesian reads naturally without them (`食べる？` → `"Mau makan?"`, not `"Apakah kamu mau makan?"`).
- **Intimate / peers / family**: `aku / kamu` or `aku / kau` (or `aku / [nama]`, keeping Japanese kinship forms like `Nii-san`, `Nee-chan`, `Onii-san`, `Onee-chan`, etc. by default unless the user asks for `Kak`/`Bang`/`Dik`). **Strictly forbid `gue / lo / lu / gua / gw / elo / elu`**—never use Jakarta slang pronouns even for rough characters (use `aku / kau` or `aku / kamu` with rougher diction instead), **unless the user explicitly specifies otherwise**.
- **Polite / seniors / workplace / strangers**: `saya / Anda` when formal or polite distance calls for it, or `saya / [nama]-san`, `Sensei`, `Senpai`, or role titles (keep Japanese forms by default unless the user asks to localize to `Pak`/`Bu`/`Kak`/`Mbak`/`Mas`).
- **Period / fantasy / noble**: `aku / engkau`, `hamba / tuan`, or `beta / baginda` only when the worldbuilding explicitly warrants it.
- Do **not** mechanically map `私 → saya`, `僕/俺 → aku`, `お前 → lo/kau`. Japanese pronouns signal speaker persona, while Indonesian pronouns depend on *who is speaking to whom* in that moment.

### 2. Subject, Object, Directionality & Modality
- **Omitted subjects/objects**: resolve *who acts on whom* from context (`context_before`, speaker `name`, scene flow). Never replace an intentional mystery with invented names/gender.
- **Benefactives & passives**: track `-てあげる` (giving favor), `-てもらう` (receiving favor), `-てくれる` (other acts for speaker), adversative passive `-られる` (unwanted event), and causative `-させる` (`membuat/menyuruh`).
- **Epistemic modality**: preserve certainty levels (`〜はずだ` = seharusnya/pasti, `〜わけだ` = pantas saja/artinya, `〜らしい` = katanya/kelihatannya, `〜かもしれない` = mungkin/bisa jadi, `〜つもり` = berniat).

### 3. Particles, Aizuchi & Conversational Idioms
Translate **communicative function**, not dictionary glosses:
- `なるほど`: *"Oh, begitu"*, *"Pantas saja"*, *"Masuk akal"*, *"Jadi begitu..."* — never translate every hit as `"Begitu ya"`.
- `そう / そうですね`: *"Iya"*, *"Benar juga"*, *"Kurasa begitu"*, *"Hmm..."* depending on agreement vs hesitation.
- `ね / よ / よね / な / さ / わ`: express via natural Indonesian phrasing or light spoken particles (`ya`, `kan`, `kok`, `lho`, `nih`, `sih`, `deh`) suited to the character's voice — never attach `-ya/-kan` mechanically to every sentence.
- `お邪魔します` / `いただきます` / `お疲れ様`: localize naturally by situation (*"Permisi"`, *"Selamat makan"`, *"Kerja bagus hari ini"* / *"Terima kasih kerja kerasnya"*).

### 4. Names, Honorifics & Onomatopoeia
- **Hepburn & standalone forms**: keep surname, given name, and nickname distinct in `glossary.locked.json` (`Hayakawa Mugi`, `Hayakawa`, `Mugi`, `Mucchan`). In the speaker `name` field, `trans_name` must always mirror the exact form used in the original `name` (e.g., if `name` is a given name, write the given name—never replace it with the surname/family name, and vice versa). Never guess ambiguous kanji readings; flag unresolved names in `CATATAN_CERITA.md` / `needs_review`.
- **Honorifics & kinship address**: by default, keep/adapt forms of address to match the Japanese original (`Nii-san`, `Nee-chan`, `Onii-san`, `Onee-chan`, `Sensei`, `Senpai`, `-san`, `-kun`, `-chan`, `-sama`, etc.) rather than localizing them into `Bang/Kak/Bu/Pak`, **unless the user explicitly specifies otherwise**. Never mix both policies within the same relationship.
- **Onomatopoeia & SFX (giongo/gitaigo & vocal fillers)**: localize strictly into vivid, genuine Indonesian verbs, adverbs, or native Indonesian vocal cues matching scene emotion/context. **Never** leave raw katakana or import English comic SFX / fillers (`uh/uhh/uhhh`, `uhm`, `erm`, `hng/hngh/ngh/ungh/mmph`, `sniff/snif/sniffle`, `sob`, `sigh`, `gasp`, `gulp`, `groan`, `grunt`, `hmph`, `tch`, `tsk`, `pfft`, `cough`, `pant`, `smirk`, `sweatdrop`, `eek`, `ugh`, `ergh`):
  - **Hesitation / thinking / clearing throat (`えっと`, `うーん`, `うー`, `uhhh`, `uhm`, `erm`)**: `emm...`, `hmm...`, `anu...` (ragu/berpikir), `ehm...` (berdeham), `eh...` / `lho...` (bingung).
  - **Straining / pain / muffled effort (`ぐっ`, `くっ`, `うぅ`, `んっ`, `んっしょ`, `hng`, `hngh`, `mmph`, `groan`, `grunt`)**: `akh!`, `aduh...`, `duh...` (kesakitan/terbentur); `hup!` (angkat beban/tenaga); `mmm...` / `hmm...` (mulut terbungkam/menahan suara); `mengerang tertahan` / `menggeram` (narasi).
  - **Crying vs runny nose (`くすん`, `ぐすっ`, `ひっく`, `ずずっ`, `sniff`, `snif`, `sob`)**: `*hiks*`, `hiks...`, `huu...` / `terisak`, `sesenggukan` (menangis); `srot...`, `*menarik ingus*` (pilek/menyedot ingus); `*membuang ingus*` / `*mengelap hidung*` (meniup tisu `ちーん`).
  - **Sighing / relief / exhaustion (`ふう`, `はあ`, `sigh`)**: `hah...`, `huh...`, `menghela napas`.
  - **Startled / shocked (`あっ`, `ひっ`, `ぎくっ`, `gasp`)**: `hah?!`, `ih!`, `deg`, `tersentak`.
  - **Swallowing / nervous (`ごくり`, `gulp`)**: `glek`, `menelan ludah`.
  - **Scoffing / clicking tongue (`ふん`, `ちっ`, `hmph`, `tch`, `tsk`, `pfft`)**: `cih`, `heh`, `ck` / `decaknya`, `mendengus`.
  - **Coughing (`ごほん`, `げほっ`, `cough`)**: `uhuk`, `ehm`, `terbatuk`.
  - **Panting (`はぁはぁ`, `ぜぇぜぇ`, `pant`)**: `hah... hah...`, `hh... hh...`, `terengah-engah`.
  - **Heartbeat / silence (`ドキドキ`, `シーン`)**: `dag-dig-dug` / `deg-degan` / `berdebar kencang`; `hening...` / `sunyi seketika`; `ニヤリ` → `menyeringai`.

### 5. Natural Indonesian Syntax & Anti-Slop Prose
- **Spoken dialogue vs narration**: dialogue must breathe like real speech (natural phrasing, contractions where appropriate, realistic hesitations `...`); narration should flow smoothly with varied sentence length instead of stiffening into bureaucratic prose.
- **Plain, accessible wording**: write in clear, everyday Indonesian that general readers grasp immediately. Avoid obscure, archaic, overly bookish, or stiff dictionary words when natural common phrasing fits the character and scene.
- **Avoid mechanical calques & AI-slop tells** (see [antislop_prose.md](antislop_prose.md)): do not spam `telah`, `sedang`, `adalah`, `merupakan`, `oleh karena itu`, `dengan demikian`, bureaucratic connectors (`kendati demikian`, `sehubungan dengan itu`, `dalam rangka`, `guna`), `yang mana` / `di mana` relative calques (`rumah di mana dia tinggal` → `rumah tempat dia tinggal`), or triple `yang` relative chains. Replace stiff formal defaults with everyday words (`memanfaatkan` → `gunakan`/`pakai`, `melaksanakan` → `lakukan`, `memperoleh` → `dapat`, `memfasilitasi` → `bantu`). Avoid contrast/dichotomy formulas (`bukan sekadar X, melainkan Y`, `bukan X, justru Y`, `ini bukan soal X, ini soal Y`, `menjadi salah satu`), interpretive/melodramatic trailing tack-ons (`..., menandakan tekadnya...`), artificial staccato drama or anaphora stacks, synonym cycling (`pemuda itu` / `sosok tersebut` / `figur itu`), nominalized verbs (`melakukan pengamatan`), actorless passive / unwarranted personification, scare quotes, all-caps clauses, exclamation stacking, and AI purple prose (`menyulam`, `saksi bisu`, `permadani`, `resonansi`). Never invent drama not in the source, and do not over-sterilize genuine character quirks.
- **Minimize em dashes, diacritics & curly quotes**: replace `。` → `.`, `、`, → `,`, `！？` → `!?`, fullwidth spaces `\u3000` → regular spaces or clean removal. Normally use plain straight quotes `"..."` and `'...'` (avoid curly quotes `“ ”` / `‘ ’` unless the VN explicitly uses curly quotes or `kagikakko` `「...」`). **Minimize em dashes (`—` / ` -- `)**: rewrite with `.`, `,`, `...`, `:`, or natural rephrasing instead of just swapping symbols (and avoid shifting into `:` or `;` spam), reserving `—` only for abrupt mid-word/mid-sentence speech cut-offs from the source. **Reduce diacritics**: stick to plain ASCII Latin (`kafe`, `klise`, `naif`, `Tokyo`, `shojo`, avoiding `é`, `è`, `ê`, `ü`, `ñ`, `ā`, `ō`, `ū`) unless a locked glossary entry explicitly requires one and the target engine supports it.

### 6. Cultural Restraint & Deity Terms
- **Avoid excessive local wisdom ("kearifan lokal")**: keep expressions neutral and faithful to the source world. Do NOT inject heavy Indonesian religious idioms or regional proverbs (`Astaghfirullah`, `Alhamdulillah`, `Masya Allah`, `Insya Allah`, `Ya Allah`, `Gusti`, `amit-amit jabang bayi`) into Japanese or fantasy scenes.
- **Prefer `"dewa"` over real-world God names**: for `神`, `神様`, `神々`, or `女神`, prefer `"dewa"` / `"para dewa"` / `"dewi"` rather than `"Tuhan"`, `"Allah"`, `"Sang Pencipta"`, or `"Tuhan Yang Maha Esa"` unless the source explicitly depicts a real-world monotheistic religion or church context.
- **Neutral casual exclamations**: render `助かった`, `神様！`, or shock/relief neutrally (`"Syukurlah!"`, `"Untung saja!"`, `"Astaga!"`, `"Ya ampun!"`, or `"Demi para dewa!"` in fantasy).
  - Bad: `"Alhamdulillah, kita selamat! Jika Tuhan memang ada, tolong kabulkan doaku."`
  - Good: `"Syukurlah, kita selamat! Jika para dewa memang ada, tolong kabulkan doaku."`

### 7. Ruby Text / Furigana Handling (Universal `<ruby>Teks<rt>Ruby</rt></ruby>` & Engine Fallback)
- **Universal canonical format (recommended for VNTP JSON / `.copas`)**: normalize engine-specific ruby to **`<ruby>Teks<rt>Ruby</rt></ruby>`** on extraction via `copas_reverse.ruby normalize --engine <eng>`, and convert kept explanatory ruby back to engine syntax on backfill via `copas_reverse.ruby denormalize` (see `Copas-Reverse-Skill/references/guides/ruby_normalization.md`).
- **Phonetic furigana (kanji reading aid)**: use ONLY as a reference to confirm exact kanji pronunciation (especially character/place names and rare kanji), then **strip all ruby markup** from the final translation (`<ruby>騎士<rt>きし</rt></ruby>` → `ksatria`, `<ruby>速川<rt>はやかわ</rt></ruby>` → `Hayakawa`, `<ruby>異世界<rt>いせかい</rt></ruby>` → `dunia lain`).
- **Explanatory / semantic / double-meaning ruby (ateji, gikun, gloss, pun, subtext)**: **preserve the ruby** in the canonical `<ruby>Teks<rt>Ruby</rt></ruby>` format (or the source engine's exact syntax when translating directly from an un-normalized `.copas` backup), translating both base text and gloss naturally (`<ruby>強敵<rt>とも</rt></ruby>` → `<ruby>rival<rt>sahabat</rt></ruby>`, `<ruby>魔法<rt>システム</rt></ruby>` → `<ruby>sihir<rt>Sistem</rt></ruby>`, `<ruby>地球<rt>ほし</rt></ruby>` → `<ruby>Bumi<rt>planet</rt></ruby>`).
- **Direct un-normalized backups**: also recognize raw engine formats — AdvHD (`{Teks:Ruby}`), Artemis `.lua` (`[ruby text="Ruby"]Teks[/ruby]`), BGI/Ethornell (`<RRuby>Teks</R>`), CatSystem2 (`[Teks/Ruby]`), Circus (`｛Ruby／Teks｝`, reversed!), Kirikiri `.scn` (`[Ruby, N]Teks`, recompute `N`), Kirikiri `.ks` (`[ruby text="Ruby"]Teks` / Hibiki `[Teks'Ruby]` — **never** confuse bare `[r]` line break!), NeXAS (`@rTeks@Ruby@`), Siglus/`siglus-ssu` (`ruby("Ruby")Teksruby`), Ren'Py (`{rb}Teks{/rb}{rt}Ruby{/rt}`), LucaSystem (`$[Teks$/Ruby$]`), RPG Maker (`\r[Teks,Ruby]`), Aozora (`｜Teks《Ruby》`).

---

## `#en-id` English → Indonesian

### 1. Tense & Aspect Restraint
- Indonesian marks tense by context and time adverbs, not verb inflection. Avoid translating every English past/progressive/future verb with `telah`, `sudah`, `sedang`, `akan`.
- Keep temporal markers only when contrast or completion matters (`already` → `sudah`, `used to` → `dulu`).

### 2. Structural Calques to Rewrite
- **Passive bloat**: `"The door was opened by him"` → `"Dia membuka pintu itu"` or `"Dibukanya pintu itu"`, not `"Pintu itu dibuka olehnya"`.
- **Abstract nominalizations**: `"the arrival of the train"` → `"kereta itu tiba"` rather than `"kedatangan kereta itu"`.
- **Existential & cleft clutter**: `"There was a cold feeling in her chest"` → `"Dada terasa dingin"` instead of `"Ada sebuah perasaan dingin..."`.
- **Excessive `yang` chains**: split or recast multi-clause English modifiers so each sentence stays crisp.

### 3. Idioms, Phrasal Verbs, Cultural Restraint & Anti-Slop
- Translate idioms and phrasal verbs by intent (`turned on her heel` → `langsung berbalik`, `rule out` → `mengesampingkan`, `So?` → `Memangnya kenapa?`).
- **Avoid excessive local wisdom & God-name over-localization**: keep natural, neutral Indonesian fitting the source setting—avoid heavy religious/local idioms (`Astaghfirullah`, `Alhamdulillah`, `Masya Allah`, `Ya Allah`, `Gusti`). Render `god`/`gods`/`goddess` as **`"dewa"` / `"para dewa"` / `"dewi"`** in fantasy/polytheistic/general contexts rather than `"Tuhan"` or real-world God names (reserve `"Tuhan"` only for explicit monotheistic contexts); localize casual `Oh my God!` / `Thank God!` neutrally (`Astaga!`, `Ya ampun!`, `Syukurlah!`).
- **Minimize em dashes (`—`), diacritics, curly quotes & AI slop** (see [antislop_prose.md](antislop_prose.md)): convert English em-dash asides/connectors into `.`, `,`, `...`, `:`, or natural Indonesian clauses rather than carrying `—` over mechanically (and avoid colon/semicolon spikes); normally use straight quotes `"..."` / `'...'` (avoid `“ ”` / `‘ ’` unless project policy specifies otherwise); use plain ASCII Latin without diacritics (`kafe`, `klise`, `naif`); avoid `yang mana`/`di mana` relative calques, bureaucratic inflation (`memanfaatkan`/`melaksanakan`/`kendati demikian`), `bukan sekadar X melainkan Y`, trailing interpretive tack-ons, fake staccato, synonym cycling, scare quotes, and exclamation stacking while preserving genuine author/character voice.
- Disambiguate `you`, `brother/sister`, `uncle/aunt`, `captain/doctor` using scene context and `CATATAN_CERITA.md` (`kakak/adik`, `abang/mbak`, `om/tante`, `kapten/dokter`).
- **SFX, vocal fillers & stage cues**: never leave English sounds/fillers untranslated (`uhh/uhhh`, `uhm`, `erm`, `sniff/snif`, `sob`, `sigh`, `gasp`, `gulp`, `groan`, `hmph`, `tch`, `cough`, `pant`, `smirk`). Adapt by context into Indonesian (`emm...`/`ehm...`/`hmm...`/`anu...`, `*hiks*`/`hiks...`/`terisak`/`sesenggukan`, `hah...`/`menghela napas`, `deg`/`tersentak`, `glek`, `uhuk`, `cih`/`ck`, `terengah-engah`, `menyeringai`).
- Keep proper nouns, ship/organization names, and glossary `keep_source` entries exact (`verify` & `scan` enforce Latin boundary integrity).

---

## `#ja-en` Japanese → English

### 1. Omitted Subjects & Coreference
- Restore implied subjects/objects cleanly (`I`, `you`, `he`, `she`, `it`, `we`, `they`) from scene context without repeating full names awkwardly across consecutive lines.
- Check `-てあげる/-てもらう/-てくれる` and passive/causative roles so who benefits or suffers is never reversed.

### 2. Natural Dialogue, Register & Tense
- Match Japanese speech register (`keigo`, rough `ore/temee`, timid `ano...`, refined `desu wa`) with natural English word choice, sentence rhythm, and contractions — never stiff literalisms (`"As expected of..."`, `"It cannot be helped"`, `"What do you mean by that?"` when `"Wait, what?"` or `"Just as I thought"` fits the voice).
- Keep narrative tense consistent across scenes (literary past tense is standard for VN narration unless the brief specifies present tense).

### 3. Names, Honorifics & Onomatopoeia
- Apply the project's honorific policy consistently (`-san/-kun/-chan/-sama/-senpai/-sensei` kept vs localized to `Mr./Ms./Senior/Miss`).
- Translate Japanese punctuation (`。` → `.`, `、`, → `,`, `「」` → `"..."` unless `kagikakko` requested). Minimize em dashes (`—` / ` -- `) in favor of `.`, `,`, `...`, `:`, or rephrasing (reserve `—` only for abrupt mid-speech cut-offs), and avoid unnecessary diacritics/macrons (`Tokyo`, `shojo`, `cafe`) unless locked in the glossary. Follow [antislop_prose.md](antislop_prose.md) to avoid AI prose tells (`It's not just X, it's Y`, trailing `-ing` verdicts, staccato stacks, synonym cycling) without over-sterilizing character voice.
- Render Japanese onomatopoeia via natural English verbs, adverbs, or established English sound effects (`ドキドキ` → `pounding` / `*thump-thump*`, `ざわざわ` → `murmuring`).
- **Ruby / furigana**: treat phonetic kanji readings (`<ruby>/<rt>`, `[ruby ...]`, `{base/reading}`, `\r[base,reading]`, `$[base$/reading$]`, `｜base《reading》`) as pronunciation reference only and omit them in the final English output; preserve semantic/explanatory double-meaning ruby (ateji/gikun/gloss) using the source engine's exact ruby syntax.
