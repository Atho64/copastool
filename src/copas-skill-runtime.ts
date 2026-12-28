// @module copas-skill-runtime.ts: native bridge between the chat agent and the
// vendored Copas-Skill Python helpers. Keeps a synced project.copas, persists
// work files under _skill_work/<project>, and mirrors safe changes back to the
// open project (human_locked lines are never overwritten).

import { state } from './state';
import type { Line } from './types';
import { escapeStoredNewlines } from './string-utils';
import {
  COPAS_TRANSLATE_SKILL_ID,
  COPAS_TRANSLATE_TOOL,
  approveSkillToolUse,
  ensureBuiltinSkillsInstalled,
  isSkillEnabled,
  listInstalledSkills,
  readSkillFileText,
  skillCodeToolsAvailable,
  skillCodeToolsUnavailableReason,
  type InstalledSkill,
} from './skills';
import {
  nativeReadStorageText,
  nativeRunSkillTool,
  nativeWriteStorageText,
} from './native-harness';
import { buildProjectPersistenceSnapshot, queueAutoSave } from './project';
import { flashHint, pushUndoSnapshot, refreshWorkspaceFast } from './render';
import { logDecision } from './harness-state';

const WORK_ROOT = '_skill_work';
const PROJECT_WORK_FILE = 'project.copas';
const MAX_WORK_FILE_CHARS = 400_000;
const CLI_OUTPUT_CHARS = 11_000;

export interface CopasLineSnapshot {
  num: number;
  trans_message: string;
  trans_name: string | null;
  is_translated: boolean;
}

export interface CopasProjectBefore {
  lines: Map<number, CopasLineSnapshot>;
  glossaryText: string;
}

export interface CopasSyncUpdate extends CopasLineSnapshot {}

export interface CopasSyncResult {
  updates: CopasSyncUpdate[];
  glossaryText: string | null;
  skippedLocked: number[];
  skippedConcurrent: number[];
}

function asStringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} harus array string.`);
  const out: string[] = [];
  let total = 0;
  for (const item of value) {
    if (typeof item !== 'string' && typeof item !== 'number') {
      throw new Error(`${label} harus berisi string.`);
    }
    const text = String(item);
    if (text.includes('\0') || text.length > 8000) throw new Error(`${label} berisi argumen tidak valid.`);
    total += text.length;
    if (total > 30000) throw new Error(`${label} terlalu panjang.`);
    out.push(text);
  }
  return out;
}

function workProjectId(): string {
  return state.currentProjectId || 'no-project';
}

function workPath(rel: string): string {
  return `${WORK_ROOT}/${workProjectId()}/${rel}`;
}

function sanitizeWorkRelPath(rel: unknown): string {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
  const parts = clean.split('/').filter(p => p && p !== '.');
  if (!parts.length || parts.some(p => p === '..' || p.includes(':') || p.includes('\0'))) {
    throw new Error(`Path file kerja tidak valid: "${rel}".`);
  }
  return parts.join('/');
}

function captureProjectBefore(lines: Line[], glossaryText: string): CopasProjectBefore {
  const map = new Map<number, CopasLineSnapshot>();
  for (const l of lines) {
    map.set(l.line_num, {
      num: l.line_num,
      trans_message: escapeStoredNewlines(String(l.trans_message || '')),
      trans_name: l.trans_name == null ? null : String(l.trans_name),
      is_translated: !!l.is_translated,
    });
  }
  return { lines: map, glossaryText: String(glossaryText || '') };
}

function normalizeAfterName(value: unknown): string | null {
  return value === null || value === undefined ? null : escapeStoredNewlines(String(value));
}

/**
 * Pure diff between the exported project snapshot and what the Copas helper
 * wrote back. Only translation fields and glossary text are mirrored.
 */
export function computeCopasProjectSync(
  before: CopasProjectBefore,
  after: Record<string, any>,
  appLines: Line[],
  appGlossary: string,
): CopasSyncResult {
  const updates: CopasSyncUpdate[] = [];
  const skippedLocked: number[] = [];
  const skippedConcurrent: number[] = [];
  const afterLines = Array.isArray(after.lines) ? after.lines as Array<Record<string, any>> : [];
  const afterByNum = new Map<number, Record<string, any>>();
  for (const raw of afterLines) {
    const num = Number(raw?.line_num);
    if (Number.isFinite(num)) afterByNum.set(Math.trunc(num), raw);
  }
  for (const line of appLines) {
    const prior = before.lines.get(line.line_num);
    const next = afterByNum.get(line.line_num);
    if (!prior || !next) continue;
    const nextMsg = escapeStoredNewlines(String(next.trans_message ?? ''));
    const nextName = normalizeAfterName(next.trans_name);
    const nextTranslated = next.is_translated === undefined
      ? (!!nextMsg || !!state.disableEmptyLineValidation)
      : !!next.is_translated;
    const changed = nextMsg !== prior.trans_message
      || nextName !== prior.trans_name
      || nextTranslated !== prior.is_translated;
    if (!changed) continue;
    if (line.human_locked) {
      skippedLocked.push(line.line_num);
      continue;
    }
    const currentMsg = escapeStoredNewlines(String(line.trans_message || ''));
    const currentName = line.trans_name == null ? null : String(line.trans_name);
    if (currentMsg !== prior.trans_message || currentName !== prior.trans_name || !!line.is_translated !== prior.is_translated) {
      skippedConcurrent.push(line.line_num);
      continue;
    }
    updates.push({
      num: line.line_num,
      trans_message: nextMsg,
      trans_name: nextName,
      is_translated: nextTranslated,
    });
  }
  const afterGlossary = typeof after.glossary_text === 'string' ? after.glossary_text : null;
  const glossaryText = afterGlossary !== null && afterGlossary !== before.glossaryText && afterGlossary !== appGlossary
    ? afterGlossary
    : null;
  return { updates, glossaryText, skippedLocked, skippedConcurrent };
}

function applyCopasSync(result: CopasSyncResult, moduleName: string): string {
  const notes: string[] = [];
  if (result.updates.length) {
    pushUndoSnapshot(true, result.updates.map(u => u.num));
    for (const u of result.updates) {
      const line = state.lineByNum.get(u.num);
      if (!line || line.human_locked) continue;
      line.trans_message = u.trans_message;
      line.trans_name = u.trans_name;
      line.is_translated = u.is_translated;
    }
    refreshWorkspaceFast();
    queueAutoSave();
    notes.push(`${result.updates.length} baris tersinkron ke proyek`);
    logDecision({
      actor: 'skill',
      type: 'copas_project_sync',
      summary: `${moduleName}: ${result.updates.length} baris terjemahan disinkronkan dari Copas-Skill.`,
    });
  }
  if (result.glossaryText !== null) {
    state.glossaryText = result.glossaryText;
    void import('./glossary').then(m => m.renderGlossaryPreview()).catch(() => {});
    queueAutoSave();
    notes.push('glosarium tersinkron');
    logDecision({
      actor: 'skill',
      type: 'copas_glossary_sync',
      summary: `${moduleName}: glosarium diperbarui dari Copas-Skill.`,
    });
  }
  if (result.skippedLocked.length) {
    notes.push(`${result.skippedLocked.length} baris human_locked dilewati (${result.skippedLocked.slice(0, 20).join(', ')})`);
  }
  if (result.skippedConcurrent.length) {
    notes.push(`${result.skippedConcurrent.length} baris berubah bersamaan dilewati (${result.skippedConcurrent.slice(0, 20).join(', ')})`);
  }
  if (notes.length) flashHint(`Copas-Skill: ${notes.join('; ')}.`);
  return notes.join('; ');
}

async function exportProjectToWorkdir(): Promise<CopasProjectBefore> {
  if (!state.currentProjectId) {
    throw new Error('Buka proyek terlebih dahulu sebelum menjalankan helper Copas-Translate-Skill.');
  }
  const snapshot = buildProjectPersistenceSnapshot();
  const before = captureProjectBefore(state.lines, state.glossaryText);
  const ok = await nativeWriteStorageText(workPath(PROJECT_WORK_FILE), JSON.stringify(snapshot));
  if (!ok) throw new Error('Gagal menulis project.copas ke folder kerja skill (butuh aplikasi desktop Tauri).');
  return before;
}

async function importProjectFromWorkdir(before: CopasProjectBefore, moduleName: string): Promise<string> {
  const text = await nativeReadStorageText(workPath(PROJECT_WORK_FILE));
  if (!text) return '';
  let after: Record<string, any>;
  try {
    after = JSON.parse(text);
  } catch (err) {
    return `project.copas tidak bisa diparse setelah ${moduleName}: ${err instanceof Error ? err.message : String(err)}`;
  }
  const result = computeCopasProjectSync(before, after, state.lines, state.glossaryText);
  return applyCopasSync(result, moduleName);
}

function resolveCopasTool(toolName: string): { skillId: string; skill: InstalledSkill; tool: InstalledSkill['tools'][number]; prefix: string } {
  if (toolName !== COPAS_TRANSLATE_TOOL) {
    throw new Error(`Tool Copas tidak dikenal: ${toolName}`);
  }
  const skill = listInstalledSkills().find(s => s.id === COPAS_TRANSLATE_SKILL_ID);
  if (!skill) throw new Error('Skill Copas bawaan belum terpasang. Muat ulang aplikasi atau pengaturan Skill.');
  const tool = skill.tools.find(t => t.name === toolName);
  if (!tool) throw new Error(`Tool ${toolName} tidak dideklarasikan oleh ${skill.name}.`);
  return { skillId: COPAS_TRANSLATE_SKILL_ID, skill, tool, prefix: 'cstl_translate.' };
}

function validateCopasInput(input: unknown, prefix: string): { module: string; args: string[] } {
  const rec = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const moduleName = String(rec.module ?? '').trim();
  if (!moduleName || !moduleName.startsWith(prefix) || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(moduleName)) {
    throw new Error(`module harus modul ${prefix}<nama>, contoh ${prefix}audit.`);
  }
  return { module: moduleName, args: asStringArray(rec.args, 'args') };
}

async function runPythonCli(
  skill: InstalledSkill,
  moduleName: string,
  args: string[],
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }> {
  const baseArgs = ['-m', moduleName, ...args];
  const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '');
  const attempts: Array<{ program: string; args: string[] }> = isWindows
    ? [
        { program: 'python', args: baseArgs },
        { program: 'py', args: ['-3', ...baseArgs] },
        { program: 'python3', args: baseArgs },
      ]
    : [
        { program: 'python3', args: baseArgs },
        { program: 'python', args: baseArgs },
      ];
  let lastError = '';
  for (let attempt = 0; attempt < attempts.length; attempt++) {
    const current = attempts[attempt];
    try {
      const result = await nativeRunSkillTool({
        projectId: workProjectId(),
        skillId: skill.id,
        program: current.program,
        args: current.args,
        stdin: '',
        timeoutMs,
        maxOutputBytes,
      });
      if (!result) throw new Error(skillCodeToolsUnavailableReason() || 'Native runner tidak tersedia.');
      return {
        exitCode: result.exit_code,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        truncated: !!result.truncated,
        timedOut: !!result.timed_out,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      // Retry only interpreter-not-found errors; runtime failures return immediately.
      if (!/Gagal menjalankan|not found|tidak ditemukan|os error 2/i.test(lastError)) break;
      try {
        await ensureBuiltinSkillsInstalled();
      } catch { /* best effort */ }
    }
  }
  throw new Error(`Python untuk Copas-Skill tidak bisa dijalankan (${lastError || 'python tidak ditemukan'}). Pasang Python 3.10+ lalu restart aplikasi.`);
}

function clipOutput(text: string, limit = CLI_OUTPUT_CHARS): string {
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n…(output terpotong, ${s.length - limit} karakter lagi)`;
}

export async function runCopasCliTool(toolName: string, input: unknown): Promise<string> {
  if (!skillCodeToolsAvailable()) {
    return `Error: ${skillCodeToolsUnavailableReason() || 'Tool kode skill butuh aplikasi desktop.'}`;
  }
  let resolved: ReturnType<typeof resolveCopasTool>;
  try {
    resolved = resolveCopasTool(toolName);
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
  const { skill, tool, prefix, skillId } = resolved;
  if (!isSkillEnabled(skillId)) {
    return `Error: Skill ${skill.name} nonaktif untuk proyek ini. Aktifkan di Pengaturan > Skill & MCP.`;
  }
  let parsed: { module: string; args: string[] };
  try {
    parsed = validateCopasInput(input, prefix);
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (state.harness.skillToolApprovals[`${skill.id}:${tool.name}`] !== 'approved') {
    const denied = await approveSkillToolUse(skill, tool, parsed);
    if (denied) return `Error: ${denied.error || 'Pemanggilan tool ditolak pengguna.'}`;
  }

  try {
    await ensureBuiltinSkillsInstalled();
  } catch { /* native runner reports missing folder below */ }
  let before: CopasProjectBefore;
  try {
    before = await exportProjectToWorkdir();
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }

  let result: Awaited<ReturnType<typeof runPythonCli>>;
  try {
    result = await runPythonCli(skill, parsed.module, parsed.args, tool.timeoutMs, tool.maxOutputBytes);
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }

  const parts: string[] = [];
  const invocation = `python -m ${parsed.module}${parsed.args.length ? ' ' + parsed.args.join(' ') : ''}`;
  parts.push(`$ ${invocation}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${clipOutput(result.stdout)}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${clipOutput(result.stderr, 3000)}`);
  if (result.timedOut) parts.push(`Timeout setelah ${tool.timeoutMs} ms.`);
  if (result.truncated) parts.push('Output melebihi batas dan dipotong.');
  parts.push(`exit_code: ${result.exitCode === null ? '-' : result.exitCode}`);

  if (result.exitCode === 0) {
    const syncNote = await importProjectFromWorkdir(before, parsed.module);
    if (syncNote) parts.push(`sinkronisasi proyek: ${syncNote}`);
    else parts.push('sinkronisasi proyek: tidak ada perubahan pada project.copas');
  }
  return parts.join('\n\n');
}

export async function readSkillFileForAgent(skillRef: string, relPath: string): Promise<string> {
  return readSkillFileText(String(skillRef || '').trim(), String(relPath || '').trim());
}

export async function readSkillWorkFile(relPath: unknown, maxChars: unknown = 12000): Promise<string> {
  if (!skillCodeToolsAvailable()) throw new Error(skillCodeToolsUnavailableReason());
  const clean = sanitizeWorkRelPath(relPath);
  const text = await nativeReadStorageText(workPath(clean));
  if (text === null) throw new Error(`File kerja "${clean}" belum ada. Jalankan helper Copas dulu atau periksa path.`);
  const limit = Math.max(500, Math.min(40000, Math.trunc(Number(maxChars)) || 12000));
  return text.length > limit
    ? `${text.slice(0, limit)}\n…(terpotong, ${text.length - limit} karakter lagi; baca dengan max_chars lebih besar atau pecah file)`
    : text;
}

export async function writeSkillWorkFile(relPath: unknown, content: unknown): Promise<string> {
  if (!skillCodeToolsAvailable()) throw new Error(skillCodeToolsUnavailableReason());
  const clean = sanitizeWorkRelPath(relPath);
  if (clean === PROJECT_WORK_FILE) {
    throw new Error(`Jangan menulis ${PROJECT_WORK_FILE} langsung; ubah lewat perintah copas_translate agar tersinkron aman.`);
  }
  const text = String(content ?? '');
  if (text.length > MAX_WORK_FILE_CHARS) {
    throw new Error(`Isi file terlalu besar (${text.length} karakter, maks ${MAX_WORK_FILE_CHARS}).`);
  }
  const ok = await nativeWriteStorageText(workPath(clean), text);
  if (!ok) throw new Error(`Gagal menulis file kerja "${clean}".`);
  logDecision({
    actor: 'skill',
    type: 'skill_work_write',
    summary: `Menulis file kerja ${clean} (${text.length} karakter).`,
  });
  return `File kerja "${clean}" ditulis (${text.length} karakter).`;
}
