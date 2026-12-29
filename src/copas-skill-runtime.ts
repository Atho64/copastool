// @module copas-skill-runtime.ts: native bridge between the chat agent and the
// vendored Copas-Skill Python helpers. Keeps a synced project.copas, persists
// work files under _skill_work/<project>, and mirrors safe changes back to the
// open project (human_locked lines are never overwritten).

import { withSkillWork } from './skill-work-queue';
import { beginPlanActivity } from './agent-plan';
import { isAndroidPlatform } from './platform';
import { requestApprovalCard } from './skill-approval';
import { t } from './i18n';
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
  nativeDeleteStorageEntry,
  nativeRunSkillTool,
  nativeWriteStorageText,
  type NativeSkillMarkdownFile,
} from './native-harness';
import { buildProjectPersistenceSnapshot, queueAutoSave } from './project';
import { flashHint, pushUndoSnapshot, refreshWorkspaceFast } from './render';
import { logDecision, reviewChangedLines } from './harness-state';
import { isAdvisorEnabled } from './model-roles';
import type { AdvisorFinding, AdvisorReviewPreResult } from './advisor-review';

const WORK_ROOT = '_skill_work';
const PROJECT_WORK_FILE = 'project.copas';
const MAX_WORK_FILE_CHARS = 400_000;
const CLI_OUTPUT_CHARS = 11_000;

export interface CopasLineSnapshot {
  num: number;
  trans_message: string;
  trans_name: string | null;
  is_translated: boolean;
  human_locked?: boolean;
}

export interface CopasProjectBefore {
  lines: Map<number, CopasLineSnapshot>;
  glossaryText: string;
}

export interface CopasSyncUpdate extends CopasLineSnapshot {}

export interface CopasSyncResult {
  updates: CopasSyncUpdate[];
  glossaryText: string | null;
  glossaryConflict: boolean;
  skippedLocked: number[];
  skippedConcurrent: number[];
}

export interface HarnessArtifact {
  kind: 'markdown' | 'glossary';
  name: string;
  content: string;
  edited?: boolean;
}

export type HarnessArtifactHandler = (artifact: HarnessArtifact) => void;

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
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('Path file kerja wajib berupa teks yang tidak kosong.');
  const clean = rel.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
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
    const lock = !!(next.human_locked || next._human_locked) && !line.human_locked;
    const changed = lock || nextMsg !== prior.trans_message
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
      ...(lock ? { human_locked: true } : {}),
    });
  }
  const afterGlossary = typeof after.glossary_text === 'string' ? after.glossary_text : null;
  const changed = afterGlossary !== null && afterGlossary !== before.glossaryText && afterGlossary !== appGlossary;
  const glossaryConflict = changed && appGlossary !== before.glossaryText;
  const glossaryText = changed && !glossaryConflict ? afterGlossary : null;
  return { updates, glossaryText, glossaryConflict, skippedLocked, skippedConcurrent };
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
      if (u.human_locked) line.human_locked = true;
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
  reviewChangedLines(result.updates.map(u => u.num));
  if (result.glossaryConflict) notes.push('glosarium berubah bersamaan, perubahan helper dilewati');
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

async function importProjectFromWorkdir(projectId: string, before: CopasProjectBefore, moduleName: string, isCancelled: () => boolean): Promise<{ note: string; changed: number[] }> {
  const text = await nativeReadStorageText(workPath(PROJECT_WORK_FILE));
  if (projectId !== state.currentProjectId) throw new Error('Proyek sudah berubah.');
  if (!text) throw new Error('project.copas tidak ditemukan setelah helper selesai.');
  let after: Record<string, any>;
  try {
    after = JSON.parse(text);
  } catch (err) {
    throw new Error(`project.copas tidak bisa diparse setelah ${moduleName}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const { checkJapaneseResidue, validateTranslation } = await import('./stream-rules');
  if (isCancelled() || projectId !== state.currentProjectId) throw new Error('Sinkronisasi dibatalkan.');
  const result = computeCopasProjectSync(before, after, state.lines, state.glossaryText);
  const changedText = result.updates.filter(update => {
    const prior = before.lines.get(update.num)!;
    return update.trans_message !== prior.trans_message || update.trans_name !== prior.trans_name;
  });
  if (changedText.length) {
    const validation = validateTranslation({
      sync: { ...result, updates: changedText },
      appLines: changedText.map(update => state.lineByNum.get(update.num)!),
      appGlossary: result.glossaryText ?? state.glossaryText,
    }, {
      format: state.aiTranslationFormat,
      exceptions: state.harness.exceptions,
      checkResidue: checkJapaneseResidue(state.targetLang),
    });
    if (!validation.ok) throw new Error(validation.correctiveInstruction);
  }
  return { note: applyCopasSync(result, moduleName), changed: changedText.map(update => update.num) };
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
  projectId: string,
  skill: InstalledSkill,
  moduleName: string,
  args: string[],
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean; markdownFiles: NativeSkillMarkdownFile[] }> {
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
        projectId,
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
        markdownFiles: result.markdown_files || [],
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (isAndroidPlatform()) throw new Error(`Android Python worker failed. ${lastError}`);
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

export async function runCopasCliTool(
  toolName: string,
  input: unknown,
  onArtifact?: HarnessArtifactHandler,
  options: { isCancelled?: () => boolean; onProgress?: (message: string) => void; scope?: string } = {},
): Promise<string> {
  if (!skillCodeToolsAvailable()) {
    return `Error: ${skillCodeToolsUnavailableReason()}`;
  }
  const projectId = state.currentProjectId;
  if (!projectId) return 'Error: Buka proyek terlebih dahulu.';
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

  const isCancelled = () => projectId !== state.currentProjectId || !!options.isCancelled?.();
  const finishTodo = beginPlanActivity(`${parsed.module.replace(/^cstl_translate\./, '')} ${parsed.args[0] || ''}`.trim());
  try {
    const { text, changed } = await withSkillWork(projectId, async () => {
      if (isCancelled()) throw new Error('Copas dibatalkan.');
      await ensureBuiltinSkillsInstalled();
      if (isCancelled()) throw new Error('Copas dibatalkan.');
      return executeCopasCommand(projectId, skill, tool, parsed, onArtifact, finishTodo, isCancelled);
    });
    if (!changed.length || isCancelled() || !isAdvisorEnabled()) return text;
    try {
      const { reviewProjectWave } = await import('./agent-advisor');
      const review = await reviewProjectWave(changed, { isCancelled, onProgress: options.onProgress, scope: options.scope });
      return `${text}\n\n${review}`;
    } catch (error) {
      return `${text}\n\nReview model kedua gagal: ${error instanceof Error ? error.message : String(error)}`;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    finishTodo('failed', message);
    return 'Error: ' + message;
  }
}

async function executeCopasCommand(
  projectId: string,
  skill: InstalledSkill,
  tool: InstalledSkill['tools'][number],
  parsed: { module: string; args: string[] },
  onArtifact: HarnessArtifactHandler | undefined,
  finishTodo: ReturnType<typeof beginPlanActivity>,
  isCancelled: () => boolean,
): Promise<{ text: string; changed: number[] }> {
  const before = await exportProjectToWorkdir();
  if (isCancelled()) throw new Error('Copas dibatalkan.');
  const run = (args: string[]) => runPythonCli(projectId, skill, parsed.module, args, tool.timeoutMs, tool.maxOutputBytes);
  let args = parsed.args;
  if (parsed.module === 'cstl_translate.copilot' && args[0] === 'resolve'
      && !args.includes('--dry-run') && !args.includes('--preview-json')) {
    // A project's general Python permission never authorizes human decisions.
    // The queue holds the worksheet stable while the user reviews the exact text.
    const preview = await run([...args, '--preview-json']);
    if (preview.exitCode !== 0 || preview.timedOut || preview.truncated) {
      finishTodo('failed', 'Pratinjau tidak tersedia');
      return { text: 'Error: ' + clipOutput(preview.stdout || preview.stderr || 'Copilot preview unavailable'), changed: [] };
    }
    const plan = JSON.parse(preview.stdout) as {
      preview_id: string;
      preview: Array<{ line_num: number; before: string; after: string }>;
      skipped: number;
    };
    if (!plan.preview.length) {
      finishTodo('done', 'Tidak ada perubahan');
      return { text: `Copilot: applied=0, locked=0, skipped=${plan.skipped}`, changed: [] };
    }
    const stale = () => isCancelled()
      || plan.preview.some(row => {
        const line = state.lineByNum.get(row.line_num);
        const original = before.lines.get(row.line_num);
        return !line || !original || !!line.human_locked || !!line._hidden
          || escapeStoredNewlines(line.trans_message || '') !== original.trans_message
          || (line.trans_name ?? null) !== original.trans_name || line.is_translated !== original.is_translated;
      });
    if (stale()) {
      finishTodo('failed', 'Pratinjau kedaluwarsa');
      return { text: 'Error: Copilot preview expired.', changed: [] };
    }
    const answer = await requestApprovalCard({
      requireReview: true,
      isCancelled: stale,
      badge: 'Copilot',
      title: t('Tinjau dan kunci {n} baris', { n: plan.preview.length }),
      description: t('Periksa terjemahan akhir. Setelah disetujui, agent tidak dapat menimpa baris ini.'),
      rows: plan.preview.map(row => [`#${row.line_num}`, row.before === row.after
        ? row.after : `${row.before}\n→ ${row.after}`]),
      confirmLabel: t('Terapkan dan kunci'),
      denyLabel: t('Batal'),
    });
    if (!answer.approved || stale()) {
      finishTodo('failed', 'Perubahan tidak diterapkan');
      return { text: 'Copilot cancelled. No changes or locks applied.', changed: [] };
    }
    args = [...args, '--expected-preview', plan.preview_id];
  }
  const result = await run(args);
  if (isCancelled()) throw new Error('Copas dibatalkan.');

  for (const file of result.markdownFiles) {
    onArtifact?.({ kind: 'markdown', name: file.path, content: file.content });
  }

  const parts: string[] = [];
  const invocation = `python -m ${parsed.module}${parsed.args.length ? ' ' + parsed.args.join(' ') : ''}`;
  parts.push(`$ ${invocation}`);
  if (result.stdout.trim()) parts.push(`stdout:\n${clipOutput(result.stdout)}`);
  if (result.stderr.trim()) parts.push(`stderr:\n${clipOutput(result.stderr, 3000)}`);
  if (result.timedOut) parts.push(`Timeout setelah ${tool.timeoutMs} ms.`);
  if (result.truncated) parts.push('Output melebihi batas dan dipotong.');
  parts.push(`exit_code: ${result.exitCode === null ? '-' : result.exitCode}`);

  // The bundled batch helper reserves exit 3 for a committed mixed batch.
  const wave = parsed.module === 'cstl_translate.batch' && ['apply', 'write'].includes(parsed.args[0]);
  const partial = wave && result.exitCode === 3 && /^applied [1-9]\d* of \d+; rejected [1-9]\d*\s*$/m.test(result.stdout);
  let changed: number[] = [];
  if (!result.timedOut && (result.exitCode === 0 || partial)) {
    if (partial) parts.push('Sebagian baris ditolak. Hanya baris yang diterima disinkronkan.');
    const synced = await importProjectFromWorkdir(projectId, before, parsed.module, isCancelled);
    if (wave) changed = synced.changed;
    if (synced.note) parts.push(`sinkronisasi proyek: ${synced.note}`);
    else parts.push('sinkronisasi proyek: tidak ada perubahan pada project.copas');
  }
  if (partial) finishTodo('failed', 'Sebagian baris ditolak');
  else if (result.timedOut || result.exitCode !== 0) finishTodo('failed', result.timedOut ? 'Waktu habis' : `Kode keluar ${result.exitCode ?? 'tidak diketahui'}`);
  else finishTodo('done');
  return { text: parts.join('\n\n'), changed };
}

export async function readAdvisorContext(projectId: string): Promise<{ mode: string; styleGuide: string }> {
  return withSkillWork(projectId, async () => {
    if (state.currentProjectId !== projectId || !skillCodeToolsAvailable()) return { mode: '', styleGuide: '' };
    const [decisions, styleGuide] = await Promise.all([
      nativeReadStorageText(workPath(`${PROJECT_WORK_FILE}.decisions.json`)).then(text => text || nativeReadStorageText(workPath('decisions.json'))),
      nativeReadStorageText(workPath('STYLE_GUIDE.md')).then(text => text || nativeReadStorageText(workPath('work/STYLE_GUIDE.md'))),
    ]);
    let mode = '';
    if (decisions) {
      const conventions = JSON.parse(decisions.replace(/^\uFEFF/, '')).conventions;
      mode = String(conventions?.mode ?? '').toUpperCase();
    }
    return { mode, styleGuide: (styleGuide || '').slice(0, 12000) };
  });
}

export async function runAdvisorPreflight(
  projectId: string,
  findings: AdvisorFinding[],
  isCancelled: () => boolean,
): Promise<AdvisorReviewPreResult | null> {
  if (!skillCodeToolsAvailable()) return null;
  return withSkillWork(projectId, async () => {
    if (isCancelled()) return null;
    const { skill, tool } = resolveCopasTool(COPAS_TRANSLATE_TOOL);
    const dir = '_advisor';
    const input = `${dir}/findings_wave.jsonl`;
    await exportProjectToWorkdir();
    if (isCancelled()) return null;
    if (!await nativeWriteStorageText(workPath(input), findings.map(f => JSON.stringify(f)).join('\n'))) {
      throw new Error('Gagal menyiapkan temuan advisor untuk review pre.');
    }
    try {
      const run = await runPythonCli(projectId, skill, 'cstl_translate.review', ['pre', PROJECT_WORK_FILE, input, '--dir', dir], tool.timeoutMs, tool.maxOutputBytes);
      if (isCancelled() || run.exitCode !== 0 || run.timedOut) return { acceptedIds: [] };
      const accepted = await nativeReadStorageText(workPath(`${dir}/findings_wave.pre.jsonl`));
      const rejected = await nativeReadStorageText(workPath(`${dir}/rejected_wave.jsonl`));
      return {
        acceptedIds: (accepted || '').split(/\r?\n/).filter(Boolean).map(row => JSON.parse(row).id),
        rejected: (rejected || '').split(/\r?\n/).filter(Boolean).map(row => {
          const parsed = JSON.parse(row);
          return { id: parsed.id, line_num: parsed.line_num, reason: parsed._reject };
        }),
      };
    } finally {
      if (state.currentProjectId === projectId) {
        await Promise.all([input, `${dir}/findings_wave.pre.jsonl`, `${dir}/rejected_wave.jsonl`].map(file => nativeDeleteStorageEntry(workPath(file))));
      }
    }
  });
}

export async function applyAdvisorBatch(
  projectId: string,
  updates: Array<{ num: number; oldText: string; newText: string }>,
  isCancelled: () => boolean,
): Promise<number> {
  return withSkillWork(projectId, async () => {
    if (isCancelled()) return 0;
    const { skill, tool } = resolveCopasTool(COPAS_TRANSLATE_TOOL);
    const before = await exportProjectToWorkdir();
    if (isCancelled()) return 0;
    const rows = updates.flatMap(update => {
      const live = state.lineByNum.get(update.num);
      if (!live || live.human_locked || live._hidden || live.trans_message !== update.oldText
        || before.lines.get(update.num)?.trans_message !== escapeStoredNewlines(update.oldText)) return [];
      return [{ line_num: update.num, trans_message: update.newText }];
    });
    if (!rows.length) return 0;
    const file = '_advisor/patches.jsonl';
    if (!await nativeWriteStorageText(workPath(file), rows.map(row => JSON.stringify(row)).join('\n'))) {
      throw new Error('Gagal menyiapkan patch advisor.');
    }
    try {
      if (isCancelled()) return 0;
      const result = await runPythonCli(projectId, skill, 'cstl_translate.batch', ['apply', PROJECT_WORK_FILE, file, '--source', 'adversarial'], tool.timeoutMs, tool.maxOutputBytes);
      if (isCancelled()) return 0;
      const partial = result.exitCode === 3 && /^applied [1-9]\d* of \d+; rejected [1-9]\d*\s*$/m.test(result.stdout);
      if (result.timedOut || (result.exitCode !== 0 && !partial)) throw new Error(clipOutput(result.stderr || result.stdout));
      return (await importProjectFromWorkdir(projectId, before, 'advisor', isCancelled)).changed.length;
    } finally {
      if (state.currentProjectId === projectId) await nativeDeleteStorageEntry(workPath(file));
    }
  });
}

export async function readSkillFileForAgent(skillRef: string, relPath: string): Promise<string> {
  return readSkillFileText(String(skillRef || '').trim(), String(relPath || '').trim());
}

export async function readSkillWorkFile(relPath: unknown, maxChars: unknown = 12000, offset: unknown = 0): Promise<string> {
  if (!skillCodeToolsAvailable()) throw new Error(skillCodeToolsUnavailableReason());
  const clean = sanitizeWorkRelPath(relPath);
  const project = state.currentProjectId;
  if (!project) throw new Error('Buka proyek sebelum membaca file kerja.');
  const path = workPath(clean);
  const text = await withSkillWork(project, () => nativeReadStorageText(path));
  if (project !== state.currentProjectId) throw new Error('Proyek sudah berubah.');
  if (text === null) throw new Error('File kerja belum ada: ' + clean);
  const start = Number(offset);
  if (!Number.isSafeInteger(start) || start < 0 || start > text.length) {
    throw new Error('Offset harus berupa bilangan bulat antara 0 dan ' + text.length + '.');
  }
  const limit = Math.max(1, Math.min(40000, Math.trunc(Number(maxChars)) || 12000));
  let end = Math.min(text.length, start + limit);
  // Keep a surrogate pair together when paging through Japanese text.
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end += limit === 1 ? 1 : -1;
  const part = text.slice(start, end);
  return end === text.length ? part : part + '\n…(next_offset=' + end + ', total=' + text.length + ')';
}

async function changeWorkFile(
  relPath: unknown,
  change: (path: string) => Promise<{ text: string; count: number }>,
  onArtifact?: HarnessArtifactHandler,
): Promise<string> {
  if (!skillCodeToolsAvailable()) throw new Error(skillCodeToolsUnavailableReason());
  const project = state.currentProjectId;
  if (!project) throw new Error('Buka proyek sebelum mengubah file kerja.');
  const clean = sanitizeWorkRelPath(relPath);
  if (clean.toLowerCase().replace(/[. ]+$/, '') === PROJECT_WORK_FILE) {
    throw new Error('Jangan menulis project.copas langsung; gunakan copas_translate.');
  }
  const path = workPath(clean);
  return withSkillWork(project, async () => {
    if (project !== state.currentProjectId) throw new Error('Proyek sudah berubah.');
    const { text, count } = await change(path);
    if (text.length > MAX_WORK_FILE_CHARS) throw new Error('Isi file terlalu besar (maks ' + MAX_WORK_FILE_CHARS + ' karakter).');
    if (project !== state.currentProjectId) throw new Error('Proyek sudah berubah.');
    if (!await nativeWriteStorageText(path, text)) throw new Error('Gagal menyimpan file kerja ' + clean);
    if (project !== state.currentProjectId) throw new Error('Proyek berubah setelah file disimpan.');
    const summary = count
      ? 'File kerja "' + clean + '" diedit (' + count + ' penggantian, ' + text.length + ' karakter).'
      : 'File kerja "' + clean + '" ditulis (' + text.length + ' karakter).';
    logDecision({ actor: 'skill', type: count ? 'skill_work_edit' : 'skill_work_write', summary });
    if (/\.md$/i.test(clean)) onArtifact?.({ kind: 'markdown', name: clean, content: text, edited: count > 0 });
    return summary;
  });
}

export async function writeSkillWorkFile(
  relPath: unknown,
  content: unknown,
  onArtifact?: HarnessArtifactHandler,
): Promise<string> {
  return changeWorkFile(relPath, async () => ({ text: String(content ?? ''), count: 0 }), onArtifact);
}

export async function editSkillWorkFile(
  relPath: unknown,
  oldText: unknown,
  newText: unknown,
  replaceAll: unknown = false,
  onArtifact?: HarnessArtifactHandler,
): Promise<string> {
  if (typeof oldText !== 'string' || !oldText.length || typeof newText !== 'string') {
    throw new Error('old_text wajib berupa teks yang tidak kosong dan new_text wajib berupa teks.');
  }
  if (typeof replaceAll !== 'boolean') throw new Error('replace_all harus true atau false.');
  return changeWorkFile(relPath, async path => {
    const source = await nativeReadStorageText(path);
    if (source === null) throw new Error('File belum ada. Gunakan writeSkillWorkFile untuk membuatnya.');
    // Accept LF from the model for a Windows document. Leave unrelated bytes alone.
    const newline = source.match(/\r?\n/)?.[0] ?? '\n';
    const before = oldText.replace(/\r?\n/g, newline);
    const after = newText.replace(/\r?\n/g, newline);
    if (before === after) throw new Error('Teks pengganti sama dengan teks asal.');
    const first = source.indexOf(before);
    if (first < 0) throw new Error('old_text tidak ditemukan. Baca ulang file dengan readSkillWorkFile.');
    if (!replaceAll && source.indexOf(before, first + 1) >= 0) {
      throw new Error('old_text tidak unik. Sertakan konteks di sekitarnya atau gunakan replace_all=true.');
    }
    let count = 1;
    if (replaceAll) {
      for (let i = source.indexOf(before, first + before.length); i >= 0; i = source.indexOf(before, i + before.length)) count++;
    }
    if (source.length + count * (after.length - before.length) > MAX_WORK_FILE_CHARS) {
      throw new Error('Hasil edit melebihi ' + MAX_WORK_FILE_CHARS + ' karakter.');
    }
    // Callback keeps $&, $1 and other replacement patterns literal.
    return { text: source.replaceAll(before, () => after), count };
  }, onArtifact);
}
