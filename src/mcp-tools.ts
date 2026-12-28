// @module mcp-tools.ts: MCP tool definitions and handlers. Every tool uses the
// same core as the UI/harness (project state, glossary, validation, apply +
// diff gate, workflow engine). No second logic path.

import { state } from './state';
import type { Line } from './types';
import {
  closeProject,
  fetchProjectData,
  openProject,
  queueAutoSave,
  isProjectFile,
  stripProjectExt,
} from './project';
import type { DashboardProject } from './types';
import { getOpfsRoot } from './state';
import {
  getPendingHarnessGates,
  logDecision,
} from './harness-state';
import { validateExistingTranslations, type ValidationIssue } from './harness-validation';
import {
  getDisplayOrderedLines,
} from './selection';
import { applyAgentTranslations, clearAgentTranslations } from './translate';
import { parseGlossaryToMap, serializeGlossaryMap, mergeGlossaryEntries, renderGlossaryPreview } from './glossary';
import { unescapeStoredNewlines, escapeStoredNewlines } from './string-utils';
import { getHarnessProgressSnapshot, runHarnessStage, type HarnessRunSummary } from './harness-engine';
import { requestRuntimeGate } from './harness-gates';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const OBJECT = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});

const STR = (description: string) => ({ type: 'string', description });
const NUM = (description: string) => ({ type: 'number', description });
const BOOL = (description: string) => ({ type: 'boolean', description });

export const MCP_TOOL_SCHEMAS: McpToolSchema[] = [
  {
    name: 'list_projects',
    description: 'Daftar proyek CopasTool yang tersimpan (id, nama, jumlah baris, progress).',
    inputSchema: OBJECT({}),
  },
  {
    name: 'open_project',
    description: 'Buka proyek CopasTool berdasarkan id atau nama. Proyek yang sedang terbuka akan disimpan dulu dan ditutup.',
    inputSchema: OBJECT({ id: STR('ID file proyek (mis. proj_...copas)'), name: STR('Nama proyek bila id tidak diketahui') }),
  },
  {
    name: 'get_project_info',
    description: 'Info proyek terbuka: nama, bahasa, jumlah baris, progress, mode/stage harness.',
    inputSchema: OBJECT({}),
  },
  {
    name: 'get_lines',
    description: 'Baca baris sumber + terjemahan (dengan nama speaker, flag human_locked/needs_review).',
    inputSchema: OBJECT({
      start: NUM('Nomor baris awal (inklusif)'),
      end: NUM('Nomor baris akhir (inklusif)'),
      file: STR('Filter nama file'),
      limit: NUM('Maksimum baris (default 100, maks 500)'),
    }),
  },
  {
    name: 'get_context',
    description: 'Baca konteks sekitar satu baris (radius 1-50) dalam urutan tampilan.',
    inputSchema: OBJECT({ line_num: NUM('Nomor baris target'), radius: NUM('Radius konteks (default 3)') }, ['line_num']),
  },
  {
    name: 'search_lines',
    description: 'Cari kata kunci di teks asli, terjemahan, atau nama speaker.',
    inputSchema: OBJECT({ query: STR('Kata kunci'), limit: NUM('Maksimum hasil (default 20, maks 100)') }, ['query']),
  },
  {
    name: 'get_glossary',
    description: 'Baca glosarium proyek apa adanya (format [type] source = target {desc}).',
    inputSchema: OBJECT({}),
  },
  {
    name: 'update_glossary',
    description: 'Ubah glosarium proyek. mode merge (default) menambah/menimpa entri; replace menimpa seluruh glosarium (butuh approval bila besar).',
    inputSchema: OBJECT({
      text: STR('Teks glosarium lengkap (format per baris)'),
      entries: {
        type: 'array',
        description: 'Daftar entri {source, target, type?, desc?}',
        items: OBJECT({ source: STR('Istilah sumber'), target: STR('Terjemahan'), type: STR('Kategori'), desc: STR('Catatan') }, ['source', 'target']),
      },
      mode: { type: 'string', enum: ['merge', 'replace'], description: 'merge (default) atau replace' },
    }),
  },
  {
    name: 'run_validation',
    description: 'Jalankan validasi mekanis pada terjemahan yang sudah ada di proyek (nomor/jumlah, tipe dialog, nama vs glosarium, sisa kana/kanji, tag kontrol, kosong, panjang).',
    inputSchema: OBJECT({
      line_nums: { type: 'array', items: { type: 'number' }, description: 'Batasi ke nomor baris tertentu' },
      file: STR('Batasi ke nama file'),
    }),
  },
  {
    name: 'apply_translations',
    description: 'Terapkan terjemahan ke baris proyek. Mutasi >10 baris menampilkan pratinjau diff dan menunggu persetujuan pengguna (sama seperti AI Agent internal). Baris human_locked dilewati.',
    inputSchema: OBJECT({
      translations: {
        type: 'array',
        items: OBJECT({
          line_num: NUM('Nomor baris'),
          trans_message: STR('Teks terjemahan'),
          trans_name: STR('Nama speaker terjemahan (opsional)'),
        }, ['line_num', 'trans_message']),
      },
    }, ['translations']),
  },
  {
    name: 'clear_translations',
    description: 'Hapus terjemahan baris tertentu (mutasi >10 baris butuh persetujuan lewat pratinjau diff). Baris human_locked dilewati.',
    inputSchema: OBJECT({ line_nums: { type: 'array', items: { type: 'number' } } }, ['line_nums']),
  },
  {
    name: 'run_workflow_stage',
    description: 'Jalankan tahap workflow harness: explore (explore 100% + usul konvensi), translate (lanjutkan terjemahan per gelombang), review (review gelombang berjalan; berhenti di checkpoint Mode H / gate).',
    inputSchema: OBJECT({
      stage: { type: 'string', enum: ['explore', 'translate', 'review'] },
      mode: { type: 'string', enum: ['H', 'A', 'B', 'C'] },
      wave_size: NUM('Ukuran gelombang (50-10000)'),
      batch_size: NUM('Ukuran batch (5-500)'),
      confirm_unattended: BOOL('Wajib true untuk memulai Mode C (unattended)'),
    }, ['stage']),
  },
  {
    name: 'get_harness_status',
    description: 'Status harness: mode, stage, gelombang selesai/total, gate yang menunggu, jumlah needs_review, dan checkpoint.',
    inputSchema: OBJECT({}),
  },
  {
    name: 'get_pending_gates',
    description: 'Lihat gate workflow yang menunggu jawaban pengguna (konvensi, checkpoint, paste, approval, dll.).',
    inputSchema: OBJECT({}),
  },
  {
    name: 'get_decision_log',
    description: 'Baca decision log proyek (keputusan gate, temuan review diterapkan/ditolak, perubahan skill/MCP).',
    inputSchema: OBJECT({
      limit: NUM('Jumlah entri terakhir (default 50, maks 500)'),
      type: STR('Filter tipe entri (opsional)'),
    }),
  },
];

function ensureProject(): void {
  if (!state.currentProjectId || !state.lines.length) {
    throw new Error('Tidak ada proyek terbuka. Panggil open_project terlebih dahulu.');
  }
}

function linePayload(l: Line): Record<string, unknown> {
  return {
    line_num: l.line_num,
    file: l.file,
    name: l.name,
    message: unescapeStoredNewlines(l.message || ''),
    trans_name: l.trans_name,
    trans_message: unescapeStoredNewlines(l.trans_message || ''),
    is_translated: !!l.is_translated,
    human_locked: !!l.human_locked,
    needs_review: !!l.needs_review,
    ...(l.needs_review_reason ? { needs_review_reason: l.needs_review_reason } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value == null) return fallback;
  return String(value);
}

function asNumber(value: unknown, fallback = NaN): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Storage handles (OPFS and TauriDirectoryHandle) expose async entries() at runtime.
interface IterableDirectoryHandle {
  entries(): AsyncIterable<[string, { kind: string }]>;
}

async function listRootEntries(root: FileSystemDirectoryHandle): Promise<Array<[string, { kind: string }]>> {
  const dir = root as unknown as IterableDirectoryHandle;
  const out: Array<[string, { kind: string }]> = [];
  for await (const entry of dir.entries()) out.push(entry);
  return out;
}

async function waitForDashboardMeta(timeoutMs = 2500): Promise<void> {
  const started = Date.now();
  while (!state.dashboardProjects.length && Date.now() - started < timeoutMs) {
    await new Promise(resolve => setTimeout(resolve, 60));
  }
}

function findProjectInMeta(idOrName: string, byId: boolean): DashboardProject | undefined {
  const needle = idOrName.toLowerCase();
  return state.dashboardProjects.find(p => {
    if (byId) return p.id === idOrName || stripProjectExt(p.id) === stripProjectExt(idOrName);
    return p.name.toLowerCase() === needle || stripProjectExt(p.id).toLowerCase() === needle;
  });
}

async function handleOpenProject(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const wantId = asString(args.id).trim();
  const wantName = asString(args.name).trim();
  if (!wantId && !wantName) throw new Error('Berikan id atau name proyek.');
  const root = await getOpfsRoot();
  const ids: string[] = [];
  for (const [name, handle] of await listRootEntries(root)) {
    if (handle.kind === 'file' && isProjectFile(name)) ids.push(name);
  }
  let chosenId = '';
  if (wantId) {
    chosenId = ids.find(id => id === wantId) || ids.find(id => stripProjectExt(id) === stripProjectExt(wantId)) || '';
    if (!chosenId) throw new Error(`Proyek dengan id "${wantId}" tidak ditemukan.`);
  } else {
    // Wait for the dashboard metadata (loaded asynchronously at app start) so name
    // lookup never has to parse every project file on disk.
    await waitForDashboardMeta();
    chosenId = findProjectInMeta(wantName, false)?.id || '';
    if (!chosenId) {
      chosenId = ids.find(id => stripProjectExt(id).toLowerCase() === wantName.toLowerCase()) || '';
    }
    if (!chosenId) throw new Error(`Proyek dengan nama "${wantName}" tidak ditemukan.`);
  }
  const chosenData = await fetchProjectData(chosenId, false) as Record<string, unknown>;
  if (!chosenData) throw new Error(`Gagal membaca proyek ${chosenId}.`);
  if (state.currentProjectId) {
    if (state.currentProjectId === chosenId) {
      return { ok: true, opened: chosenId, already_open: true, info: buildProjectInfo() };
    }
    await closeProject();
  }
  await openProject(chosenId, chosenData);
  if (state.currentProjectId !== chosenId) throw new Error(`Gagal membuka proyek ${chosenId}.`);
  logDecision({ actor: 'mcp', type: 'mcp_open_project', summary: `MCP membuka proyek "${state.projectName}".` });
  return { ok: true, opened: chosenId, info: buildProjectInfo() };
}

function buildProjectInfo(): Record<string, unknown> {
  const visible = state.lines.filter(l => !l._hidden);
  const translated = visible.filter(l => l.is_translated).length;
  const h = state.harness;
  return {
    id: state.currentProjectId,
    name: state.projectName,
    project_type: state.projectType,
    source_lang: state.sourceLang,
    target_lang: state.targetLang,
    total_lines: visible.length,
    translated_lines: translated,
    files: state.importedFiles.length || state.fileOrder.length,
    harness_mode: h.mode,
    harness_status: h.status,
    harness_stage: h.stage,
    harness_wave: { current: h.currentWave, total: h.totalWaves, completed: h.completedWaves.length },
    pending_gates: h.gates.filter(g => g.status === 'pending').length,
    needs_review: h.needsReview.length,
  };
}

function validationOptionsForMcp(): {
  glossaryText: string;
  exceptions: typeof state.harness.exceptions;
  disableEmptyLineValidation: boolean;
  lengthRatioThreshold: number;
  useDialogueTags: boolean;
} {
  return {
    glossaryText: state.glossaryText,
    exceptions: state.harness.exceptions,
    disableEmptyLineValidation: state.disableEmptyLineValidation,
    lengthRatioThreshold: state.lengthRatioThreshold,
    useDialogueTags: state.useDialogueTags,
  };
}

function summarizeIssues(issues: ValidationIssue[]): Array<Record<string, unknown>> {
  return issues.map(i => ({
    line_num: i.line_num,
    kind: i.kind,
    severity: i.severity,
    detail: i.detail,
  }));
}

async function handleUpdateGlossary(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  ensureProject();
  const mode = asString(args.mode, 'merge') === 'replace' ? 'replace' : 'merge';
  const text = asString(args.text);
  const entriesRaw = Array.isArray(args.entries) ? args.entries : [];
  const before = parseGlossaryToMap(state.glossaryText);
  let nextMap = new Map(before);
  if (text.trim()) {
    const parsed = parseGlossaryToMap(text);
    if (mode === 'replace') nextMap = new Map(parsed);
    else for (const [k, v] of parsed) nextMap.set(k, v);
  }
  for (const raw of entriesRaw) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const source = asString(rec.source).trim();
    const target = asString(rec.target).trim();
    if (!source || !target) continue;
    nextMap.set(source, {
      target,
      type: asString(rec.type, 'term').trim() || 'term',
      desc: asString(rec.desc).trim(),
    });
  }
  let removed = 0;
  let changed = 0;
  for (const [src, old] of before) {
    const next = nextMap.get(src);
    if (!next) removed++;
    else if (next.target !== old.target || next.type !== old.type || next.desc !== old.desc) changed++;
  }
  for (const [src] of nextMap) if (!before.has(src)) changed++;
  if (!removed && !changed) return { ok: true, changed: false, entries: nextMap.size };
  const needsApproval = mode === 'replace' || removed + changed > 10;
  if (needsApproval) {
    const decision = await requestRuntimeGate({
      type: 'mcp_approval',
      title: 'Persetujuan ubah glosarium (MCP)',
      description: `Mode ${mode}: ${changed} entri berubah, ${removed} dihapus, total ${nextMap.size} entri.`,
      payload: {
        message: `Perubahan glosarium via MCP:\n- berubah: ${changed}\n- dihapus: ${removed}\n- total baru: ${nextMap.size}\n\nContoh sebelum:\n${state.glossaryText.slice(0, 1200)}\n\nContoh sesudah:\n${serializeGlossaryMap(nextMap).slice(0, 1200)}`,
      },
    });
    const rec = asRecord(decision) || {};
    if (rec.cancelled === true || rec.approved !== true) {
      logDecision({ actor: 'mcp', type: 'mcp_glossary_rejected', summary: 'Perubahan glosarium MCP ditolak pengguna.' });
      return { ok: false, cancelled: true, changed: 0 };
    }
  }
  if (mode === 'replace') {
    state.glossaryText = serializeGlossaryMap(nextMap);
    renderGlossaryPreview();
    queueAutoSave();
    logDecision({ actor: 'mcp', type: 'mcp_glossary_replace', summary: `MCP mengganti glosarium (${nextMap.size} entri).` });
  } else {
    const delta = new Map<string, { target: string; type: string; desc: string }>();
    for (const [k, v] of nextMap) {
      const old = before.get(k);
      if (!old || old.target !== v.target || old.type !== v.type || old.desc !== v.desc) delta.set(k, v);
    }
    mergeGlossaryEntries(delta);
    logDecision({ actor: 'mcp', type: 'mcp_glossary_update', summary: `MCP memperbarui glosarium (${changed} entri berubah).` });
  }
  return { ok: true, changed: true, entries: nextMap.size, removed, modified_or_added: changed };
}

async function handleApplyTranslations(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  ensureProject();
  const list = Array.isArray(args.translations) ? args.translations : [];
  const updates: Array<{ num: number; trans_message: string; trans_name?: string }> = [];
  const skippedLocked: number[] = [];
  const skippedMissing: number[] = [];
  const previewItems: Array<{ num: number; oldText: string; newText: string }> = [];
  for (const raw of list) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const num = Math.trunc(asNumber(rec.line_num ?? rec.num, NaN));
    if (!Number.isFinite(num)) continue;
    const line = state.lineByNum.get(num);
    if (!line) { skippedMissing.push(num); continue; }
    if (line.human_locked) { skippedLocked.push(num); continue; }
    const text = asString(rec.trans_message ?? rec.text);
    const name = rec.trans_name == null ? undefined : asString(rec.trans_name);
    const nextStored = escapeStoredNewlines(text);
    previewItems.push({
      num,
      oldText: unescapeStoredNewlines(line.trans_message || ''),
      newText: unescapeStoredNewlines(nextStored),
    });
    updates.push({ num, trans_message: text, ...(name !== undefined ? { trans_name: name } : {}) });
  }
  if (!updates.length) {
    return { ok: true, applied: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  }
  // Same diff-preview gate & threshold (>10) as the internal AI Agent.
  const { gateMutation } = await import('./agent-review');
  const approved = await gateMutation('MCP applyTranslations', previewItems, { isCancelled: () => false });
  if (!approved) {
    logDecision({ actor: 'user', type: 'mcp_mutation_rejected', summary: `MCP applyTranslations (${previewItems.length} baris) ditolak pengguna.` });
    return { ok: false, cancelled: true, applied: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  }
  const applied = applyAgentTranslations(updates);
  logDecision({
    actor: 'mcp',
    type: 'mcp_apply_translations',
    summary: `MCP menerapkan terjemahan ke ${applied} baris.`,
    detail: skippedLocked.length ? `Dilewati human_locked: ${skippedLocked.slice(0, 40).join(', ')}` : undefined,
  });
  return { ok: true, applied, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
}

async function handleClearTranslations(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  ensureProject();
  const nums = Array.isArray(args.line_nums) ? args.line_nums.map(n => Math.trunc(asNumber(n, NaN))).filter(Number.isFinite) : [];
  const clearable: number[] = [];
  const skippedLocked: number[] = [];
  const skippedMissing: number[] = [];
  const previewItems: Array<{ num: number; oldText: string; newText: string }> = [];
  for (const num of nums) {
    const line = state.lineByNum.get(num);
    if (!line) { skippedMissing.push(num); continue; }
    if (line.human_locked) { skippedLocked.push(num); continue; }
    clearable.push(num);
    previewItems.push({ num, oldText: unescapeStoredNewlines(line.trans_message || ''), newText: '' });
  }
  if (!clearable.length) return { ok: true, cleared: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  const { gateMutation } = await import('./agent-review');
  const approved = await gateMutation('MCP clearTranslations', previewItems, { isCancelled: () => false });
  if (!approved) {
    logDecision({ actor: 'user', type: 'mcp_mutation_rejected', summary: `MCP clearTranslations (${previewItems.length} baris) ditolak pengguna.` });
    return { ok: false, cancelled: true, cleared: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  }
  const cleared = clearAgentTranslations(clearable);
  logDecision({ actor: 'mcp', type: 'mcp_clear_translations', summary: `MCP menghapus terjemahan ${cleared} baris.` });
  return { ok: true, cleared, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
}

function handleRunValidation(args: Record<string, unknown>): Record<string, unknown> {
  ensureProject();
  const numsFilter = Array.isArray(args.line_nums) ? new Set(args.line_nums.map(n => Math.trunc(asNumber(n, NaN))).filter(Number.isFinite)) : null;
  const fileFilter = asString(args.file).trim();
  const selected = orderedLinesForMcp().filter(l => {
    if (l._hidden || l.epub_img_src) return false;
    if (numsFilter && !numsFilter.has(l.line_num)) return false;
    if (fileFilter && l.file !== fileFilter) return false;
    return l.is_translated || !!l.trans_message;
  });
  const issues = validateExistingTranslations(selected, validationOptionsForMcp());
  logDecision({
    actor: 'mcp',
    type: 'mcp_validation',
    summary: `MCP menjalankan validasi mekanis pada ${selected.length} baris: ${issues.length} temuan.`,
  });
  return {
    ok: true,
    checked_lines: selected.length,
    issue_count: issues.length,
    error_count: issues.filter(i => i.severity === 'error').length,
    warning_count: issues.filter(i => i.severity === 'warning').length,
    issues: summarizeIssues(issues),
  };
}

function orderedLinesForMcp(): Line[] {
  try {
    return getDisplayOrderedLines();
  } catch {
    return state.lines;
  }
}

export async function executeMcpTool(name: string, rawArgs: unknown): Promise<unknown> {
  const args = asRecord(rawArgs) || {};
  switch (name) {
    case 'list_projects': {
      const root = await getOpfsRoot();
      await waitForDashboardMeta(800);
      const metaById = new Map(state.dashboardProjects.map(p => [p.id, p]));
      const out: Array<Record<string, unknown>> = [];
      for (const [id, handle] of await listRootEntries(root)) {
        if (handle.kind !== 'file' || !isProjectFile(id)) continue;
        const meta = metaById.get(id);
        out.push(meta ? {
          id,
          name: meta.name,
          project_type: meta.projectType,
          total_lines: meta.totalLines,
          translated_lines: meta.translatedLines,
          updated_at: meta.updatedAt,
          ...(meta.corrupt ? { corrupt: true } : {}),
        } : {
          id,
          name: stripProjectExt(id),
          indexed: false,
        });
      }
      out.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
      return { ok: true, projects: out };
    }
    case 'open_project': return handleOpenProject(args);
    case 'get_project_info': {
      if (!state.currentProjectId) return { ok: true, open: false };
      return { ok: true, open: true, info: buildProjectInfo() };
    }
    case 'get_lines': {
      ensureProject();
      const start = asNumber(args.start, -Infinity);
      const end = asNumber(args.end, Infinity);
      const file = asString(args.file).trim();
      const limit = Math.max(1, Math.min(500, Math.trunc(asNumber(args.limit, 100))));
      const lines = orderedLinesForMcp().filter(l => {
        if (l._hidden || l.epub_img_src) return false;
        if (l.line_num < start || l.line_num > end) return false;
        if (file && l.file !== file) return false;
        return true;
      }).slice(0, limit);
      return { ok: true, count: lines.length, lines: lines.map(linePayload) };
    }
    case 'get_context': {
      ensureProject();
      const lineNum = Math.trunc(asNumber(args.line_num, NaN));
      if (!Number.isFinite(lineNum)) throw new Error('line_num wajib berupa angka.');
      const radius = Math.max(1, Math.min(50, Math.trunc(asNumber(args.radius, 3))));
      const ordered = orderedLinesForMcp().filter(l => !l._hidden && !l.epub_img_src);
      const idx = ordered.findIndex(l => l.line_num === lineNum);
      if (idx < 0) throw new Error(`Baris ${lineNum} tidak ditemukan.`);
      const lines = ordered.slice(Math.max(0, idx - radius), Math.min(ordered.length, idx + radius + 1));
      return { ok: true, target: lineNum, radius, lines: lines.map(l => ({ ...linePayload(l), target: l.line_num === lineNum })) };
    }
    case 'search_lines': {
      ensureProject();
      const q = asString(args.query).trim().toLowerCase();
      if (!q) throw new Error('query tidak boleh kosong.');
      const limit = Math.max(1, Math.min(100, Math.trunc(asNumber(args.limit, 20))));
      const hits = state.lines.filter(l => !l._hidden && !l.epub_img_src && (
        String(l.message || '').toLowerCase().includes(q)
        || String(l.trans_message || '').toLowerCase().includes(q)
        || String(l.name || '').toLowerCase().includes(q)
        || String(l.trans_name || '').toLowerCase().includes(q)
      )).slice(0, limit);
      return { ok: true, query: q, count: hits.length, lines: hits.map(linePayload) };
    }
    case 'get_glossary': {
      ensureProject();
      return { ok: true, glossary_text: state.glossaryText, entries: parseGlossaryToMap(state.glossaryText).size };
    }
    case 'update_glossary': return handleUpdateGlossary(args);
    case 'run_validation': return handleRunValidation(args);
    case 'apply_translations': return handleApplyTranslations(args);
    case 'clear_translations': return handleClearTranslations(args);
    case 'run_workflow_stage': {
      ensureProject();
      const stage = asString(args.stage).trim().toLowerCase();
      if (stage !== 'explore' && stage !== 'translate' && stage !== 'review') {
        throw new Error('stage harus salah satu dari: explore, translate, review.');
      }
      const modeRaw = asString(args.mode).trim().toUpperCase();
      const mode = modeRaw === 'H' || modeRaw === 'A' || modeRaw === 'B' || modeRaw === 'C'
        ? modeRaw as 'H' | 'A' | 'B' | 'C'
        : undefined;
      const summary: HarnessRunSummary = await runHarnessStage(stage, {
        mode,
        waveSize: args.wave_size !== undefined ? Number(args.wave_size) : undefined,
        batchSize: args.batch_size !== undefined ? Number(args.batch_size) : undefined,
        confirmUnattended: args.confirm_unattended === true,
      });
      return { ok: summary.status !== 'error', stage, summary };
    }
    case 'get_harness_status': {
      if (!state.currentProjectId) return { ok: true, open: false };
      const h = state.harness;
      const progress = getHarnessProgressSnapshot();
      return {
        ok: true,
        mode: h.mode,
        status: h.status,
        stage: h.stage,
        current_wave: h.currentWave,
        total_waves: h.totalWaves,
        completed_waves: h.completedWaves,
        progress: {
          waves_total: progress.wavesTotal,
          waves_completed: progress.wavesCompleted,
          translated_lines: progress.translatedLines,
          total_lines: progress.totalLines,
        },
        conventions_status: h.conventionsStatus,
        pending_gates: getPendingHarnessGates().map(g => ({
          id: g.id, type: g.type, title: g.title, ephemeral: !!g.ephemeral, created_at: g.createdAt,
        })),
        needs_review_count: h.needsReview.length,
        needs_review_recent: h.needsReview.slice(-20),
        pending_review_findings: h.reviewFindings.filter(f => f.status === 'pending').length,
        last_error: h.lastError || null,
      };
    }
    case 'get_pending_gates': {
      if (!state.currentProjectId) return { ok: true, gates: [] };
      return {
        ok: true,
        gates: getPendingHarnessGates().map(g => ({
          id: g.id, type: g.type, title: g.title, description: g.description || '',
          ephemeral: !!g.ephemeral, created_at: g.createdAt, payload: g.payload,
        })),
      };
    }
    case 'get_decision_log': {
      if (!state.currentProjectId) return { ok: true, entries: [] };
      const limit = Math.max(1, Math.min(500, Math.trunc(asNumber(args.limit, 50))));
      const typeFilter = asString(args.type).trim();
      const entries = state.harness.decisionLog.filter(e => !typeFilter || e.type === typeFilter).slice(-limit);
      return { ok: true, count: entries.length, entries };
    }
    default:
      throw new Error(`Tool MCP tidak dikenal: "${name}".`);
  }
}
