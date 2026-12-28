// @module harness-gates.ts: persistent workflow gates (conventions,
// checkpoint) and awaited runtime gates (paste, batch approval, validation,
// skill tool approval) rendered as cards inside the Chat page.

import {
  addHarnessGate,
  getHarnessGate,
  getPendingHarnessGates,
  logDecision,
  makeHarnessId,
  saveHarnessState,
} from './harness-state';
import type {
  DecisionLogEntry,
  HarnessGate,
  HarnessGateType,
  HarnessQuestion,
  ProposedTerm,
  ReviewCategory,
  ReviewFinding,
} from './harness-types';
import { unescapeStoredNewlines } from './string-utils';
import { state } from './state';

type GateDecision = Record<string, unknown>;
type PersistentGateHandler = (gate: HarnessGate, decision: GateDecision) => void | Promise<void>;

interface RuntimeWaiter {
  resolve: (decision: unknown) => void;
}

interface GateGlobalHooks {
  __cstlJumpToLine?: (num: number) => void;
  __cstlOpenChatForGate?: () => void;
  __cstlRefreshHarnessUI?: () => void;
}

const runtimeWaiters = new Map<string, RuntimeWaiter>();
let persistentGateHandler: PersistentGateHandler | null = null;

function gateHooks(): GateGlobalHooks {
  return globalThis as unknown as GateGlobalHooks;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function setPersistentGateHandler(handler: PersistentGateHandler): void {
  persistentGateHandler = handler;
}

export function hasRuntimeGateWaiters(): boolean {
  return runtimeWaiters.size > 0;
}

function summarizeDecision(decision: unknown): string {
  const rec = asRecord(decision);
  if (!rec) return String(decision ?? '').slice(0, 200);
  if (rec.cancelled === true) return 'dibatalkan';
  if (rec.approved === true) return rec.remember === false ? 'disetujui' : 'disetujui';
  if (rec.approved === false) return 'ditolak';
  const action = typeof rec.action === 'string' ? rec.action : '';
  if (action) return action;
  if (typeof rec.text === 'string') return `teks (${rec.text.length} karakter)`;
  return JSON.stringify(rec).slice(0, 200);
}

export function createGate(input: {
  type: HarnessGateType;
  title: string;
  description?: string;
  payload: unknown;
  ephemeral?: boolean;
}): HarnessGate {
  const gate: HarnessGate = {
    id: makeHarnessId('g'),
    type: input.type,
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    payload: input.payload,
    status: 'pending',
    createdAt: Date.now(),
    ephemeral: !!input.ephemeral,
  };
  addHarnessGate(gate);
  saveHarnessState();
  return gate;
}

export function createPersistentGate(input: {
  type: HarnessGateType;
  title: string;
  description?: string;
  payload: unknown;
}): HarnessGate {
  const gate = createGate({ ...input, ephemeral: false });
  renderHarnessGates();
  return gate;
}

export function requestRuntimeGate(input: {
  type: HarnessGateType;
  title: string;
  description?: string;
  payload: unknown;
}): Promise<unknown> {
  const gate = createGate({ ...input, ephemeral: true });
  if (state.harness.status !== 'waiting_gate') {
    state.harness.status = 'waiting_gate';
    saveHarnessState();
  }
  renderHarnessGates();
  return new Promise<unknown>((resolve) => {
    runtimeWaiters.set(gate.id, { resolve });
  });
}

export function resolveHarnessGate(id: string, decision: unknown, actor: DecisionLogEntry['actor'] = 'user'): void {
  const gate = getHarnessGate(id);
  if (!gate || gate.status !== 'pending') return;
  const rec = asRecord(decision) || {};
  if (rec.cancelled === true) gate.status = 'cancelled';
  else if (rec.approved === false || rec.action === 'reject') gate.status = 'rejected';
  else gate.status = 'resolved';
  gate.resolvedAt = Date.now();
  gate.decision = decision;
  const waiter = runtimeWaiters.get(id);
  if (waiter && state.harness.status === 'waiting_gate') {
    state.harness.status = 'running';
  }
  logDecision({
    actor,
    type: `gate_${gate.type}`,
    summary: `Gate "${gate.title}" ${gate.status === 'resolved' ? 'diputuskan' : gate.status === 'rejected' ? 'ditolak' : 'dibatalkan'}.`,
    detail: summarizeDecision(decision),
  });
  saveHarnessState();
  renderHarnessGates();
  gateHooks().__cstlRefreshHarnessUI?.();

  if (waiter) {
    runtimeWaiters.delete(id);
    waiter.resolve(decision);
    return;
  }
  if (gate.ephemeral) return;
  if (persistentGateHandler) {
    void Promise.resolve(persistentGateHandler(gate, rec)).catch(err => {
      console.error('[Harness] persistent gate handler failed:', err);
    });
  } else {
    // Lazy import breaks the cycle gates.ts <-> harness-engine.ts; the handler
    // is normally registered as soon as the harness UI/engine module loads.
    void import('./harness-engine')
      .then(m => m.handlePersistentGateResolution(gate, rec))
      .catch(err => console.error('[Harness] gagal memuat engine untuk gate:', err));
  }
}

/** Pause/stop: unblock any awaited runtime gate with a cancelled decision. */
export function cancelPendingRuntimeGates(): void {
  for (const gate of getPendingHarnessGates()) {
    if (!gate.ephemeral) continue;
    resolveHarnessGate(gate.id, { cancelled: true }, 'user');
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function lineLink(num: number | null | undefined): HTMLElement {
  if (num == null || !Number.isFinite(Number(num))) return el('span', 'gate-muted', '-');
  const btn = el('button', 'gate-line-link', `[line ${num}]`);
  btn.type = 'button';
  btn.title = `Lompat ke baris ${num}`;
  btn.addEventListener('click', () => {
    gateHooks().__cstlJumpToLine?.(Number(num));
  });
  return btn;
}

function makeButton(label: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const btn = el('button', `btn btn-sm ${primary ? 'btn-primary' : 'btn-outline'}`, label);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  return btn;
}

function formatTermLine(t: ProposedTerm): string {
  const type = t.type || 'term';
  const desc = t.desc ? ` {${t.desc}}` : '';
  return `[${type}] ${t.source} = ${t.target}${desc}`;
}

function parseTermLine(raw: string): ProposedTerm | null {
  let s = raw.trim();
  if (!s) return null;
  let type = 'term';
  const tm = s.match(/^\[([^\]]+)\]\s*/);
  if (tm) {
    type = tm[1].trim() || 'term';
    s = s.slice(tm[0].length).trim();
  }
  let idx = s.indexOf('=');
  if (idx < 0) idx = s.indexOf(':');
  if (idx <= 0) return null;
  const source = s.slice(0, idx).trim();
  let target = s.slice(idx + 1).trim();
  let desc = '';
  const dm = target.match(/\s*\{([^{}]+)\}\s*$/);
  if (dm) {
    desc = dm[1].trim();
    target = target.slice(0, dm.index).trim();
  }
  if (!source || !target) return null;
  return { source, target, type, desc };
}

function renderPasteGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const description = asString(p.description) || gate.description || '';
  if (description) card.appendChild(el('p', 'gate-desc', description));
  const prompt = asString(p.prompt);
  const promptWrap = el('div', 'gate-field');
  const promptLabel = el('label', 'form-label', 'Prompt (salin ke AI / copy-paste)');
  promptWrap.appendChild(promptLabel);
  const promptArea = el('textarea', 'text-input gate-prompt-area');
  promptArea.readOnly = true;
  promptArea.value = prompt;
  promptWrap.appendChild(promptArea);
  const copyRow = el('div', 'gate-actions');
  copyRow.appendChild(makeButton('Salin Prompt', false, async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      copyRow.classList.add('is-copied');
      const note = el('span', 'gate-muted', 'Prompt disalin.');
      copyRow.appendChild(note);
    } catch {
      promptArea.focus();
      promptArea.select();
    }
  }));
  promptWrap.appendChild(copyRow);
  card.appendChild(promptWrap);

  const field = el('div', 'gate-field');
  field.appendChild(el('label', 'form-label', 'Tempel hasil AI di sini'));
  const area = el('textarea', 'text-input gate-paste-area');
  area.placeholder = asString(p.placeholder) || 'Tempel jawaban lengkap dari AI...';
  area.rows = 8;
  field.appendChild(area);
  card.appendChild(field);

  const actions = el('div', 'gate-actions');
  actions.appendChild(makeButton('Kirim Hasil', true, () => {
    if (!area.value.trim()) return;
    resolveHarnessGate(gate.id, { text: area.value });
  }));
  actions.appendChild(makeButton('Batalkan', false, () => resolveHarnessGate(gate.id, { cancelled: true })));
  card.appendChild(actions);
}

function renderSkillToolGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const table = el('div', 'gate-kv');
  const rows: Array<[string, string]> = [
    ['Skill', asString(p.skillName)],
    ['Tool', asString(p.toolName)],
    ['Command', asString(p.command)],
    ['Deskripsi', asString(p.description)],
  ];
  for (const [k, v] of rows) {
    if (!v) continue;
    const row = el('div', 'gate-kv-row');
    row.appendChild(el('span', 'gate-kv-label', k));
    row.appendChild(el('code', 'gate-kv-value', v));
    table.appendChild(row);
  }
  card.appendChild(table);
  const inputWrap = el('div', 'gate-field');
  inputWrap.appendChild(el('label', 'form-label', 'Input JSON'));
  const pre = el('pre', 'gate-code-block', JSON.stringify(p.input ?? {}, null, 2));
  inputWrap.appendChild(pre);
  card.appendChild(inputWrap);
  card.appendChild(el('p', 'gate-warning', 'Kode skill adalah kode yang kamu pasang sendiri. Harness hanya membatasi cara menjalankannya (folder kerja proyek, timeout, batas output) — bukan sandbox penuh.'));

  const remember = el('label', 'checkbox-line');
  const rememberInput = el('input');
  rememberInput.type = 'checkbox';
  rememberInput.checked = true;
  remember.appendChild(rememberInput);
  remember.appendChild(el('span', '', 'Ingat persetujuan tool ini untuk proyek ini'));
  card.appendChild(remember);

  const actions = el('div', 'gate-actions');
  actions.appendChild(makeButton('Setujui & Jalankan', true, () => {
    resolveHarnessGate(gate.id, { approved: true, remember: rememberInput.checked });
  }));
  actions.appendChild(makeButton('Tolak', false, () => resolveHarnessGate(gate.id, { approved: false })));
  card.appendChild(actions);
}

function renderBatchApprovalGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const items = asArray<Record<string, unknown>>(p.items);
  const wave = p.wave;
  const batchIndex = p.batchIndex;
  const meta = [wave != null ? `Gelombang ${wave}` : '', batchIndex != null ? `batch ${batchIndex}` : '', `${items.length} baris`]
    .filter(Boolean).join(' · ');
  card.appendChild(el('p', 'gate-desc', `Mode B: batch ini akan ditulis setelah kamu setujui (${meta}).`));
  const list = el('div', 'gate-list');
  for (const it of items.slice(0, 40)) {
    const row = el('div', 'gate-diff-row');
    row.appendChild(lineLink(Number(it.line_num)));
    const body = el('div', 'gate-diff-body');
    const oldText = asString(it.oldText);
    if (oldText) body.appendChild(el('div', 'gate-diff-old', unescapeStoredNewlines(oldText)));
    body.appendChild(el('div', 'gate-diff-new', unescapeStoredNewlines(asString(it.newText))));
    row.appendChild(body);
    list.appendChild(row);
  }
  if (items.length > 40) list.appendChild(el('div', 'gate-muted', `…dan ${items.length - 40} baris lain.`));
  card.appendChild(list);
  const actions = el('div', 'gate-actions');
  actions.appendChild(makeButton('Setujui & Tulis', true, () => resolveHarnessGate(gate.id, { approved: true })));
  actions.appendChild(makeButton('Lewati Batch', false, () => resolveHarnessGate(gate.id, { approved: false })));
  card.appendChild(actions);
}

function renderValidationGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const issues = asArray<Record<string, unknown>>(p.issues);
  card.appendChild(el('p', 'gate-desc', 'Validasi mekanis masih menemukan masalah setelah retry otomatis. Pilih tindakan:'));
  const list = el('div', 'gate-list');
  for (const issue of issues.slice(0, 40)) {
    const row = el('div', 'gate-issue-row');
    const sev = asString(issue.severity, 'error');
    row.appendChild(el('span', `gate-issue-badge is-${sev}`, sev === 'error' ? 'ERROR' : 'WARN'));
    row.appendChild(lineLink(issue.line_num == null ? null : Number(issue.line_num)));
    row.appendChild(el('span', 'gate-issue-text', `${asString(issue.kind)}: ${asString(issue.detail)}`));
    list.appendChild(row);
  }
  if (issues.length > 40) list.appendChild(el('div', 'gate-muted', `…dan ${issues.length - 40} temuan lain.`));
  card.appendChild(list);
  const field = el('div', 'gate-field');
  field.appendChild(el('label', 'form-label', 'Opsional: tempel hasil koreksi manual'));
  const area = el('textarea', 'text-input');
  area.rows = 5;
  field.appendChild(area);
  card.appendChild(field);
  const actions = el('div', 'gate-actions');
  actions.appendChild(makeButton('Kirim Koreksi', true, () => {
    if (!area.value.trim()) return;
    resolveHarnessGate(gate.id, { action: 'correct', text: area.value });
  }));
  actions.appendChild(makeButton('Terima Apa Adanya', false, () => resolveHarnessGate(gate.id, { action: 'accept' })));
  actions.appendChild(makeButton('Lewati Batch', false, () => resolveHarnessGate(gate.id, { action: 'skip' })));
  card.appendChild(actions);
}

function renderConventionsGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const conv = asRecord(p.conventions) || {};
  if (gate.description) card.appendChild(el('p', 'gate-desc', gate.description));
  const meta = el('div', 'gate-meta');
  meta.appendChild(el('span', '', `Mode ${asString(p.mode, 'H')}`));
  if (p.exploredLines != null) meta.appendChild(el('span', '', `${p.exploredLines} baris dijelajahi (100%)`));
  card.appendChild(meta);

  const fields: Array<{ key: string; label: string; rows: number }> = [
    { key: 'storySummary', label: 'Ringkasan Cerita', rows: 4 },
    { key: 'styleGuide', label: 'Panduan Gaya', rows: 4 },
    { key: 'honorificPolicy', label: 'Kebijakan Honorifik', rows: 2 },
    { key: 'pronounPolicy', label: 'Kebijakan Pronoun / Sapaan', rows: 3 },
    { key: 'sfxPolicy', label: 'Kebijakan SFX / Onomatopoeia', rows: 2 },
  ];
  const textareas = new Map<string, HTMLTextAreaElement>();
  for (const f of fields) {
    const wrap = el('div', 'gate-field');
    wrap.appendChild(el('label', 'form-label', f.label));
    const ta = el('textarea', 'text-input');
    ta.rows = f.rows;
    ta.value = asString(conv[f.key]);
    wrap.appendChild(ta);
    card.appendChild(wrap);
    textareas.set(f.key, ta);
  }

  const preview = asArray<Record<string, unknown>>(conv.voicePreview);
  card.appendChild(el('div', 'gate-section-title', `Pratinjau Suara (${preview.length} baris)`));
  const previewList = el('div', 'gate-list gate-voice-list');
  if (!preview.length) previewList.appendChild(el('div', 'gate-muted', 'Belum ada pratinjau suara dari explore.'));
  for (const v of preview.slice(0, 25)) {
    const row = el('div', 'gate-voice-row');
    row.appendChild(lineLink(v.line_num == null ? null : Number(v.line_num)));
    const body = el('div', 'gate-voice-body');
    body.appendChild(el('div', 'gate-voice-src', unescapeStoredNewlines(asString(v.source))));
    body.appendChild(el('div', 'gate-voice-dst', unescapeStoredNewlines(asString(v.proposed))));
    row.appendChild(body);
    previewList.appendChild(row);
  }
  card.appendChild(previewList);

  const qList = asArray<unknown>(conv.openQuestions).map(x => asString(x)).filter(Boolean);
  if (qList.length) {
    card.appendChild(el('div', 'gate-section-title', `Pertanyaan Terbuka (${qList.length})`));
    const ul = el('ul', 'gate-plain-list');
    for (const q of qList) ul.appendChild(el('li', '', q));
    card.appendChild(ul);
  }

  const termWrap = el('div', 'gate-field');
  termWrap.appendChild(el('label', 'form-label', 'Istilah / Glosarium Usulan (satu baris per istilah)'));
  const termArea = el('textarea', 'text-input mono');
  termArea.rows = 6;
  termArea.value = asArray<ProposedTerm>(conv.terms).map(formatTermLine).join('\n');
  termWrap.appendChild(termArea);
  card.appendChild(termWrap);

  card.appendChild(el('p', 'gate-muted', 'Menyetujui konvensi akan menggabungkan istilah di atas ke glosarium proyek dan membuka tahap terjemahan.'));

  const actions = el('div', 'gate-actions');
  actions.appendChild(makeButton('Setujui & Mulai Terjemahan', true, () => {
    const conventions = {
      storySummary: textareas.get('storySummary')?.value || '',
      styleGuide: textareas.get('styleGuide')?.value || '',
      honorificPolicy: textareas.get('honorificPolicy')?.value || '',
      pronounPolicy: textareas.get('pronounPolicy')?.value || '',
      sfxPolicy: textareas.get('sfxPolicy')?.value || '',
      terms: termArea.value.split(/\r?\n/).map(parseTermLine).filter((t): t is ProposedTerm => !!t),
      voicePreview: asArray<Record<string, unknown>>(conv.voicePreview),
      openQuestions: qList,
    };
    resolveHarnessGate(gate.id, { approved: true, conventions });
  }));
  actions.appendChild(makeButton('Tolak / Jeda', false, () => resolveHarnessGate(gate.id, { approved: false })));
  card.appendChild(actions);
}

function renderCheckpointGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const stats = el('div', 'gate-stats');
  const statItems: Array<[string, string]> = [
    ['Gelombang', `${asString(String(p.wave ?? '-'))} / ${asString(String(p.totalWaves ?? '-'))}`],
    ['Rentang', `${asString(String(p.fromLine ?? '-'))}–${asString(String(p.toLine ?? '-'))}`],
    ['Baris', asString(String(p.lineCount ?? '-'))],
    ['Diterjemahkan', asString(String(p.translatedCount ?? '-'))],
    ['Human-locked', asString(String(p.humanLockedCount ?? '-'))],
  ];
  for (const [k, v] of statItems) {
    const s = el('div', 'gate-stat');
    s.appendChild(el('span', 'gate-stat-label', k));
    s.appendChild(el('span', 'gate-stat-value', v));
    stats.appendChild(s);
  }
  card.appendChild(stats);

  const terms = asArray<ProposedTerm>(p.terms);
  card.appendChild(el('div', 'gate-section-title', `Istilah Baru (${terms.length})`));
  const termList = el('div', 'gate-list');
  const termRows: Array<{ accepted: HTMLInputElement; source: HTMLInputElement; target: HTMLInputElement; type: HTMLInputElement; desc: HTMLInputElement }> = [];
  if (!terms.length) termList.appendChild(el('div', 'gate-muted', 'Tidak ada istilah baru dari gelombang ini.'));
  for (const t of terms) {
    const row = el('div', 'gate-term-row');
    const acc = el('input');
    acc.type = 'checkbox';
    acc.checked = true;
    const src = el('input', 'text-input gate-term-source');
    src.value = t.source || '';
    const dst = el('input', 'text-input gate-term-target');
    dst.value = t.target || '';
    const type = el('input', 'text-input gate-term-type');
    type.value = t.type || 'term';
    const desc = el('input', 'text-input gate-term-desc');
    desc.value = t.desc || '';
    row.append(acc, src, el('span', 'gate-arrow', '→'), dst, type, desc);
    termList.appendChild(row);
    termRows.push({ accepted: acc, source: src, target: dst, type, desc });
  }
  card.appendChild(termList);

  const questions = asArray<HarnessQuestion>(p.questions);
  card.appendChild(el('div', 'gate-section-title', `Pertanyaan untuk Manusia (${questions.length})`));
  const qList = el('div', 'gate-list');
  const qInputs: Array<{ id: string; select: HTMLSelectElement; input: HTMLInputElement }> = [];
  if (!questions.length) qList.appendChild(el('div', 'gate-muted', 'Tidak ada pertanyaan pada gelombang ini.'));
  for (const q of questions) {
    const row = el('div', 'gate-question-row');
    const head = el('div', 'gate-question-head');
    if (q.line_num != null) head.appendChild(lineLink(q.line_num));
    head.appendChild(el('span', 'gate-question-kind', q.kind || 'question'));
    head.appendChild(el('span', 'gate-question-text', q.question));
    row.appendChild(head);
    if (q.sample) row.appendChild(el('pre', 'gate-code-block', q.sample));
    const controls = el('div', 'gate-question-controls');
    const select = el('select', 'text-input');
    const empty = el('option');
    empty.value = '';
    empty.textContent = '— Belum dijawab / tunda —';
    select.appendChild(empty);
    for (const opt of q.options || []) {
      const o = el('option');
      o.value = opt;
      o.textContent = opt;
      select.appendChild(o);
    }
    controls.appendChild(select);
    const input = el('input', 'text-input');
    input.placeholder = 'Atau tulis jawaban sendiri...';
    controls.appendChild(input);
    row.appendChild(controls);
    qList.appendChild(row);
    qInputs.push({ id: q.id, select, input });
  }
  card.appendChild(qList);

  const findings = asArray<ReviewFinding>(p.findings);
  card.appendChild(el('div', 'gate-section-title', `Temuan Review A/B/C/D (${findings.length}) — ditahan untuk dipilih`));
  const findingWrap = el('div', 'gate-findings');
  const selectedChecks = new Map<string, HTMLInputElement>();
  const categoryLabels: Record<ReviewCategory, string> = {
    A: 'A — Salah terjemahan / fakta',
    B: 'B — Cacat bahasa target',
    C: 'C — Translationese / register / AI slop',
    D: 'D — Inkonsistensi lintas baris',
  };
  if (!findings.length) findingWrap.appendChild(el('div', 'gate-muted', 'Tidak ada temuan review pada gelombang ini.'));
  (['A', 'B', 'C', 'D'] as ReviewCategory[]).forEach(cat => {
    const items = findings.filter(f => f.category === cat);
    if (!items.length) return;
    const group = el('div', 'gate-finding-group');
    const header = el('label', 'gate-finding-group-head');
    const all = el('input');
    all.type = 'checkbox';
    all.checked = false;
    header.appendChild(all);
    header.appendChild(el('span', '', `${categoryLabels[cat]} (${items.length})`));
    group.appendChild(header);
    const checks: HTMLInputElement[] = [];
    for (const f of items) {
      const row = el('label', 'gate-finding-row');
      const chk = el('input');
      chk.type = 'checkbox';
      chk.checked = false;
      chk.dataset.findingId = f.id;
      checks.push(chk);
      selectedChecks.set(f.id, chk);
      row.appendChild(chk);
      row.appendChild(lineLink(f.line_num));
      const body = el('div', 'gate-finding-body');
      body.appendChild(el('div', 'gate-finding-issue', f.issue || ''));
      if (f.old_translation) body.appendChild(el('div', 'gate-diff-old', unescapeStoredNewlines(f.old_translation)));
      if (f.suggestion) body.appendChild(el('div', 'gate-diff-new', unescapeStoredNewlines(f.suggestion)));
      row.appendChild(body);
      group.appendChild(row);
    }
    all.addEventListener('change', () => {
      for (const chk of checks) chk.checked = all.checked;
    });
    findingWrap.appendChild(group);
  });
  card.appendChild(findingWrap);

  const sheetWrap = el('div', 'gate-sheet-actions');
  sheetWrap.appendChild(el('span', 'gate-section-title m-0', 'Lembar Edit Manual (per adegan)'));
  const sheetButtons = el('div', 'gate-actions');
  const sheetStatus = el('span', 'gate-muted');
  sheetButtons.appendChild(makeButton('Ekspor Sheet', false, async () => {
    try {
      const engine = await import('./harness-engine');
      await engine.exportWaveSheetForCurrentCheckpoint(Number(p.wave));
      sheetStatus.textContent = 'Sheet diekspor.';
    } catch (err) {
      sheetStatus.textContent = `Gagal ekspor sheet: ${err instanceof Error ? err.message : String(err)}`;
    }
  }));
  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = '.md,.txt,text/markdown,text/plain';
  fileInput.style.display = 'none';
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const engine = await import('./harness-engine');
      const res = await engine.importWaveSheetText(Number(p.wave), text);
      sheetStatus.textContent = `Sheet diimpor: ${res.changed} baris diubah & human_locked${res.unknown ? `, ${res.unknown} baris tak dikenal` : ''}.`;
    } catch (err) {
      sheetStatus.textContent = `Gagal impor sheet: ${err instanceof Error ? err.message : String(err)}`;
    }
  });
  sheetButtons.appendChild(fileInput);
  sheetButtons.appendChild(makeButton('Impor Sheet', false, () => fileInput.click()));
  sheetWrap.appendChild(sheetButtons);
  sheetWrap.appendChild(sheetStatus);
  sheetWrap.appendChild(el('p', 'gate-muted', 'Baris yang diubah lewat sheet otomatis human_locked dan tidak ditimpa proses otomatis.'));
  card.appendChild(sheetWrap);

  const actions = el('div', 'gate-actions gate-actions-sticky');
  actions.appendChild(makeButton('Lanjutkan ke Gelombang Berikutnya', true, () => {
    const acceptedTerms: ProposedTerm[] = [];
    for (const row of termRows) {
      if (!row.accepted.checked) continue;
      if (!row.source.value.trim() || !row.target.value.trim()) continue;
      acceptedTerms.push({
        source: row.source.value.trim(),
        target: row.target.value.trim(),
        type: row.type.value.trim() || 'term',
        desc: row.desc.value.trim(),
      });
    }
    const answers: Record<string, string> = {};
    for (const q of qInputs) {
      const val = q.input.value.trim() || q.select.value.trim();
      if (val) answers[q.id] = val;
    }
    const selectedFindings = [...selectedChecks.entries()].filter(([, chk]) => chk.checked).map(([id]) => id);
    resolveHarnessGate(gate.id, {
      action: 'continue',
      terms: acceptedTerms,
      answers,
      selectedFindings,
    });
  }));
  actions.appendChild(makeButton('Jeda', false, () => resolveHarnessGate(gate.id, { action: 'pause' })));
  card.appendChild(actions);
}

function renderReviewGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const findings = asArray<ReviewFinding>(p.findings);
  card.appendChild(el('p', 'gate-desc', 'Pilih temuan review yang ingin diterapkan. Yang tidak dipilih dicatat ditolak.'));
  const list = el('div', 'gate-list');
  const checks = new Map<string, HTMLInputElement>();
  for (const f of findings) {
    const row = el('label', 'gate-finding-row');
    const chk = el('input');
    chk.type = 'checkbox';
    checks.set(f.id, chk);
    row.appendChild(chk);
    row.appendChild(lineLink(f.line_num));
    const body = el('div', 'gate-finding-body');
    body.appendChild(el('div', 'gate-finding-issue', `[${f.category}] ${f.issue}`));
    if (f.suggestion) body.appendChild(el('div', 'gate-diff-new', unescapeStoredNewlines(f.suggestion)));
    row.appendChild(body);
    list.appendChild(row);
  }
  card.appendChild(list);
  const actions = el('div', 'gate-actions');
  actions.appendChild(makeButton('Terapkan yang Dipilih', true, () => {
    const ids = [...checks.entries()].filter(([, c]) => c.checked).map(([id]) => id);
    resolveHarnessGate(gate.id, { action: 'apply', selectedFindings: ids });
  }));
  actions.appendChild(makeButton('Tolak Semua', false, () => resolveHarnessGate(gate.id, { action: 'reject' })));
  card.appendChild(actions);
}

function renderGenericGate(card: HTMLElement, gate: HarnessGate): void {
  const p = asRecord(gate.payload) || {};
  const msg = asString(p.message) || gate.description || '';
  if (msg) card.appendChild(el('p', 'gate-desc', msg));
  const pre = el('pre', 'gate-code-block');
  pre.textContent = JSON.stringify(p, null, 2);
  card.appendChild(pre);
  const actions = el('div', 'gate-actions');
  actions.appendChild(makeButton('Oke', true, () => resolveHarnessGate(gate.id, { approved: true })));
  actions.appendChild(makeButton('Batal', false, () => resolveHarnessGate(gate.id, { cancelled: true })));
  card.appendChild(actions);
}

export function renderHarnessGates(): void {
  if (typeof document === 'undefined') return;
  const area = document.getElementById('agentGateArea');
  if (!area) return;
  const pending = getPendingHarnessGates();
  area.innerHTML = '';
  area.style.display = pending.length ? 'flex' : 'none';
  for (const gate of pending) {
    const card = el('div', `agent-msg assistant gate-card gate-${gate.type}`);
    card.dataset.gateId = gate.id;
    const head = el('div', 'gate-head');
    const badge = el('span', 'gate-badge', gate.ephemeral ? 'WAITING' : 'GATE');
    head.appendChild(badge);
    head.appendChild(el('span', 'gate-title', gate.title));
    card.appendChild(head);
    switch (gate.type) {
      case 'paste': renderPasteGate(card, gate); break;
      case 'skill_tool': renderSkillToolGate(card, gate); break;
      case 'batch_approval': renderBatchApprovalGate(card, gate); break;
      case 'validation': renderValidationGate(card, gate); break;
      case 'conventions': renderConventionsGate(card, gate); break;
      case 'checkpoint': renderCheckpointGate(card, gate); break;
      case 'review': renderReviewGate(card, gate); break;
      default: renderGenericGate(card, gate); break;
    }
    area.appendChild(card);
  }
  // Resolving/creating gates should make the conversation surface visible.
  if (pending.length) gateHooks().__cstlOpenChatForGate?.();
  gateHooks().__cstlRefreshHarnessUI?.();
}
