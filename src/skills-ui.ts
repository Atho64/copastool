// @module skills-ui.ts: settings tab for installed skills (per-project enable),
// installing from a folder, and the global MCP server toggle/status.

import { state } from './state';
import {
  enableSkillForCurrentProject,
  ensureBuiltinSkillInstalled,
  installSkillFromFiles,
  isSkillEnabled,
  listInstalledSkills,
  uninstallSkill,
  skillCodeToolsAvailable,
  skillCodeToolsUnavailableReason,
  type InstalledSkill,
  type SkillFileInput,
} from './skills';
import {
  getMcpStatus,
  handleMcpToggle,
  isMcpEnabled,
  isMcpSupported,
  mcpUnsupportedMessage,
  syncMcpBridge,
} from './mcp-bridge';
import { logDecision } from './harness-state';
import { isTauri } from './native-storage';
import { isAndroidPlatform } from './platform';

const TEXT_SKILL_EXTENSIONS = ['.md', '.txt', '.py', '.js', '.mjs', '.cjs', '.ts', '.sh', '.ps1', '.bat', '.cmd', '.json', '.yaml', '.yml', '.toml', '.rb', '.lua', '.pl', '.java', '.c', '.h', '.cpp'];
const MAX_SKILL_FILE_BYTES = 1024 * 1024;

function setText(id: string, text: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function isTextSkillFile(file: File): boolean {
  const name = file.name.toLowerCase();
  if (name === 'makefile' || name === 'dockerfile') return true;
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return TEXT_SKILL_EXTENSIONS.includes(name.slice(dot));
}

async function collectSkillFiles(files: FileList | File[]): Promise<{ inputs: SkillFileInput[]; skipped: number }> {
  const inputs: SkillFileInput[] = [];
  let skipped = 0;
  for (const file of Array.from(files)) {
    const relSource = file as File & { webkitRelativePath?: string };
    const rel = String(relSource.webkitRelativePath || file.name).replace(/\\/g, '/');
    if (!isTextSkillFile(file) || file.size > MAX_SKILL_FILE_BYTES) {
      skipped++;
      continue;
    }
    try {
      inputs.push({ relativePath: rel, text: await file.text() });
    } catch {
      skipped++;
    }
  }
  return { inputs, skipped };
}

function buildMcpConfigSnippet(): string {
  return JSON.stringify({
    mcpServers: {
      copastool: {
        command: 'CopasTool.exe',
        args: ['--mcp'],
      },
    },
  }, null, 2);
}

async function refreshMcpPanel(): Promise<void> {
  const checkbox = document.getElementById('settingsMcpEnabled') as HTMLInputElement | null;
  const statusEl = document.getElementById('settingsMcpStatus');
  const configEl = document.getElementById('settingsMcpConfig');
  if (!checkbox) return;
  if (!isMcpSupported()) {
    checkbox.checked = false;
    checkbox.disabled = true;
    if (statusEl) statusEl.textContent = mcpUnsupportedMessage();
    if (configEl) configEl.textContent = '';
    return;
  }
  checkbox.disabled = false;
  checkbox.checked = isMcpEnabled();
  const status = await getMcpStatus();
  if (statusEl) statusEl.textContent = status.message;
  if (configEl) configEl.textContent = buildMcpConfigSnippet();
}

function renderSkillCard(skill: InstalledSkill): HTMLElement {
  const card = document.createElement('div');
  card.className = 'skill-card';
  card.dataset.skillId = skill.id;

  const head = document.createElement('div');
  head.className = 'skill-card-head';
  const title = document.createElement('div');
  title.className = 'skill-card-title';
  title.textContent = skill.name;
  const badge = document.createElement('span');
  badge.className = `skill-badge ${skill.source === 'builtin' ? 'is-builtin' : 'is-custom'}`;
  badge.textContent = skill.source === 'builtin' ? 'Bawaan' : 'Custom';
  title.appendChild(badge);
  head.appendChild(title);

  const controls = document.createElement('div');
  controls.className = 'skill-card-controls';
  const enableLabel = document.createElement('label');
  enableLabel.className = 'checkbox-line skill-enable-label';
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.checked = isSkillEnabled(skill.id);
  toggle.disabled = !state.currentProjectId;
  toggle.addEventListener('change', () => {
    enableSkillForCurrentProject(skill.id, toggle.checked);
    logDecision({
      actor: 'user',
      type: 'skill_toggle',
      summary: `Skill "${skill.name}" ${toggle.checked ? 'diaktifkan' : 'dinonaktifkan'} untuk proyek ini.`,
    });
  });
  const toggleText = document.createElement('span');
  toggleText.textContent = 'Aktif di proyek';
  enableLabel.append(toggle, toggleText);
  controls.appendChild(enableLabel);
  if (skill.source !== 'builtin') {
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn btn-outline btn-xs text-danger';
    del.textContent = 'Hapus';
    del.addEventListener('click', async () => {
      if (!confirm(`Hapus skill "${skill.name}"?`)) return;
      try {
        await uninstallSkill(skill.id);
        await renderSkillsSettings();
      } catch (err) {
        setText('skillInstallStatus', `Gagal menghapus skill: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    controls.appendChild(del);
  }
  head.appendChild(controls);
  card.appendChild(head);

  const desc = document.createElement('p');
  desc.className = 'skill-desc';
  desc.textContent = skill.description;
  card.appendChild(desc);

  const meta = document.createElement('div');
  meta.className = 'skill-meta';
  meta.textContent = `Tahap: ${skill.stages.join(', ')} · ${skill.tools.length} tool · ${skill.files?.length || 1} file`;
  card.appendChild(meta);

  if (skill.tools.length) {
    const tools = document.createElement('div');
    tools.className = 'skill-tools';
    for (const tool of skill.tools) {
      const row = document.createElement('div');
      row.className = 'skill-tool-row';
      const cmd = document.createElement('code');
      cmd.textContent = `${tool.name}: ${tool.command}`;
      const info = document.createElement('span');
      info.textContent = `timeout ${Math.round(tool.timeoutMs / 1000)}s · output ≤ ${Math.round(tool.maxOutputBytes / 1024)} KB`;
      row.append(cmd, info);
      tools.appendChild(row);
    }
    if (!skillCodeToolsAvailable()) {
      const note = document.createElement('div');
      note.className = 'skill-tool-disabled';
      note.textContent = skillCodeToolsUnavailableReason();
      tools.appendChild(note);
    }
    card.appendChild(tools);
  }
  return card;
}

export async function renderSkillsSettings(): Promise<void> {
  const listEl = document.getElementById('skillList');
  const noteEl = document.getElementById('skillsPlatformNote');
  if (noteEl) {
    if (isAndroidPlatform()) {
      noteEl.textContent = 'Tool kode skill nonaktif di Android. Instruksi teks skill aktif tetap disuntikkan ke prompt.';
    } else if (!isTauri()) {
      noteEl.textContent = 'Di browser/PWA tool kode tidak bisa dijalankan; hanya instruksi teks skill yang aktif.';
    } else {
      noteEl.textContent = 'Tool kode dijalankan sebagai subprocess lokal di folder kerja proyek (timeout + batas output, approval panggilan pertama).';
    }
  }
  if (!listEl) return;
  listEl.innerHTML = '';
  const skills = listInstalledSkills();
  if (!skills.length) {
    const empty = document.createElement('p');
    empty.className = 'hint-sm';
    empty.textContent = 'Belum ada skill terpasang. Pasang folder berisi SKILL.md atau gunakan skill contoh bawaan.';
    listEl.appendChild(empty);
  } else {
    for (const skill of skills) listEl.appendChild(renderSkillCard(skill));
  }
  await refreshMcpPanel();
}

async function onInstallSkillFolderChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const files = input.files;
  input.value = '';
  if (!files || !files.length) return;
  setText('skillInstallStatus', 'Memasang skill...');
  try {
    const { inputs, skipped } = await collectSkillFiles(files);
    const skill = await installSkillFromFiles(inputs);
    await renderSkillsSettings();
    setText(
      'skillInstallStatus',
      `Skill "${skill.name}" dipasang${skipped ? ` (${skipped} file non-teks/besar dilewati)` : ''}.`,
    );
  } catch (err) {
    setText('skillInstallStatus', `Gagal memasang skill: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let initialized = false;

export async function initSkillsAndMcpSettings(): Promise<void> {
  if (initialized) return;
  initialized = true;
  const folderBtn = document.getElementById('btnInstallSkillFolder');
  const folderInput = document.getElementById('skillFolderInput') as HTMLInputElement | null;
  folderBtn?.addEventListener('click', () => folderInput?.click());
  folderInput?.addEventListener('change', (e) => { void onInstallSkillFolderChange(e); });
  document.getElementById('btnInstallBuiltinSkill')?.addEventListener('click', async () => {
    setText('skillInstallStatus', 'Memastikan skill contoh bawaan...');
    try {
      const skill = await ensureBuiltinSkillInstalled();
      await renderSkillsSettings();
      setText('skillInstallStatus', `Skill contoh "${skill.name}" siap.`);
    } catch (err) {
      setText('skillInstallStatus', `Gagal: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const mcpCheckbox = document.getElementById('settingsMcpEnabled') as HTMLInputElement | null;
  mcpCheckbox?.addEventListener('change', async () => {
    mcpCheckbox.disabled = true;
    try {
      const status = await handleMcpToggle(mcpCheckbox.checked);
      await refreshMcpPanel();
      const statusEl = document.getElementById('settingsMcpStatus');
      if (statusEl) statusEl.textContent = status.message;
    } catch (err) {
      setText('settingsMcpStatus', `Gagal mengubah MCP: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await refreshMcpPanel();
    }
  });
  try {
    await ensureBuiltinSkillInstalled();
  } catch (err) {
    console.warn('[Skills] Builtin skill init failed:', err);
  }
  // Register MCP tools/event listener and sync the native permission flag.
  try { await syncMcpBridge(); } catch (err) { console.warn('[MCP] sync failed:', err); }
  await renderSkillsSettings();
}
