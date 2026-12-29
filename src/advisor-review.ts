// @module advisor-review.ts: second-model adversarial review over changed lines.
// Pure orchestration + mechanical gate + #agentGateArea card. Never imports
// ai-client and never writes trans_message itself: completion is injected via
// options.complete and approved edits are handed to options.onApply so the
// caller runs its own batch apply / diff gate path.

import { state } from './state';
import { logDecision, recordNeedsReview } from './harness-state';
import type { Line } from './types';

export type AdvisorCategory = 'A' | 'B' | 'C' | 'D';
export type AdvisorSeverity = 1 | 2 | 3;

export interface AdvisorFinding {
  id: string;
  line_num: number;
  category: AdvisorCategory;
  severity: AdvisorSeverity;
  offending: string;
  proposed: string;
  reason: string;
  source_evidence?: string;
  confidence?: number;
  latin_change?: boolean;
  redline_waiver?: string;
}

export interface AdvisorRejectedItem {
  /** 1-based position in the parsed model output (or gated candidate list). */
  index: number;
  id?: string;
  line_num?: number;
  /** Machine-readable code: bad_json, bad_finding, missing_field, bad_category,
   *  bad_severity, bad_line_num, no_change, c_sev1_dropped, duplicate,
   *  out_of_scope, unknown_line, human_locked, stale(0), ambiguous(n), or
   *  review_pre:<python reason>. */
  reason: string;
  detail?: string;
}

export type AdvisorGateMode = 'none' | 'python-review-pre' | 'ts-fallback';

export type AdvisorReviewStatus =
  | 'applied'
  | 'deferred'
  | 'nonblocking'
  | 'empty'
  | 'cancelled'
  | 'disabled';

export interface AdvisorReviewPreResult {
  /** Ids accepted by `review pre`. Omit to keep all inputs except rejected ids. */
  acceptedIds?: string[];
  rejected?: Array<{ id?: string; line_num?: number; reason?: string }>;
}

export interface AdvisorReviewOptions {
  /** Line numbers or Line objects changed in the finished wave/batch. */
  changedLines: Array<number | Line>;
  /** Glossary text; defaults to state.glossaryText. */
  glossary?: string;
  /** Style guide markdown (STYLE_GUIDE.md), when available. */
  styleGuide?: string;
  /** Provenance/source label for the advisor pass (default 'adversarial'). */
  sourceLabel?: string;
  /** Settings/Skills toggle decided by caller; false returns status 'disabled' without calling complete. */
  enabled?: boolean;
  /** Stop / scope cancellation predicate. */
  isCancelled?: () => boolean;
  /** AbortSignal cancellation (honored alongside isCancelled). */
  signal?: AbortSignal;
  /** Injected completion for model role `review` (caller owns API route/fallback). */
  complete: (prompt: string) => Promise<string>;
  /**
   * User clicked "Terapkan temuan terpilih". Caller runs real batch apply and
   * diff gate. Return false when the selection was not applied (e.g. diff gate
   * rejected -> status 'deferred'); void/true means applied (status 'applied').
   * Errors propagate after the advisor card is cleaned up. If omitted, clicking
   * Apply resolves as 'deferred' without applying anything.
   */
  onApply?: (selected: AdvisorFinding[]) => Promise<boolean | void> | boolean | void;
  /** Nonblocking mode (Mode A/C): never mounts a blocking card. */
  nonblocking?: boolean;
  /**
   * Nonblocking delivery (must not wait on human input). When omitted, valid
   * findings are recorded into harness needsReview via recordNeedsReview.
   */
  onNonblocking?: (findings: AdvisorFinding[], result: AdvisorReviewResult) => Promise<unknown> | unknown;
  /**
   * Optional Python `cstl_translate.review pre` bridge. Return null/undefined
   * (or throw when Python is unavailable) to use the TS mechanical gate.
   * human_locked and exact unique `offending` are always enforced in TS before
   * and after this hook.
   */
  reviewPre?: (findings: AdvisorFinding[]) => Promise<AdvisorReviewPreResult | null | undefined>;
  /** Minimum severity pre-checked in the card (default 2, matching `review pick --min-sev 2`). */
  minDefaultSeverity?: AdvisorSeverity;
  /** Maximum changed lines embedded in the prompt (default 120). */
  maxPromptLines?: number;
  /** Poll interval for cancellation checks (default 200 ms; tests use smaller values). */
  pollIntervalMs?: number;
}

export interface AdvisorReviewResult {
  status: AdvisorReviewStatus;
  gateMode: AdvisorGateMode;
  blocking: boolean;
  reviewedLines: number[];
  /** All valid gated findings, sorted by priority. */
  findings: AdvisorFinding[];
  /** Findings passed to onApply (or delivered in nonblocking mode); [] when deferred by button or cancelled. */
  selected: AdvisorFinding[];
  rejected: AdvisorRejectedItem[];
  rawCount: number;
}

export function sortAdvisorFindings(findings: AdvisorFinding[]): AdvisorFinding[] {
  const catRank: Record<string, number> = { A: 0, B: 1, C: 2, D: 3 };
  return findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => {
      if (b.f.severity !== a.f.severity) return b.f.severity - a.f.severity;
      const ca = catRank[a.f.category] ?? 9;
      const cb = catRank[b.f.category] ?? 9;
      if (ca !== cb) return ca - cb;
      const confA = typeof a.f.confidence === 'number' && Number.isFinite(a.f.confidence) ? a.f.confidence : 0;
      const confB = typeof b.f.confidence === 'number' && Number.isFinite(b.f.confidence) ? b.f.confidence : 0;
      if (confB !== confA) return confB - confA;
      if (a.f.line_num !== b.f.line_num) return a.f.line_num - b.f.line_num;
      return a.i - b.i;
    })
    .map(x => x.f);
}

/** Non-overlapping substring count matching Python str.count. */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

/** Literal first replacement (String.replace would expand $& / $' patterns). */
function replaceOnce(haystack: string, needle: string, replacement: string): string {
  const idx = haystack.indexOf(needle);
  if (idx < 0) return haystack;
  return haystack.slice(0, idx) + replacement + haystack.slice(idx + needle.length);
}

function isHumanLocked(line: Line | undefined): boolean {
  if (!line) return false;
  return Boolean(line.human_locked || ('_human_locked' in line && line._human_locked));
}

function findLine(num: number): Line | undefined {
  const direct = state.lineByNum?.get(num);
  if (direct) return direct;
  return state.lines.find(l => l.line_num === num);
}

function normalizeLineNumbers(input: Array<number | Line>): number[] {
  const nums = new Set<number>();
  for (const item of input || []) {
    const n = typeof item === 'number' ? item : item?.line_num;
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) nums.add(n);
  }
  return [...nums].sort((a, b) => a - b);
}

function schemaValidateRow(row: Record<string, unknown>, index: number, seenIds: Set<string>): {
  finding?: AdvisorFinding;
  rejected?: AdvisorRejectedItem;
} {
  const rawLineNum = row.line_num ?? row.text_index ?? row.i ?? row.num;
  const lineNum = typeof rawLineNum === 'number'
    ? rawLineNum
    : (typeof rawLineNum === 'string' && /^\d+$/.test(rawLineNum.trim()) ? Number(rawLineNum.trim()) : NaN);
  if (!Number.isInteger(lineNum) || lineNum <= 0) {
    return { rejected: { index, reason: 'bad_line_num' } };
  }

  const category = String(row.category ?? row.cat ?? '').trim().toUpperCase();
  if (category !== 'A' && category !== 'B' && category !== 'C' && category !== 'D') {
    return { rejected: { index, line_num: lineNum, reason: 'bad_category' } };
  }

  const rawSev = row.severity ?? row.sev;
  const severity = typeof rawSev === 'number'
    ? rawSev
    : (typeof rawSev === 'string' && /^[123]$/.test(rawSev.trim()) ? Number(rawSev.trim()) : NaN);
  if (severity !== 1 && severity !== 2 && severity !== 3) {
    return { rejected: { index, line_num: lineNum, reason: 'bad_severity' } };
  }

  const offending = row.offending ?? row.current;
  const proposed = row.proposed ?? row.fix;
  if (typeof offending !== 'string' || offending.length === 0 || typeof proposed !== 'string' || proposed.length === 0) {
    return { rejected: { index, line_num: lineNum, reason: 'missing_field' } };
  }
  if (offending === proposed) {
    return { rejected: { index, line_num: lineNum, reason: 'no_change' } };
  }
  // Copas `review pre` drops Class C severity 1 by default (not adopted).
  if (category === 'C' && severity === 1) {
    return { rejected: { index, line_num: lineNum, reason: 'c_sev1_dropped' } };
  }

  let id = String(row.id || '').trim() || `adv-${lineNum}-${index}`;
  while (seenIds.has(id)) id = `${id}-${index}`;
  seenIds.add(id);

  const finding: AdvisorFinding = {
    id,
    line_num: lineNum,
    category: category as AdvisorCategory,
    severity: severity as AdvisorSeverity,
    offending,
    proposed,
    reason: String(row.reason ?? row.issue ?? '').trim() || 'Temuan dari model review',
  };
  if (typeof row.source_evidence === 'string' && row.source_evidence.trim()) finding.source_evidence = row.source_evidence;
  if (typeof row.confidence === 'number' && Number.isFinite(row.confidence)) finding.confidence = row.confidence;
  if (row.latin_change === true) finding.latin_change = true;
  if (typeof row.redline_waiver === 'string' && row.redline_waiver.trim()) finding.redline_waiver = row.redline_waiver;
  return { finding };
}

/** Parses JSONL (or JSON array / {findings:[...]}) model output and normalizes aliases. */
export function parseAdvisorFindings(text: string): { findings: AdvisorFinding[]; rejected: AdvisorRejectedItem[]; rawCount: number } {
  const stripped = String(text || '')
    .split(/\r?\n/)
    .filter(line => !/^\s*```/.test(line))
    .join('\n')
    .trim();
  const rejected: AdvisorRejectedItem[] = [];
  const rows: Record<string, unknown>[] = [];
  let candidateCount = 0;

  if (!stripped) return { findings: [], rejected, rawCount: 0 };

  let parsedWhole: unknown;
  let wholeParsed = false;
  if (stripped.startsWith('[') || stripped.startsWith('{')) {
    try {
      parsedWhole = JSON.parse(stripped);
      wholeParsed = true;
    } catch {
      wholeParsed = false;
    }
  }

  const pushItem = (item: unknown) => {
    candidateCount++;
    if (item && typeof item === 'object' && !Array.isArray(item)) rows.push(item as Record<string, unknown>);
    else rejected.push({ index: candidateCount, reason: 'bad_finding' });
  };

  if (wholeParsed && Array.isArray(parsedWhole)) {
    for (const item of parsedWhole) pushItem(item);
  } else if (wholeParsed && parsedWhole && typeof parsedWhole === 'object' && 'findings' in parsedWhole && Array.isArray(parsedWhole.findings)) {
    for (const item of parsedWhole.findings) pushItem(item);
  } else {
    for (const raw of stripped.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('```')) continue;
      if (line.startsWith('{') || line.startsWith('[')) candidateCount++;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) rows.push(obj as Record<string, unknown>);
        else rejected.push({ index: rows.length + rejected.length + 1, reason: 'bad_finding' });
      } catch {
        if (line.startsWith('{') || line.startsWith('[')) {
          rejected.push({ index: candidateCount, reason: 'bad_json', detail: line.slice(0, 120) });
        }
      }
    }
  }

  const seenIds = new Set<string>();
  const findings: AdvisorFinding[] = [];
  rows.forEach((row, i) => {
    const res = schemaValidateRow(row, i + 1, seenIds);
    if (res.finding) findings.push(res.finding);
    else if (res.rejected) rejected.push(res.rejected);
  });
  return { findings, rejected, rawCount: candidateCount };
}

/** TS text-level gate: scope, human_locked and exact unique offending in current text. */
function checkFindingText(f: AdvisorFinding, scope: Set<number>): string | null {
  if (!scope.has(f.line_num)) return 'out_of_scope';
  const line = findLine(f.line_num);
  if (!line) return 'unknown_line';
  if (isHumanLocked(line)) return 'human_locked';
  const text = String(line.trans_message || '');
  const n = countOccurrences(text, f.offending);
  if (n === 0) return 'stale(0)';
  if (n > 1) return `ambiguous(${n})`;
  return null;
}

export function buildAdvisorPrompt(
  options: Pick<AdvisorReviewOptions, 'changedLines' | 'glossary' | 'styleGuide' | 'sourceLabel' | 'maxPromptLines'>,
): string {
  const nums = normalizeLineNumbers(options.changedLines);
  const maxLines = Math.max(1, options.maxPromptLines ?? 120);
  const included: string[] = [];
  let skippedLocked = 0;
  for (const num of nums) {
    if (included.length >= maxLines) break;
    const line = findLine(num);
    if (!line || isHumanLocked(line)) {
      skippedLocked++;
      continue;
    }
    included.push(JSON.stringify({
      line_num: line.line_num,
      speaker: line.trans_name || line.name || '',
      source: line.message || '',
      translation: line.trans_message || '',
    }));
  }
  const glossary = (options.glossary !== undefined ? options.glossary : state.glossaryText) || '(kosong)';
  const styleGuide = options.styleGuide && options.styleGuide.trim() ? options.styleGuide.trim() : '(tidak ada STYLE_GUIDE.md)';
  const projectName = state.projectName || 'proyek ini';
  const pair = `${state.sourceLang || 'Japanese'} -> ${state.targetLang || 'Indonesian'}`;

  return [
    `Kamu adalah model kedua adversarial reviewer untuk ${projectName} (${pair}).`,
    'Temukan cacat nyata pada baris terjemahan yang BARU BERUBAH di bawah dan usulkan perbaikan minimal. Utamakan presisi tinggi: jangan menandai baris yang sudah akurat dan natural.',
    'Jangan mengubah file proyek secara langsung; balas HANYA dengan baris JSON (JSONL), satu objek JSON per baris, tanpa fence markdown dan tanpa komentar.',
    '',
    'Taksonomi & prioritas:',
    '- category "A": salah makna/negasi/modalitas/pronomina/klausa terlewat (sev 3 atau 2). Sertakan "source_evidence" kutipan sumber.',
    '- category "B": tata bahasa/kolokasi rusak, sisa kana/kanji/tanda baca Jepang, SFX Inggris tertinggal (sev 3 atau 2).',
    '- category "C": kaku/calque gaya terjemahan (HANYA sev 2; sev 1 akan dibuang).',
    '- category "D": inkonsistensi istilah/nama dengan glosarium (sev 2).',
    '- Jangan pernah melaporkan category "E" atau mengubah redline yang dilindungi.',
    '- severity: 3 = rusak/salah makna, 2 = cacat jelas/mengganggu, 1 = minor.',
    '',
    'Aturan wajib tiap temuan (gate mekanis membuang pelanggar):',
    '1. Field wajib: id (unik), line_num (angka persis seperti di input), category ("A"|"B"|"C"|"D"), severity (1|2|3), offending, proposed, reason (bahasa Indonesia singkat).',
    '2. "offending" WAJIB substring PERSIS dari nilai `translation` baris tersebut dan muncul TEPAT SEKALI di teks itu. Jangan mengarang teks atau mengutip dari `source`.',
    '3. "proposed" adalah pengganti langsung untuk `offending` (bukan seluruh kalimat kecuali perlu), tidak boleh kosong atau sama dengan `offending`. Pertahankan tag, placeholder, \\n dan nama proper verbatim.',
    '4. Jangan menyarankan temuan pada baris di luar daftar input atau yang terkunci human_locked.',
    '5. Satu baris boleh punya beberapa temuan asal rentang offending tidak tumpang tindih.',
    '',
    'Contoh format (satu baris JSONL): {"id":"adv-001","line_num":452,"category":"B","severity":2,"offending":"dia tidak tahu","proposed":"ia tidak mengetahuinya","reason":"Kalimat kaku dan salah rujuk konteks","source_evidence":"知らん"}',
    '',
    `<glossary>\n${glossary}\n</glossary>`,
    `<style_guide>\n${styleGuide}\n</style_guide>`,
    `Label sumber pass: ${options.sourceLabel || 'adversarial'}. Jumlah baris direview: ${included.length}${skippedLocked ? ` (${skippedLocked} baris human_locked/tidak ditemukan dilewati)` : ''}.`,
    `<lines>\n${included.join('\n')}\n</lines>`,
    'Balas hanya JSONL temuan. Jika tidak ada temuan layak, balas [].',
  ].join('\n');
}

/**
 * Revalidates findings against live state in priority order and merges patches
 * per line so the caller can feed `updates` into gateMutation / batch apply.
 */
export function computeAdvisorUpdates(findings: AdvisorFinding[]): {
  updates: Array<{ num: number; oldText: string; newText: string }>;
  applicable: AdvisorFinding[];
  skipped: Array<{ finding: AdvisorFinding; reason: string }>;
} {
  const simulated = new Map<number, string>();
  const originals = new Map<number, string>();
  const touchedOrder: number[] = [];
  const applicable: AdvisorFinding[] = [];
  const skipped: Array<{ finding: AdvisorFinding; reason: string }> = [];

  for (const f of sortAdvisorFindings(findings)) {
    const line = findLine(f.line_num);
    if (!line) { skipped.push({ finding: f, reason: 'unknown_line' }); continue; }
    if (isHumanLocked(line)) { skipped.push({ finding: f, reason: 'human_locked' }); continue; }
    if (!simulated.has(f.line_num)) {
      const live = String(line.trans_message || '');
      simulated.set(f.line_num, live);
      originals.set(f.line_num, live);
      touchedOrder.push(f.line_num);
    }
    const cur = simulated.get(f.line_num)!;
    const n = countOccurrences(cur, f.offending);
    if (n !== 1) {
      skipped.push({ finding: f, reason: n === 0 ? 'stale(0)' : `ambiguous(${n})` });
      continue;
    }
    simulated.set(f.line_num, replaceOnce(cur, f.offending, f.proposed));
    applicable.push(f);
  }

  const updates: Array<{ num: number; oldText: string; newText: string }> = [];
  for (const num of touchedOrder) {
    const oldText = originals.get(num)!;
    const newText = simulated.get(num)!;
    if (newText !== oldText) updates.push({ num, oldText, newText });
  }
  return { updates, applicable, skipped };
}

const activeAdvisorGates = new Set<() => void>();

export function cancelPendingAdvisorReviews(): number {
  const cancels = [...activeAdvisorGates];
  for (const cancel of cancels) cancel();
  return cancels.length;
}

export function getPendingAdvisorReviewCount(): number {
  return activeAdvisorGates.size;
}

type GateCardOutcome =
  | { action: 'applied'; status: 'applied' | 'deferred' | 'empty'; selected: AdvisorFinding[]; skipped: Array<{ finding: AdvisorFinding; reason: string }> }
  | { action: 'defer' }
  | { action: 'cancelled' };

function runCompletionWithCancel(
  work: Promise<string>,
  isCancelled: () => boolean,
  pollMs: number,
): Promise<{ ok: true; value: string } | { ok: false }> {
  const { promise, resolve, reject } = makeDeferred<{ ok: true; value: string } | { ok: false }>();
  let done = false;
  const timer = setInterval(() => {
    if (!done && isCancelled()) {
      done = true;
      clearInterval(timer);
      resolve({ ok: false });
    }
  }, pollMs);
  if (isCancelled()) {
    done = true;
    clearInterval(timer);
    resolve({ ok: false });
    return promise;
  }
  work.then(
    value => {
      if (done) return;
      done = true;
      clearInterval(timer);
      resolve(isCancelled() ? { ok: false } : { ok: true, value });
    },
    err => {
      if (done) return;
      done = true;
      clearInterval(timer);
      if (isCancelled()) resolve({ ok: false });
      else reject(err);
    },
  );
  return promise;
}

// tsconfig lib is ES2022 (no Promise.withResolvers types); keep a typed helper.
function makeDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function mountAdvisorGateCard(opts: {
  findings: AdvisorFinding[];
  rejected: AdvisorRejectedItem[];
  gateMode: AdvisorGateMode;
  reviewedCount: number;
  minDefaultSeverity: AdvisorSeverity;
  pollMs: number;
  isCancelled: () => boolean;
  onApply: (selected: AdvisorFinding[]) => Promise<'applied' | 'deferred'>;
}): Promise<GateCardOutcome> {
  const host = typeof document !== 'undefined' && typeof document.getElementById === 'function'
    ? document.getElementById('agentGateArea')
    : null;
  const initialProject = state.currentProjectId;
  if (!host || opts.isCancelled()) {
    return Promise.resolve({ action: 'defer' });
  }

  const { promise, resolve, reject } = makeDeferred<GateCardOutcome>();

  const card = document.createElement('section');
  card.className = 'gate-card gate-advisor-review';
  card.setAttribute('aria-label', 'Temuan review model kedua');
  card.dataset.gateKind = 'advisor';

  const head = document.createElement('div');
  head.className = 'gate-head';
  const badge = document.createElement('span');
  badge.className = 'gate-badge';
  badge.textContent = 'MODEL KEDUA';
  const title = document.createElement('span');
  title.className = 'gate-title';
  title.textContent = `${opts.findings.length} temuan advisor dari ${opts.reviewedCount} baris berubah`;
  head.append(badge, title);
  card.appendChild(head);

  const desc = document.createElement('p');
  desc.className = 'gate-desc';
  desc.textContent = `Tingkat ${opts.minDefaultSeverity} ke atas dipilih otomatis. ${opts.gateMode === 'python-review-pre' ? 'Lolos review pre dan cek teks.' : 'Lolos cek teks.'} ${opts.rejected.length} temuan ditolak.`;
  card.appendChild(desc);

  if (opts.rejected.length) {
    const rejectedBox = document.createElement('details');
    rejectedBox.className = 'advisor-rejected-list';
    const summary = document.createElement('summary');
    summary.textContent = `${opts.rejected.length} temuan dibuang gate (lihat alasan)`;
    summary.style.minHeight = '44px';
    rejectedBox.appendChild(summary);
    const rejectedList = document.createElement('div');
    rejectedList.setAttribute('data-i18n-skip', 'true');
    rejectedList.style.fontSize = '12px';
    const reasonLabels: Record<string, string> = {
      human_locked: 'baris human_locked',
      out_of_scope: 'di luar baris berubah',
      unknown_line: 'baris tidak ada',
      duplicate: 'duplikat rentang',
      bad_json: 'JSON tidak valid',
      bad_finding: 'temuan bukan objek',
      missing_field: 'field wajib kosong',
      bad_category: 'kategori tidak valid',
      bad_severity: 'severity tidak valid',
      bad_line_num: 'line_num tidak valid',
      no_change: 'tanpa perubahan',
      c_sev1_dropped: 'kategori C severity 1',
    };
    for (const item of opts.rejected.slice(0, 20)) {
      const line = document.createElement('div');
      line.className = 'advisor-rejected-item';
      let label = reasonLabels[item.reason] || item.reason;
      if (item.reason.startsWith('stale(')) label = `offending sudah tidak ada (${item.reason})`;
      else if (item.reason.startsWith('ambiguous(')) label = `offending muncul >1 kali (${item.reason})`;
      else if (item.reason.startsWith('review_pre:')) label = `review pre: ${item.reason.slice('review_pre:'.length)}`;
      line.textContent = `- ${item.line_num != null ? `[${item.line_num}] ` : ''}${label}`;
      rejectedList.appendChild(line);
    }
    if (opts.rejected.length > 20) {
      const more = document.createElement('div');
      more.textContent = `…dan ${opts.rejected.length - 20} lainnya.`;
      rejectedList.appendChild(more);
    }
    rejectedBox.appendChild(rejectedList);
    card.appendChild(rejectedBox);
  }

  const list = document.createElement('div');
  list.className = 'advisor-findings-list';
  list.setAttribute('data-i18n-skip', 'true');
  list.style.maxHeight = '280px';
  list.style.overflowY = 'auto';
  list.style.display = 'flex';
  list.style.flexDirection = 'column';
  list.style.gap = '6px';

  const checkboxById = new Map<string, HTMLInputElement>();
  for (const f of opts.findings) {
    const row = document.createElement('label');
    row.className = 'advisor-finding-row';
    row.dataset.findingId = f.id;
    row.dataset.lineNum = String(f.line_num);
    row.style.display = 'flex';
    row.style.alignItems = 'flex-start';
    row.style.gap = '10px';
    row.style.minHeight = '44px';
    row.style.padding = '6px 4px';
    row.style.cursor = 'pointer';

    const cb = document.createElement('input') as HTMLInputElement;
    cb.type = 'checkbox';
    cb.className = 'advisor-finding-check';
    cb.dataset.findingId = f.id;
    cb.checked = f.severity >= opts.minDefaultSeverity;
    cb.style.width = '20px';
    cb.style.height = '20px';
    cb.style.marginTop = '2px';
    cb.style.flexShrink = '0';

    const body = document.createElement('div');
    body.className = 'advisor-finding-body';
    body.style.display = 'flex';
    body.style.flexDirection = 'column';
    body.style.gap = '3px';
    body.style.minWidth = '0';

    const meta = document.createElement('div');
    meta.className = 'advisor-finding-meta';
    meta.style.fontSize = '12px';
    meta.textContent = `Sev ${f.severity} • Kelas ${f.category} • Baris ${f.line_num} • ${f.id}`;

    const spanRow = document.createElement('div');
    spanRow.className = 'advisor-finding-span';
    const del = document.createElement('del');
    del.className = 'agent-diff-del';
    del.textContent = f.offending;
    const arrow = document.createElement('span');
    arrow.textContent = ' → ';
    const ins = document.createElement('ins');
    ins.className = 'agent-diff-add';
    ins.textContent = f.proposed;
    spanRow.append(del, arrow, ins);

    const reason = document.createElement('div');
    reason.className = 'advisor-finding-reason';
    reason.style.fontSize = '12px';
    reason.textContent = f.reason;

    body.append(meta, spanRow, reason);
    row.append(cb, body);
    list.appendChild(row);
    checkboxById.set(f.id, cb);
  }
  card.appendChild(list);

  const actions = document.createElement('div');
  actions.className = 'gate-actions gate-actions-sticky';
  actions.style.flexWrap = 'wrap';

  const applyBtn = document.createElement('button') as HTMLButtonElement;
  applyBtn.type = 'button';
  applyBtn.className = 'btn btn-primary btn-sm';
  applyBtn.dataset.advisorAction = 'apply';
  applyBtn.style.minHeight = '44px';
  applyBtn.textContent = 'Terapkan temuan terpilih';

  const deferBtn = document.createElement('button') as HTMLButtonElement;
  deferBtn.type = 'button';
  deferBtn.className = 'btn btn-outline btn-sm';
  deferBtn.dataset.advisorAction = 'defer';
  deferBtn.style.minHeight = '44px';
  deferBtn.textContent = 'Lanjut ke gate pengguna';

  const countLabel = document.createElement('span');
  countLabel.className = 'advisor-selection-count';
  countLabel.style.fontSize = '12px';
  const refreshCount = () => {
    let count = 0;
    checkboxById.forEach(cb => { if (cb.checked) count++; });
    applyBtn.disabled = count === 0;
    countLabel.textContent = `Dipilih: ${count} dari ${opts.findings.length}`;
  };
  checkboxById.forEach(cb => cb.addEventListener('change', refreshCount));
  refreshCount();

  actions.append(applyBtn, deferBtn, countLabel);
  card.appendChild(actions);

  let settled = false;
  let applying = false;
  const cleanup = () => {
    clearInterval(poll);
    activeAdvisorGates.delete(cancel);
    card.remove();
    const hasGates = host.querySelector('.gate-card') !== null;
    host.hidden = !hasGates;
    if (host.style) host.style.display = hasGates ? 'flex' : 'none';
  };
  const cancel = () => {
    if (settled || applying) return;
    settled = true;
    cleanup();
    resolve({ action: 'cancelled' });
  };
  activeAdvisorGates.add(cancel);

  const poll = setInterval(() => {
    if (settled || applying) return;
    if (opts.isCancelled() || state.currentProjectId !== initialProject || card.parentNode !== host) {
      cancel();
    }
  }, opts.pollMs);

  deferBtn.addEventListener('click', () => {
    if (settled || applying) return;
    settled = true;
    cleanup();
    resolve({ action: 'defer' });
  });

  applyBtn.addEventListener('click', () => {
    if (settled || applying) return;
    if (opts.isCancelled() || state.currentProjectId !== initialProject) { cancel(); return; }
    applying = true;
    applyBtn.disabled = true;
    deferBtn.disabled = true;
    checkboxById.forEach(cb => { cb.disabled = true; });

    const checked = opts.findings.filter(f => checkboxById.get(f.id)?.checked);
    const { applicable, skipped } = computeAdvisorUpdates(checked);

    if (!applicable.length) {
      applying = false;
      settled = true;
      cleanup();
      resolve({ action: 'applied', status: 'empty', selected: [], skipped });
      return;
    }

    void (async () => {
      try {
        const status = await opts.onApply(applicable);
        if (settled) return;
        settled = true;
        applying = false;
        cleanup();
        resolve({ action: 'applied', status, selected: applicable, skipped });
      } catch (err) {
        settled = true;
        applying = false;
        cleanup();
        reject(err);
      }
    })();
  });

  host.hidden = false;
  host.style.display = 'flex';
  host.appendChild(card);
  const hook = globalThis as unknown as { __cstlOpenChatForGate?: () => void };
  hook.__cstlOpenChatForGate?.();

  return promise;
}

/**
 * Runs one second-model advisor review pass over changed lines.
 * See AdvisorReviewOptions for ownership boundaries with the caller.
 */
export async function runAdvisorReview(options: AdvisorReviewOptions): Promise<AdvisorReviewResult> {
  const pollMs = Math.max(10, options.pollIntervalMs ?? 200);
  const minDefaultSeverity = options.minDefaultSeverity ?? 2;
  const blocking = !options.nonblocking;
  const isCancelled = () => Boolean(options.isCancelled?.() || options.signal?.aborted);

  const base = (over: Partial<AdvisorReviewResult>): AdvisorReviewResult => ({
    status: 'empty',
    gateMode: 'none',
    blocking,
    reviewedLines: [],
    findings: [],
    selected: [],
    rejected: [],
    rawCount: 0,
    ...over,
  });

  if (options.enabled === false) return base({ status: 'disabled' });
  if (isCancelled()) return base({ status: 'cancelled' });
  if (typeof options.complete !== 'function') throw new TypeError('runAdvisorReview membutuhkan options.complete.');

  const scopeNums = normalizeLineNumbers(options.changedLines || []);
  if (!scopeNums.length) return base({ status: 'empty' });
  const limit = Math.max(1, options.maxPromptLines ?? 120);
  const reviewedLines = scopeNums.filter(n => {
    const line = findLine(n);
    return line && !isHumanLocked(line);
  }).slice(0, limit);
  const scope = new Set(reviewedLines);
  const requestedScope = new Set(scopeNums);
  if (!reviewedLines.length) return base({ status: 'empty', reviewedLines: [] });

  const prompt = buildAdvisorPrompt(options);
  const completion = await runCompletionWithCancel(
    Promise.resolve().then(() => options.complete(prompt)),
    isCancelled,
    pollMs,
  );
  if (!completion.ok) return base({ status: 'cancelled', reviewedLines });

  const parsed = parseAdvisorFindings(completion.value);
  const rejected: AdvisorRejectedItem[] = [...parsed.rejected];
  const sorted = sortAdvisorFindings(parsed.findings);

  let gateMode: AdvisorGateMode = 'ts-fallback';
  const afterTsGate: AdvisorFinding[] = [];
  const seenExact = new Set<string>();
  sorted.forEach((f, i) => {
    const requestedLine = requestedScope.has(f.line_num) ? findLine(f.line_num) : undefined;
    const reason = requestedScope.has(f.line_num) && !requestedLine ? 'unknown_line'
      : isHumanLocked(requestedLine) ? 'human_locked' : checkFindingText(f, scope);
    if (reason) {
      rejected.push({ index: i + 1, id: f.id, line_num: f.line_num, reason });
      return;
    }
    const key = JSON.stringify([f.line_num, f.offending, f.proposed]);
    if (seenExact.has(key)) {
      rejected.push({ index: i + 1, id: f.id, line_num: f.line_num, reason: 'duplicate' });
      return;
    }
    seenExact.add(key);
    afterTsGate.push(f);
  });

  let gated: AdvisorFinding[] = afterTsGate;
  if (options.reviewPre && afterTsGate.length) {
    let pyResult: AdvisorReviewPreResult | null | undefined = null;
    try {
      pyResult = await options.reviewPre(afterTsGate.map(f => ({ ...f })));
    } catch {
      pyResult = null;
    }
    if (isCancelled()) return base({ status: 'cancelled', reviewedLines, rawCount: parsed.rawCount });
    if (pyResult) {
      gateMode = 'python-review-pre';
      const accepted = pyResult.acceptedIds ? new Set(pyResult.acceptedIds) : null;
      const pyRejectedById = new Map<string, string>();
      for (const r of pyResult.rejected || []) {
        if (r.id) pyRejectedById.set(r.id, `review_pre:${r.reason || 'rejected'}`);
      }
      const nextGated: AdvisorFinding[] = [];
      afterTsGate.forEach((f, i) => {
        const pyReason = pyRejectedById.get(f.id) || (accepted && !accepted.has(f.id) ? 'review_pre:rejected' : undefined);
        if (pyReason) {
          rejected.push({ index: i + 1, id: f.id, line_num: f.line_num, reason: pyReason });
          return;
        }
        // Re-verify live text and human_locked after external gate latency.
        const liveReason = checkFindingText(f, scope);
        if (liveReason) {
          rejected.push({ index: i + 1, id: f.id, line_num: f.line_num, reason: liveReason });
          return;
        }
        nextGated.push(f);
      });
      gated = nextGated;
    }
  }

  if (!gated.length) {
    logDecision({
      actor: 'agent',
      type: 'advisor_review',
      summary: `Advisor review: 0 temuan lolos dari ${reviewedLines.length} baris berubah (${rejected.length} dibuang).`,
      data: { status: 'empty', gateMode, rejected: rejected.length },
    });
    return base({ gateMode, reviewedLines, rejected, rawCount: parsed.rawCount });
  }

  if (!blocking) {
    if (options.onNonblocking) {
      await options.onNonblocking(gated.map(f => ({ ...f })), base({ gateMode, reviewedLines, findings: gated, rejected, rawCount: parsed.rawCount }));
    } else {
      for (const f of gated) {
        recordNeedsReview({
          line_num: f.line_num,
          kind: 'advisor',
          detail: `Advisor sev ${f.severity} kelas ${f.category}: ${f.reason}`,
          data: { ...f },
        });
      }
    }
    logDecision({
      actor: 'agent',
      type: 'advisor_review',
      summary: `Advisor review nonblokir: ${gated.length} temuan diteruskan dari ${reviewedLines.length} baris (${rejected.length} dibuang).`,
      data: { status: 'nonblocking', gateMode, findings: gated.length, rejected: rejected.length },
    });
    return base({
      status: 'nonblocking',
      gateMode,
      reviewedLines,
      findings: gated,
      selected: gated,
      rejected,
      rawCount: parsed.rawCount,
    });
  }

  if (isCancelled()) {
    return base({ status: 'cancelled', reviewedLines, findings: gated, gateMode, rejected, rawCount: parsed.rawCount });
  }

  const gateOutcome = await mountAdvisorGateCard({
    findings: gated,
    rejected,
    gateMode,
    reviewedCount: reviewedLines.length,
    minDefaultSeverity,
    pollMs,
    isCancelled,
    onApply: async (selected) => {
      if (!options.onApply || isCancelled()) return 'deferred';
      const res = await options.onApply(selected.map(f => ({ ...f })));
      return res === false ? 'deferred' : 'applied';
    },
  });

  if (gateOutcome.action === 'cancelled') {
    logDecision({
      actor: 'agent',
      type: 'advisor_review',
      summary: `Advisor review dibatalkan sebelum penerapan (${gated.length} temuan menunggu).`,
      data: { status: 'cancelled', gateMode, findings: gated.length },
    });
    return base({ status: 'cancelled', gateMode, reviewedLines, findings: gated, rejected, rawCount: parsed.rawCount });
  }

  if (gateOutcome.action === 'defer') {
    logDecision({
      actor: 'user',
      type: 'advisor_review',
      summary: `Advisor review ditunda ke gate pengguna (${gated.length} temuan).`,
      data: { status: 'deferred', gateMode, findings: gated.length },
    });
    return base({ status: 'deferred', gateMode, reviewedLines, findings: gated, rejected, rawCount: parsed.rawCount });
  }

  const finalRejected = [
    ...rejected,
    ...gateOutcome.skipped.map((s, i) => ({
      index: rejected.length + i + 1,
      id: s.finding.id,
      line_num: s.finding.line_num,
      reason: s.reason,
    })),
  ];

  const status = gateOutcome.status;
  logDecision({
    actor: 'user',
    type: 'advisor_review',
    summary: status === 'applied'
      ? `Advisor review: ${gateOutcome.selected.length} temuan disetujui untuk diterapkan.`
      : `Advisor review: penerapan tidak dilanjutkan (${gateOutcome.selected.length} temuan dipilih).`,
    data: { status, gateMode, selected: gateOutcome.selected.length },
  });
  return base({
    status,
    gateMode,
    reviewedLines,
    findings: gated,
    selected: gateOutcome.selected,
    rejected: finalRejected,
    rawCount: parsed.rawCount,
  });
}
