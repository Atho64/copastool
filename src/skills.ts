// @module skills.ts: installed custom/builtin skills, per-project activation,
// prompt injection, reference reading, and guarded execution of skill code.
//
// Security model: skill code is user-installed code. The app only limits how
// it is launched (project cwd, timeout, output cap, first-call approval); it is
// NOT a sandbox.

import { state } from './state';
import type { ParsedSkillDoc, SkillStage, SkillToolDecl } from './skills-format';
import { parseSkillMarkdown, skillSlug } from './skills-format';
import { BUILTIN_HONORIFIC_FILES, BUILTIN_HONORIFIC_SKILL_ID } from './builtin-skills';
import { isTauri } from './native-storage';
import { isAndroidPlatform } from './platform';
import {
  nativeDeleteStorageEntry,
  nativeReadStorageText,
  nativeRunSkillTool,
  nativeWriteStorageText,
} from './native-harness';
import { logDecision, saveHarnessState } from './harness-state';
import { requestSkillApproval } from './skill-approval';

export const COPAS_TRANSLATE_SKILL_ID = 'builtin-copas-translate';
export const COPAS_TRANSLATE_TOOL = 'copas_translate';

const PRIMARY_BUILTIN_IDS = [COPAS_TRANSLATE_SKILL_ID];

export interface InstalledSkill extends ParsedSkillDoc {
  id: string;
  source: 'builtin' | 'installed';
  installedAt: number;
  /** Relative file paths written under _skills/<id>/ in the native app. */
  files?: string[];
  version?: string;
}

export interface SkillFileInput {
  relativePath: string;
  text: string;
}

export interface SkillToolRunResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  rawOutput?: string;
  exitCode?: number | null;
  truncated?: boolean;
  timedOut?: boolean;
}

const SKILLS_STORAGE_KEY = 'cstl_skills_v1';
const BUILTIN_DISK_MANIFEST_KEY = 'cstl_builtin_skill_disk_manifest_v1';
const SKILLS_DIR = '_skills';

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Native Android ships CPython. Desktop uses a local interpreter. */
export function skillCodeToolsAvailable(): boolean {
  return isTauri();
}

export function skillCodeToolsUnavailableReason(): string {
  if (!isTauri()) {
    return 'Di browser/PWA tool kode tidak bisa dijalankan; hanya instruksi teks skill yang aktif.';
  }
  return '';
}

export function isPrimaryBuiltinSkill(skillId: string): boolean {
  return PRIMARY_BUILTIN_IDS.includes(skillId);
}

function isInstalledSkill(value: unknown): value is InstalledSkill {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.id === 'string' && typeof rec.name === 'string' && typeof rec.instructions === 'string'
    && Array.isArray(rec.tools) && Array.isArray(rec.stages);
}

export function listInstalledSkills(): InstalledSkill[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(SKILLS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isInstalledSkill).sort((a, b) => {
      const ap = isPrimaryBuiltinSkill(a.id) ? 0 : a.source === 'builtin' ? 1 : 2;
      const bp = isPrimaryBuiltinSkill(b.id) ? 0 : b.source === 'builtin' ? 1 : 2;
      if (ap !== bp) return ap - bp;
      if (ap === 0) return PRIMARY_BUILTIN_IDS.indexOf(a.id) - PRIMARY_BUILTIN_IDS.indexOf(b.id);
      return a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

function saveInstalledSkills(list: InstalledSkill[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(SKILLS_STORAGE_KEY, JSON.stringify(list));
  } catch (err) {
    console.warn('[Skills] Gagal menyimpan daftar skill:', err);
  }
}

function upsertInstalledSkill(skill: InstalledSkill): void {
  const list = listInstalledSkills().filter(s => s.id !== skill.id);
  list.push(skill);
  saveInstalledSkills(list);
}

function sanitizeSkillRelPath(rel: string): string {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = clean.split('/').filter(p => p && p !== '.');
  if (!parts.length || parts.some(p => p === '..' || p.includes(':'))) {
    throw new Error(`Path file skill tidak valid: "${rel}".`);
  }
  return parts.join('/');
}

function readDiskManifest(): Record<string, string> {
  const store = storage();
  if (!store) return {};
  try {
    const parsed = JSON.parse(store.getItem(BUILTIN_DISK_MANIFEST_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeDiskManifest(manifest: Record<string, string>): void {
  const store = storage();
  if (!store) return;
  try { store.setItem(BUILTIN_DISK_MANIFEST_KEY, JSON.stringify(manifest)); } catch { /* ignore */ }
}

async function writeSkillFilesToDisk(skill: InstalledSkill, files: Record<string, string>): Promise<void> {
  if (!skillCodeToolsAvailable()) return;
  const manifest = readDiskManifest();
  const signature = `r2:${skill.version || 'v1'}:${Object.keys(files).length}`;
  if (skill.source === 'builtin' && manifest[skill.id] === signature) return;
  // Remove any previous version first so dropped files (or stale caches) never linger.
  if (!await nativeDeleteStorageEntry(`${SKILLS_DIR}/${skill.id}`)) {
    throw new Error(`Could not replace the files for ${skill.name}.`);
  }
  let allOk = true;
  for (const [rel, content] of Object.entries(files)) {
    const clean = sanitizeSkillRelPath(rel);
    try {
      const ok = await nativeWriteStorageText(`${SKILLS_DIR}/${skill.id}/${clean}`, content);
      if (!ok) allOk = false;
    } catch (err) {
      allOk = false;
      console.warn(`[Skills] Gagal menulis ${skill.id}/${clean}:`, err);
    }
  }
  if (!allOk) throw new Error(`Failed to install all files for ${skill.name}.`);
  if (skill.source === 'builtin') {
    manifest[skill.id] = signature;
    writeDiskManifest(manifest);
  }
}

export async function getSkillFiles(skillId: string): Promise<Record<string, string>> {
  if (skillId === BUILTIN_HONORIFIC_SKILL_ID) return BUILTIN_HONORIFIC_FILES;
  if (skillId === COPAS_TRANSLATE_SKILL_ID) {
    const mod = await import('./builtin-copas-skill');
    const bundles = await mod.loadCopasBuiltinSkills();
    return bundles[skillId]?.files || {};
  }
  return {};
}

function metadataFromFiles(
  id: string,
  files: Record<string, string>,
  fallbackName: string,
  extraTools: SkillToolDecl[],
  version?: string,
): InstalledSkill {
  const doc = parseSkillMarkdown(files['SKILL.md'], { fallbackName });
  const tools = [...doc.tools, ...extraTools];
  return {
    ...doc,
    id,
    source: 'builtin',
    installedAt: 0,
    files: Object.keys(files).sort(),
    tools,
    ...(version ? { version } : {}),
  };
}

function copasTranslateToolDecl(): SkillToolDecl {
  return {
    name: COPAS_TRANSLATE_TOOL,
    command: '__builtin__:copas_translate',
    description: 'Jalankan helper Python Copas-Translate-Skill pada proyek aktif (project.copas di folder kerja). Modul contoh: cstl_translate.explore, cstl_translate.batch, cstl_translate.verify, cstl_translate.scan, cstl_translate.audit, cstl_translate.copilot, cstl_translate.state, cstl_translate.glossary, cstl_translate.review, cstl_translate.export.',
    schema: {
      type: 'object',
      properties: {
        module: { type: 'string', description: 'Nama modul, mis. "cstl_translate.explore".' },
        args: { type: 'array', items: { type: 'string' }, description: 'Argumen CLI setelah nama modul, mis. ["scan","project.copas"].' },
      },
      required: ['module'],
      additionalProperties: false,
    },
    timeoutMs: 300000,
    maxOutputBytes: 524288,
    outputMode: 'text',
  };
}

async function builtinCopasMetadata(): Promise<InstalledSkill[]> {
  const mod = await import('./builtin-copas-skill');
  const bundles = await mod.loadCopasBuiltinSkills();
  return [
    metadataFromFiles(
      COPAS_TRANSLATE_SKILL_ID,
      bundles[COPAS_TRANSLATE_SKILL_ID].files,
      'copas-translate-skill',
      [copasTranslateToolDecl()],
      mod.COPAS_SKILL_VERSION,
    ),
  ];
}

function builtinHonorificMetadata(): InstalledSkill {
  return metadataFromFiles(
    BUILTIN_HONORIFIC_SKILL_ID,
    BUILTIN_HONORIFIC_FILES,
    'honorific-jp-id',
    [],
    '1',
  );
}

async function installBuiltinMetadata(fresh: InstalledSkill): Promise<InstalledSkill> {
  const existing = listInstalledSkills().find(s => s.id === fresh.id);
  const merged: InstalledSkill = {
    ...fresh,
    installedAt: existing?.installedAt || Date.now(),
  };
  upsertInstalledSkill(merged);
  const files = await getSkillFiles(fresh.id);
  await writeSkillFilesToDisk(merged, files);
  return merged;
}

/** Ensure all shipped builtin skills exist and their runtime files are on disk. */
export async function ensureBuiltinSkillsInstalled(): Promise<InstalledSkill[]> {
  const shipped = new Set([BUILTIN_HONORIFIC_SKILL_ID, COPAS_TRANSLATE_SKILL_ID]);
  const existing = listInstalledSkills();
  const staleBuiltin = existing.filter(s => s.source === 'builtin' && !shipped.has(s.id));
  if (staleBuiltin.length) {
    saveInstalledSkills(existing.filter(s => s.source !== 'builtin' || shipped.has(s.id)));
    const manifest = readDiskManifest();
    for (const stale of staleBuiltin) {
      if (skillCodeToolsAvailable()) await nativeDeleteStorageEntry(`${SKILLS_DIR}/${stale.id}`);
      delete manifest[stale.id];
    }
    writeDiskManifest(manifest);
    if (state.harness) {
      const staleIds = new Set(staleBuiltin.map(s => s.id));
      if (Array.isArray(state.harness.enabledSkills)) {
        state.harness.enabledSkills = state.harness.enabledSkills.filter(id => !staleIds.has(id));
      }
      state.harness.disabledSkills = (state.harness.disabledSkills || []).filter(id => !staleIds.has(id));
    }
  }
  const honorific = await installBuiltinMetadata(builtinHonorificMetadata());
  const copas = await builtinCopasMetadata();
  const installed: InstalledSkill[] = [honorific];
  for (const meta of copas) installed.push(await installBuiltinMetadata(meta));
  return installed;
}

/** Backward-compatible alias: ensures every builtin skill and returns honorific. */
export async function ensureBuiltinSkillInstalled(): Promise<InstalledSkill> {
  const all = await ensureBuiltinSkillsInstalled();
  return all[0];
}

const updatingSkills = new Set<string>();

export async function installSkillFromFiles(inputFiles: SkillFileInput[]): Promise<InstalledSkill> {
  const files = inputFiles
    .map(f => ({ relativePath: String(f.relativePath || '').replace(/\\/g, '/'), text: String(f.text ?? '') }))
    .filter(f => f.relativePath);
  const skillMdCandidates = files.filter(f => /(^|\/)SKILL\.md$/i.test(f.relativePath));
  if (!skillMdCandidates.length) {
    throw new Error('Folder skill tidak berisi SKILL.md.');
  }
  skillMdCandidates.sort((a, b) => a.relativePath.length - b.relativePath.length);
  const mdPath = skillMdCandidates[0].relativePath;
  const rootPrefix = mdPath.slice(0, mdPath.length - 'SKILL.md'.length);
  const mdEntry = files.find(f => f.relativePath === mdPath)!;
  const folderName = rootPrefix.split('/').filter(Boolean).pop() || 'skill';
  const doc = parseSkillMarkdown(mdEntry.text, { fallbackName: folderName });
  const id = `skill_${skillSlug(doc.name)}`;
  const fileMap: Record<string, string> = Object.create(null);
  const relList: string[] = [];
  for (const f of files) {
    if (!f.relativePath.startsWith(rootPrefix)) continue;
    const rel = f.relativePath.slice(rootPrefix.length);
    if (!rel || rel.includes('..')) continue;
    try {
      const clean = sanitizeSkillRelPath(rel);
      if (clean.length > 240) continue;
      fileMap[clean] = f.text;
      relList.push(clean);
    } catch {
      /* skip unsafe path */
    }
  }
  const previous = listInstalledSkills().find(s => s.id === id);
  const skill: InstalledSkill = {
    ...doc,
    id,
    source: 'installed',
    installedAt: Math.max(Date.now(), (previous?.installedAt || 0) + 1),
    files: relList.sort(),
  };
  if (isAndroidPlatform() && skillCodeToolsAvailable()) {
    for (const tool of skill.tools) {
      if (!isPythonSkillTool(skill, tool)) throw new Error(`${tool.name}: Android requires python scripts/tool.py or python -m module inside scripts/.`);
    }
  }
  if (updatingSkills.has(id)) throw new Error('This skill is already being installed.');
  updatingSkills.add(id);
  try {
    // Withdraw the old tool declarations before replacing any scripts. Even
    // an interrupted installation must not reuse the previous approval.
    if (previous?.tools.length && skillCodeToolsAvailable()) {
      upsertInstalledSkill({ ...previous, tools: [] });
      if (findInstalledSkill(id)?.tools.length) throw new Error('Could not disable the previous skill.');
    }
    await writeSkillFilesToDisk(skill, fileMap);
    upsertInstalledSkill(skill);
    if (findInstalledSkill(id)?.installedAt !== skill.installedAt) throw new Error('Could not save the skill.');
  } finally {
    updatingSkills.delete(id);
  }
  enableSkillForCurrentProject(id, true);
  logDecision({
    actor: 'user',
    type: 'skill_install',
    summary: `Skill "${skill.name}" dipasang.`,
    detail: `${skill.tools.length} tool dideklarasikan; ${relList.length} file disimpan.`,
  });
  return skill;
}

export async function uninstallSkill(skillId: string): Promise<void> {
  if (updatingSkills.has(skillId)) throw new Error('This skill is being installed.');
  const list = listInstalledSkills();
  const target = list.find(s => s.id === skillId);
  if (!target) return;
  if (target.source === 'builtin') {
    throw new Error('Skill bawaan tidak bisa dihapus; nonaktifkan per proyek lewat pengaturan.');
  }
  saveInstalledSkills(list.filter(s => s.id !== skillId));
  if (skillCodeToolsAvailable()) await nativeDeleteStorageEntry(`${SKILLS_DIR}/${skillId}`);
  if (state.harness) {
    if (Array.isArray(state.harness.enabledSkills)) {
      state.harness.enabledSkills = state.harness.enabledSkills.filter(id => id !== skillId);
    }
    state.harness.disabledSkills = (state.harness.disabledSkills || []).filter(id => id !== skillId);
    saveHarnessState();
  }
  logDecision({ actor: 'user', type: 'skill_uninstall', summary: `Skill "${target.name}" dihapus.` });
}

export function enableSkillForCurrentProject(skillId: string, enabled: boolean): void {
  const h = state.harness;
  const allIds = listInstalledSkills().map(s => s.id);
  h.disabledSkills = (h.disabledSkills || []).filter(id => id !== skillId);
  if (enabled) {
    const current = new Set(h.enabledSkills === undefined ? allIds : h.enabledSkills);
    current.add(skillId);
    h.enabledSkills = [...current];
  } else {
    h.disabledSkills = [...new Set([...(h.disabledSkills || []), skillId])];
    if (Array.isArray(h.enabledSkills)) h.enabledSkills = h.enabledSkills.filter(id => id !== skillId);
  }
  saveHarnessState();
}

export function isSkillEnabled(skillId: string): boolean {
  const h = state.harness;
  if ((h.disabledSkills || []).includes(skillId)) return false;
  if (h.enabledSkills === undefined) return true;
  if (h.enabledSkills.includes(skillId)) return true;
  // Primary builtins stay enabled for projects saved before they shipped.
  return isPrimaryBuiltinSkill(skillId);
}

export function getActiveSkills(stage?: SkillStage): InstalledSkill[] {
  return listInstalledSkills().filter(s => isSkillEnabled(s.id) && (!stage || s.stages.includes(stage)));
}

export function buildSkillPromptSection(stage?: SkillStage): string {
  const active = getActiveSkills(stage);
  if (!active.length) return '';
  const codeOk = skillCodeToolsAvailable();
  const blocks: string[] = [];
  for (const skill of active) {
    const lines: string[] = [];
    lines.push(`=== SKILL INSTRUCTIONS: ${skill.name} ===`);
    lines.push(skill.instructions.trim());
    if (skill.tools.length) {
      lines.push('');
      if (codeOk) {
        lines.push('Tool kode skill yang tersedia (panggil lewat function calling):');
        for (const tool of skill.tools) {
          lines.push(`- ${tool.name}${tool.description ? `: ${tool.description}` : ''} | input schema: ${JSON.stringify(tool.schema)}`);
        }
      } else {
        lines.push('Tool kode skill nonaktif di platform ini; ikuti hanya instruksi teks di atas.');
      }
    }
    lines.push(`=== END SKILL INSTRUCTIONS: ${skill.name} ===`);
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

export interface AgentSkillPromptOptions {
  /** Compact mode is used for spawned subagents to keep their context lean. */
  compact?: boolean;
}

/** Prompt section for the chat agent; Copas-Skill is the primary workflow. */
export function buildAgentSkillPromptSection(opts: AgentSkillPromptOptions = {}): string {
  const active = getActiveSkills();
  if (!active.length) return '';
  const activeIds = active.map(s => s.id);
  const hasCopas = activeIds.includes(COPAS_TRANSLATE_SKILL_ID);
  const out: string[] = [];
  if (hasCopas && skillCodeToolsAvailable()) {
    out.push(`## WORKFLOW UTAMA: COPAS-TRANSLATE-SKILL

Copas-Skill terpasang native dan menjadi workflow utama proyek ini. Jangan membuat pipeline tandingan bila helper Copas-Skill bisa dipakai.

- Mode H, A, B, dan C TIDAK dipilih lewat menu. Pengguna menyebut mode di chat. Ikuti mode yang diminta; bila tidak disebut, tanyakan sekali dengan askUser sebelum mulai.
- Tidak ada mode copy-paste. Jangan meminta pengguna menyalin prompt ke AI lain. Bila API key belum ada, minta pengguna mengisi Pengaturan API.
- Proyek aktif sudah diekspor ke \`project.copas\` di folder kerja tool (cwd sama untuk setiap perintah). Sidecar Copas (\`project.copas.decisions.json\`, \`.provenance.jsonl\`, \`glossary.locked.json\`, \`work/\`) tersimpan di folder itu.
- Jalankan helper lewat tool \`copas_translate\` dengan \`module\` + \`args\`; jangan menulis perintah shell \`PYTHONPATH=...\` sendiri.
- Jika batch apply/write mengembalikan exit_code 3, baris yang diterima sudah disimpan. Tinjau laporan sinkronisasi dan perbaiki hanya baris yang ditolak. Jangan ulangi seluruh batch.
- Untuk tahap paralel (explore chunk, batch terjemahan, review), panggil \`delegateAgents\` agar subagent bekerja bersamaan. Subagent membaca file kerja dengan \`readSkillWorkFile\` dan menulis hasil dengan \`writeSkillWorkFile\` atau \`copas_translate\`. Untuk revisi catatan yang sudah ada, gunakan \`editSkillWorkFile(path, old_text, new_text, replace_all?)\`. Baca bagian yang akan direvisi terlebih dahulu.
- Baca referensi skill dengan \`readSkillFile(skill, path)\` bila instruksi menyuruh membaca file \`references/...\`.
- Setelah perintah yang mengubah \`project.copas\`, perubahan terjemahan/glosarium disinkronkan otomatis ke proyek aplikasi. Baris \`human_locked\` tidak boleh ditimpa.
- ${isAndroidPlatform() ? 'Android menyediakan Python 3.11 bawaan. Gunakan copas_translate tanpa shell atau pip.' : 'Desktop memerlukan Python 3.10+.'}`);
  }
  if (skillCodeToolsAvailable()) {
    for (const skill of active) {
      for (const tool of skill.tools.filter(tool => isPythonSkillTool(skill, tool))) {
        out.push(`runSkillTool(skill="${skill.id}", tool="${tool.name}", input): ${tool.description || tool.name}. JSON input: ${JSON.stringify(tool.schema)}`);
      }
    }
  } else {
    out.push('Browser/PWA: use skill text only. Python and work-file tools are unavailable.');
  }
  out.push('');
  if (opts.compact) {
    out.push('Skill aktif (baca detail dengan `readSkillFile` bila perlu):');
    for (const skill of active) {
      out.push(`- ${skill.name}: ${skill.description}`);
      const refs = (skill.files || []).filter(f => /^references\/.*\.md$/i.test(f) || f === 'SKILL.md').slice(0, 12);
      if (refs.length) out.push(`  File: ${refs.join(', ')}${(skill.files || []).length > refs.length ? ', ...' : ''}`);
    }
  } else {
    for (const skill of active) {
      out.push(`=== SKILL INSTRUCTIONS: ${skill.name} ===`);
      out.push(skill.instructions.trim());
      if (skill.tools.length) {
        out.push('');
        out.push('Tool tersedia:');
        for (const tool of skill.tools) out.push(`- ${tool.name}: ${tool.description || tool.name}`);
      }
      const refs = (skill.files || []).filter(f => /^references\/.*\.md$/i.test(f));
      if (refs.length) {
        out.push('');
        out.push(`Referensi (baca lewat readSkillFile(skill="${skill.name}", path="..."): ${refs.join(', ')}`);
      }
      out.push(`=== END SKILL INSTRUCTIONS: ${skill.name} ===`);
      out.push('');
    }
  }
  return out.join('\n').trim();
}

export function findInstalledSkill(ref: string): InstalledSkill | null {
  const needle = String(ref || '').trim().toLowerCase();
  if (!needle) return null;
  const list = listInstalledSkills();
  return list.find(s => s.id.toLowerCase() === needle)
    || list.find(s => s.name.toLowerCase() === needle)
    || list.find(s => `skill_${skillSlug(s.name)}` === needle)
    || null;
}

export async function readSkillFileText(skillRef: string, relPath: string): Promise<string> {
  const skill = findInstalledSkill(skillRef);
  if (!skill) throw new Error(`Skill tidak ditemukan: "${skillRef}".`);
  const clean = sanitizeSkillRelPath(relPath);
  const bundled = await getSkillFiles(skill.id);
  if (bundled[clean] !== undefined) {
    const text = bundled[clean];
    const LIMIT = 80000;
    return text.length > LIMIT ? `${text.slice(0, LIMIT)}\n\n…(terpotong, ${text.length - LIMIT} karakter lagi)` : text;
  }
  if (!skillCodeToolsAvailable()) {
    throw new Error(`File "${clean}" tidak tersedia di bundle browser/PWA.`);
  }
  const text = await nativeReadStorageText(`${SKILLS_DIR}/${skill.id}/${clean}`);
  if (text === null) throw new Error(`File "${clean}" tidak ditemukan pada skill ${skill.name}.`);
  const LIMIT = 80000;
  return text.length > LIMIT ? `${text.slice(0, LIMIT)}\n\n…(terpotong, ${text.length - LIMIT} karakter lagi)` : text;
}

function splitCommandLine(command: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let escaped = false;
  for (const ch of String(command || '').trim()) {
    if (escaped) { cur += ch; escaped = false; continue; }
    if (ch === '\\' && quote !== '"') { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  if (quote) throw new Error('Command tool skill memiliki tanda kutip yang tidak ditutup.');
  return tokens;
}

/** Only the installed manifest supplies the command. Chat supplies JSON stdin. */
function isPythonSkillTool(skill: InstalledSkill, tool: SkillToolDecl): boolean {
  let tokens: string[];
  try { tokens = splitCommandLine(tool.command); } catch { return false; }
  const program = tokens.shift();
  if (!program || !['py', 'python', 'python3'].includes(program)) return false;
  if (program === 'py' && tokens[0] === '-3') tokens.shift();
  if (tokens[0] === '-m') {
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(tokens[1] || '')) return false;
    const stem = 'scripts/' + tokens[1].replace(/\./g, '/');
    return !!skill.files?.some(f => f === stem + '.py' || f === stem + '/__main__.py');
  }
  const script = tokens[0] || '';
  return /^scripts\/.+\.py$/.test(script) && !!skill.files?.includes(script);
}

export async function runAgentSkillTool(
  ref: string,
  name: string,
  input: unknown,
  opts: { isCancelled?: () => boolean } = {},
): Promise<string> {
  const skill = findInstalledSkill(ref);
  const tool = skill?.tools.find(t => t.name === name);
  if (!skill || !tool || !isPythonSkillTool(skill, tool)) throw new Error('Unknown Python skill tool.');
  const project = state.currentProjectId;
  if (!project) throw new Error('Open a project first.');
  const { withSkillWork } = await import('./skill-work-queue');
  return withSkillWork(project, async () => {
    if (project !== state.currentProjectId || findInstalledSkill(skill.id)?.installedAt !== skill.installedAt) {
      throw new Error('Project or skill changed.');
    }
    const result = await runSkillTool(skill.id, tool.name, input, opts);
    if (!result.ok) throw new Error(result.error);
    return typeof result.result === 'string' ? result.result : JSON.stringify(result.result ?? {});
  });
}

function validateSimpleSchema(schema: Record<string, unknown>, input: unknown): string | null {
  if (!schema || typeof schema !== 'object') return null;
  const req = schema.required;
  if (Array.isArray(req)) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return 'Input tool harus berupa object JSON.';
    }
    const rec = input as Record<string, unknown>;
    for (const key of req) {
      if (typeof key === 'string' && rec[key] === undefined) {
        return `Field wajib "${key}" tidak ada di input tool.`;
      }
    }
  }
  const props = schema.properties;
  if (props && typeof props === 'object' && input && typeof input === 'object' && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const propMap = props as Record<string, unknown>;
    for (const [key, spec] of Object.entries(propMap)) {
      const val = rec[key];
      if (val === undefined || !spec || typeof spec !== 'object') continue;
      const specRec = spec as Record<string, unknown>;
      const type = specRec.type;
      const actual = Array.isArray(val) ? 'array' : typeof val;
      if (type === 'string' && actual !== 'string') return `Field "${key}" harus string.`;
      if (type === 'number' && actual !== 'number') return `Field "${key}" harus number.`;
      if (type === 'boolean' && actual !== 'boolean') return `Field "${key}" harus boolean.`;
      if (type === 'array' && actual !== 'array') return `Field "${key}" harus array.`;
      if (type === 'object' && (actual !== 'object' || val === null)) return `Field "${key}" harus object.`;
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function approveSkillToolUse(
  skill: InstalledSkill,
  tool: SkillToolDecl,
  input: unknown,
  opts: { isCancelled?: () => boolean } = {},
): Promise<SkillToolRunResult | null> {
  const project = state.currentProjectId;
  const approvalKey = skill.source === 'installed'
    ? `${skill.id}:${skill.installedAt}:${tool.name}` : `${skill.id}:${tool.name}`;
  if (state.harness.skillToolApprovals[approvalKey] === 'approved') return null;
  const decision = await requestSkillApproval({
    requireReview: skill.source === 'installed',
    skillId: skill.id,
    skillName: skill.name,
    toolName: tool.name,
    command: tool.command,
    description: tool.description,
    detail: JSON.stringify(input ?? {}).slice(0, 400),
    isCancelled: opts.isCancelled,
  });
  if (decision.cancelled) {
    return { ok: false, error: `Pemanggilan tool skill ${skill.name}/${tool.name} dibatalkan.` };
  }
  const current = findInstalledSkill(skill.id);
  if (project !== state.currentProjectId || !isSkillEnabled(skill.id)
    || current?.installedAt !== skill.installedAt || !current?.tools.some(t => t.name === tool.name)) {
    return { ok: false, error: 'Project or skill changed.' };
  }
  if (!decision.approved) {
    logDecision({
      actor: 'user',
      type: 'skill_tool_denied',
      summary: `Tool skill ${skill.name}/${tool.name} ditolak pengguna.`,
    });
    return { ok: false, error: `Pemanggilan tool skill ${skill.name}/${tool.name} ditolak pengguna.` };
  }
  state.harness.skillToolApprovals[approvalKey] = 'approved';
  saveHarnessState();
  logDecision({
    actor: 'user',
    type: 'skill_tool_approved',
    summary: `Tool skill ${skill.name}/${tool.name} diizinkan untuk proyek ini.`,
  });
  return null;
}

async function executeNativeTool(
  skill: InstalledSkill,
  toolName: string,
  program: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
  maxOutputBytes: number,
) {
  return nativeRunSkillTool({
    projectId: state.currentProjectId || 'no-project',
    skillId: skill.id,
    program,
    args,
    stdin,
    timeoutMs,
    maxOutputBytes,
  }).catch(err => {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      __error: msg,
    } as const;
  });
}

export async function runSkillTool(
  skillId: string,
  toolName: string,
  input: unknown,
  opts: { isCancelled?: () => boolean } = {},
): Promise<SkillToolRunResult> {
  const skill = listInstalledSkills().find(s => s.id === skillId);
  if (!skill) return { ok: false, error: `Skill tidak ditemukan: ${skillId}.` };
  if (!isSkillEnabled(skillId)) {
    return { ok: false, error: `Skill "${skill.name}" tidak aktif untuk proyek ini.` };
  }
  const tool = skill.tools.find(t => t.name === toolName);
  if (!tool) return { ok: false, error: `Tool "${toolName}" tidak dideklarasikan oleh skill "${skill.name}".` };
  if (!skillCodeToolsAvailable()) {
    return { ok: false, error: skillCodeToolsUnavailableReason() };
  }
  const schemaErr = validateSimpleSchema(tool.schema, input);
  if (schemaErr) return { ok: false, error: schemaErr };

  const denied = await approveSkillToolUse(skill, tool, input, opts);
  if (denied) return denied;

  if (skill.source === 'builtin') {
    await writeSkillFilesToDisk(skill, await getSkillFiles(skill.id));
  }
  let tokens: string[];
  try {
    tokens = splitCommandLine(tool.command);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!tokens.length) return { ok: false, error: 'Command tool skill kosong.' };
  const program = tokens[0];
  const args = tokens.slice(1);
  const stdin = JSON.stringify(input ?? {});
  const nativeResult = await executeNativeTool(skill, tool.name, program, args, stdin, tool.timeoutMs, tool.maxOutputBytes);
  if (!nativeResult) {
    return { ok: false, error: skillCodeToolsUnavailableReason() || 'Native runner tidak tersedia.' };
  }
  if ('__error' in nativeResult) {
    const msg = nativeResult.__error;
    logDecision({
      actor: 'skill',
      type: 'skill_tool_error',
      summary: `Tool skill ${skill.name}/${tool.name} gagal dijalankan.`,
      detail: msg,
    });
    return { ok: false, error: `Gagal menjalankan tool skill: ${msg}` };
  }
  const rawOut = String(nativeResult.stdout || '').trim();
  const rawErr = String(nativeResult.stderr || '').trim();
  if (nativeResult.timed_out) {
    const error = `Tool skill timeout setelah ${tool.timeoutMs} ms.`;
    logDecision({ actor: 'skill', type: 'skill_tool_timeout', summary: `${skill.name}/${tool.name}: ${error}` });
    return { ok: false, error, rawOutput: rawOut, exitCode: nativeResult.exit_code, timedOut: true };
  }
  if (nativeResult.truncated) {
    const error = `Output tool skill melebihi batas ${tool.maxOutputBytes} byte.`;
    logDecision({ actor: 'skill', type: 'skill_tool_truncated', summary: `${skill.name}/${tool.name}: ${error}` });
    return { ok: false, error, rawOutput: rawOut, exitCode: nativeResult.exit_code, truncated: true };
  }
  if (tool.outputMode === 'text') {
    if (nativeResult.exit_code !== 0) {
      const detail = (rawErr || rawOut).slice(0, 1200);
      const error = `Tool skill keluar dengan kode ${nativeResult.exit_code}: ${detail || '(tanpa output)'}`;
      logDecision({
        actor: 'skill',
        type: 'skill_tool_failed',
        summary: `Tool skill ${skill.name}/${tool.name} gagal (exit ${nativeResult.exit_code}).`,
        detail: detail.slice(0, 600),
      });
      return { ok: false, error, rawOutput: rawOut, exitCode: nativeResult.exit_code };
    }
    logDecision({
      actor: 'skill',
      type: 'skill_tool_call',
      summary: `Tool skill ${skill.name}/${tool.name} dipanggil.`,
      detail: rawOut.slice(0, 500),
    });
    return {
      ok: true,
      result: { exit_code: nativeResult.exit_code, stdout: rawOut, stderr: rawErr },
      rawOutput: rawOut,
      exitCode: nativeResult.exit_code,
    };
  }
  if (nativeResult.exit_code !== 0) {
    const detail = (rawErr || rawOut).slice(0, 600);
    const error = `Tool skill keluar dengan kode ${nativeResult.exit_code}: ${detail || '(tanpa output)'}`;
    logDecision({
      actor: 'skill',
      type: 'skill_tool_failed',
      summary: `Tool skill ${skill.name}/${tool.name} gagal (exit ${nativeResult.exit_code}).`,
      detail,
    });
    return { ok: false, error, rawOutput: rawOut, exitCode: nativeResult.exit_code };
  }
  let parsed: unknown;
  try {
    parsed = rawOut ? JSON.parse(rawOut) : {};
  } catch {
    const error = 'Output tool skill bukan JSON valid';
    logDecision({
      actor: 'skill',
      type: 'skill_tool_invalid_json',
      summary: `Tool skill ${skill.name}/${tool.name}: ${error}.`,
      detail: rawOut.slice(0, 600),
    });
    return { ok: false, error: `${error}: ${rawOut.slice(0, 300)}`, rawOutput: rawOut, exitCode: nativeResult.exit_code };
  }
  logDecision({
    actor: 'skill',
    type: 'skill_tool_call',
    summary: `Tool skill ${skill.name}/${tool.name} dipanggil.`,
    detail: `Input: ${JSON.stringify(input ?? {}).slice(0, 400)} | Output: ${rawOut.slice(0, 400)}`,
  });
  return { ok: true, result: parsed, rawOutput: rawOut, exitCode: nativeResult.exit_code };
}

export function formatSkillToolResultForModel(skillName: string, toolName: string, result: SkillToolRunResult): string {
  if (result.ok) {
    return `Tool skill "${skillName}/${toolName}" result:\n${JSON.stringify(result.result ?? null)}`;
  }
  return `Tool skill "${skillName}/${toolName}" error: ${result.error || 'tidak diketahui'}`;
}
