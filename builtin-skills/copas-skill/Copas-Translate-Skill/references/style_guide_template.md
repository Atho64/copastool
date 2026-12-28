# STYLE_GUIDE Template for Copas-Translate-Skill

Copy this to `<WORK>/STYLE_GUIDE.md` during Phase 0 (after 100% story exploration) and finalize it once the user approves the Convention Proposal + `VOICE_PREVIEW.md` (`state approve`). All parallel translation workers and adversarial review agents read this file alongside `CATATAN_CERITA.md` (`STORY_NOTES.md`) and `scene_briefs.json`.

---

# Style Guide — {{projectName}} ({{sourceLang}} -> {{targetLang}})

## 1. Target Language, Voice & Pronoun Matrix
- **Pair profile**: `references/language_pairs.md#{{pairKey}}` (primary default `ja-id`; also `en-id`, `ja-en`).
- **Narration**: smooth, clear, everyday prose easy for general readers to understand (avoid obscure/archaic/stiff dictionary words unless character voice demands it, and avoid translationese like `telah`, `adalah`, passive `di-... oleh`, stacked `yang`, or AI-slop tells in `references/antislop_prose.md` without over-sterilizing voice).
- **Dialogue**: natural spoken rhythm matching each character's personality, age, and social distance.
- **Cultural neutrality & deity terms**: avoid forced local wisdom ("kearifan lokal") or local religious idioms (`Astaghfirullah`, `Alhamdulillah`, `Ya Allah`, `Gusti`). Prefer `"dewa"` / `"para dewa"` / `"dewi"` over `"Tuhan"` / real-world God names unless the setting explicitly depicts a real-world monotheistic religion; render casual exclamations neutrally (`Astaga`, `Ya ampun`, `Syukurlah`).
- **Pronoun policy**: follow the dynamic pairwise matrix in `CATATAN_CERITA.md` §3 including mid-story shift boundaries (never collapse all speakers into one global `aku/kamu` or `saya/Anda`; use `saya/Anda` when formal distance calls for it, and omit pronouns when Indonesian reads naturally without them).

## 2. Quotation, Punctuation & Typography
- **Dialogue quotes**: choose ONE and keep across all files — normally plain straight `"..."` (nested `'...'`, normalizing curly `“ ”`/`‘ ’`) **OR** Japanese `「...」` (`『...』`) if `kagikakko` is enabled (or curly quotes only if a specific VN explicitly requests them). Never double-wrap dialogue that already has a speaker tag.
- **Narration**: no outer quotes.
- **Japanese punctuation & em-dash restraint** (`ja-id` / `ja-en`): `。` → `.`, `、`, → `,`, `！？` → `!?`, fullwidth `\u3000` removed/normalized, ellipsis `...` consistently. **Minimize em dashes (`—` / `--`)**: rewrite with `.`, `,`, `...`, `:`, or natural phrasing for routine pauses and asides (avoid shifting into `:` or `;` spam); reserve `—`/`--` only for abrupt mid-word/mid-sentence speech cut-offs from the source.
- **SFX, onomatopoeia & vocal fillers** (`ja-id` / `en-id`): always use native Indonesian sounds matching context (`emm...`/`ehm...`/`hmm...`/`anu...`, `*hiks*`/`hiks...`/`terisak`/`sesenggukan`, `hah...`, `deg`/`tersentak`, `glek`, `uhuk`, `cih`/`ck`), never English comic SFX (`uhhh`, `snif/sniff`, `sigh`, `gasp`, `hmph`, `tch`).
- **Plain ASCII Latin (reduce diacritics) & CP932 safety**: stick to plain `A–Z a–z 0–9` and avoid diacritics/macrons (`é`, `è`, `ê`, `ü`, `ñ`, `ā`, `ō`, `ū` → `e`, `u`, `n`, `a`, `o`, `u`, e.g. `kafe`, `klise`, `Tokyo`) unless a locked glossary entry requires one and the target engine supports it.

## 3. Character Names, Speakers & Honorifics
- `glossary.locked.json` (`characters[].render`) is the sole authority.
- Keep standalone surname, given name, and nickname entries distinct, and always keep `trans_name` in the exact same form as source `name` (given name stays given name, surname stays surname—never swap or expand `Mugi` into `Hayakawa Mugi`).
- Supply `trans_name` for every line with non-empty source `name`; leave `trans_name: null` for narration. Preserve grouped names (`Nino & Menoa`, `??? & ???`) as one speaker field.
- **Honorific & kinship policy**: by default for Japanese sources, keep Japanese forms (`Nii-san`, `Nee-chan`, `Onii-san`, `Onee-chan`, `Sensei`, `Senpai`, `-san`, `-kun`, `-chan`, `-sama`) unless the user explicitly asks to localize (`Kak/Bang/Mas/Mbak/Pak/Bu`).

## 4. Terms & Out-of-Glossary Proper Nouns
- `glossary.locked.json` (`terms[].dst`) is authoritative; `keep_source: true` stays verbatim.
- Unknown new proper nouns encountered mid-run: follow project policy (keep Hepburn/source by default) and record in `newterms_<N>.txt` / `needs_review`.

## 5. Tags, Placeholders, Ruby & Line Discipline
- Preserve verbatim: `<i>`, `<b>`, `{0}`, `%s`, `\n`, `<br>`, bare `[r]` (Kirikiri/KAG line break), and meaningful trailing spaces.
- **Ruby text / furigana** (detected format in `MECHANICAL_SCAN.md`): use phonetic kanji readings as reference only and **omit ruby markup** in the final output; keep **explanatory / semantic / double-meaning ruby** (ateji/gikun/gloss) using the exact engine-native ruby syntax from the source.
- **1 line in -> 1 line out**: `line_num`, count, and order never change. Never merge, split, or drop lines.

## 6. Scene / File Tone Notes (Optional)
- `scene01.json`: ...
- `scene02.json`: ...
