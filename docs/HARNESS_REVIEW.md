# CopasTool harness review

All ten findings from the original review have regression coverage. The tests use disposable projects. The worker tests run the bundled Python helper and simulate the desktop bridge so they can pause delivery of a result between the Python write and the app import.

## Approvals and concurrent changes

| Finding | Fix | Regression check |
| --- | --- | --- |
| A manual correction made while approval was pending could be overwritten. | [Chat and MCP](../src/agent-mutations.ts) recheck the project, locks, source and affected fields at commit time. [The writer](../src/translate.ts) also enforces locks. | Change and lock one of 11 proposed rows, change another without a lock, approve, and verify that only nine rows are updated. |
| One approval could leave a second worker waiting. | [Every preview](../src/agent-review.ts) has its own ID, resolver and cancellation timer. | Answer two previews in reverse order. Stop a second pair. Verify that all promises settle and no timers remain. |
| Speaker-only changes skipped the approval threshold. | [Preview generation](../src/agent-mutations.ts) compares the actual changed fields, including speaker names and whitespace. | Change 11 speakers and verify approval appears before any names change. |
| Helper output could replace a new manual glossary edit. | [Project sync](../src/copas-skill-runtime.ts) compares the snapshot, current glossary and helper output. A conflict keeps the current text and reports the skipped update. | Use three distinct glossary versions, then repeat with identical manual and helper values. |

## Python helpers

| Finding | Fix | Regression check |
| --- | --- | --- |
| A second export could erase a completed worker's output. | [The per-project queue](../src/skill-work-queue.ts) covers export, execution and import, including reads, edits and checkpoint capture through this app instance. | Pause delivery after Python writes a row. Start `state show`, then release the first result. Verify the next export includes the change. |
| Partially rejected batches lost the accepted rows. | [Batch apply and write](../builtin-skills/copas-skill/Copas-Translate-Skill/scripts/cstl_translate/batch.py) reserve exit 3 for a committed partial result. [The importer](../src/copas-skill-runtime.ts) checks the command, status, result summary and timeout before syncing. | Mix a valid row and an unknown ID. Verify the valid row survives another export. Repeat with an ordinary failure and verify nothing imports. |
| Python ignored editor locks and reported writes the app skipped. | [Lock detection](../builtin-skills/copas-skill/Copas-Translate-Skill/scripts/cstl_translate/state.py) recognizes both `human_locked` and `_human_locked`. The app also retains locks from human-authored Python results. | Check the lock count and apply a three-row batch containing one locked row. Verify only the two accepted changes enter provenance. |

## Validation and project recovery

| Finding | Fix | Regression check |
| --- | --- | --- |
| Validation errors never reached the review panel. | [Review tracking](../src/harness-state.ts) groups blocking errors by line. Revalidation resolves only corrected rows in scope. Manual items are preserved. | Run validation twice, correct one row, recheck just that row, then verify a separate manual item survives. |
| Crossed tags passed token counts. | [The validator](../src/harness-validation.ts) checks closing order for source pairs while allowing movable placeholders and standalone controls. | Reject `<b><i>Halo</b></i>` and accept reordered placeholders inside a balanced pair. |
| A restored chat could reference missing notes. | [Checkpoint backup](../src/skill-work-backup.ts) copies supported UTF-8 text files under the new project ID. It excludes scripts, temporary locks and the generated `project.copas`. | Round-trip nested Markdown, glossary data, decisions, progress and provenance. Check invalid paths and verify edits to a restored copy leave the original unchanged. |

## Verification

Run `npm run test:harness` for the [regression suite](../scripts/test-harness.mjs). Run `cargo test --manifest-path src-tauri/Cargo.toml --lib` for the [native file listing](../src-tauri/src/skills.rs). Chromium checks exercise chat, approval cards, the review panel and backup restoration using browser storage.

Backups made before this change cannot recover work files they never contained. The project queue coordinates operations in one running app instance. Separately launched tools that edit the same working directory are outside that queue.
