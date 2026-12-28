# Phase 0: full-script exploration and pre-translation approval

Before writing translations into `project.copas`, explore 100% of the source script with `cstl_translate.explore`, generate `CATATAN_CERITA.md` and `scene_briefs.json`, prepare a 15-25 line `VOICE_PREVIEW.md`, and wait for user sign-off (`state approve`).

## How chunked exploration keeps context intact

1. **1,000-line file-aligned chunks**: reading 30,000-60,000 lines in a single context window drops mid-story pronoun shifts, omitted Japanese subjects (`誰が誰に`), and recurring callbacks. Splitting 100% of the script into `exp_<G>_bundle.md` packets lets parallel subagents read every line cleanly.
2. **Cross-chunk handoffs (`exit_state` -> `scene_briefs.json`)**:
   - Each `exp_<G>_bundle.md` includes a global cast and callback list from `explore scan` plus 25 lines of `context_before` and `context_after`.
   - Each subagent writes `entry_state` and `exit_state` (location, present characters, mood, open dialogue thread), `true_identity` reveals, `pair_dynamics` shifts, `callbacks`, and line-level `traps`.
   - `explore merge` chains Groups `1..K` into a rolling `story_so_far` summary and propagates late-game reveals (such as who `???` turns out to be) across all chunks.
   - `batch bundle`, `batch read`, and `review rules` attach the matching `scene_briefs.json` slice automatically.
3. **Unfiltered story summary for user review**:
   - Present the full story arc openly to the user during convention sign-off, including plot twists, route endings, true identities of `???` speakers, and mid-story relationship shifts, so every pronoun and naming rule can be checked before translation starts.

## Commands

`<PFX>` = `PYTHONPATH="$CT_SKILL/scripts" "$CSTL_PY"`, `<WORK>` = project work dir containing `project.copas`.

### 1. Seed cast metadata and scan the corpus
```bash
# Fetch official VNDB cast including spoiler roles and aliases (--max-spoiler 2)
<PFX> -m cstl_translate.glossary vndb work/project.copas --vn v17 --max-spoiler 2 --out work/glossary.locked.json --cast-out work/vndb_cast.md
# Or seed from an existing project glossary:
<PFX> -m cstl_translate.glossary from-project work/project.copas --out work/glossary.locked.json

# Mechanical scan across 100% of lines
<PFX> -m cstl_translate.explore scan work/project.copas --locked work/glossary.locked.json --out work/explore/scan.json --dossier work/explore/MECHANICAL_SCAN.md
```

### 2. Split 100% of the script into exploration bundles
```bash
<PFX> -m cstl_translate.explore split work/project.copas --target 1000 --context 25 --locked work/glossary.locked.json --out-dir work/explore
```
Projects under 1,000 lines produce one `exp_1_bundle.md` file that you can read directly. Larger projects produce `exp_1_bundle.md .. exp_K_bundle.md` and `_manifest.json`.

### 3. Run parallel explorer subagents (waves of 4-6)
Give each subagent the same brief:

> Read `<WORK>/explore/exp_{G}_bundle.md` in full (all assigned lines, no skipping). Write valid UTF-8 JSON to `<WORK>/explore/notes_{G}.json` matching the schema in the bundle.
> Include full plot summaries with twists and reveals, `entry_state` and `exit_state`, character voices and `true_identity` for `???` or unnamed speakers, pairwise address forms and mid-scene shifts, new worldbuilding terms, callbacks, and line-level translation `traps` (omitted Japanese subjects/objects, sarcasm, wordplay). Do not modify `project.copas`.

### 4. Validate 100% coverage and merge (`--propose`)
```bash
# Exits 1 if any group is missing or any workable line is uncovered
<PFX> -m cstl_translate.explore validate work/project.copas work/explore/notes_*.json

# Write CATATAN_CERITA.md + scene_briefs.json + explore_newterms.txt and set conventions='pending'
<PFX> -m cstl_translate.explore merge work/project.copas work/explore/notes_*.json \
  --locked work/glossary.locked.json \
  --out-notes work/CATATAN_CERITA.md \
  --out-briefs work/scene_briefs.json \
  --out-terms work/explore_newterms.txt \
  --propose --mode H
```
- Merge reviewed terms from `work/explore_newterms.txt` into `work/glossary.locked.json` (`glossary merge-newterms --locked work/glossary.locked.json work/explore_newterms.txt --apply`) and run `glossary lint`.
- Fill `work/STYLE_GUIDE.md` from `references/style_guide_template.md`.
- Write `work/VOICE_PREVIEW.md` with 15-25 representative lines covering narration and main speakers (`line_num | speaker | source | proposed target`), leaving `project.copas` untouched.

### 5. Present story and conventions, then wait for approval
Share with the user:
1. Full story overview from opening to endings, twists, and true identities of mystery speakers.
2. Character voices and the dynamic pairwise pronoun/address matrix, noting line numbers where relationships shift.
3. Project policies (honorifics, quote style, SFX style), glossary choices, and any open ambiguities.
4. The 15-25 line preview from `work/VOICE_PREVIEW.md`.

Pause and wait for user approval in Mode H, Mode A, and Mode B. While `conventions.status == "pending"`, `batch split`, `batch bundle`, and `batch write` reject mass translation (`batch write --calibration` allows up to 30 lines when testing engine display for `Copas-Reverse-Skill`).

### 6. Record approval and unlock translation
After applying any user feedback to `CATATAN_CERITA.md`, `STYLE_GUIDE.md`, and `glossary.locked.json`:
```bash
<PFX> -m cstl_translate.glossary inject work/project.copas work/glossary.locked.json
<PFX> -m cstl_translate.state approve work/project.copas --by user --mode H \
  --policy honorifics=keep-jp \
  --policy quotes=double \
  --policy pronoun_default=pairwise-matrix \
  --policy sfx=indonesian-natural \
  --note "User approved story conventions and voice preview"
```
(Use `state approve --by auto --mode C` only when the user explicitly asked for unattended execution upfront.)
