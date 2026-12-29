# CopasTool

<div align="center">

  ![Version](https://img.shields.io/badge/Version-v0.1.16-purple?style=for-the-badge)
  ![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Android-blue?style=for-the-badge)
  ![Engine](https://img.shields.io/badge/Engine-Tauri%20v2-orange?style=for-the-badge)

</div>

**English** · [Bahasa Indonesia](./README.md)

A translation helper for visual novels and EPUB novels. It runs as a native Tauri v2 app on Windows and Android, and as a PWA in the browser.

There are two main workflows: send selected text to a web AI through the clipboard and paste the result back, or let the app call an AI API directly. Character glossaries, story context between batches, and export back to the original file format are handled along the way.

---

## Features

### Import
- **File / Folder**: import `.json` or `.epub` one at a time or a whole folder at once. On Android the native folder picker reads subfolders through the Storage Access Framework.
- **ZIP**: import many files from a single `.zip` archive.
- **Plugin / Parser**: import game formats supported by installed plugins, through a dedicated menu or automatic routing by extension and magic signature.
- **Translation**: merge translation results into an existing project.

### Plugin & parser system
Formats that are not supported yet can be added through a `.zip` plugin package installed from **Settings → Plugin & Parser Manager** (`Alt + P`).

What you can install:

1. **Game format parser**: `extract` extraction and `pack` repacking, including binary formats and multi-file archives.
2. **Visual theme**: `theme.css` and `api.setTheme()` for palettes and watermarks.
3. **Custom panel**: extra widgets in the workspace through `panel(parentEl, api)`.
4. **Clipboard hook**: `onCopy` before text is copied, `onApply` before a translation is applied.
5. **Custom command**: registered automatically in the Keyboard Shortcut Manager through `api.registerShortcut()`.

Plugin permissions are declarative, not a sandbox. The runtime does not refuse API calls whose permission was not declared, so `permissions` is a trust contract, not a security boundary. Architecture details, `manifest.json`, and code examples are in [PLUGIN_GUIDE.en.md](./PLUGIN_GUIDE.en.md).

### Copy-paste translation
Select lines, copy them into an AI, paste the result back, apply. The app maps the AI result to the correct line numbers.

- The prompt format is selectable: numbered list, block, XML, JSONL, or JSON array.
- **Optional dialogue tags**: turn off **Use [D]/[N] tags in numbered format** in Project Settings → General → Format & External to copy and apply plain numbered lines (`12. Name: dialogue` / `13. Narration`). The option is also available in dashboard defaults for new projects, and is saved with projects and backups. Line-number and speaker validation remain active; tag-type validation applies only when tags are enabled.
- Speaker groups joined with `&`, including longer groups and mixed comma/ampersand names, are accepted when applying pasted translations.
- By default, the numbered format marks the active file with a `[File: file-name]` line at the start of a batch and whenever the file changes, plus `[D]` (dialogue) / `[N]` (narration) tags on every line. The AI repeats the same tags in its reply, and apply rejects lines whose type changed. Older stored default prompt headers are updated automatically when a project is opened.
- The prompt header is editable, including the variants that use Japanese quotation marks (kagikakko).
- **AI Check**: copy existing translations to have them re-checked, then apply the corrections. Correction reasons are written in the target language.
- Undo and redo for every translation apply.

### Global API (AI)
Connect the app to an AI API so translation, glossary extraction, AI Check, and the AI Agent run without copy-paste.

- **OpenAI Compatible** (GPT, Claude via OpenRouter, DeepSeek, local LLMs), **Gemini API** (Google AI Studio), and **Anthropic**.
- The model list can be fetched straight from the API with the fetch button.
- **Thinking / Reasoning**: turn thinking mode off or on. Each provider uses its own parameter.
- **` thinking` filter**: ` thinking...</think>` blocks and `thought: true` parts from Gemini responses are dropped before a translation is applied.
- **Global generation parameters**: max output tokens, seed, frequency penalty, presence penalty, and reasoning effort (`minimal` through `xhigh`). Used consistently by Auto Translate and the AI Agent.
- **Gemma 4**: `gemma-4-*` models are recognized automatically, and thinking off is sent as `thinkingLevel: "minimal"`.
- **RPM limit** with an automatic pause between requests.
- **Retry if it fails**: failed batches are retried automatically with RPM pacing until stopped.

### Chat Workflow: Copas-Translate-Skill (primary workflow)

The **Chat** page is the main surface for the workflow and the AI Agent. **Copas-Translate-Skill** from [Atho64/Copas-Skill](https://github.com/Atho64/Copas-Skill) ships as a built-in skill, is installed automatically into app skill storage (`_skills/builtin-copas-translate`), and is enabled per project.

- **Modes H / A / B / C are discussed in chat**, not chosen from a menu. The empty Chat state offers starter prompts for Mode H, Mode A, resuming a checkpoint, and QA/review. State the mode in your message; the agent follows Copas-Translate-Skill's `SKILL.md` flow (100% exploration, conventions + voice preview, wave translation, QA, review, export).
- **Real Python helpers** run through the `copas_translate` tool (`module` + `args`), such as `cstl_translate.explore`, `batch`, `state`, `glossary`, `verify`, `scan`, `audit`, `copilot`, `review`, or `export`. Before a command, the active project is synced to `project.copas` in the work folder (`_skill_work/<projectId>`); translation/glossary changes to `project.copas` are synced back into the app after a successful command.
- **Subagents through chat**: `delegateAgents` runs several autonomous subagents in parallel (up to 6) for exploration chunks, translation batches, or review. Subagents read work files with `readSkillWorkFile` and write results with `writeSkillWorkFile` or `copas_translate`; skill references are read with `readSkillFile`.
- **No copy-paste mode in Chat.** When no API key is configured, the agent asks you to set one; there is no paste-prompt card. The Editor keeps its legacy manual paste boxes for editing translations by hand.
- **`human_locked` is never overwritten**: lines chosen/edited by the user are skipped by Copas sync, AI Agent/MCP mutations, auto-translate, AI Check, and skill tools.
- **Three-column Chat layout**: left rail for project + sessions, center conversation + composer, right inspector for workflow (active skills, line progress, `needs_review`, decision log). On narrow screens the panels become drawers opened by `Sesi` / `Panel` buttons.
- **Mechanical validation** remains available for MCP (`run_validation`) and Copas helpers (`verify`, `scan`, `audit`): line count/numbers, dialogue/narration type, names vs glossary, kana/kanji residue + exceptions, control tags, empty translations, and suspicious length.
- **Decision log** records skill/MCP changes, Copas-Skill syncs, user decisions, and project events.

### Custom Skills

Install a skill from a folder via **Settings → Skill & MCP → Install Skill from Folder…**. The folder must contain a `SKILL.md` with frontmatter and instruction body; `scripts/` files may be declared as tools.

```markdown
---
name: honorific-jp-id
description: Japanese honorific conventions for Indonesian
stages: [explore, translate, review] # optional; defaults to all stages
tools:
  - name: check_honorifics
    command: python scripts/check_honorifics.py
    description: Check honorifics in translations
    timeout_ms: 12000
    max_output_bytes: 65536
    schema:
      type: object
      properties:
        lines:
          type: array
          items: { type: object }
      required: [lines]
---
Skill instructions for the model...
```

- Primary built-in skill: **Copas-Translate-Skill** (repo `Atho64/Copas-Skill`, commit `dcf092a`, original `SKILL.md`, `references/`, and `scripts/cstl_translate` files). It is the primary workflow for the Chat Agent and sorts first in the skill list.
- The extra `honorific-jp-id` example (JP→ID honorific conventions + Python `check_honorifics.py`) remains installed.
- Installed skills can be **enabled/disabled per project** (enabled by default). Active skill instructions are injected into the Chat Agent system prompt; subagents receive a compact version and read references through `readSkillFile`.
- Skill tools are called through native function calling. The first call of each tool requires user approval (permission card in Chat, logged to the decision log); subprocesses run with the project work folder as cwd (`<app-data>/storage/_skill_work/<projectId>`), a timeout, and an output size cap. Copas tools need Python 3.10+ on the desktop PATH with `PYTHONPATH` pointing at the skill's `scripts/`. Every call is recorded in the decision log.
- **Android APK** includes Python 3.11 via Chaquopy. In **Settings → Skills & MCP → Install from folder**, select the directory containing `SKILL.md` and `scripts/`. Reinstall skills added with an older Android version to copy their scripts. Chat and subagents can call declared tools through `runSkillTool(skill, tool, input)`. Each project asks for approval again after a reinstall.
- Use `python scripts/example.py` or `python -m package.module` with the module inside `scripts/`. Read JSON from stdin and print JSON to stdout (or declare `output: text`). The Android worker includes the standard library and supports bundled pure Python code. It does not install pip packages or provide a shell. Optional features requiring unavailable libraries remain unavailable. The browser and PWA use text instructions only.
- Try the [word count example](examples/word-count/SKILL.md) by installing its folder and asking Chat to count words in a short passage. Only install trusted scripts. The worker runs with the app’s permissions.
- **Security model, stated plainly**: skill code is code you installed yourself. The app restricts how it is launched (approval, cwd, timeout, output cap) — it is **not a full sandbox**; the process runs with the same OS user privileges as the app.
- **`human_locked` cannot be overwritten by automated processes.** Lines selected/edited by the user are skipped/rejected by auto-translate, AI Agent, AI Check, MCP mutations, and skill tool sync, with the reason reported.

### MCP Server

CopasTool provides a local MCP server (stdio) so external agents such as Claude Code, Codex, or OpenCode can control the project: open a project, read lines + context, read/update the glossary, run mechanical validation, apply translations, and inspect workflow status plus the decision log. The primary workflow runs in the built-in Chat.

- Check the permission under **Settings → Skill & MCP → Enable local MCP server permission**. **Off by default**, desktop only (Android shows a disabled message). This toggle is a **permission flag**, not a button that starts a server from the GUI.
- The stdio server is **launched by the MCP client**, not the app: the client runs `CopasTool.exe --mcp` as a **headless process with no visible window**; stdout is JSON-RPC only, logs go to stderr. On launch the server checks the permission flag written by the toggle; when permission is off it refuses to start with a clear stderr message and a non-zero exit.
- Example agent configuration (Claude Code / Codex / OpenCode, `mcpServers` shape):

```json
{
  "mcpServers": {
    "copastool": {
      "command": "C:\\Program Files\\CopasTool\\CopasTool.exe",
      "args": ["--mcp"]
    }
  }
}
```

- MCP tools: `list_projects`, `open_project`, `get_project_info`, `get_lines`, `get_context`, `search_lines`, `get_glossary`, `update_glossary`, `run_validation`, `apply_translations`, `clear_translations`, `get_harness_status`, `get_decision_log`.
- MCP tools use the same core as the UI/chat agent (the hidden frontend executes the same TS handlers through events), not a second logic path. Large mutations (bulk apply, delete, glossary overwrite) go through the same diff-preview + user approval threshold as the internal AI Agent (**>10 lines**, `PREVIEW_THRESHOLD` in `src/agent-review.ts`), and `human_locked` lines are skipped/rejected and reported. On the headless server without an approval window, approval-required mutations are rejected with a clear message so clients split them into batches of at most 10 lines.
- Protocol proof: `npm run test:mcp` runs `scripts/test-mcp-protocol.mjs` against the built binary (`cd src-tauri && cargo build` first): permission-off refusal, `initialize`, `tools/list`, `tools/call` (`get_project_info`, `get_harness_status`, unknown tool), pure JSON-RPC stdout, and stderr logging. MCP tool handlers are tested in `npm run test:harness`.

#### Remote MCP on desktop

1. Open a project and go to **Settings → Skills & MCP → Remote MCP**. Leave editing off for read-only access. Choose **Start HTTP server**. This starts a loopback listener for this project only. The local stdio permission is independent.
2. To connect from another device, use [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/). Copy the tunnel command and run it in PowerShell on Windows or a terminal on macOS or Linux. Keep the terminal open. Cloudflare handles the HTTPS traffic, including project content and the authorization header. Only use this option for data you can share through Cloudflare.
3. In the remote MCP client choose **Streamable HTTP**, append `/mcp` to the printed HTTPS address (for example, `https://example.trycloudflare.com/mcp`), and use **Copy token** to set `Authorization: Bearer <token>`. Keep tokens private. Clients must support custom headers and send requests without a browser Origin header.
4. Choose **Stop sharing** or close the project to revoke access. Press Ctrl+C in the terminal to stop the tunnel. Each new session uses a fresh token and port.

Remote agents can read the open project's lines, context, glossary and progress, search text and validate without changing the review queue. They cannot browse projects, change projects or read the decision log. Optional edits allow applying or clearing translations and updating the glossary. Small edits can take effect immediately. Review larger changes in Chat within 80 seconds. Locked lines stay protected.

### AI Agent
**Agent Max Turns** defaults to **0** (unlimited). Existing saved limits are preserved.
Chat with an AI that has direct access to the project data. The agent can read, analyze, and change translations through conversation. It lives on the three-column **Chat** page (project/session rail, conversation, workflow inspector) with **Editor** / **Chat** toolbar buttons; conversation history is stored per project. The primary workflow uses Copas-Translate-Skill through `copas_translate`, `readSkillFile`, `readSkillWorkFile`, `editSkillWorkFile`, `writeSkillWorkFile`, and parallel subagents via `delegateAgents`.

Use `editSkillWorkFile` to change one passage in an existing working note. The agent reads the note, quotes the exact passage in `old_text`, and supplies `new_text`. An empty replacement deletes the passage. If the passage has changed or occurs more than once, the edit stops. Set `replace_all` to `true` only for intentional global replacements. For long notes, pass the returned `next_offset` to `readSkillWorkFile` as `offset`.

New project backups include supported UTF-8 working notes, decisions, glossary locks, progress and provenance. Restoring creates a separate copy for the new project. The generated `project.copas`, scripts and temporary locks stay out of the backup. See the [harness review](docs/HARNESS_REVIEW.md) for the concurrency and validation checks.

#### Chat history and backups

Each project saves its named sessions, selected session, and subagent transcripts. A project backup includes the conversation, displayed thinking, tool activity, and the agent's working context, which can contain file excerpts. Treat backups as private.

When a conversation grows long, the agent summarizes older turns for the next model request. You can still read those turns in Chat. Reopening a session restores its current context, including completed tool exchanges. Interrupted calls are never run automatically. Wait for the agent to finish or stop it before switching sessions or projects.

CopasTool imports existing local sessions when you open a project. Older releases may already have discarded tool results or shortened transcripts. A backup can only include the history still available.

**Read tools:**

| Tool | Purpose |
|---|---|
| `getProjectStats()` | Progress summary, line count, file list |
| `getLines(start, end)` | Original text and translations for a line range |
| `getContext(line_num, radius)` | Context around one line, radius 1 to 20 |
| `searchLines(query)` | Search original text, translations, and character names |
| `getCharacterNames()` | Character name list, inconsistencies flagged |
| `analyzeQuality(limit)` | Untranslated lines, translations that are too short, inconsistent names |
| `getProgressReport()` | Progress per file |
| `getGlossary()` | The active glossary |
| `listSettings()` | Every setting that can be changed |
| `getMemory(category?)` / `listMemory()` | Agent memory, with an optional category filter |
| `webSearch(query, source?)` | Search Wikipedia, Jisho, VNDB, or Tavily (needs an API key) |
| `searchVn(query, source?)` | Look up a VN/anime through VNDB or AniList |
| `extractGlossary(query, source?)` | Extract a glossary from VN/anime characters |

**Write tools:**

| Tool | Purpose |
|---|---|
| `applyTranslations(updates)` | Apply translations: `[{num, trans_message, trans_name?}]` |
| `editLine(line_num, fields)` | Edit a single line |
| `editLines(updates)` | Edit several lines at once |
| `clearTranslations(line_nums)` | Delete the translations of specific lines |
| `undoLastAction()` / `redoLastAction()` | Undo or redo the last action |
| `editPrompt(prompt_type, new_prompt)` | Edit the translation, glossary, ai_check, or agent prompt |
| `editGlossary(new_glossary)` | Rewrite the glossary |
| `toggleSetting(setting_name, value)` | Change an app setting |
| `saveMemory(key, value, category, scope?)` / `deleteMemory(key)` | Manage agent memory |

**Delegation and workflow tools:**

| Tool | Purpose |
|---|---|
| `delegateParallelTranslate(startLine, endLine, instruction?)` | Translate a large range through parallel subagents |
| `delegateTranslate(lineNums, instruction?)` | Translate a specific set of lines |
| `delegateAnalyze(lineNums, focus?)` | Analyze translation quality |
| `delegateGlossaryExtract(queries, source?)` | Extract glossaries from several VNs/anime at once |
| `delegateAgent(task, max_turns?)` | An autonomous subagent with its own tool loop |
| `askUser(question, options?)` | An interactive question card; the agent loop pauses until it is answered |
| `setPlan(steps)` / `updatePlanStep(step, status)` / `completePlan()` | A plan checklist shown live in the chat |

Mutations touching more than 10 lines show a diff preview and wait for confirmation.

### Glossary
Character names, places, and special terms, so translations stay consistent.

- Built-in glossary editor with a live preview in the workspace.
- Copy a text selection into an AI for automatic terminology extraction.
- Import names from **VNDB** (VN ID) or **AniList** (media ID).
- Extract names from ruby annotations in an EPUB.
- Import and export the glossary to a text file.

### Proofread & search
- Search both original text and translations.
- Regex, case-sensitive, and exact match options.
- Scope filters: all lines, selected lines only, and so on.
- Replace All.

### Line editor
Click any line to edit the character name, original text, translation, and translation status. On Android the editor slides up from the bottom so the keyboard does not cover it.

Trailing spaces in a translated sentence are preserved as-is (they are used to position text inside the game), and character names may contain commas, e.g. `123. Nino, Menoa, Ichito: hello` is still read as a single name when pasting numbered AI output.

### EPUB
- Standalone images are shown as illustrations between lines and do not add a line number.
- Images attached to a paragraph stay on that text line.

### Furigana
- Furigana conversion uses Kuroshiro and Kuromoji in a separate Web Worker, so the UI does not wait while a long script is processed.
- Output formats: Hiragana (default), Katakana, or Romaji.
- Kanji conversion results are cached, so repeated scrolling does not recompute them.

### Selection & auto-increment
- Select all, select a range, or click manually.
- After a translation is applied, the "From - To" range advances automatically and the next range is selected according to the Translate Batch size.
- Undo for the last apply, plus a progress bar.

### Settings
- Source and target language.
- Lines per batch for translation, glossary, and AI Check.
- How many context lines are copied to the AI, before and after.
- Custom regex filter with a case-sensitive option.
- HTML tag for EPUB parsing.
- **Skill & MCP** tab to install/enable skills per project and turn on the local MCP server (off by default).

### Tools menu
The **Tools** menu in the workspace contains:
- **File List** and **QC Validation**.
- **Text Replacer**: bulk text replacement outside the proofread flow.

### Storage
Projects are stored in the app's storage: the native filesystem when running as a Tauri app, or OPFS in the browser. Projects can be backed up and restored through `.copas` files; the older `.cstl` format is still supported.

Binary data and file assets are stored separately from metadata, so auto-save stays light and the dashboard does not need to load a whole project's contents.

#### Backup to folder

Available in Chrome, Edge, Brave, Opera, the Windows app, and the Android app. Desktop uses the File System Access API, the Windows app uses the native folder picker dialog (`tauri-plugin-dialog`), and Android uses Storage Access Framework folder permission. Firefox, Safari, and other mobile browsers use **Backup All ZIP**.

**How to use it:**
1. Click **Backup to Folder** on the dashboard, then pick a folder.
2. The project is written as `project_name_backup.copas`, including the original EPUB file and supporting assets. Later backups update the same file.
3. Click **Restore from Folder** to pick a `.copas`, `.copas.zip`, or `.cstl` file. Restoring creates a new project.

**Android:** the folder may live on device storage or in a document provider such as Google Drive. Grant access when the dialog asks for it.

**Desktop:** the browser may ask for folder permission again after a restart. Choose **Allow on every visit** when that option appears.

**Cloud sync:** the destination is an ordinary folder, so it can point at a folder owned by a sync app. For example: pick a folder inside Google Drive for Desktop's `My Drive`, or run `rclone sync D:\CSTLBackups drive:CSTL` from Task Scheduler. Dropbox, OneDrive, and Syncthing work the same way.

#### Backup & export save folder (native app)

In the Windows and Android apps, every backup and export (Backup, Backup All ZIP, Export, glossary export) is written to a single save folder.

- The folder is chosen once through a native dialog, then remembered for later saves.
- If the folder can no longer be written to (moved or deleted), the folder picker appears again automatically.
- On Android, cancelling the folder picker still saves the file to the **Download** folder.

**"Always ask where to save" mode:** enable this option in *Dashboard Settings* if you want a Save As dialog on every save, like the browser's "Ask where to save each file" option. While it is on, the remembered save folder is ignored. Cancelling the dialog cancels the save.

### Keyboard shortcuts
Every shortcut can be re-recorded in the **Keyboard Shortcuts** menu.

| Category | Action | Default |
|---|---|---|
| **Dashboard** | Focus the project search box | `/` |
| **Workspace** | Export translation | `Alt + E` |
| | Open Find & Replace (Proofread) | `Alt + R` |
| | Open the Glossary tab | `Alt + G` |
| | Open the AI Check tab | `Alt + K` |
| | Open the Plugin & Parser Manager | `Alt + P` |
| | Open Project Settings | `Alt + S` |
| | Back to Dashboard | `Alt + B` |
| | Open the Bookmark List | `Alt + M` |
| | Run Auto Translate | `Alt + T` |
| **Selection & navigation** | Select all lines | `Alt + A` |
| | Clear the line selection | `Alt + Q` |
| | Select a line range | `Alt + L` |
| | Previous batch | `Alt + ↑` |
| | Next batch | `Alt + ↓` |
| **Translation & undo** | Copy for the AI | `Alt + C` |
| | Focus the AI paste box | `Alt + V` |
| | Apply translation | `Ctrl + Enter` |
| | Undo translation | `Alt + Z` |
| | Redo translation | `Alt + Y` |
| **Plugin** | Custom commands | Registered by the plugin itself |

To change one: open the **Keyboard Shortcuts** menu, click the combination on the action you want to change, then press the new combination. `Backspace` clears a shortcut, `Reset` restores the defaults.

---

## Tutorial

### Start a new project
Click **New Project**, enter a project name, choose the file type you will import (JSON or EPUB), then click **Open**.

### Import a script
In the workspace, click **Import** in the toolbar and pick a file or folder. Every line appears in the table immediately. Files that were already imported are skipped automatically.

### Manual translation (copy-paste)
1. Select lines one by one, or use **Select Range** to select many at once.
2. Click **Copy Translation**, then paste it into ChatGPT, Gemini, or another AI.
3. When the AI finishes, copy its whole response and paste it into the **Paste AI Result** box.
4. Click **Apply**. CopasTool parses the result and fills the translations into the matching lines.

If the result is off, click **Undo**.

### Auto translate via API
1. Click the API settings button in the bottom-right corner of the workspace (the robot icon).
2. Choose the **API type**: OpenAI Compatible, Gemini, or Anthropic.
3. Fill in the **API key** and **Model**. The ↻ button fetches the model list straight from the API.
4. Set **RPM** to match your account limit, then click **Save API**.
5. Select the lines you want to translate and click **Run Auto Translate**.

For thinking models that emit ` thinking...</think>` blocks, enable the **` thinking...</think>` filter** in the API settings.

### Glossary
Fill in the glossary before translating many lines.
1. Open the **Glossary** tab in the workspace.
2. Type character names, places, or special terms into the editor.
3. Or click **Import VNDB/AniList** and enter the VN or media ID.
4. The active glossary is copied automatically every time you copy text to the AI.

### AI Agent
1. Open the **Chat** page with the **Chat** button in the workspace toolbar (a full page in the main navigation, not a floating bubble).
2. Example requests:
   - *"Translate lines 1 to 10"*: the agent fetches the text, translates it, and applies it itself.
   - *"Check character name consistency"*: the agent analyzes and reports inconsistencies.
   - *"Which lines are not translated yet?"*: the agent gives a progress summary.
   - *"Find lines containing 'sayonara'"*: the agent searches and shows the results.
3. Every change can be undone by typing *"undo"* or through the Undo button.

### AI Check
1. Select lines that are already translated.
2. Click **Copy AI Check** to copy the original text and translations in a special format.
3. Paste it into an AI and ask for corrections.
4. Copy the result, paste it into the **Paste AI Check** box, then click **Apply Corrections**.

What also runs during Auto Check:

- **Confidence scoring**: the AI rates each correction (high/medium/low). High-confidence corrections (typos, grammar, wrong names, leftover Japanese characters) are applied automatically, while medium and low go into a manual review queue in the AI Check tab. The **Auto-apply high-confidence corrections** option can be turned off so everything is reviewed manually.
- **Local sanity gate**: corrections identical to the current text are dropped. Rewrites that change more than 60% of the tokens are flagged for review and are not applied automatically.
- **Local linter**: leftover Japanese punctuation (。、・〜ー) and double spaces are fixed without the AI. Leftover CJK characters and names that violate the glossary are sent to the AI as hints.
- **Two-way context**: besides the previous-line context, following-line context is available in Dashboard Settings.
- **JSON format** for the API path, with automatic JSON repair. Plaintext is also supported for manually pasted results.
- **Rejection memory**: corrections you reject are recorded as `REJECTED` entries, so later batches do not propose the same change again.
- **Deep Check**: two passes per batch. The first pass focuses on meaning accuracy, the second on naturalness.
- The default prompt follows a minimal-edit principle: the AI only changes the parts that are wrong.

### Proofread & replace
Open the **Proofread** tab. Enable **Regex** if you need complex patterns, tick **Case Sensitive** or **Exact Match** as needed, then click **Replace All**.

### Export
Click **Export** in the toolbar. The translated file is downloaded in its original format (`.json` or `.epub`). For other game formats, an installed parser plugin runs `pack()`, including binary formats and multi-file archives.

To back up a project with all of its data, click **Backup** on the dashboard. A `.copas` file can be restored at any time through the **Restore** button.

---

## Supported formats

| Format | Import | Export | Notes |
|--------|:------:|:------:|-------|
| `.json` | ✅ | ✅ | |
| `.epub` | ✅ | ✅ | |
| `.zip` | ✅ | no | Contains many files |
| `.copas` / `.cstl` | ✅ | ✅ | Project backup; `.cstl` is the older format |
| Plugin / parser | ✅ | ✅ | Extra formats through a `.zip` plugin package |

---

## Security

CopasTool runs the whole UI in the main window; the trust boundary is defined explicitly.

- **Capability for the main window only.** `src-tauri/capabilities/default.json` only applies to `"windows": ["main"]`. There are no extra webview windows loading third-party pages or overlays.
- **Every native command checks its caller.** Commands in `src-tauri/src/lib.rs` and the other native modules take a `tauri::WebviewWindow` parameter and call `ensure_main_window`. No other page can touch the filesystem even if the capability configuration is changed.
- **`withGlobalTauri: false`.** `window.__TAURI__` is not injected into every webview. The frontend uses the bundled `@tauri-apps/api` import, and runtime detection uses `window.__TAURI_INTERNALS__`.
- **Storage paths are sanitized.** `native_save_file`, `native_read_file`, `native_delete_file`, and `native_list_files` reject absolute paths and `..`, then make sure the target stays inside the app data folder.
- **Writes to a user-chosen folder are guarded.** `native_write_file_to`, `native_read_file_from`, and `native_list_dir` only accept absolute folders that came from the native folder picker dialog. The `dialog:allow-open` permission is only granted to the `main` window. File names are sanitized against `..`, `:`, and absolute paths, and the resulting path must stay inside that folder.
- **`csp: null` is kept on purpose.** A strict CSP would restrict inline styles and scripts, Web Workers, and connections to the AI API you choose. The real security boundary is the capability and the Rust guards above.
- **Skill code tools are not a sandbox.** Skills are code the user installed; the native runner only restricts cwd, timeout, output size, and asks for first-call approval. The process runs with the same OS user privileges.
- **MCP is off by default.** The local `--mcp` server uses stdio and checks permission at launch. Remote MCP opens a token-protected loopback port only when you start sharing. MCP hosting remains desktop-only.

---

## Stack

TypeScript and Vite, compiled to vanilla JS with no framework runtime.

- **Tauri v2**: desktop runtime (NSIS and MSI) and mobile (APK).
- **@tauri-apps/plugin-clipboard-manager**: native clipboard that does not depend on window focus.
- **@tauri-apps/plugin-dialog**: native folder picker for the backup and export save folder, used on Windows and Android.
- **Web Worker storage**: `JSON.stringify` and `JSON.parse` for the project run on a separate thread, so auto-save does not stall the UI.
- **Android native bridge**: Storage Access Framework folder picker, saving to `Download` through MediaStore, and file sharing.
- **JSZip**: `.zip` and `.epub` archive parsing.
- **Kuroshiro + Kuromoji**: furigana conversion.
- **Pako**: compression and decompression.
- **OPFS and IndexedDB**: local file storage and the project database.
- **vite-plugin-pwa**: PWA, install to homescreen, and offline cache.

---

## Development & build

### Prerequisites

- **Node.js 20+** and npm.
- **Rust stable** plus the Tauri dependencies.
- For Android: **Android SDK**, **NDK 26.3.11579264**, and **JDK 17**.

### Commands

| Command | Purpose |
|---------|---------|
| `npm run dev` | Vite dev server on port 5173 |
| `npm run build` | Type-check (`tsc`) then production build into `dist/` |
| `npm run preview` | Local preview of the production build |
| `npm run typecheck` | Type-check TypeScript without emitting |
| `npm run version:check` | Make sure every version marker matches `package.json` |
| `npm run test:text` | Test pasted-text parsing and the translation pipeline |
| `npm run test:furigana` | Test furigana HTML safety |
| `npm run test:merge` | Test the patched build dependency |
| `npm run test:harness` | Test mechanical validation, native Copas-Translate-Skill install, Python tool + project sync, skill/agent prompts, and MCP tool handlers |
| `npm run test:mcp` | Test the headless `--mcp` server end-to-end against a built binary (permission gate, `initialize`, `tools/list`, `tools/call`, pure stdout) |
| `npm run tauri:dev` | Tauri desktop app in dev mode |
| `npm run tauri:build` | Build the Windows installers (NSIS and MSI) |
| `npm run android:init` | Scaffold Android in `src-tauri/gen/` then patch the bridge |
| `npm run android:build` | Patch the Android bridge then build the APK |
| `scripts\build-and-install-android.ps1` | Build, align, sign, and install to a phone over ADB |

`src-tauri/gen/` is in `.gitignore`, so **a fresh clone must run `npm run android:init`** before an Android build. Both Android scripts above already call `scripts/patch-android-bridge.mjs`, which copies `AndroidBridge.kt` from `src-tauri/android/` into the scaffolded project. Without that step the build still runs, but the native bridge is empty. Desktop builds do not need it.

### App version

`package.json → "version"` is the single source of truth. During build and dev, `vite.config.ts` injects the version into the frontend as `__APP_VERSION__` for the dashboard badge and the status bar.

`npm run version:check` is also the first gate in CI. It verifies `tauri.conf.json`, `Cargo.toml`, `Cargo.lock`, the README version badge, and the `__APP_VERSION__` placeholder in `index.html`. To bump the version, change all four places at once and re-run the command.

### CI (`.github/workflows/build-tauri.yml`)

- `version-check`: verify the version, run `npm run test:text`, `npm run test:furigana`, and `npm run test:merge`, then make sure the release tag matches `package.json`.
- `build-windows`: produces `CopasTool_<version>_x64-setup.exe` (NSIS) and `CopasTool_<version>_x64_en-US.msi` (MSI).
- `build-android`: produces aligned and signed APKs for `arm64-v8a`, `armeabi-v7a`, and `x86_64`. The three architectures are built as separate APKs, not one universal APK; each APK is named after the Gradle output target, e.g. `app-arm64-release-unsigned-signed.apk`. The release keystore comes from a repository secret. When the secret is unavailable, the workflow generates a temporary keystore so the build stays green, but the resulting APK cannot update an existing CopasTool installation.
- `publish-release`: uploads the `.exe`, `.msi`, and `.apk` files to a GitHub Release when a `v*` tag is pushed.

Caches used: `Swatinem/rust-cache` for the Windows and Android jobs, `actions/cache` for `~/.gradle`, and the built-in npm cache of `actions/setup-node`. The NDK is not cached because GitHub runners already provide it.

The Kuromoji dictionary in `public/dict/` is about 17 MB. It stays bundled into the APK because furigana needs it, but it is not precached by the service worker. The first launch only downloads the app shell (about 1 MB), and the dictionary is cached the first time furigana is used.

---

## Platform & compatibility

**Windows Desktop (native):**
- Windows 10 and Windows 11, 64-bit.
- Installers are available as NSIS (`.exe`) and Windows Installer (`.msi`).
- Storage uses the native filesystem with no browser quota.

**Android (native):**
- `minSdk` 24, which is Android 7.0 (Nougat) and later.
- APKs are built for `arm64-v8a`, `armeabi-v7a`, and `x86_64`.
- Folder picking and backup through the Storage Access Framework, and saving to the `Download` collection through MediaStore. On Android 10 and later, MediaStore needs no extra storage permission.

**Browser and PWA:**
- Can be installed as a PWA with an offline cache.
- Storage uses OPFS (`navigator.storage.getDirectory()`) with an IndexedDB fallback.
- Chrome / Edge 102+ (recommended), Firefox 111+, Safari 15.2+ (uses the IndexedDB fallback).

---

## Credits

Created by [Atho64](https://github.com/atho64), forked by [LuKazuu](https://github.com/LuKazuu), then forked back and developed further by [Atho64](https://github.com/atho64).

---

## License & third-party attribution

CopasTool is released under the **[MIT License](./LICENSE)**.

The npm dependencies (JSZip, Kuroshiro, Kuromoji, Pako, path-browserify) use permissive licenses. The furigana dictionary uses Kuromoji and IPADIC (Apache 2.0 / NAIST). No copyleft or non-commercial component is bundled or required.

The full list is in **[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)**.
