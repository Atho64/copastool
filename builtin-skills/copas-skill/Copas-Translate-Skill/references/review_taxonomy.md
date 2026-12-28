# Defect Taxonomy (A–E) & Translationese Checklist

Standard reference for **Blind Reader**, **Reviewer**, **Challenger**, and **Consistency Auditor**. Every finding belongs to **A, B, C, or D**. **E (Redline)** is a forbidden zone: any edit touching an E-redline without a valid waiver is rejected.

---

## Class A — Mistranslation / Factual Error (Severity 3, occasionally 2)

Source meaning is wrong, inverted, or omitted. **Must cite `source_evidence`**. Common causes:

| Cause | Pair | Bad → Good Example |
|---|---|---|
| Omitted subject / reversed agent (`誰が誰に`) | `ja-id` | `助けてもらった` → *"Aku menolongnya"* → *"Dia menolongku"* |
| Negation / rhetorical question flipped | `ja-id` / `en-id` | `知らん顔するな` → *"Jangan pura-pura tidak tahu"* (not *"Dia tidak tahu"*); `So?` → *"Ya?"* → *"Memangnya kenapa?"* |
| Epistemic modality error | `ja-id` / `ja-en` | `来るはずだ` → *"Dia pasti sudah datang"* → *"Seharusnya dia datang"* |
| `-てあげる/-てもらう/-てくれる` mix-up | `ja-id` / `ja-en` | `買ってあげた` → *"Aku dibelikan"* → *"Aku membelikannya"* |
| Idiom / phrasal verb literalized | `en-id` | `turned on her heel` → *"berbalik di tumitnya"* → *"langsung berbalik pergi"* |
| Pronoun antecedent mismatch | `en-id` / `ja-id` | `I've got her` (referring to a ship) → *"Aku menangkapnya (perempuan)"* → *"Kapalnya sudah kudapat"* |
| Dropped modifier / clause / quantifier | all | `one of the old classrooms` → *"ruang kelas tua"* (missing *"salah satu"*) |
| Knowledge boundary leak | all | Making a speaker refer to a secret only revealed in `context_after` |

---

## Class B — Target-Language Defect (Severity 3 or 2)

Broken, ungrammatical, or non-idiomatic target text even without looking at the source:

| Defect | Pair | Bad → Good |
|---|---|---|
| Non-word / malformed affixation | `ja-id` / `en-id` | `mengambilkan` vs `mengambil`; `ketidakpercayaan yang nyata` → `sulit dipercaya`; typo / broken morphology |
| Wrong lexical collocation | `ja-id` / `en-id` | `membuka saluran komunikasi menuju markas` → `hubungi markas`; `mengambil keputusan sekejap` → `langsung memutuskan` |
| Unnatural register clash in same utterance | `ja-id` / `en-id` | Mixing `saya` + `lo` in one normal line without ironic intent |
| Broken English grammar / tense flip | `ja-en` | Mid-narration jump from past to present without scene shift |
| Missing syntactic argument | all | Incomplete clause (`Dia berlari ke lantai bawah sistem...` missing verb/preposition) |
| Leaked kana/kanji or JP punctuation | `ja-id` / `ja-en` | `。`, `、`, `！`, stray `っ`, `ー`, leftover phonetic ruby markup (`<ruby>ksatria<rt>きし</rt></ruby>`), or untranslated kanji in Latin output |
| Broken / dropped semantic ruby | `ja-id` / `ja-en` | Unbalanced ruby tags (`<ruby>rival<rt>sahabat</ruby>`) or dropping an intentional explanatory/ateji double-meaning ruby (`強敵《とも》`) instead of keeping the engine's ruby syntax |
| English comic/vocal SFX residue | `ja-id` / `en-id` | `Uhhh...`, `Hngh!`/`Hng...`, `*snif*`/`*sniff*`, `*sigh*`, `*gasp*`, `hmph`, `tch` → `Emm...`/`Hmm...`, `Akh!`/`Aduh...`/`Hup!`/`Mmm...`, `*hiks*`/`srot...`, `hah...`, `deg`, `cih`/`ck` |

---

## Class C — Translationese, Cultural Register & AI Slop (Severity 2 or 1; Reviewer reports Sev ≥ 2)

Target text is grammatically valid, but reads stiffly like translated source syntax or recognizable AI-generated prose (see [antislop_prose.md](antislop_prose.md) for before/after examples). Check all 20 symptoms:

| # | Symptom | Example (`ja-id` / `en-id` / `ja-en`) → Fix |
|---|---|---|
| 1 | **Source word-order calque** | `为了.../Untuk melakukan X, dia pun...` when natural ID says `Dia ... demi ...` |
| 2 | **Tense-marker spam (`telah/sedang/akan`)** | `Dia telah berjalan menuju pintu dan telah membukanya` → `Dia berjalan ke pintu dan membukanya` |
| 3 | **`adalah / merupakan` & copula avoidance** | `Itu adalah hal yang merupakan kesalahan` / `berdiri sebagai saksi bisu` → `Itu kesalahan besar` / plain direct verb |
| 4 | **`yang` chains (≥3) & `yang mana`/`di mana` calques** | `Pria yang berdiri di dekat pintu yang menuju ke ruangan yang gelap itu` / `rumah di mana dia tinggal` / `hal yang mana membuat` → `Pria di dekat pintu ruang gelap itu` / `rumah tempat dia tinggal` / `hal yang membuat` |
| 5 | **Unnatural / actorless passive (`di-... oleh`)** | `Pesan itu dibaca olehnya` / `Keputusan pun diambil` → `Dia membaca pesan itu` / `Kami memutuskan` |
| 6 | **Abstract nominalization** | `Melakukan pengamatan terhadap pergerakan musuh` → `Mengamati gerak-gerik musuh` |
| 7 | **Existential `Ada sebuah...` / `Terdapat...`** | `Ada sebuah senyum tipis di wajahnya` → `Senyum tipis tersungging di bibirnya` |
| 8 | **Mechanical particle / aizuchi mapping** | Every `なるほど` → `Begitu ya`, every `ね` → `, ya`, every `そう` → `Begitu` |
| 9 | **Pronoun overuse (`aku/kamu/saya/Anda/dia`)** | Repeating `aku`/`kamu` in every short reply where Indonesian omits pronouns naturally |
| 10 | **Connector & filler bloat (`oleh karena itu / kendati demikian / pada hakikatnya`)** | Casual VN monologue using `Oleh karena itu, kendati demikian, pada dasarnya aku memutuskan...` / `tidak dapat dipungkiri` → `Jadi aku memutuskan...` |
| 11 | **Register / scene mismatch** | Stiff formal Indonesian in a panicked shout or casual banter (`Mohon Anda berhenti!` → `Berhenti!`) |
| 12 | **Stiff JP→EN calques** | `"As expected of Senpai!"`, `"It can't be helped"`, `"What do you mean by that?"` → natural English phrasing |
| 13 | **Wordy battle / UI / command lines** | `"Open a communication channel to headquarters!"` → `"Patch me through to HQ!"` / `"Hubungi markas!"` |
| 14 | **Obscure, inflated formal, or AI-melodramatic diction** | Rare bookish words (`menginsafi`, `bersabda`), stiff formal inflation (`memanfaatkan`→`pakai/gunakan`, `melaksanakan`→`lakukan`, `memperoleh`→`dapat`, `memfasilitasi`→`bantu`), or purple AI filler (`menyulam`, `permadani`, `saksi bisu`, `resonansi jiwa`) on plain source lines |
| 15 | **Em-dash (`—`), successor (`:`/`;`) & curly-quote clutter** | Using `—` / ` -- ` as routine prose asides/pauses (or replacing them with `:` / `;` spam without restructuring), or stray curly quotes `“ ”`/`‘ ’` when the VN uses straight `"..."`/`'...'` (reserve `—` only for abrupt mid-speech cut-offs from source) |
| 16 | **Unnecessary diacritics (`é/è/ü/ā/ō/ū`)** | `kafé`, `klisé`, `naïf`, `Tōkyō` → plain ASCII Latin `kafe`, `klise`, `naif`, `Tokyo` unless locked in glossary |
| 17 | **Excessive local wisdom / deity over-localization** | `Alhamdulillah`, `Astaghfirullah`, `Ya Allah`, `Gusti`, or `"Tuhan"` in Japanese/fantasy scenes → neutral Indonesian (`Syukurlah`, `Astaga`, `Ya ampun`) and `"dewa"` / `"para dewa"` / `"dewi"` |
| 18 | **AI-rhythm formulas & trailing tack-ons** | Contrast/dichotomy framing (`Bukan sekadar X, melainkan Y`, `Bukan X, justru Y`, `Ini bukan soal X, ini soal Y`, `menjadi salah satu`), unprompted trailing verdicts (`..., menandakan tekadnya...`), mic-drop closers (`Karena pada akhirnya...`), artificial staccato (`Sunyi. Gelap. Kosong.`) or anaphora stacks not in source |
| 19 | **Synonym cycling, scare quotes & loud punctuation** | Mechanical label rotation (`pemuda itu`/`sosok tersebut`/`figur itu`), scare quotes around ordinary words, all-caps clauses, or exclamation stacking on neutral lines |
| 20 | **Sentence-level surgery needed** | When multiple calques or AI tells tangle in one sentence, rewrite the whole sentence (`offending` = full sentence) rather than patching one word |

**Do NOT report as Class C**: look for **clusters, not isolated tells**—do not over-sterilize genuine character voice, pure synonym preference (`berkata`/`ujar`), deliberately terse/stuttered/theatrical dialogue matching the source rhythm, single justified em-dash speech cut-offs, explicit monotheistic `"Tuhan"` when the source demands it, or rules locked in `POLISH_REDLINES.md` / `decisions.json`.

---

## Class D — Cross-Line Inconsistency (Severity 2)

Handled primarily by the **Consistency Auditor** from `inventory.json`:
- Same term translated multiple ways (`旧校舎` → `gedung lama` / `bangunan tua`).
- Same character `name` mapped to different `trans_name` variants (`speaker_drift`) or swapped between given name and surname relative to source `name`.
- Repeated verbatim catchphrases or system lines (`callbacks`) translated inconsistently.
- **Legitimate variation (do NOT report)**: context-dependent shifts recorded in `CATATAN_CERITA.md` / `redline` (e.g., Mugi speaking differently to a teacher vs his childhood friend).

---

## Class E — Redlines (Forbidden Zone)

Any rendering locked in `POLISH_REDLINES.md`, `review/config.json`, or `decisions.json` (`settled`, `errata`). Touching an E-redline without a valid `waivable` flag and `"redline_waiver"` automatically invalidates the finding.
