// @module harness-state.ts: project-scoped decision log, needs_review, and
// persistence helpers. Legacy project fields are normalized away on load.

import { state } from './state';
import type { Line } from './types';
import { validateExistingTranslations, type ValidationIssue } from './harness-validation';
import {
  createEmptyHarnessState,
  type DecisionLogEntry,
  type HarnessExceptions,
  type HarnessState,
  type NeedsReviewItem,
} from './harness-types';

const MAX_DECISION_LOG = 1200;
// Keep unresolved findings until they are addressed, including in large scripts.
const MAX_RESOLVED_REVIEWS = 2500;

function pruneResolved(items: NeedsReviewItem[]): NeedsReviewItem[] {
  if (items.length <= MAX_RESOLVED_REVIEWS) return items;
  let remaining = MAX_RESOLVED_REVIEWS;
  return items.slice().reverse().filter(item => !item.resolved || remaining-- > 0).reverse();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizeLineNum(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function normalizeExceptions(value: unknown): HarnessExceptions {
  const raw = asRecord(value);
  const out: HarnessExceptions = {};
  if (!raw) return out;
  if (Array.isArray(raw.allowKanaKanjiOnLines)) {
    out.allowKanaKanjiOnLines = raw.allowKanaKanjiOnLines
      .map(normalizeLineNum)
      .filter((n): n is number => n !== null);
  }
  if (Array.isArray(raw.allowTerms)) {
    out.allowTerms = raw.allowTerms.filter((t): t is string => typeof t === 'string' && !!t);
  }
  const tagRaw = asRecord(raw.tagExceptions);
  if (tagRaw) {
    out.tagExceptions = {};
    for (const [key, list] of Object.entries(tagRaw)) {
      if (!Array.isArray(list)) continue;
      out.tagExceptions[key] = list.filter((t): t is string => typeof t === 'string' && !!t);
    }
  }
  return out;
}

function normalizeSkillApprovals(value: unknown): Record<string, 'approved'> {
  const raw = asRecord(value);
  const out: Record<string, 'approved'> = {};
  if (!raw) return out;
  for (const [key, v] of Object.entries(raw)) {
    if (v === 'approved') out[key] = 'approved';
  }
  return out;
}

/** Old projects have no `harness` field; workflow-era fields are ignored. */
export function normalizeHarnessState(value: unknown): HarnessState {
  const base = createEmptyHarnessState();
  const raw = asRecord(value);
  if (!raw) return base;
  const rawLog = Array.isArray(raw.decisionLog) ? raw.decisionLog : [];
  base.decisionLog = rawLog
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map(e => ({
      id: typeof e.id === 'string' && e.id ? e.id : makeHarnessId('d'),
      ts: Number.isFinite(Number(e.ts)) ? Number(e.ts) : Date.now(),
      actor: (['user', 'auto', 'mcp', 'skill', 'system', 'agent'].includes(String(e.actor))
        ? String(e.actor) : 'system') as DecisionLogEntry['actor'],
      type: String(e.type || 'event'),
      summary: String(e.summary || ''),
      ...(typeof e.detail === 'string' && e.detail ? { detail: e.detail } : {}),
      ...(e.data !== undefined ? { data: e.data } : {}),
    }))
    .slice(-MAX_DECISION_LOG);
  const rawNeeds = Array.isArray(raw.needsReview) ? raw.needsReview : [];
  base.needsReview = pruneResolved(rawNeeds
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map(e => {
      const lineNum = normalizeLineNum(e.line_num);
      return {
        id: typeof e.id === 'string' && e.id ? e.id : makeHarnessId('n'),
        ...(lineNum !== null ? { line_num: lineNum } : {}),
        kind: String(e.kind || 'uncertain'),
        detail: String(e.detail || ''),
        ...(e.data !== undefined ? { data: e.data } : {}),
        createdAt: Number.isFinite(Number(e.createdAt)) ? Number(e.createdAt) : Date.now(),
        ...(e.resolved === true ? { resolved: true } : {}),
      };
    }));
  base.skillToolApprovals = normalizeSkillApprovals(raw.skillToolApprovals);
  if (Array.isArray(raw.enabledSkills)) {
    base.enabledSkills = raw.enabledSkills.filter((v): v is string => typeof v === 'string' && !!v);
  }
  if (Array.isArray(raw.disabledSkills)) {
    base.disabledSkills = raw.disabledSkills.filter((v): v is string => typeof v === 'string' && !!v);
  }
  base.exceptions = normalizeExceptions(raw.exceptions);
  base.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now();
  return base;
}

export function makeHarnessId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
}

/** Persist through the existing project autosave path (no second storage). */
export function saveHarnessState(): void {
  if (state.harness) state.harness.updatedAt = Date.now();
  void import('./project')
    .then(m => m.queueAutoSave())
    .catch(() => {});
}

function truncateText(text: string | undefined, max: number): string | undefined {
  if (text == null) return undefined;
  const s = String(text);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function logDecision(entry: {
  actor?: DecisionLogEntry['actor'];
  type: string;
  summary: string;
  detail?: string;
  data?: unknown;
}): DecisionLogEntry {
  const h = state.harness;
  const item: DecisionLogEntry = {
    id: makeHarnessId('d'),
    ts: Date.now(),
    actor: entry.actor || 'system',
    type: String(entry.type || 'event'),
    summary: String(entry.summary || ''),
    ...(entry.detail ? { detail: truncateText(entry.detail, 1200) } : {}),
    ...(entry.data !== undefined ? { data: entry.data } : {}),
  };
  h.decisionLog.push(item);
  if (h.decisionLog.length > MAX_DECISION_LOG) h.decisionLog.splice(0, h.decisionLog.length - MAX_DECISION_LOG);
  h.updatedAt = item.ts;
  saveHarnessState();
  return item;
}

export function recordNeedsReview(item: {
  line_num?: number | null;
  kind: string;
  detail: string;
  data?: unknown;
}): NeedsReviewItem {
  const h = state.harness;
  const lineNum = normalizeLineNum(item.line_num);
  const entry: NeedsReviewItem = {
    id: makeHarnessId('n'),
    ...(lineNum !== null ? { line_num: lineNum } : {}),
    kind: String(item.kind || 'uncertain'),
    detail: String(item.detail || ''),
    ...(item.data !== undefined ? { data: item.data } : {}),
    createdAt: Date.now(),
  };
  h.needsReview.push(entry);
  if (lineNum !== null) {
    const line = state.lineByNum?.get(lineNum);
    if (line) {
      line.needs_review = true;
      line.needs_review_reason = entry.detail.slice(0, 240);
    }
  }
  h.updatedAt = entry.createdAt;
  return entry;
}

// One mechanical review per line. Rechecking a subset must not resolve other
// lines, manual review requests or findings from another workflow.
export function validateForReview(scope: Line[], dryRun = false): ValidationIssue[] {
  const selected = scope.filter(l => !l._hidden && !l.epub_img_src && (l.is_translated || l.trans_message));
  const issues = validateExistingTranslations(selected, {
    glossaryText: state.glossaryText,
    exceptions: state.harness.exceptions,
    disableEmptyLineValidation: state.disableEmptyLineValidation,
    checkLengthRatio: state.checkLengthRatio,
    lengthRatioThreshold: state.lengthRatioThreshold,
    useDialogueTags: state.useDialogueTags,
  });
  if (dryRun) return issues;
  const errors = new Map<number, ValidationIssue[]>();
  for (const issue of issues) {
    if (issue.line_num == null || issue.severity !== 'error') continue;
    const group = errors.get(issue.line_num) || [];
    group.push(issue);
    errors.set(issue.line_num, group);
  }
  const previous = new Map<number, NeedsReviewItem>();
  const manual = new Map<number, NeedsReviewItem>();
  for (const entry of state.harness.needsReview) {
    if (entry.line_num == null || entry.resolved) continue;
    const index = asRecord(entry.data)?.source === 'validation' ? previous : manual;
    index.set(entry.line_num, entry);
  }
  let changed = false;
  for (const line of scope) {
    const num = line.line_num;
    const prior = previous.get(num);
    const group = errors.get(num);
    const other = manual.get(num);
    if (group) {
      const detail = group.map(i => i.detail).join(' ');
      const kind = group[0].kind;
      if (prior && prior.detail === detail && prior.kind === kind && line.needs_review) continue;
      const item = { line_num: num, kind, detail, data: { source: 'validation' } };
      if (prior) Object.assign(prior, item);
      else recordNeedsReview(item);
      line.needs_review = true;
      line.needs_review_reason = (other?.detail ?? detail).slice(0, 240);
    } else if (prior) {
      prior.resolved = true;
      line.needs_review = !!other;
      line.needs_review_reason = other?.detail.slice(0, 240);
    } else continue;
    changed = true;
  }
  if (changed) {
    state.harness.needsReview = pruneResolved(state.harness.needsReview);
    saveHarnessState();
    (globalThis as { __cstlRefreshHarnessUI?: () => void }).__cstlRefreshHarnessUI?.();
  }
  return issues;
}

export function reviewChangedLines(nums: number[]): void {
  const lines = [...new Set(nums)].map(n => state.lineByNum.get(n)).filter((l): l is Line => !!l);
  if (lines.length) validateForReview(lines);
}
