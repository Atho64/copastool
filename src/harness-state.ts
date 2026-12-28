// @module harness-state.ts: harness state normalization, decision log,
// needs_review recording, and project-scoped persistence helpers.

import { state } from './state';
import {
  createEmptyHarnessState,
  DEFAULT_HARNESS_CONFIG,
  type CompletedWave,
  type DecisionLogEntry,
  type ExploreChunkResult,
  type HarnessExceptions,
  type HarnessGate,
  type HarnessMode,
  type HarnessQuestion,
  type HarnessState,
  type HarnessStatus,
  type HarnessStage,
  type NeedsReviewItem,
  type ProposedTerm,
  type ReviewFinding,
} from './harness-types';

const MAX_DECISION_LOG = 1200;
const MAX_NEEDS_REVIEW = 2500;
const MAX_GATES = 250;
const MAX_FINDINGS = 2500;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value.filter(v => v != null) as T[] : [];
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value == null) return fallback;
  return String(value);
}

function normalizeMode(value: unknown): HarnessMode {
  return value === 'A' || value === 'B' || value === 'C' || value === 'H' ? value : 'H';
}

const STAGES: HarnessStage[] = ['idle', 'explore', 'conventions', 'translate', 'review', 'done'];
const STATUSES: HarnessStatus[] = [
  'idle', 'running', 'waiting_conventions', 'waiting_checkpoint', 'waiting_review',
  'waiting_gate', 'paused', 'completed', 'error',
];

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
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

function normalizeConventions(value: unknown): HarnessState['conventions'] {
  const raw = asRecord(value);
  if (!raw) return null;
  return {
    storySummary: asString(raw.storySummary),
    styleGuide: asString(raw.styleGuide),
    honorificPolicy: asString(raw.honorificPolicy),
    pronounPolicy: asString(raw.pronounPolicy),
    sfxPolicy: asString(raw.sfxPolicy),
    terms: asArray<ProposedTerm>(raw.terms),
    voicePreview: asArray(raw.voicePreview),
    openQuestions: asArray<unknown>(raw.openQuestions).map(q => asString(q)).filter(Boolean),
  };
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

/** Old projects have no `harness` field; anything missing is filled with defaults. */
export function normalizeHarnessState(value: unknown): HarnessState {
  const base = createEmptyHarnessState();
  const raw = asRecord(value);
  if (!raw) return base;
  const cfgRaw = asRecord(raw.config) || {};
  const status: HarnessStatus = STATUSES.includes(raw.status as HarnessStatus)
    ? raw.status as HarnessStatus
    : 'idle';
  const stage: HarnessStage = STAGES.includes(raw.stage as HarnessStage)
    ? raw.stage as HarnessStage
    : 'idle';
  const conventionsStatus = raw.conventionsStatus === 'approved' || raw.conventionsStatus === 'pending'
    ? raw.conventionsStatus
    : 'none';
  const enabledSkills = Array.isArray(raw.enabledSkills)
    ? raw.enabledSkills.filter((v): v is string => typeof v === 'string' && !!v)
    : undefined;

  const stateOut: HarnessState = {
    version: 1,
    mode: normalizeMode(raw.mode),
    status,
    stage,
    config: {
      waveSize: clampInt(cfgRaw.waveSize, DEFAULT_HARNESS_CONFIG.waveSize, 50, 10000),
      batchSize: clampInt(cfgRaw.batchSize, DEFAULT_HARNESS_CONFIG.batchSize, 5, 500),
      exploreChunkLines: clampInt(cfgRaw.exploreChunkLines, DEFAULT_HARNESS_CONFIG.exploreChunkLines, 50, 5000),
      reviewChunkLines: clampInt(cfgRaw.reviewChunkLines, DEFAULT_HARNESS_CONFIG.reviewChunkLines, 10, 500),
      maxValidationRetries: clampInt(cfgRaw.maxValidationRetries, DEFAULT_HARNESS_CONFIG.maxValidationRetries, 0, 5),
      aiPath: cfgRaw.aiPath === 'api' || cfgRaw.aiPath === 'paste' ? cfgRaw.aiPath : 'auto',
    },
    currentWave: clampInt(raw.currentWave, 0, 0, 1_000_000),
    totalWaves: clampInt(raw.totalWaves, 0, 0, 1_000_000),
    completedWaves: asArray<CompletedWave>(raw.completedWaves).slice(-200),
    exploreChunks: asArray<ExploreChunkResult>(raw.exploreChunks).slice(-500),
    conventions: normalizeConventions(raw.conventions),
    conventionsStatus,
    conventionsApprovedBy: raw.conventionsApprovedBy ? asString(raw.conventionsApprovedBy) : undefined,
    conventionsApprovedAt: Number.isFinite(Number(raw.conventionsApprovedAt)) ? Number(raw.conventionsApprovedAt) : undefined,
    gates: asArray<HarnessGate>(raw.gates).slice(-MAX_GATES),
    decisionLog: asArray<DecisionLogEntry>(raw.decisionLog).slice(-MAX_DECISION_LOG),
    questions: asArray<HarnessQuestion>(raw.questions).slice(-1000),
    pendingWaveTerms: asArray<ProposedTerm>(raw.pendingWaveTerms).slice(-500),
    reviewFindings: asArray<ReviewFinding>(raw.reviewFindings).slice(-MAX_FINDINGS),
    needsReview: asArray<NeedsReviewItem>(raw.needsReview).slice(-MAX_NEEDS_REVIEW),
    skillToolApprovals: normalizeSkillApprovals(raw.skillToolApprovals),
    exceptions: normalizeExceptions(raw.exceptions),
    lastError: raw.lastError == null ? null : asString(raw.lastError),
    startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : null,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
  };
  if (enabledSkills !== undefined) stateOut.enabledSkills = enabledSkills;
  return stateOut;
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
  wave?: number;
}): NeedsReviewItem {
  const h = state.harness;
  const lineNum = normalizeLineNum(item.line_num);
  const entry: NeedsReviewItem = {
    id: makeHarnessId('n'),
    ...(lineNum !== null ? { line_num: lineNum } : {}),
    kind: String(item.kind || 'uncertain'),
    detail: String(item.detail || ''),
    ...(item.data !== undefined ? { data: item.data } : {}),
    ...(item.wave !== undefined ? { wave: item.wave } : {}),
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

export function addHarnessGate(gate: HarnessGate): HarnessGate {
  const h = state.harness;
  h.gates.push(gate);
  if (h.gates.length > MAX_GATES) {
    const overflow = h.gates.length - MAX_GATES;
    let removed = 0;
    for (let i = 0; i < h.gates.length && removed < overflow;) {
      if (h.gates[i].status !== 'pending') {
        h.gates.splice(i, 1);
        removed++;
      } else {
        i++;
      }
    }
  }
  h.updatedAt = gate.createdAt;
  return gate;
}

export function getPendingHarnessGates(): HarnessGate[] {
  return state.harness.gates.filter(g => g.status === 'pending');
}

export function getHarnessGate(id: string): HarnessGate | undefined {
  return state.harness.gates.find(g => g.id === id);
}

/** Expire awaited runtime gates left over from a previous app session. */
export function expireOrphanRuntimeGates(
  reason = 'Aplikasi ditutup saat gate menunggu jawaban; gate runtime kedaluwarsa.',
): HarnessGate[] {
  const expired: HarnessGate[] = [];
  for (const gate of state.harness.gates) {
    if (gate.status === 'pending' && gate.ephemeral) {
      gate.status = 'expired';
      gate.resolvedAt = Date.now();
      gate.decision = { expired: true, reason };
      expired.push(gate);
    }
  }
  return expired;
}

export function applyReviewFindingsState(findings: ReviewFinding[]): ReviewFinding[] {
  const h = state.harness;
  const existing = new Set(h.reviewFindings.map(f => `${f.wave ?? ''}:${f.line_num}:${f.category}:${f.issue}`));
  const added: ReviewFinding[] = [];
  for (const f of findings) {
    const key = `${f.wave ?? ''}:${f.line_num}:${f.category}:${f.issue}`;
    if (existing.has(key)) continue;
    existing.add(key);
    h.reviewFindings.push(f);
    added.push(f);
  }
  if (h.reviewFindings.length > MAX_FINDINGS) h.reviewFindings.splice(0, h.reviewFindings.length - MAX_FINDINGS);
  h.updatedAt = Date.now();
  return added;
}

/** Maintain enabledSkills as an explicit set once a skill toggle is changed. */
export function setSkillEnabledForProject(skillId: string, enabled: boolean, allInstalledIds: string[]): void {
  const h = state.harness;
  const current = new Set(h.enabledSkills === undefined ? allInstalledIds : h.enabledSkills);
  if (enabled) current.add(skillId);
  else current.delete(skillId);
  h.enabledSkills = [...current];
  h.updatedAt = Date.now();
  saveHarnessState();
}

export function markWaveCompleted(entry: CompletedWave): void {
  const h = state.harness;
  const idx = h.completedWaves.findIndex(w => w.index === entry.index);
  if (idx >= 0) h.completedWaves[idx] = entry;
  else h.completedWaves.push(entry);
  h.completedWaves.sort((a, b) => a.index - b.index);
  h.currentWave = Math.max(h.currentWave, entry.index);
  h.updatedAt = Date.now();
}
