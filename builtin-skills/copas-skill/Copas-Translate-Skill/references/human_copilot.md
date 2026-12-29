# Human co-pilot workflows (`cstl_translate.copilot`)

Mode H keeps the user involved at chapter boundaries, tricky lines, key scenes, and final review without stopping every 100 lines or editing raw JSON.

## 1. Wave and chapter checkpoints (`copilot checkpoint`)

Translate one wave or chapter (~1,000-2,500 lines) in its own wave directory (`work/par_w1`, `work/par_w2`, ...), validate and write it back, and build a checkpoint summary **before** running `glossary merge-newterms --apply --inject`:

```bash
<PFX> -m cstl_translate.copilot checkpoint work/project.copas --par-dir work/par_w1 --range 1-1500 --out work/WAVE_1.md
```
`WAVE_1.md` lists:
1. Translation progress, `human_locked` count, and `audit` counts.
2. New terms from `newterms_*.txt` (flagging cross-worker `[CONFLICT]` items) for user review before locking them into `glossary.locked.json`.
3. Uncertain or wordplay lines (also compiling `HUMAN_QUESTIONS.md`).
4. Sample translated lines across speakers in that range before starting the next wave.

After the user confirms or adjusts the wave's new terms and answers `HUMAN_QUESTIONS.md`, apply both before starting the next wave:

```bash
<PFX> -m cstl_translate.glossary merge-newterms --locked work/glossary.locked.json work/par_w1/newterms_*.txt --apply --inject work/project.copas
<PFX> -m cstl_translate.copilot resolve work/project.copas work/HUMAN_QUESTIONS.md
```

## 2. Wordplay, lyric, and nuance triage (`questions` -> `resolve`)

Workers log uncertain lines in `uncertain_<N>.jsonl`. Give each option a complete, ready-to-use translation with all dialogue, punctuation and control tags intact. Keep reasoning in `note` or `question`.

```json
{"line_num":114,"question":"Which greeting fits?","options":{"A":{"translation":"Selamat pagi!","note":"Formal"},"B":{"translation":"Pagi!","note":"Casual"}},"chosen":"A"}
```

`chosen` records a recommendation. All decisions start as `pending`. Leave them pending until the user explicitly reviews a line. Approval to proceed with a wave or merge glossary terms does not authorize locking any lines.

- Use a **Translation** key such as `B` to apply the complete wording. Plain string options from older workers are notes only.
- Use `keep` to lock the current translation or `text: Selamat pagi!` to supply the complete final line.
- Use `pending` or `skip` to leave a line editable. Never paste rationale into the translation field.
- Regenerate older prefilled or stale worksheets from the wave's uncertain files and review again. If validation fails, correct the reported rows before retrying. Never work around a lock with a different tool.

```bash
# Compile uncertain_*.jsonl into one Markdown file with neighbor context
<PFX> -m cstl_translate.copilot questions work/project.copas --out work/HUMAN_QUESTIONS.md

# Set only the decisions the user explicitly approved. Validate before applying.
<PFX> -m cstl_translate.copilot resolve work/project.copas work/HUMAN_QUESTIONS.md --dry-run
<PFX> -m cstl_translate.copilot resolve work/project.copas work/HUMAN_QUESTIONS.md
```

In CopasTool, check the exact text in Chat and choose **Apply and lock**. Cancel to leave the project unchanged. The standalone CLI applies explicit decisions directly.

## 3. Markdown scene worksheets (`export-sheet` -> `import-sheet`)

To translate or edit pivotal scenes (opening, confession, climax, song lyrics, or uncertain lines) directly in Markdown:

```bash
<PFX> -m cstl_translate.copilot export-sheet work/project.copas --range 4200-4320 --out work/confession_sheet.md
<PFX> -m cstl_translate.copilot export-sheet work/project.copas --uncertain --out work/tricky_sheet.md

# Edit the fenced ```text blocks, then import back:
<PFX> -m cstl_translate.copilot import-sheet work/project.copas work/confession_sheet.md
```
Quotes, `\n` breaks, and `<i>` tags need no JSON escaping inside ` ```text ` blocks. Imported edits pass `integrity` + `audit`, record `source=user` in `provenance.jsonl`, and mark those lines `human_locked`.

## 4. `human_locked` lines and `--human-gate` review

1. **Line locking**:
   - `copilot import-sheet`, `copilot resolve`, and `batch apply --source user` lock edited lines automatically.
   - Lock existing manual lines explicitly with:
     ```bash
     <PFX> -m cstl_translate.state lock-lines work/project.copas --range 1-120 --note "manual prologue"
     ```
   - `polish write`, `batch write` (on already-translated lines), `batch apply --source adversarial`, and `review final` skip or reject `human_locked` lines unless `--force` or `--unlock` is passed.
2. **Holding `A` and `B` review findings for user approval**:
   - Pass `--human-gate` to `review final` (or set `"human_gate": true` in `review/config.json`, or `--policy review_gate=human` in `state approve`) so `A` and `B` findings go into `review_ALL.md` instead of auto-applying:
     ```bash
     <PFX> -m cstl_translate.review final work/project.copas g1 g2 D --human-gate
     <PFX> -m cstl_translate.review merge work/project.copas g1 g2 D
     <PFX> -m cstl_translate.review pick work/project.copas g1 g2 D --cats A B --exclude g1-004
     <PFX> -m cstl_translate.batch apply work/project.copas work/review/apply_pick.json --source user
     ```
