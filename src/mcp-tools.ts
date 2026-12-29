// @module mcp-tools.ts: MCP tool definitions and handlers. Every tool uses the
// same core as the UI/chat agent (project state, glossary, validation, apply +
// diff gate, decision log). No second logic path.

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
import { logDecision, validateForReview } from './harness-state';
import type { ValidationIssue } from './harness-validation';
import {
  getDisplayOrderedLines,
} from './selection';
import { prepareMutation, translationFields, type TranslationUpdate } from './agent-mutations';
import { applyAgentTranslations, clearAgentTranslations } from './translate';
import { parseGlossaryToMap, serializeGlossaryMap, mergeGlossaryEntries, renderGlossaryPreview } from './glossary';
import { unescapeStoredNewlines } from './string-utils';
import { requestApprovalCard } from './skill-approval';
import { isPrimaryBuiltinSkill, isSkillEnabled, listInstalledSkills } from './skills';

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
    description: 'Info proyek terbuka: nama, bahasa, jumlah baris, progress, dan jumlah item needs_review.',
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
    name: 'get_harness_status',
    description: 'Status proyek untuk agent eksternal: progres terjemahan, skill bawaan yang aktif, jumlah needs_review, dan ringkasan keputusan.',
    inputSchema: OBJECT({}),
  },
  {
    name: 'get_decision_log',
    description: 'Baca decision log proyek (perubahan skill/MCP, sinkronisasi Copas-Skill, keputusan pengguna).',
    inputSchema: OBJECT({
      limit: NUM('Jumlah entri terakhir (default 50, maks 500)'),
      type: STR('Filter tipe entri (opsional)'),
    }),
  },
];

async function isHeadlessMcpRuntime(): Promise<boolean> {
  try {
    const m = await import('./native-harness');
    const status = await m.nativeMcpStatus();
    return status?.headless === true;
  } catch {
    return false;
  }
}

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
    needs_review: h.needsReview.filter(item => !item.resolved).length,
    decisions: h.decisionLog.length,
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

async function handleUpdateGlossary(args: Record<string, unknown>, cancelled?: () => boolean): Promise<Record<string, unknown>> {
  ensureProject();
  const project = state.currentProjectId;
  const original = state.glossaryText;
  const stale = () => !!cancelled?.() || project !== state.currentProjectId || state.glossaryText !== original;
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
    if (await isHeadlessMcpRuntime()) {
      return {
        ok: false,
        error: 'Perubahan glosarium ini butuh persetujuan pengguna di jendela CopasTool; server MCP headless tidak punya jendela persetujuan. Buat perubahan lebih kecil lewat tool lain atau setujui di aplikasi.',
        changed: 0,
      };
    }
    if (stale()) return { ok: false, cancelled: true, changed: 0 };
    const decision = await requestApprovalCard({
      isCancelled: stale,
      badge: 'MCP',
      title: 'Ubah glosarium lewat MCP',
      description: `Mode ${mode}: ${changed} entri berubah, ${removed} dihapus, total ${nextMap.size} entri.`,
      rows: [
        ['Berubah', String(changed)],
        ['Dihapus', String(removed)],
        ['Total baru', String(nextMap.size)],
        ['Sebelum', state.glossaryText.slice(0, 400)],
        ['Sesudah', serializeGlossaryMap(nextMap).slice(0, 400)],
      ],
      confirmLabel: 'Terapkan perubahan',
      denyLabel: 'Tolak',
    });
    if (stale()) return { ok: false, cancelled: true, changed: 0 };
    if (!decision.approved) {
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

async function handleApplyTranslations(args: Record<string, unknown>, cancelled?: () => boolean): Promise<Record<string, unknown>> {
  ensureProject();
  const list = Array.isArray(args.translations) ? args.translations : [];
  const updates: TranslationUpdate[] = [];
  for (const raw of list) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const num = Math.trunc(asNumber(rec.line_num ?? rec.num, NaN));
    if (!Number.isFinite(num)) continue;
    const text = rec.trans_message ?? rec.text;
    const name = rec.trans_name == null ? undefined : asString(rec.trans_name);
    if (text == null && !name) continue;
    updates.push({ num, ...(text != null ? { trans_message: asString(text) } : {}), ...(name !== undefined ? { trans_name: name } : {}) });
  }
  const plan = prepareMutation(updates, u => u.num, translationFields);
  const { items: previewItems, locked: skippedLocked, missing: skippedMissing } = plan;
  if (!updates.length) {
    return { ok: true, applied: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  }
  if (previewItems.length > 10 && await isHeadlessMcpRuntime()) {
    return {
      ok: false,
      error: 'Mutasi lebih dari 10 baris butuh persetujuan pengguna di jendela CopasTool; server MCP headless tidak punya jendela persetujuan. Pecah menjadi batch maksimal 10 baris.',
      applied: 0,
      skipped_locked: skippedLocked,
      skipped_missing: skippedMissing,
    };
  }
  // Same diff-preview gate & threshold (>10) as the internal AI Agent.
  const { gateMutation } = await import('./agent-review');
  const approved = await gateMutation('MCP applyTranslations', previewItems, { isCancelled: () => plan.projectChanged() || !!cancelled?.() });
  if (cancelled?.()) return { ok: false, cancelled: true, applied: 0 };
  if (!approved) {
    if (!plan.projectChanged()) logDecision({ actor: 'user', type: 'mcp_mutation_rejected', summary: `MCP applyTranslations (${previewItems.length} baris) ditolak pengguna.` });
    return { ok: false, cancelled: true, applied: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  }
  const applied = applyAgentTranslations(plan.ready());
  if (!plan.projectChanged()) logDecision({
    actor: 'mcp',
    type: 'mcp_apply_translations',
    summary: `MCP menerapkan terjemahan ke ${applied} baris.`,
    detail: skippedLocked.length ? `Dilewati human_locked: ${skippedLocked.slice(0, 40).join(', ')}` : undefined,
  });
  return { ok: true, applied, skipped_concurrent: plan.conflicts, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
}

async function handleClearTranslations(args: Record<string, unknown>, cancelled?: () => boolean): Promise<Record<string, unknown>> {
  ensureProject();
  const nums = Array.isArray(args.line_nums) ? args.line_nums.map(n => Math.trunc(asNumber(n, NaN))).filter(Number.isFinite) : [];
  const plan = prepareMutation(nums, num => num, () => ({ trans_message: '', trans_name: null, is_translated: false }));
  const { items: previewItems, locked: skippedLocked, missing: skippedMissing } = plan;
  if (!nums.length) return { ok: true, cleared: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  if (previewItems.length > 10 && await isHeadlessMcpRuntime()) {
    return {
      ok: false,
      error: 'Penghapusan lebih dari 10 baris butuh persetujuan pengguna di jendela CopasTool; server MCP headless tidak punya jendela persetujuan. Pecah menjadi batch maksimal 10 baris.',
      cleared: 0,
      skipped_locked: skippedLocked,
      skipped_missing: skippedMissing,
    };
  }
  const { gateMutation } = await import('./agent-review');
  const approved = await gateMutation('MCP clearTranslations', previewItems, { isCancelled: () => plan.projectChanged() || !!cancelled?.() });
  if (cancelled?.()) return { ok: false, cancelled: true, cleared: 0 };
  if (!approved) {
    if (!plan.projectChanged()) logDecision({ actor: 'user', type: 'mcp_mutation_rejected', summary: `MCP clearTranslations (${previewItems.length} baris) ditolak pengguna.` });
    return { ok: false, cancelled: true, cleared: 0, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
  }
  const cleared = clearAgentTranslations(plan.ready());
  if (!plan.projectChanged()) logDecision({ actor: 'mcp', type: 'mcp_clear_translations', summary: `MCP menghapus terjemahan ${cleared} baris.` });
  return { ok: true, cleared, skipped_concurrent: plan.conflicts, skipped_locked: skippedLocked, skipped_missing: skippedMissing };
}

function handleRunValidation(args: Record<string, unknown>, dryRun: boolean): Record<string, unknown> {
  ensureProject();
  const numsFilter = Array.isArray(args.line_nums) ? new Set(args.line_nums.map(n => Math.trunc(asNumber(n, NaN))).filter(Number.isFinite)) : null;
  const fileFilter = asString(args.file).trim();
  const scope = orderedLinesForMcp().filter(l => {
    if (l._hidden || l.epub_img_src) return false;
    if (numsFilter && !numsFilter.has(l.line_num)) return false;
    if (fileFilter && l.file !== fileFilter) return false;
    return true;
  });
  const selected = scope.filter(l => l.is_translated || !!l.trans_message);
  const issues = validateForReview(scope, dryRun);
  if (!dryRun) logDecision({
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

export async function executeMcpTool(name: string, rawArgs: unknown, remote?: {
  writes: boolean;
  cancelled: () => boolean;
}): Promise<unknown> {
  if (remote) {
    const read = ['get_project_info', 'get_lines', 'get_context', 'search_lines', 'get_glossary', 'get_harness_status', 'run_validation'];
    const write = ['apply_translations', 'clear_translations', 'update_glossary'];
    if (remote.cancelled() || !state.currentProjectId || !(read.includes(name) || (remote.writes && write.includes(name)))) {
      throw new Error('Tool unavailable for this share.');
    }
  }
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
    case 'update_glossary': return handleUpdateGlossary(args, remote?.cancelled);
    case 'run_validation': return handleRunValidation(args, !!remote);
    case 'apply_translations': return handleApplyTranslations(args, remote?.cancelled);
    case 'clear_translations': return handleClearTranslations(args, remote?.cancelled);
    case 'get_harness_status': {
      if (!state.currentProjectId) return { ok: true, open: false };
      const h = state.harness;
      const visible = state.lines.filter(l => !l._hidden);
      const translated = visible.filter(l => l.is_translated).length;
      const skills = listInstalledSkills().filter(s => isSkillEnabled(s.id)).map(s => ({
        id: s.id, name: s.name, primary: isPrimaryBuiltinSkill(s.id),
      }));
      return {
        ok: true,
        open: true,
        project: state.projectName,
        progress: {
          translated_lines: translated,
          total_lines: visible.length,
        },
        active_skills: skills,
        needs_review_count: h.needsReview.filter(item => !item.resolved).length,
        decisions: h.decisionLog.length,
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
