// @module harness-state.ts: project-scoped decision log, needs_review, and
// persistence helpers. Legacy project fields are normalized away on load.

import { state } from './state';
import {
  createEmptyHarnessState,
  type DecisionLogEntry,
  type HarnessExceptions,
  type HarnessState,
  type NeedsReviewItem,
} from './harness-types';

const MAX_DECISION_LOG = 1200;
const MAX_NEEDS_REVIEW = 2500;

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
  base.needsReview = rawNeeds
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
    })
    .slice(-MAX_NEEDS_REVIEW);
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
  if (h.needsReview.length > MAX_NEEDS_REVIEW) h.needsReview.splice(0, h.needsReview.length - MAX_NEEDS_REVIEW);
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
