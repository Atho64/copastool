// @module skills.ts: installed custom skills, per-project activation, prompt
// injection per harness stage, and guarded execution of skill code tools.
//
// Security model: skill code is user-installed code. The harness only limits
// how it is launched (project cwd, timeout, output cap, first-call approval),
// it is NOT a full sandbox.

import { state } from './state';
import type { ParsedSkillDoc, SkillStage, SkillToolDecl } from './skills-format';
import { parseSkillMarkdown, skillSlug } from './skills-format';
import { BUILTIN_HONORIFIC_FILES, BUILTIN_HONORIFIC_SKILL_ID } from './builtin-skills';
import { isTauri } from './native-storage';
import { isAndroidPlatform } from './platform';
import {
  nativeDeleteStorageEntry,
  nativeRunSkillTool,
  nativeWriteStorageText,
} from './native-harness';
import { logDecision, saveHarnessState } from './harness-state';

export interface InstalledSkill extends ParsedSkillDoc {
  id: string;
  source: 'builtin' | 'installed';
  installedAt: number;
  /** Relative file paths written under _skills/<id>/ on desktop. */
  files?: string[];
}

export interface SkillFileInput {
  relativePath: string;
  text: string;
}

export interface SkillToolBinding {
  providerName: string;
  skill: InstalledSkill;
  tool: SkillToolDecl;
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
const SKILLS_DIR = '_skills';

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Skill code tools need a desktop Tauri shell; Android & browser/PWA do not have one. */
export function skillCodeToolsAvailable(): boolean {
  return isTauri() && !isAndroidPlatform();
}

export function skillCodeToolsUnavailableReason(): string {
  if (isAndroidPlatform()) {
    return 'Tool kode skill nonaktif di Android. Instruksi teks skill tetap dipakai.';
  }
  if (!isTauri()) {
    return 'Tool kode skill hanya tersedia di aplikasi desktop Tauri; di browser/PWA instruksi teks tetap dipakai.';
  }
  return '';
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
      if (a.source !== b.source) return a.source === 'builtin' ? -1 : 1;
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

async function writeSkillFilesToDisk(skill: InstalledSkill, files: Record<string, string>): Promise<void> {
  if (!skillCodeToolsAvailable()) return;
  for (const [rel, content] of Object.entries(files)) {
    const clean = sanitizeSkillRelPath(rel);
    await nativeWriteStorageText(`${SKILLS_DIR}/${skill.id}/${clean}`, content);
  }
}

function builtinMetadata(): InstalledSkill {
  const doc = parseSkillMarkdown(BUILTIN_HONORIFIC_FILES['SKILL.md'], { fallbackName: 'honorific-jp-id' });
  return {
    ...doc,
    id: BUILTIN_HONORIFIC_SKILL_ID,
    source: 'builtin',
    installedAt: 0,
    files: Object.keys(BUILTIN_HONORIFIC_FILES),
  };
}

/** Ensure the shipped example skill exists (and its script is on disk on desktop). */
export async function ensureBuiltinSkillInstalled(): Promise<InstalledSkill> {
  const fresh = builtinMetadata();
  const existing = listInstalledSkills().find(s => s.id === fresh.id);
  const merged: InstalledSkill = {
    ...fresh,
    installedAt: existing?.installedAt || Date.now(),
  };
  upsertInstalledSkill(merged);
  await writeSkillFilesToDisk(merged, BUILTIN_HONORIFIC_FILES);
  return merged;
}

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
  const fileMap: Record<string, string> = {};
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
  await writeSkillFilesToDisk({ ...doc, id, source: 'installed', installedAt: Date.now(), files: relList }, fileMap);
  const skill: InstalledSkill = {
    ...doc,
    id,
    source: 'installed',
    installedAt: Date.now(),
    files: relList.sort(),
  };
  upsertInstalledSkill(skill);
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
  const list = listInstalledSkills();
  const target = list.find(s => s.id === skillId);
  if (!target) return;
  if (target.source === 'builtin') {
    throw new Error('Skill contoh bawaan tidak bisa dihapus; cukup nonaktifkan per proyek.');
  }
  saveInstalledSkills(list.filter(s => s.id !== skillId));
  if (skillCodeToolsAvailable()) await nativeDeleteStorageEntry(`${SKILLS_DIR}/${skillId}`);
  if (Array.isArray(state.harness.enabledSkills)) {
    state.harness.enabledSkills = state.harness.enabledSkills.filter(id => id !== skillId);
    saveHarnessState();
  }
  logDecision({ actor: 'user', type: 'skill_uninstall', summary: `Skill "${target.name}" dihapus.` });
}

export function enableSkillForCurrentProject(skillId: string, enabled: boolean): void {
  const allIds = listInstalledSkills().map(s => s.id);
  const current = new Set(state.harness.enabledSkills === undefined ? allIds : state.harness.enabledSkills);
  if (enabled) current.add(skillId);
  else current.delete(skillId);
  state.harness.enabledSkills = [...current];
  saveHarnessState();
}

export function isSkillEnabled(skillId: string): boolean {
  const allIds = listInstalledSkills().map(s => s.id);
  const enabled = state.harness.enabledSkills === undefined ? allIds : state.harness.enabledSkills;
  return enabled.includes(skillId);
}

export function getActiveSkills(stage?: SkillStage): InstalledSkill[] {
  const all = listInstalledSkills();
  const enabled = state.harness.enabledSkills === undefined
    ? all.map(s => s.id)
    : state.harness.enabledSkills;
  return all.filter(s => enabled.includes(s.id) && (!stage || s.stages.includes(stage)));
}

function providerToolName(skillId: string, toolName: string): string {
  return `skill_${skillId}_${toolName}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

export function getSkillToolBindings(stage: SkillStage): SkillToolBinding[] {
  if (!skillCodeToolsAvailable()) return [];
  const out: SkillToolBinding[] = [];
  for (const skill of getActiveSkills(stage)) {
    for (const tool of skill.tools) {
      out.push({ providerName: providerToolName(skill.id, tool.name), skill, tool });
    }
  }
  return out;
}

export function buildSkillPromptSection(stage: SkillStage): string {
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
        lines.push('Tool kode skill yang tersedia untuk tahap ini (panggil lewat function calling):');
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

export async function runSkillTool(
  skillId: string,
  toolName: string,
  input: unknown,
  opts: { rememberApproval?: boolean } = {},
): Promise<SkillToolRunResult> {
  const skills = listInstalledSkills();
  const skill = skills.find(s => s.id === skillId);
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

  const approvalKey = `${skill.id}:${tool.name}`;
  if (state.harness.skillToolApprovals[approvalKey] !== 'approved') {
    // Lazy import breaks the cycle skills.ts <-> harness-gates.ts.
    const { requestRuntimeGate } = await import('./harness-gates');
    const decision = await requestRuntimeGate({
      type: 'skill_tool',
      title: `Persetujuan tool skill: ${skill.name} / ${tool.name}`,
      description: 'Panggilan pertama tool kode skill ini membutuhkan persetujuan pengguna.',
      payload: {
        skillId: skill.id,
        skillName: skill.name,
        toolName: tool.name,
        command: tool.command,
        description: tool.description,
        input,
      },
    });
    const rec = asRecord(decision) || {};
    if (rec.cancelled === true || rec.approved !== true) {
      logDecision({
        actor: 'user',
        type: 'skill_tool_denied',
        summary: `Tool skill ${skill.name}/${tool.name} ditolak pengguna.`,
      });
      return { ok: false, error: `Pemanggilan tool skill ${skill.name}/${tool.name} ditolak pengguna.` };
    }
    if (rec.remember !== false && opts.rememberApproval !== false) {
      state.harness.skillToolApprovals[approvalKey] = 'approved';
      saveHarnessState();
    }
    logDecision({
      actor: 'user',
      type: 'skill_tool_approved',
      summary: `Tool skill ${skill.name}/${tool.name} disetujui pengguna.`,
    });
  }

  if (skill.source === 'builtin') {
    await writeSkillFilesToDisk(skill, BUILTIN_HONORIFIC_FILES);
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
  let nativeResult;
  try {
    nativeResult = await nativeRunSkillTool({
      projectId: state.currentProjectId || 'no-project',
      skillId: skill.id,
      program,
      args,
      stdin,
      timeoutMs: tool.timeoutMs,
      maxOutputBytes: tool.maxOutputBytes,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logDecision({
      actor: 'skill',
      type: 'skill_tool_error',
      summary: `Tool skill ${skill.name}/${tool.name} gagal dijalankan.`,
      detail: msg,
    });
    return { ok: false, error: `Gagal menjalankan tool skill: ${msg}` };
  }
  if (!nativeResult) {
    return { ok: false, error: skillCodeToolsUnavailableReason() || 'Native runner tidak tersedia.' };
  }
  const rawOut = String(nativeResult.stdout || '').trim();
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
  if (nativeResult.exit_code !== 0) {
    const detail = String(nativeResult.stderr || rawOut || '').slice(0, 600);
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
