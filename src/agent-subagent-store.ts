// Project-backed subagent transcripts. Active tool streams become static on reload.
import { activeArchive, updateArchive } from './agent-history-store';
import type {
  SubagentRunStatus,
  SubagentRunView,
  SubagentTranscriptEntry,
  SubagentTranscriptKind,
} from './agent-subagent';

const STORAGE_PREFIX = 'cstl_subagent_runs_v1_';
const RUN_STATUSES: Record<string, SubagentRunStatus> = {
  running: 'running',
  waiting: 'waiting',
  done: 'done',
  blocked: 'blocked',
  error: 'error',
};
const ENTRY_KINDS: Record<string, SubagentTranscriptKind> = {
  user: 'user',
  assistant: 'assistant',
  thinking: 'thinking',
  tool: 'tool',
  question: 'question',
  status: 'status',
  error: 'error',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function finiteNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseEntry(value: unknown): SubagentTranscriptEntry | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.id !== 'string' || typeof raw.text !== 'string' || typeof raw.kind !== 'string') return null;
  const kind = ENTRY_KINDS[raw.kind];
  if (!kind) return null;
  return {
    id: raw.id,
    kind,
    text: raw.text,
    createdAt: finiteNumber(raw.createdAt, Date.now()),
    name: optionalText(raw.name),
    result: optionalText(raw.result),
    options: Array.isArray(raw.options) ? raw.options.filter((item): item is string => typeof item === 'string').slice(0, 6) : undefined,
    questionId: optionalText(raw.questionId),
    answer: optionalText(raw.answer),
    streaming: false,
    hidden: raw.hidden === true,
  };
}

export function subagentRunsStorageKey(projectId: string | null): string {
  return `${STORAGE_PREFIX}${projectId || 'global'}`;
}

export function projectIdFromSubagentStorageKey(key: string): string | null {
  if (!key.startsWith(STORAGE_PREFIX)) return null;
  const id = key.slice(STORAGE_PREFIX.length);
  return id && id !== 'global' ? id : null;
}

export function parseSubagentRuns(serialized: string | null): SubagentRunView[] {
  if (!serialized) return [];
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (!Array.isArray(parsed)) return [];
    const runs: SubagentRunView[] = [];
    for (const candidate of parsed) {
      const raw = asRecord(candidate);
      if (!raw || typeof raw.id !== 'string' || typeof raw.title !== 'string' || typeof raw.status !== 'string') continue;
      const status = RUN_STATUSES[raw.status];
      if (!status || !Array.isArray(raw.entries)) continue;
      const usage = asRecord(raw.usage) || {};
      runs.push({
        id: raw.id,
        title: raw.title,
        sessionId: text(raw.sessionId),
        status,
        detail: text(raw.detail),
        startedAt: finiteNumber(raw.startedAt, Date.now()),
        endedAt: raw.endedAt === null ? null : finiteNumber(raw.endedAt, Date.now()),
        model: text(raw.model),
        entries: raw.entries.map(parseEntry).filter((entry): entry is SubagentTranscriptEntry => !!entry),
        turn: finiteNumber(raw.turn),
        requestCount: finiteNumber(raw.requestCount),
        toolCallCount: finiteNumber(raw.toolCallCount),
        estimatedContextTokens: finiteNumber(raw.estimatedContextTokens),
        contextWindow: finiteNumber(raw.contextWindow),
        usage: {
          inputTokens: finiteNumber(usage.inputTokens),
          outputTokens: finiteNumber(usage.outputTokens),
          totalTokens: finiteNumber(usage.totalTokens),
          reasoningTokens: nullableNumber(usage.reasoningTokens),
          cachedInputTokens: nullableNumber(usage.cachedInputTokens),
        },
        hasProviderUsage: raw.hasProviderUsage === true,
      });
    }
    return runs;
  } catch {
    return [];
  }
}

export function serializeSubagentRuns(runs: SubagentRunView[]): string {
  // Hidden entries are superseded live previews, not separate calls.
  return JSON.stringify(runs.map(run => ({
    ...run, entries: run.entries.filter(entry => !entry.hidden).map(entry => ({ ...entry, streaming: false })),
  })));
}

const lastGoodSnapshots = new Map<string, string>();

function snapshotId(projectId: string | null): string {
  return projectId || 'global';
}

function readStorage(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function readSubagentRuns(projectId: string | null): string | null {
  return activeArchive(projectId)?.runs ?? lastGoodSnapshots.get(snapshotId(projectId)) ?? readStorage(subagentRunsStorageKey(projectId));
}

export function forgetSubagentRuns(projectId: string): void {
  lastGoodSnapshots.delete(snapshotId(projectId));
  try { localStorage.removeItem(subagentRunsStorageKey(projectId)); } catch { /* unavailable */ }
}

export function restoreSubagentRunsToStorage(projectId: string, serialized: unknown): boolean {
  if (typeof serialized !== 'string' || !serialized || serialized === '[]' || !parseSubagentRuns(serialized).length) return false;
  const key = subagentRunsStorageKey(projectId);
  const existing = readStorage(key);
  if (existing && existing !== '[]' && parseSubagentRuns(existing).length) {
    lastGoodSnapshots.set(snapshotId(projectId), existing);
    return false;
  }
  try { localStorage.setItem(key, serialized); } catch { return false; }
  lastGoodSnapshots.set(snapshotId(projectId), serialized);
  return true;
}

export function persistSubagentRunStorage(
  storageKey: string,
  projectId: string | null,
  runs: SubagentRunView[],
  allowEmpty = false,
): void {
  const serialized = serializeSubagentRuns(runs);
  const previous = readSubagentRuns(projectId);
  if (previous === serialized || (!allowEmpty && serialized === '[]')) return;
  if (updateArchive(projectId, { runs: serialized })) return;
  lastGoodSnapshots.set(snapshotId(projectId), serialized);
  try { localStorage.setItem(storageKey, serialized); } catch (error) {
    console.warn('Unable to cache subagent history outside a project', error);
  }
}
