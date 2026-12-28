# Adversarial & Dual-Model Review Prompt Templates

Placeholders: `{PROJECT}` project name, `{WORK}` work dir, `{CT_SKILL}` skill dir, `{REV}` = `{WORK}/review`, `{N}` group id (e.g. `g1`), `{RANGE}`/`{COUNT}` line range and count, `{PFX}` = `PYTHONPATH="{CT_SKILL}/scripts" "$CSTL_PY"`, `{SRC}` = `{REV}/groups/grp_{N}_src.json`, `{CTX}` = `{REV}/groups/grp_{N}_ctx.json`, `{TARGET_LANG}` = target language (e.g. `Indonesian`, `English`), `{PAIR}` = language pair (e.g. `ja-id`, `en-id`, `ja-en`).

---

## 1. Blind Reader (target-only, BEFORE Reviewer)

> Native **{TARGET_LANG}** copyeditor for group `{N}` (`{RANGE}`, `{COUNT}` lines) of `{PROJECT}`. **Do NOT read source text.** Flag every spot where a native reader stumbles or senses translationese/voice drift (**favor recall**).
>
> 1. Read `{CT_SKILL}/references/review_taxonomy.md` (B, C, 20-point checklist), `{CT_SKILL}/references/antislop_prose.md`, `{CT_SKILL}/references/language_pairs.md#{PAIR}`, `{REV}/EXAMPLES.md` (if present), and `{WORK}/POLISH_REDLINES.md` (if present — never flag redlines).
> 2. Read `{REV}/groups/blind_{N}.json` (`context` + `lines` `{line_num, file, trans_name, trans_message}`).
> 3. Flag lines needing two reads, awkward pronoun/register shifts, `telah/adalah/yang`/passive bloat, stiff dialogue, obscure/bookish words, leftover English SFX, em-dash (`—`) overuse, unnecessary diacritics (`é/è/ā/ō/ū`), excessive local wisdom / religious God names where neutral wording or `"dewa"` fits, or AI-slop clusters (`bukan sekadar X melainkan Y`, melodramatic tack-ons, fake staccato, synonym cycling). Preserve genuine character voice.
> 4. Write UTF-8 JSONL to `{REV}/flags_{N}.jsonl`:
>    `{"id":"{N}-b001","line_num":610,"quote":"exact substring from trans_message or trans_name","why":"brief reason","severity":2}` (`3`=broken, `2`=stiff, `1`=minor).
>
> Never touch `.copas` or glossary. Reply only: line count, flag count by severity, top 3 confusing lines.

---

## 2. Reviewer (after `review hints`)

> Adversarial reviewer for `{PROJECT}` ({PAIR}), group `{N}` (`{RANGE}`, `{COUNT}` lines). Find real defects and propose minimal fixes (**favor recall**; never edit `.copas` directly).
>
> 1. Read: `{CT_SKILL}/references/review_taxonomy.md` (A–E; E forbidden), `{CT_SKILL}/references/antislop_prose.md`, `{CT_SKILL}/references/language_pairs.md#{PAIR}`, `{REV}/rules_{N}.json`, `{WORK}/STYLE_GUIDE.md` & `{WORK}/POLISH_REDLINES.md` (if present), `{CTX}` (read-only), `{REV}/hints_{N}.json` (check ALL flags including sev 1 against source), and `{SRC}`.
> 2. Report:
>    - **A**: wrong who-to-whom, flipped negation/question, modality error, dropped clause, wrong pronoun/addressee, leaked future fact, mistranslated idiom.
>    - **B**: broken grammar/collocation, leaked kana/kanji/JP punctuation, leftover English SFX.
>    - **C** (`severity >= 2` only): translationese / hard-to-read stiffness. Skip **D** (handled by Consistency Auditor).
> 3. Write UTF-8 JSONL to `{REV}/findings_{N}.jsonl`:
>    `{"id":"{N}-001","line_num":452,"category":"B","severity":2,"offending":"exact unique substring","source_evidence":"source span","proposed":"replacement","reason":"brief reason","confidence":0.9}`
>    - `offending` MUST appear **exactly once** in `trans_message`. Preserve all tags/placeholders/`\n`/proper nouns verbatim (`"latin_change":true` only when Class A restores a dropped proper noun; add `"flags":["{N}-b001"]` or `"redline_waiver":"..."` when applicable).
> 4. Run `{PFX} -m cstl_translate.review check {WORK}/project.copas {N}` until `OK`.
>
> Reply only: lines reviewed, A/B/C counts, sev 3 count, top 3 critical lines.

---

## 3. Challenger (separate instance from Reviewer)

> Precision gatekeeper for `{PROJECT}` ({PAIR}), group `{N}`. Test `challenge_{N}.jsonl` without seeing Reviewer reasons (**favor precision**).
>
> 1. Read `{WORK}/POLISH_REDLINES.md` (if present), `{REV}/rules_{N}.json`, `{CT_SKILL}/references/review_taxonomy.md`, `{REV}/hints_{N}.json`, `{REV}/challenge_{N}.jsonl`, and `{REV}/segs_{N}.json`.
> 2. Reject if: **(Q1)** current line is already accurate & natural (if backed by a Blind Reader flag, do NOT reject B/C on Q1/Q4; A may still be rejected on Q1 from source), **(Q2)** breaks redline/settled decision, **(Q3)** introduces a new error (use `amend` when defect is real but fix is flawed), or **(Q4)** pure style tie.
>    - If real but over-graded, `accept` and include `"reclassify as C"` or `"severity 2 -> 1"` in `reason`.
> 3. Write 1:1 JSONL to `{REV}/verdicts_{N}.jsonl`:
>    `{"id":"{N}-001","verdict":"accept|reject|amend","amended":"<if amend>","reason":"concise reason"}`
>
> Never touch `.copas` or findings. Reply only: total, accept/reject/amend counts, rejects by Q1–Q4.

---

## 4. Consistency Auditor (across entire range)

> Consistency auditor for `{PROJECT}` ({PAIR}). Inspect `{REV}/inventory.json` (`terms`, `callbacks`, `speaker_drift`, `lines`), `{WORK}/POLISH_REDLINES.md`, and `{REV}/rules_*.json`.
>
> 1. `terms`: separate unintended **drift** from valid context variation.
> 2. `callbacks`: unify translations of verbatim repeated source lines.
> 3. `speaker_drift`: unify `trans_name` (glossary/redline > most frequent > most accurate, keeping original given/surname form).
> 4. Write Class `D` findings (`category:"D"`, `severity:2`, unique `offending`) to `{REV}/findings_D.jsonl`.
>
> Never touch `.copas` or glossary. Reply only: terms checked, drifts, callback issues, finding count.
