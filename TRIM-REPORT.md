# CopasTool Trim Report

- Branch: `trim/features`
- Base: `c114e94` (`chore: release v0.1.15`, `main`)
- Scope: 8 feature-removal waves + EPUB helper tidy + docs
- Final working tree is the authoritative trimmed state. Pre-existing user WIP remains uncommitted (see notes).

## Per-wave deletions

| Wave | Commit | Changed | Insertions / deletions | Deleted files (lines at base `c114e94`) |
|---|---|---|---|---|
| 1. Kamus | `0028a85` | 15 files | +10 / -774 | `src/dictionary.ts` (579) |
| 2. Spreadsheet | `6a39ec6` | 7 files | +1 / -1034 | `src/spreadsheet.ts` (593), `src/xlsx.ts` (345); worktree-only untracked `src-tauri/src/xlsx.rs` |
| 3. OPFS explorer | `27688e7` | 6 files | +1 / -558 | `src/opfs-explorer.ts` (328) |
| 4. Mode immersif | `67fa0ee` | 10 files | +3 / -1357 | `src/immersive.ts` (614), `src/immersive.css` (621) |
| 5. Parser kustom | `dd9753b` | 18 files | +151 / -2477 | `src/custom-parsers.ts` (327), `src/custom-parser-modal.ts` (857), `src/custom-parser-runner.ts` (403) |
| 6. Game engine + Luca | `5d3078c` | 46 files | +89 / -8015 | `src/game-engine-modal.ts` (859), `src/game-engine-service.ts` (113), `src/game-engine-types.ts` (87), `src/luca-engine.ts` (598); `src-tauri/src/engine/` 10 files (4,418); examples `ast_lines.rs` (27), `engine_smoke.rs` (159), `psb_roundtrip.rs` (59); worktree-only untracked `src-tauri/src/luca.rs` |
| 7. Luna + overlay + HTL | `c6ce602` | 33 files | +36 / -4497 | `overlay.html` (77), `scripts/test-hook-matcher.mjs` (125), `src/htl-mode.ts` (279), `src/live-translator.ts` (587), `src/luna-hooker.ts` (232), `src/luna-modal.ts` (392), `src/overlay-controller.ts` (427; 423 committed + 4 user-WIP lines removed in worktree), `src/overlay-shared.ts` (57), `src/overlay.css` (390), `src/overlay.ts` (361), `src/text-hook-matcher.ts` (274), `src-tauri/capabilities/overlay.json` (15); worktree-only untracked `src-tauri/src/hook_matcher.rs` |
| 8. Auto Copas + semi-auto | `8dde1b7` | 33 files | +21 / -6229 | `src/auto-copas/` 9 files (android-driver 201, arena-text 127, bridge 653, camofox-driver 273, engine 423, page-scripts 718, targets 227, types 123, ui 70 at base / 54 committed after wave 7 trim), `src/semi-auto-copas.ts` (525), `src-tauri/src/camoufox.rs` (947), `src-tauri/examples/bidi_probe.rs` (176), `src-tauri/android/AutoCopasActivity.kt` (100), `scripts/test-copas-scripts.mjs` (290) |

Additional wave content:

- Wave 2 removed XLSX markup/commands, `src-tauri/src/xlsx.rs` module/commands, and the worktree-only `quick-xml` manifest/lock addition.
- Wave 5 preserved plugin parser import/export through `window.CSTL.plugins` (`resolveByExtension`, `resolveByMagic`, `callExtract`, `callPack`, `globalValuesFor`, `getMeta`); removed legacy custom-parser branches, editor/runner, Pyodide cache keep entry, and `isLegacy`/custom parser manager UI.
- Wave 6 moved line-label helpers to `src/line-label.ts` (20 lines); preserved `custom_parser_id`, parser-plugin raw files/buffers, and lazy sidecar for plugin-parser projects.
- Wave 7 also removed HTL/reference-language settings, markup, CSS, state/types, persistence, refresh hooks, i18n keys, and the overlay capability/Vite entry.
- Wave 7 removed Windows overlay and text-hook code from `src-tauri/src/lib.rs`; wave 8 removed AI-companion window/events and Camoufox commands from the same file.
- Wave 8 removed Auto Copas engine selectors, targets, retry UI-specific settings (chat/thinking), dashboard rows, Android bridge automation/bubble methods, AutoCopasActivity patching/manifest registration, and Android overlay permissions. The core `Ulangi jika gagal` API retry option remains.
- EPUB tidy: `src/epub-images.ts` added shared `fileNameFromPath()` (removed repeated filename derivation); `src/epub-ruby.ts` removed unused imports and made internal helpers non-exported. No behavior change.
- Docs updated: `README.md`, `README.en.md`, `PLUGIN_GUIDE.md`, `PLUGIN_GUIDE.en.md`, `.github/workflows/build-tauri.yml` (removed `test:copas` gate, kept `test:text`, `test:furigana`, `test:merge`). `THIRD_PARTY_NOTICES.md` required no change.

## Removed dependencies and scripts

- `package.json`: removed `@tauri-apps/plugin-opener` and script `test:copas`; `package-lock.json` synchronized.
- `src-tauri/Cargo.toml`: removed `tauri-plugin-opener`, `url`, `tokio-tungstenite`, `futures-util`, `walkdir`, `sha1`, `flate2`, `emote-psb`, `rfd`, `windows-sys`; narrowed `tokio` features from `["rt", "rt-multi-thread", "time", "sync", "net", "macros"]` to `["rt"]`; kept `tauri`, `tauri-plugin-clipboard-manager`, `tauri-plugin-dialog`, `base64`, `serde`, `serde_json`, `zip`, `regex`.
- `src-tauri/capabilities/default.json`: removed `opener:default`; capability is now main-window only.
- Worktree-only pre-existing manifest additions removed: `quick-xml` and `unicode-normalization`.
- `src-tauri/Cargo.lock` direct dependency list was manually synchronized in the worktree, but the lockfile remains uncommitted because it also contains pre-existing user WIP/untracked changes; it was not regenerated (Cargo unavailable offline).

## Line totals

- Committed `main → trim/features` diff: **96 files changed, 276 insertions, 24,905 deletions (net -24,629)**.
- Source-line count (method: `wc -l` over `src/`, `scripts/`, `src-tauri/src/`, `src-tauri/android/`, `index.html`, `styles.css`, `overlay.html`, `vite.config.ts`):
  - Base `c114e94`: **61,729**
  - Final worktree: **40,230** (**-21,499**)
  - Difference vs committed diff is due to preserved pre-existing user WIP (notably untracked `src-tauri/src/project_store.rs`, `proofread.rs`, `qa.rs` = 2,089 lines, plus user edits in tracked files).

## Verification (after last code/docs edit)

All commands executed from repo root with Node v26.13.1:

| Command | Result |
|---|---|
| `npm run typecheck` | PASS (`tsc --noEmit`, exit 0) |
| `npm run build` | PASS (`tsc` + `vite v8.3.5`, 83 modules transformed, built in under 1s; PWA generated, 40 precache entries / 5,705.28 KiB; 2 pre-existing `INEFFECTIVE_DYNAMIC_IMPORT` warnings) |
| `npm run test:text` | PASS — 97 text-parsing checks + translation pipeline passed |
| `npm run test:furigana` | PASS — cached, converted, fallback and ruby-preservation checks passed |
| `npm run test:merge` | PASS — prototype poisoning and API compatibility checks passed |
| `npm run version:check` | PASS — all version markers agree with `package.json` (`v0.1.15`) |
| `rustfmt --edition 2021 --config skip_children=true --emit stdout` on `src-tauri/src/lib.rs` and `src-tauri/src/project_store.rs` | PASS — Rust syntax parsed (not a compile check) |
| `node --check scripts/patch-android-bridge.mjs` | PASS |
| `JSON.parse` smoke on `package.json`, `package-lock.json`, `src-tauri/capabilities/default.json` | PASS |
| Old-project normalization smoke (`normalizeLineDict` with removed `ref_lang_*`/unknown keys) | PASS — removed keys dropped, retained `bookmarked`/`custom_raw` kept |

## Unverified items / risks

- **Rust build not run.** `cargo metadata --offline` failed (`failed to download alloc-no-stdlib v3.0.0`); no `cargo check`, Tauri desktop build, Windows installer build, or Rust compilation was executed. Only Rust syntax parsing via rustfmt was run.
- **Android build not run.** No Gradle/APK build or Kotlin compilation; `AndroidBridge.kt` is validated by source inspection only. `scripts/patch-android-bridge.mjs` is syntax-checked but not run against a generated `gen/android`.
- **No cargo lock regeneration.** Direct dependency entries are pruned manually; stale transitive entries may remain in `Cargo.lock` until the next online Cargo operation. Rust compiler/feature validation for narrowed `tokio = ["rt"]` is unverified (code usage is `tokio::task::spawn_blocking` only).
- **Pre-existing user WIP preserved uncommitted** in worktree, including `src-tauri/Cargo.lock`, parts of `src-tauri/src/lib.rs` (worktree contains full trim; selective commits left user-WIP-attributed lines out), `src/native-backend.ts`, untracked `src-tauri/src/project_store.rs`/`proofread.rs`/`qa.rs`, `src/export.ts`, `src/import-source.ts`, `src/proofread.ts`, `src/qa.ts`, `src/project.ts`, `src/render.ts`, and remaining diff on `src/overlay-controller.ts`. Branch HEAD alone does not include those user lines; the worktree is the intended final trimmed state.
- No runtime browser end-to-end smoke of old `.copas`/`.cstl` files was run; compatibility was checked statically (explicit field mapping ignores unknown saved keys) plus the `normalizeLineDict` smoke above.

## Final verification update (2026-12-28)

- Remaining trim leftovers committed in `a07d13b`: overlay-controller
  remnant, Luca txt import block, stale camoufox/engine lines in
  `src-tauri/src/lib.rs` (plus a stray WIP proofread handler line that
  had slipped into trim commits without its module).
- `node_modules/deepmerge` junction was an untrusted mount point;
  recreated via rmdir + `npm install`. `package-lock.json` gained
  safe-deepmerge name/dev metadata only (`1e3543a`).
- Verified on this PC: `npm run build` exit 0 (PWA precache 40 entries),
  `test:merge`, `typecheck`, `test:text` (97 checks),
  `test:furigana` all exit 0.
- Still uncommitted, deliberately: user native-backend WIP
  (`src/native-backend.ts`, `src/export.ts`, `src/project.ts`,
  `src/proofread.ts`, `src/qa.ts`, `src/render.ts`, parts of
  `src-tauri/src/lib.rs`, untracked `project_store.rs` /
  `proofread.rs` / `qa.rs`) and the manually pruned
  `src-tauri/Cargo.lock` (regenerating it bumps many versions beyond
  trim scope, so it was left as-is).
- Rust/Tauri and Android builds remain unverified.
