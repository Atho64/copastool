---
name: copas-translate-skill
description: Translate and review visual novels and books through CopasTool backups (.copas, .copas.zip, legacy .cstl), VNTP JSON, EPUB, or Luca TXT. Primary focus on Japanese -> Indonesian (ja-id), plus English -> Indonesian (en-id) and Japanese -> English (ja-en). Includes full-script exploration, scene_briefs continuity, pre-translation approval gates, human co-pilot worksheets, state/provenance tracking, parallel group bundles, mechanical audit/scan/verify checks, and multi-role review.
---

# Copas-Translate-Skill

The coding agent handles story reading, translation, and review while Python stdlib helpers (`Python >= 3.10`, `beautifulsoup4` + `lxml` optional for raw EPUB) handle I/O, full-script exploration (`explore`), cross-batch continuity (`scene_briefs.json`), pre-translation approval gates (`state propose/approve`), human co-pilot workflows (`copilot`), parallel bundling, glossary checks, mechanical linting, and review gates.

Aligned with CopasTool `0.1.14-beta.4` (optional `[D]/[N]` dialogue tags, grouped `&` speakers, `ref_lang_1/2`, `.copas` / `.copas.zip`, `custom_index`). Read [references/copastool_workflows.md](references/copastool_workflows.md) when working with the app's UI, spreadsheets, Auto Copas, or Luna Hooker.

**Primary language pair**: **Japanese → Indonesian (`ja-id`)**, with dedicated mechanical profiles and review rules for **English → Indonesian (`en-id`)** and **Japanese → English (`ja-en`)** ([references/language_pairs.md](references/language_pairs.md)).

---

## 1. Setup & Project Layout

Set `PYTHONPATH` to this skill's `scripts` directory (`<PFX>` = Python command with `PYTHONPATH` set):

PowerShell:
```powershell
$CT_SKILL = 'C:\path\to\Copas-Translate-Skill'
$env:PYTHONPATH = Join-Path $CT_SKILL 'scripts'
$env:PYTHONIOENCODING = 'utf-8'
$CSTL_PY = 'python'
```

POSIX shell:
```bash
export CT_SKILL=/path/to/Copas-Translate-Skill
export PYTHONPATH="$CT_SKILL/scripts"
CSTL_PY=python
```

Use an isolated work folder (`<WORK>/work/project.copas`, `<WORK>/out/`). Keep the container suffix matching the input (`.copas` JSON or `.copas.zip` ZIP with `project.json` + `custom_sources/`). Unknown project/line metadata (`custom_index`, `gameEngineCacheDir`, `_ai_checked`, etc.) survives all helper I/O.

---

## 2. Import or Resume

```bash
# VNTP JSON file, folder, or ZIP
<PFX> -m cstl_translate.parse --input /path/scenes --out work/project.copas --name "My VN" --source-lang Japanese --target-lang Indonesian

# Existing CopasTool backup (copied intact, preserving saved prompts & engine indices)
<PFX> -m cstl_translate.parse --input /path/backup.copas --out work/project.copas --import-project
<PFX> -m cstl_translate.parse --input /path/backup.copas.zip --out work/project.copas.zip --import-project

# Basic EPUB or Luca TXT import
<PFX> -m cstl_translate.parse --input /path/book.epub --out work/project.copas --type epub --source-lang English --target-lang Indonesian
<PFX> -m cstl_translate.parse --input /path/luca_txt --out work/project.copas --type luca

# Inspect counts and per-file breakdown
<PFX> -m cstl_translate.cstl_io status work/project.copas
<PFX> -m cstl_translate.cache stats work/project.copas
```

For `cache` inspection/cleanup:
- `cache show work/project.copas --range 1-80 [--file scene01.json] [--status untranslated|translated]`
- `cache set-hidden work/project.copas --range 1-10 --apply` (exclude non-story lines; `--unhide` reverses)
- `cache fill-dupes work/project.copas --max-chars 60 --apply` (copy confirmed translations across exact duplicate short `(name, message)` lines)

---

## 3. Saved Prompts, Modules & Project State (`state`)

### Saved Prompts & Reusable Modules
For `.copas`/`.copas.zip` backups, `batch read` and `batch bundle` automatically use the saved prompt matching each task (`prompt_header` → translate, `glossary_prompt` → glossary, `ai_check_prompt` → review/polish, `agent_prompt` → agent) and resolve `{{sourceLang}}`, `{{targetLang}}`, and `{{lineCount}}`. Fallbacks (plus `ja-id` / `en-id` / `ja-en` rules) apply only when the saved task prompt is blank.

```bash
<PFX> -m cstl_translate.prompt extract work/project.copas --out-dir work/project_prompts
<PFX> -m cstl_translate.prompt init --project work/project.copas --task translate --out work/user_prompt.md
# Or reusable module packs (~/.cstl-translate/modules/<name>, override via CSTL_TRANSLATE_HOME):
<PFX> -m cstl_translate.module create my-vn --source-lang Japanese --target-lang Indonesian
<PFX> -m cstl_translate.module load my-vn --work work
```

### Shared Decisions, Approval Gate & Provenance (`work/project.copas.decisions.json` & `.provenance.jsonl`)
Maintain one central truth file read by `batch bundle`, `batch validate`, `audit`, `verify`, and `review`:

```bash
# Pre-translation convention lifecycle (blocks mass batch split/bundle/write while status='pending'):
<PFX> -m cstl_translate.state propose work/project.copas --mode A --explored-100pct --note "Awaiting user ACC"
<PFX> -m cstl_translate.state approve work/project.copas --by user --mode A --policy honorifics=keep-jp --policy quotes=double
<PFX> -m cstl_translate.state revoke work/project.copas --note "Revising pronoun matrix"

# Settled terms, engine textbox/CP932 limits, source errata, token exceptions & custom regex lints:
<PFX> -m cstl_translate.state limit work/project.copas --max-line-chars 54 --max-lines-per-box 3 --cp932-safe
<PFX> -m cstl_translate.state settle work/project.copas --src "旧校舎" --dst "gedung sekolah lama" --note "confirmed"
<PFX> -m cstl_translate.state errata work/project.copas 412 --note "Source typo: keep intended meaning"
<PFX> -m cstl_translate.state token-exception work/project.copas 77 --reason "Intentional extra <i> tag"
<PFX> -m cstl_translate.state lint-rule work/project.copas no_anda --re "\\bAnda\\b" --msg "Casual VN; use aku/kamu"
<PFX> -m cstl_translate.state card work/project.copas --range 1-300
```

Whenever corrections are written via `batch apply --source <label> --reason "..."`, removed snippets are logged to `provenance.jsonl` so subsequent adversarial review passes cannot accidentally revert confirmed meaning fixes (`E_reverts_fix`).

---

## 4. Phase 0: full-script exploration, glossary, and approval gate

Before writing translations to `project.copas`, explore 100% of the script with `explore`, build `scene_briefs.json`, `CATATAN_CERITA.md`, and `STYLE_GUIDE.md`, prepare a 15-25 line `VOICE_PREVIEW.md`, and wait for user approval (`state approve`). See [references/story_exploration.md](references/story_exploration.md).

1. **Seed cast and glossary (VNDB + project)**:
   - From VNDB (pass `--max-spoiler 2` so full cast roles, aliases, and hidden identities are included):
     ```bash
     <PFX> -m cstl_translate.glossary vndb --search --query "My VN"
     <PFX> -m cstl_translate.glossary vndb work/project.copas --vn v17 --max-spoiler 2 --out work/glossary.locked.json --cast-out work/vndb_cast.md
     ```
     (`--merge` appends without overwriting confirmed spellings; `--matched-only` keeps only characters found in the project; `--split-names auto|all|none` splits standalone family/given names and nicknames.)
   - From an existing project:
     ```bash
     <PFX> -m cstl_translate.glossary from-project work/project.copas --out work/glossary.locked.json
     ```
2. **Full-script exploration (`explore`)**:
   ```bash
   <PFX> -m cstl_translate.explore scan work/project.copas --locked work/glossary.locked.json --out work/explore/scan.json --dossier work/explore/MECHANICAL_SCAN.md
   <PFX> -m cstl_translate.explore split work/project.copas --target 1000 --context 25 --locked work/glossary.locked.json --out-dir work/explore
   # Parallel explorer subagents read 100% of exp_G_bundle.md and write work/explore/notes_G.json
   <PFX> -m cstl_translate.explore validate work/project.copas work/explore/notes_*.json
   <PFX> -m cstl_translate.explore merge work/project.copas work/explore/notes_*.json \
     --locked work/glossary.locked.json \
     --out-notes work/CATATAN_CERITA.md \
     --out-briefs work/scene_briefs.json \
     --out-terms work/explore_newterms.txt \
     --propose --mode H
   ```
   - Merge reviewed `work/explore_newterms.txt` into `work/glossary.locked.json` (`glossary merge-newterms --locked work/glossary.locked.json work/explore_newterms.txt --apply`), run `glossary lint`, and fill `work/STYLE_GUIDE.md` ([references/style_guide_template.md](references/style_guide_template.md)).
   - Draft `work/VOICE_PREVIEW.md` (15-25 representative lines across narration and main speakers, leaving `project.copas` untouched).
   - If resuming a partially translated project, run `precedents` to capture existing renderings.
3. **Present full story and conventions, then unlock via `state approve`**:
   - Show the full story summary (including twists, route endings, true identities of `???` speakers, and mid-story relationship/address shifts), the pairwise pronoun/address matrix, project policies, open ambiguities, and `VOICE_PREVIEW.md`.
   - Pause until the user approves (`batch split`, `batch bundle`, and `batch write` reject mass translation while `conventions.status == "pending"`).
   - Once approved:
     ```bash
     <PFX> -m cstl_translate.glossary inject work/project.copas work/glossary.locked.json
     <PFX> -m cstl_translate.state approve work/project.copas --by user --mode H \
       --policy honorifics=keep-jp --policy quotes=double --policy sfx=indonesian-natural
     ```

---

## 5. Modes and translation loop

Confirm the mode during Phase 0:
- **Mode H (Human co-pilot / wave checkpoints)**: after `state approve`, translate in chapter/arc waves (~1,000-2,500 lines), pause after each wave with `copilot checkpoint` + `HUMAN_QUESTIONS.md` (for puns, lyrics, new terms, and voice samples), use `copilot export-sheet` / `import-sheet` for manual scene edits, and hold all review categories (`A/B/C/D`) for user selection via `review final --human-gate`. Lines chosen or edited by the user stay `human_locked` ([references/human_copilot.md](references/human_copilot.md)).
- **Mode A (Approve upfront, then auto-translate)**: get user sign-off on the full story conventions and `VOICE_PREVIEW.md`, then translate automatically.
- **Mode B (Approve upfront + per-batch sign-off)**: after `state approve`, also show each batch before write-back.
- **Mode C (Unattended mode)**: use only when the user explicitly requests unattended execution upfront; run 100% exploration, unlock via `state approve --by auto --mode C`, and log uncertain choices to `needs_review`.

### Serial Loop (Small Projects or Calibration Sample)
```bash
<PFX> -m cstl_translate.batch read work/project.copas --size 100 --require-approval > work/batch_001.json
# Agent translates `lines` 1:1 following references/translation_rules.md + references/language_pairs.md + packet `scene_brief`
<PFX> -m cstl_translate.batch write work/project.copas work/translations_001.json --expect-batch work/batch_001.json --require-approval
```
- Windows PowerShell 5.1 note: write CLI JSON with `| Out-File -LiteralPath work/batch_001.json -Encoding utf8` (avoid `>` UTF-16).
- `--expect-batch` enforces exact count, order, `line_num`, speaker presence, snapshot freshness, and token/markup fidelity atomically before backup/write. Every write uses an advisory file lock, retains up to `CSTL_BACKUP_KEEP` (default 10) backups, and saves atomically. (Use `--calibration` on `batch write` only when testing $\le 30$ engine-injection sample lines while conventions are still `pending`.)

### Parallel Bundle Loop (Large VNs with Cross-Subagent Continuity)
See [references/parallel_translation.md](references/parallel_translation.md). `batch bundle` automatically slices `work/scene_briefs.json` (`Story So Far`, `Handoff State from Previous Subagent`, `Global Identity Truths`, active shifts, callbacks, and `traps`) into each `bundle_<N>.md` so subagents never lose context across chunks:
```bash
<PFX> -m cstl_translate.batch split work/project.copas --target 250 --out-dir work/par_w1 --context 20 --require-approval
<PFX> -m cstl_translate.batch bundle work/project.copas work/par_w1/grp_*_src.json --locked work/glossary.locked.json --include work/STYLE_GUIDE.md work/CATATAN_CERITA.md --require-approval
# Workers read ONE bundle_N.md and write ONE trans_N.jsonl + newterms_N.txt (+ optional uncertain_N.jsonl for puns/nuance)
<PFX> -m cstl_translate.batch validate work/par_w1/grp_1_src.json work/par_w1/trans_1.jsonl --project work/project.copas
<PFX> -m cstl_translate.batch write work/project.copas work/par_w1/trans_*.jsonl --require-approval
# Mode H: run checkpoint FIRST so the user confirms/adjusts new terms and HUMAN_QUESTIONS.md before merging:
<PFX> -m cstl_translate.copilot checkpoint work/project.copas --par-dir work/par_w1 --out work/WAVE_1.md
# After user sign-off in Mode H (or directly after dry-run conflict check in Mode A/C):
<PFX> -m cstl_translate.glossary merge-newterms --locked work/glossary.locked.json work/par_w1/newterms_*.txt --apply --inject work/project.copas
# Mode H only. Resolve only explicit human decisions after reviewing the final wording.
<PFX> -m cstl_translate.copilot resolve work/project.copas work/HUMAN_QUESTIONS.md --dry-run
<PFX> -m cstl_translate.copilot resolve work/project.copas work/HUMAN_QUESTIONS.md
```
For human review, each option must contain the complete target line in `translation`. Put reasoning in `note`. A worker's `chosen` value is advisory. Leave every **Decision** pending until the user explicitly selects a translation. Approval to continue a wave does not approve individual lines. See [human review](references/human_copilot.md).

Use a fresh `--out-dir` / `--par-dir` per wave (`work/par_w1`, `work/par_w2`, ...) so previous waves' `newterms_*.txt` do not re-appear in later checkpoints. Watch live worker progress anytime with `progress work/project.copas --once | --watch | --line | --serve 8765 --open`.

---

## 6. Mechanical Quality Loop (`verify` + `scan` + `audit` + `glossary lint`)

Run all four tools together after each wave or upon completion (`verify` only enforces what is already in `glossary.locked.json`; `scan` discovers missing terms, strays, and merges; `audit` catches structural & language-pair residue):

```bash
<PFX> -m cstl_translate.verify work/project.copas work/glossary.locked.json --out work/verify.json
<PFX> -m cstl_translate.scan work/project.copas --locked work/glossary.locked.json --mode all --out work/scan.json
<PFX> -m cstl_translate.audit work/project.copas --out work/audit.json
<PFX> -m cstl_translate.glossary lint --locked work/glossary.locked.json
```

Apply any corrections cleanly without downgrading statuses using `batch apply` (supports full `trans_message`/`polished_text` OR minimal `patches: [[old, new]]` and `--source` provenance):
```bash
<PFX> -m cstl_translate.batch apply work/project.copas work/fixes.jsonl --source editor --reason "Fix stray terms"
```
Suppress reviewed false positives (e.g. intentional pronoun drops) with `verify ... --write-baseline work/verify.baseline.json`, then `--baseline work/verify.baseline.json`.

---

## 7. Polish & Adversarial / Dual-Model Review (Optional High-Quality Pass)

### Surface Polish Pass
- Serial: `batch read-translated` → `polish write work/project.copas work/polished_001.json --expect-batch work/review_001.json`
- Parallel: `batch split --stage polish` → `batch bundle --stage polish` → `batch validate` → `polish write work/project.copas work/par/polished_*.jsonl`

### Slim Adversarial Review & External/Dual-Model Review
To eliminate subtle mistranslations (`誰が誰に`, modality, flipped negation, dropped clauses) and translationese (`telah/adalah/yang` bloat, stiff dialogue) that single-pass polish misses:
- Full protocol: [references/adversarial_review.md](references/adversarial_review.md)
- Defect taxonomy (A–E + 20 symptoms): [references/review_taxonomy.md](references/review_taxonomy.md)
- Anti-AI-slop prose & typography guide: [references/antislop_prose.md](references/antislop_prose.md)
- Role prompt templates (Blind Reader, Reviewer, Challenger, Consistency Auditor): [references/review_prompts.md](references/review_prompts.md)
- External / dual-model review (`cache dump`, `review import`, `review dual-merge`): [references/external_review.md](references/external_review.md)

---

## 8. Export & Hand-Off

```bash
# Default deliverable ZIP containing ONLY the `.copas` backup (`out/<name>.zip` -> `<name>.copas`)
<PFX> -m cstl_translate.export --cstl work/project.copas --output out --format copas-zip

# Raw script / document formats (for Copas-Reverse-Skill backfill, EPUB, or Luca)
<PFX> -m cstl_translate.export --cstl work/project.copas --output out --format json
<PFX> -m cstl_translate.export --cstl work/project.copas --output out --format epub
<PFX> -m cstl_translate.export --cstl work/project.copas --output out --format luca
```

- **`.copas`-only ZIP delivery (`--format copas-zip` / `copas`)**: writes `<out>/<name>.zip` containing strictly one file (`<name>.copas`, preserving `custom_sources/` buffers, prompts, glossary, and `custom_index`). Use this whenever delivering a translated CopasTool project backup as an archive.
- **VNTP JSON**: writes one JSON file per original filename (plus ZIP for multi-file projects). Chain into `Copas-Reverse-Skill` (`vntp pair` / `vntp validate` -> `patch build-spec` / engine repack).
- **Native Game Engine / Custom Parser**: deliver the updated `.copas` (or `--format copas-zip`) / `.copas.zip` backup (with preserved `custom_index` & external cache) back to CopasTool for Build Patch / parser export.

---

## 9. CLI Quick Reference

| Module | Subcommands / Purpose |
|---|---|
| `cstl_io` | `status <project>` |
| `parse` | `--input ... --out ... [--import-project] [--type auto\|json\|epub\|luca] [--source-lang] [--target-lang]` |
| `cache` | `stats` · `show --range` · `dump --out [--changed-since]` · `set-hidden --apply` · `fill-dupes --apply` |
| `explore` | `scan` · `split --out-dir` · `validate` · `merge --out-notes --out-briefs [--propose]` |
| `copilot` | `questions --out` · `resolve` · `export-sheet` · `import-sheet` · `checkpoint --out` |
| `state` | `show` · `propose` · `approve` · `revoke` · `limit` · `lock-lines` · `settle` · `errata` · `token-exception` · `lint-rule` · `card` |
| `prompt` | `init [--project \| --format]` · `extract` |
| `module` | `create` · `list` · `show` · `load --work` |
| `glossary` | `vndb` · `from-project` · `from-text` · `extract` · `inject` · `filter` · `lint` · `merge-newterms` |
| `vndb` | `[project] [--vn ID \| --query TITLE] [--search] [--out] [--cast-out] [--merge] [--inject] [--matched-only]` |
| `precedents` | `<project> --for grp_*_src.json [--locked] --out CATATAN_CERITA.md` |
| `batch` | `read` · `read-translated` · `split` · `bundle` · `validate` · `write` · `apply` |
| `polish` | `write <project> <files...> [--expect-batch] [--force] [--allow-tag-mismatch]` |
| `verify` | `<project> [locked] [--baseline] [--write-baseline] [--json] [--out]` |
| `scan` | `<project> --locked L --mode all\|discover\|terms\|strays\|merges\|pending [--out]` |
| `audit` | `<project> [--out] [--json] [--allow-tag-mismatch]` |
| `review` | `blind` · `hints` · `rules` · `check` · `pre` · `segs` · `inventory` · `stats` · `final [--human-gate]` · `merge` · `pick [--cats]` · `benchmark` · `score` · `log` · `ledger` · `import` · `dual-merge` |
| `progress` | `<project> [--once\|--watch\|--line\|--json\|--serve PORT]` |
| `export` | `--cstl <project> --output <dir> --format copas-zip\|copas\|auto\|json\|epub\|luca [--name BASE]` |

Tests (from `Copas-Translate-Skill/`):
```bash
python -B -m unittest discover -s tests -v
```
