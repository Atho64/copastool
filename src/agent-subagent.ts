// @module agent-subagent.ts: ReAct subagent engine for the AI Agent chat.
// A subagent spawned via delegateAgent has its own history and the main agent's
// tool loop with a restricted toolset. It can ask the user directly (askUser,
// clickable options) and report progress to the main agent (reportToMain).

import { state, ui } from './state';
import type { ChatMessage, TokenUsage, ToolCallRequest } from './ai-client';
import type { HarnessArtifact } from './copas-skill-runtime';
import { getActiveSessionPointer, listSessions } from './agent-sessions';
import {
  parseSubagentRuns,
  readSubagentRuns,
  persistSubagentRunStorage,
  projectIdFromSubagentStorageKey,
  subagentRunsStorageKey,
} from './agent-subagent-store';

export type SubagentActivity =
  | { kind: 'status'; message: string }
  | { kind: 'question'; id: string; question: string; options: string[] }
  | { kind: 'report'; message: string }
  | { kind: 'artifact'; artifact: HarnessArtifact };

interface PendingQuestion {
  resolve: (answer: string) => void;
  cancel: () => void;
}

const pendingQuestions = new Map<string, PendingQuestion>();

export function resolveSubagentQuestion(id: string, answer: string): void {
  const key = String(id || '');
  // Never fall back to another pending question: a stale click or a card from
  // an earlier session must not answer a newer question by accident.
  const q = key ? pendingQuestions.get(key) : undefined;
  if (!q) return;
  pendingQuestions.delete(key);
  for (const run of subagentRuns.values()) {
    const entry = run.entries.find(item => item.questionId === key);
    if (!entry) continue;
    entry.answer = answer;
    if (run.status === 'waiting') {
      run.status = 'running';
      run.detail = 'Jawaban user diterima.';
    }
  }
  notifySubagentRuns();
  q.resolve(answer);
}

/** True while any question (main or parallel subagent) waits for the user. */
export function hasPendingSubagentQuestion(): boolean {
  return pendingQuestions.size > 0;
}

/** Rejects every pending question (project close or explicit global cancel). */
export function cancelPendingQuestions(): number {
  const entries = [...pendingQuestions.entries()];
  for (const [id, q] of entries) {
    pendingQuestions.delete(id);
    q.cancel();
  }
  return entries.length;
}

export function getPendingQuestionIds(): string[] {
  return [...pendingQuestions.keys()];
}

/**
 * Subagent asks the user a question with clickable options; free text is
 * allowed via the main input. Rejects on cancel (Stop) so the loop can bail.
 */
export function askUserSubagent(
  question: string,
  options: string[],
  emit: (activity: SubagentActivity) => void,
  isCancelled: () => boolean
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error('Dibatalkan.'));
      return;
    }
    const id = `q${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}${Math.floor(Math.random() * 100)}`;
    let settled = false;
    let check: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => { clearInterval(check); pendingQuestions.delete(id); };
    pendingQuestions.set(id, {
      resolve: (answer: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(answer);
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Dibatalkan.'));
      },
    });
    emit({ kind: 'question', id, question, options });
    check = setInterval(() => {
      if (isCancelled() && !settled) {
        settled = true;
        cleanup();
        emit({ kind: 'status', message: 'Pertanyaan ke user dibatalkan.' });
        reject(new Error('Dibatalkan.'));
      }
    }, 500);
  });
}

/**
 * Main agent asks the user; pauses the turn loop until an answer or cancel.
 * Same question card and pending-question plumbing as subagents.
 */
export function askUserMainThread(
  question: string,
  options: string[],
  isCancelled: () => boolean,
  abortScope?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error('Dibatalkan.'));
      return;
    }
    const id = `q${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}${Math.floor(Math.random() * 100)}`;
    let settled = false;
    let check: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => { clearInterval(check); pendingQuestions.delete(id); };
    pendingQuestions.set(id, {
      resolve: (answer: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(answer);
      },
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
        showCancelledQuestionNote(id);
        reject(new Error('Dibatalkan.'));
      },
    });
    let cardMounted = false;
    import('./ai-agent').then(({ showSubagentQuestion }) => {
      showSubagentQuestion(id, question, options);
      cardMounted = true;
    }).catch(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('Gagal menampilkan kartu pertanyaan.'));
      }
    });
    check = setInterval(() => {
      // Once mounted, a card removed by session switch must not stall forever.
      const cardGone = cardMounted
        && typeof document !== 'undefined'
        && typeof document.querySelector === 'function'
        && document.querySelector(`[data-question-id="${id}"]`) === null;
      if ((isCancelled() || cardGone) && !settled) {
        settled = true;
        cleanup();
        reject(new Error(isCancelled() ? 'Dibatalkan.' : 'Pertanyaan dibatalkan karena tampilan percakapan berpindah.'));
      }
    }, 500);
    void abortScope;
  });
}

function showCancelledQuestionNote(id: string): void {
  if (typeof document === 'undefined') return;
  const existing = document.querySelector(`[data-question-id="${id}"]`);
  if (!existing) return;
  existing.setAttribute('data-answered', '1');
  existing.querySelectorAll('button').forEach(b => { (b as HTMLButtonElement).disabled = true; });
}

export interface SubagentToolContext {
  /** Parent chat session used to restore this run after reload or session switches. */
  sessionId?: string;
  /** Forward a line to the main agent chat as a system message. */
  emit: (activity: SubagentActivity) => void;
  isCancelled: () => boolean;
  /** Legacy field retained for callers; scope cancellation uses isCancelled. */
  startEpoch?: number;
  /** Scope label forwarded to model requests for this subagent run. */
  abortScope?: string;
  /** Short label shown on the live progress board. */
  runTitle?: string;
}

export type SubagentRunStatus = 'running' | 'waiting' | 'done' | 'blocked' | 'error';
export type SubagentTranscriptKind = 'user' | 'assistant' | 'thinking' | 'tool' | 'question' | 'status' | 'error';

export interface SubagentTranscriptEntry {
  id: string;
  kind: SubagentTranscriptKind;
  text: string;
  createdAt: number;
  name?: string;
  result?: string;
  options?: string[];
  questionId?: string;
  answer?: string;
  streaming?: boolean;
  hidden?: boolean;
}

export interface SubagentRunView {
  id: string;
  title: string;
  sessionId: string;
  status: SubagentRunStatus;
  detail: string;
  startedAt: number;
  endedAt: number | null;
  model: string;
  entries: SubagentTranscriptEntry[];
  turn: number;
  requestCount: number;
  toolCallCount: number;
  estimatedContextTokens: number;
  contextWindow: number;
  usage: TokenUsage;
  hasProviderUsage: boolean;
}

interface SubagentRunControl {
  controller: AbortController;
  steering: string[];
  streams: Map<string, SubagentTranscriptEntry>;
}

const subagentRuns = new Map<string, SubagentRunView>();
const subagentControls = new Map<string, SubagentRunControl>();
const runListeners = new Set<() => void>();
let subagentRunSeq = 0;
let subagentEntrySeq = 0;
let subagentTick: ReturnType<typeof setInterval> | null = null;
let subagentPersistTimer: ReturnType<typeof setTimeout> | null = null;
let currentSubagentSessionId = '';
let loadedSubagentStorageKey: string | null = null;


export function flushSubagentRunPersistence(allowEmpty = false): void {
  clearTimeout(subagentPersistTimer);
  subagentPersistTimer = null;
  if (!loadedSubagentStorageKey) return;
  persistSubagentRunStorage(
    loadedSubagentStorageKey,
    projectIdFromSubagentStorageKey(loadedSubagentStorageKey),
    [...subagentRuns.values()],
    allowEmpty,
  );
}

function scheduleSubagentPersistence(): void {
  if (subagentPersistTimer) return;
  subagentPersistTimer = setTimeout(flushSubagentRunPersistence, 250);
}

function ensureSubagentContext(): void {
  const nextKey = subagentRunsStorageKey(state.currentProjectId);
  if (loadedSubagentStorageKey === nextKey) return;
  if (loadedSubagentStorageKey) flushSubagentRunPersistence();
  for (const control of subagentControls.values()) control.controller.abort();
  subagentControls.clear();
  subagentRuns.clear();
  loadedSubagentStorageKey = nextKey;
  const restored = parseSubagentRuns(readSubagentRuns(state.currentProjectId));
  let persistenceNeeded = false;
  for (const run of restored) {
    if (run.status === 'running' || run.status === 'waiting') {
      run.status = 'error';
      run.detail = 'Run terputus saat aplikasi dibuka ulang. Jalankan ulang tugas untuk melanjutkan.';
      run.endedAt = Date.now();
      run.entries.push({
        id: `se-restored-${run.id}`,
        kind: 'error',
        text: run.detail,
        createdAt: run.endedAt,
        streaming: false,
      });
      persistenceNeeded = true;
    }
    for (const entry of run.entries) {
      entry.streaming = false;
      const entryMatch = /^se(\d+)$/.exec(entry.id);
      if (entryMatch) subagentEntrySeq = Math.max(subagentEntrySeq, Number(entryMatch[1]));
    }
    const runMatch = /^sa(\d+)$/.exec(run.id);
    if (runMatch) subagentRunSeq = Math.max(subagentRunSeq, Number(runMatch[1]));
    subagentRuns.set(run.id, run);
  }
  if (persistenceNeeded) flushSubagentRunPersistence();
  bindVisibleSession();
}

function adoptRecoverableRuns(sessionId: string): void {
  if (!sessionId) return;
  let changed = false;
  for (const run of subagentRuns.values()) {
    if (run.sessionId) continue;
    run.sessionId = sessionId;
    changed = true;
  }
  if ([...subagentRuns.values()].some(run => run.sessionId === sessionId)) {
    if (changed) flushSubagentRunPersistence();
    return;
  }
  const known = listSessions();
  if (!known.length) return;
  const knownIds = new Set(known.map(session => session.id));
  knownIds.add(sessionId);
  const runs = [...subagentRuns.values()];
  if (!runs.length || runs.some(run => knownIds.has(run.sessionId))) return;
  for (const run of runs) run.sessionId = sessionId;
  flushSubagentRunPersistence();
}

function bindVisibleSession(): void {
  const sessionId = currentSubagentSessionId || getActiveSessionPointer();
  if (!sessionId) return;
  currentSubagentSessionId = sessionId;
  adoptRecoverableRuns(sessionId);
}

export function releaseSubagentProject(): void {
  flushSubagentRunPersistence();
  cancelPendingQuestions();
  void import('./agent-review').then(m => m.cancelPendingMutations()).catch(() => {});
  void import('./skill-approval').then(m => m.cancelPendingApprovals()).catch(() => {});
  for (const control of subagentControls.values()) control.controller.abort();
  subagentRuns.clear();
  subagentControls.clear();
  loadedSubagentStorageKey = null;
  currentSubagentSessionId = '';
  ensureSubagentTick();
}

export function reloadSubagentRuns(): void {
  currentSubagentSessionId = getActiveSessionPointer();
  const nextKey = subagentRunsStorageKey(state.currentProjectId);
  if (loadedSubagentStorageKey === nextKey && subagentRuns.size > 0) {
    bindVisibleSession();
    notifySubagentRuns();
    return;
  }
  if (loadedSubagentStorageKey && loadedSubagentStorageKey !== nextKey) flushSubagentRunPersistence();
  for (const control of subagentControls.values()) control.controller.abort();
  subagentControls.clear();
  subagentRuns.clear();
  loadedSubagentStorageKey = null;
  ensureSubagentContext();
  notifySubagentRuns();
}

export function setSubagentSession(sessionId: string): void {
  currentSubagentSessionId = sessionId;
  ensureSubagentContext();
  bindVisibleSession();
  notifySubagentRuns();
}

export function subscribeSubagentRuns(listener: () => void): () => void {
  runListeners.add(listener);
  return () => runListeners.delete(listener);
}

function notifySubagentRuns(): void {
  scheduleSubagentPersistence();
  for (const listener of runListeners) listener();
}

function appendSubagentEntry(
  run: SubagentRunView,
  kind: SubagentTranscriptKind,
  text: string,
  extra: Partial<SubagentTranscriptEntry> = {},
): SubagentTranscriptEntry {
  const entry: SubagentTranscriptEntry = {
    id: `se${++subagentEntrySeq}`,
    kind,
    text,
    createdAt: Date.now(),
    ...extra,
  };
  run.entries.push(entry);
  notifySubagentRuns();
  return entry;
}

function unescapeJsonFragment(value: string): string {
  return value.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

export function formatToolWritePreview(name: string, raw: string): { title: string; body: string } {
  const path = /"path"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(raw)?.[1]
    || /name=["']path["'][^>]*>([^<]+)/i.exec(raw)?.[1]?.trim()
    || '';
  const contentMatch = /"content"\s*:\s*"([\s\S]*)/.exec(raw);
  let content = contentMatch ? unescapeJsonFragment(contentMatch[1]).replace(/"\s*[,}]\s*$/, '') : raw;
  if (content.length > 1800) content = `…\n${content.slice(-1800)}`;
  const toolName = name || 'Tool';
  const cleanPath = unescapeJsonFragment(path);
  return {
    title: cleanPath ? `${toolName} · ${cleanPath}` : toolName,
    body: content.trim() || 'Menunggu isi file...',
  };
}

function toolNameFromText(raw: string): string {
  return /"name"\s*:\s*"([^"]+)"/.exec(raw)?.[1]
    || /invoke[^>]*\bname=["']([^"']+)["']/i.exec(raw)?.[1]
    || 'Tool';
}

function setSubagentStream(
  id: string,
  key: string,
  kind: 'assistant' | 'thinking' | 'tool' | 'status',
  text: string,
  name?: string,
): void {
  const run = subagentRuns.get(id);
  const control = subagentControls.get(id);
  if (!run || !control) return;
  const current = control.streams.get(key);
  if (current) {
    let changed = false;
    if (current.text !== text) {
      current.text = text;
      changed = true;
    }
    if (name && current.name !== name) {
      current.name = name;
      changed = true;
    }
    if (changed) notifySubagentRuns();
    return;
  }
  const entry = appendSubagentEntry(run, kind, text, { streaming: true, name });
  control.streams.set(key, entry);
}

function sealSubagentStreams(id: string): void {
  const control = subagentControls.get(id);
  if (!control) return;
  for (const entry of control.streams.values()) entry.streaming = false;
  control.streams.clear();
  notifySubagentRuns();
}

function ensureSubagentTick(): void {
  const active = [...subagentRuns.values()].some(item => item.status === 'running' || item.status === 'waiting');
  if (!active) {
    clearInterval(subagentTick ?? undefined);
    subagentTick = null;
    return;
  }
  if (subagentTick) return;
  // Elapsed time changes every second, the stored transcript doesn't.
  subagentTick = setInterval(() => { for (const listener of runListeners) listener(); }, 1000);
}

export function listSubagentRuns(): SubagentRunView[] {
  ensureSubagentContext();
  bindVisibleSession();
  return [...subagentRuns.values()].filter(run => run.sessionId === currentSubagentSessionId);
}

export function openSubagentRun(title: string, task: string = title, sessionId?: string): string {
  ensureSubagentContext();
  const id = `sa${++subagentRunSeq}`;
  const run: SubagentRunView = {
    id,
    title: title.trim() || 'Subagent',
    sessionId: sessionId ?? currentSubagentSessionId,
    status: 'running',
    detail: 'Menunggu jawaban model',
    startedAt: Date.now(),
    endedAt: null,
    model: state.aiModel,
    entries: [],
    turn: 0,
    requestCount: 0,
    toolCallCount: 0,
    estimatedContextTokens: 0,
    contextWindow: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: null, cachedInputTokens: null },
    hasProviderUsage: false,
  };
  subagentRuns.set(id, run);
  subagentControls.set(id, { controller: new AbortController(), steering: [], streams: new Map() });
  appendSubagentEntry(run, 'user', task);
  appendSubagentEntry(run, 'status', 'Subagent dimulai.');
  ensureSubagentTick();
  flushSubagentRunPersistence();
  return id;
}

export function noteSubagentRun(id: string, detail: string, status: SubagentRunStatus = 'running'): void {
  ensureSubagentContext();
  const run = subagentRuns.get(id);
  if (!run) return;
  run.detail = detail.trim() || run.detail;
  run.status = status;
  notifySubagentRuns();
  ensureSubagentTick();
}

export function closeSubagentRun(id: string, status: 'done' | 'blocked' | 'error', detail?: string): void {
  ensureSubagentContext();
  const run = subagentRuns.get(id);
  if (!run) return;
  sealSubagentStreams(id);
  run.status = status;
  run.endedAt = Date.now();
  if (detail?.trim()) run.detail = detail.trim();
  appendSubagentEntry(run, status === 'error' ? 'error' : 'status', run.detail);
  subagentControls.delete(id);
  notifySubagentRuns();
  flushSubagentRunPersistence();
  ensureSubagentTick();
}

export function abortSubagentRun(id: string): boolean {
  const run = subagentRuns.get(id);
  const control = subagentControls.get(id);
  if (!run || !control || (run.status !== 'running' && run.status !== 'waiting')) return false;
  run.detail = 'Menghentikan subagent...';
  control.controller.abort();
  notifySubagentRuns();
  return true;
}

export function steerSubagentRun(id: string, message: string): boolean {
  const run = subagentRuns.get(id);
  const control = subagentControls.get(id);
  const text = message.trim();
  if (!run || !control || !text || (run.status !== 'running' && run.status !== 'waiting')) return false;
  control.steering.push(text);
  appendSubagentEntry(run, 'user', text);
  noteSubagentRun(id, 'Steering diterima; dibaca setelah langkah saat ini.');
  return true;
}

export function clearFinishedSubagentRuns(): void {
  removeSessionRuns(currentSubagentSessionId);
}

export function removeSessionRuns(sessionId: string): void {
  ensureSubagentContext();
  for (const [id, run] of subagentRuns) {
    if (run.sessionId === sessionId && (run.status === 'done' || run.status === 'blocked' || run.status === 'error')) {
      subagentRuns.delete(id);
    }
  }
  notifySubagentRuns();
  flushSubagentRunPersistence(true);
  ensureSubagentTick();
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => flushSubagentRunPersistence());
  window.addEventListener('beforeunload', () => flushSubagentRunPersistence());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSubagentRunPersistence();
  });
}

/**
 * Tools the subagent may call. Delegation is excluded (no recursive spawning);
 * mutations reuse the main agent's helpers via lazy imports to avoid cycles.
 */
const SUBAGENT_TOOL_NAMES = [
  'getProjectStats', 'getLines', 'getContext', 'searchLines', 'getCharacterNames',
  'analyzeQuality', 'getProgressReport', 'getGlossary', 'applyTranslations',
  'editLines', 'editGlossary', 'listSettings', 'getMemory', 'listMemory',
  'saveMemory', 'webSearch', 'searchVn', 'askUser', 'reportToMain',
  'copas_translate', 'runSkillTool', 'readSkillFile', 'readSkillWorkFile', 'writeSkillWorkFile', 'editSkillWorkFile',
] as const;

const SUBAGENT_READ_ONLY_TOOLS: Record<string, true> = {
  getProjectStats: true, getLines: true, getContext: true, searchLines: true,
  getCharacterNames: true, analyzeQuality: true, getProgressReport: true,
  getGlossary: true, listSettings: true, getMemory: true, listMemory: true,
  webSearch: true, searchVn: true, readSkillFile: true, readSkillWorkFile: true,
};

// askUser is blocking and the subagent loop runs tools sequentially, so no
// parallel-batch gating is needed here (unlike the main agent loop).

async function executeSubagentTool(
  name: string,
  args: any,
  ctx: SubagentToolContext,
  onProgress?: (msg: string) => void
): Promise<string> {
  const safe = (fn: () => string | Promise<string>): Promise<string> =>
    Promise.resolve().then(fn).catch((e: any) => `Error: ${e?.message || String(e)}`);
  const a = (args && typeof args === 'object') ? args : {};

  if (name === 'askUser') {
    const question = String(a.question ?? a.q ?? '').trim();
    if (!question) return 'Error: question tidak boleh kosong.';
    const options = Array.isArray(a.options) ? a.options.map((o: any) => String(o)).filter(Boolean).slice(0, 6) : [];
    try {
      const answer = await askUserSubagent(question, options, ctx.emit, ctx.isCancelled);
      return `Jawaban user: ${answer}`;
    } catch (e: any) {
      return `Error: ${e?.message || 'user tidak menjawab'}`;
    }
  }
  if (name === 'reportToMain') {
    const message = String(a.message ?? '').trim();
    if (!message) return 'Error: message tidak boleh kosong.';
    ctx.emit({ kind: 'report', message });
    return 'Laporan terkirim ke main agent.';
  }

  const { executeTool } = await import('./ai-agent');
  return executeTool(
    name,
    args,
    onProgress,
    artifact => ctx.emit({ kind: 'artifact', artifact }),
  );
}

export function isSubagentToolAllowed(name: string): boolean {
  return (SUBAGENT_TOOL_NAMES as readonly string[]).includes(name);
}

// Subagents inherit Agent Max Turns; an explicit max_turns overrides it.
// Zero keeps unlimited mode, still guarded against duplicates and non-final loops.
const SUBAGENT_RESULT_LIMIT = 8000;
const SUBAGENT_FINAL_RE = /^\s*(FINAL|SELESAI|TERHAMBAT|BLOCKED)\s*:\s*/i;
const SUBAGENT_INTENT_ONLY_RE = /^(?:let me\b|i(?:'ll| will| am going to)\b|now\s+(?:write|create|read|analy[sz]e)\b|saya\s+(?:akan|berencana)\b|aku\s+akan\b|rencana\b|selanjutnya\b)/i;

/**
 * Run a subagent turn loop; returns the final answer text.
 * maxTurnsArg: explicit cap overrides Agent Max Turns; 0 = unlimited with guards.
 * Any exit without a valid FINAL/BLOCKED report fails instead of faking completion.
 */
export async function runSubagent(
  task: string,
  ctx: SubagentToolContext,
  onStatus?: (msg: string) => void,
  maxTurnsArg?: number
): Promise<string> {
  // Static imports would recreate the ai-agent/subagent cycle; schemas stay lazy for the same reason.
  const {
    currentAbortEpoch,
    stripThinkingTagsForStream,
    chatCompletionStructured,
    canPairNativeToolCalls,
    getModelTargets,
    describeModelFallback,
  } = await import('./ai-client');
  const {
    buildSubagentSystemPrompt,
    splitAgentTurn,
    agentStreamComment,
  } = await import('./ai-agent');
  const {
    compactAgentContextIfNeeded,
    estimateMessagesTokens,
    getEffectiveContextWindow,
  } = await import('./agent-context');
  const { AGENT_TOOL_SCHEMAS } = await import('./agent-tools-schema');

  const history: ChatMessage[] = [
    { role: 'system', content: buildSubagentSystemPrompt(task) },
    { role: 'user', content: task },
  ];

  const configuredTurns = Math.trunc(Number(state.agentMaxTurns));
  const defaultTurns = Number.isFinite(configuredTurns) && configuredTurns >= 0 ? configuredTurns : 0;
  const requested = maxTurnsArg === undefined ? defaultTurns : Math.trunc(Number(maxTurnsArg)) || 0;
  const maxTurns = requested > 0 ? Math.max(2, requested) : 0;
  const runId = openSubagentRun(ctx.runTitle || task.slice(0, 48), task, ctx.sessionId);
  const control = subagentControls.get(runId)!;
  const runView = subagentRuns.get(runId)!;
  runView.model = getModelTargets('subagent')[0]?.model || state.aiModel;
  const abortScope = ctx.abortScope || 'subagent';
  const currentScopeEpochAtStart = currentAbortEpoch(abortScope);
  const isCancelled = () => control.controller.signal.aborted || ctx.isCancelled() || currentAbortEpoch(abortScope) > currentScopeEpochAtStart;
  const updateContext = () => {
    runView.estimatedContextTokens = estimateMessagesTokens(history);
    runView.contextWindow = getEffectiveContextWindow(runView.model);
  };
  const recordUsage = (usage: TokenUsage | null) => {
    if (!usage) return;
    runView.usage.inputTokens += usage.inputTokens;
    runView.usage.outputTokens += usage.outputTokens;
    runView.usage.totalTokens += usage.totalTokens;
    runView.usage.reasoningTokens = (runView.usage.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
    if (usage.cachedInputTokens != null) runView.usage.cachedInputTokens = (runView.usage.cachedInputTokens ?? 0) + usage.cachedInputTokens;
    runView.hasProviderUsage = true;
  };
  const drainSteering = () => {
    for (const message of control.steering.splice(0)) {
      history.push({ role: 'user', content: `[Steering dari user]: ${message}`, _internal: true });
    }
  };
  const report = (detail: string, status: SubagentRunStatus = 'running') => {
    noteSubagentRun(runId, detail, status);
    onStatus?.(detail);
  };
  const tracked: SubagentToolContext = {
    ...ctx,
    isCancelled,
    emit: activity => {
      if (activity.kind === 'question') {
        appendSubagentEntry(runView, 'question', activity.question, {
          questionId: activity.id,
          options: activity.options,
        });
        noteSubagentRun(runId, activity.question, 'waiting');
      } else if (activity.kind === 'report' || activity.kind === 'status') {
        appendSubagentEntry(runView, 'status', activity.message);
        noteSubagentRun(runId, activity.message, 'running');
      } else if (activity.kind === 'artifact') {
        appendSubagentEntry(runView, 'status', `Artifact diperbarui: ${activity.artifact.name}`);
      }
      ctx.emit(activity);
    },
  };

  let finalText = '';
  let turn = 0;
  let malformedRetries = 0;
  let nonFinalRetries = 0;
  let repeatedToolBatches = 0;
  let previousToolFingerprint = '';
  let endStatus: 'done' | 'blocked' | 'error' = 'done';
  let endDetail = 'Selesai';
  // Send native tool schemas on the first turn. DeepSeek otherwise writes a long
  // DSML essay before any tool runs. A provider that rejects the schema is retried once as text.
  let sendTools = true;
  let retriedWithoutTools = false;
  const allowedSchemas = AGENT_TOOL_SCHEMAS.filter(t => isSubagentToolAllowed(t.name));
  try {
  while (maxTurns === 0 || turn < maxTurns) {
    if (isCancelled()) throw new Error('Dibatalkan.');
    drainSteering();
    sealSubagentStreams(runId);
    turn++;
    runView.turn = turn;
    report(maxTurns > 0
      ? `Giliran ${turn}/${maxTurns}: menunggu jawaban model`
      : `Giliran ${turn}: menunggu jawaban model`);

    let responseText = '';
    let nativeToolCalls: ToolCallRequest[] = [];
    let responseFinishReason: string | null = null;
    try {
      runView.requestCount++;
      updateContext();
      const structured = await chatCompletionStructured(history, {
        rateLimited: true,
        scope: abortScope,
        role: 'subagent',
        tools: sendTools ? allowedSchemas : undefined,
        signal: control.controller.signal,
        isCancelled,
        forceStreaming: true,
        onRetry: info => {
          report(`Retry ${info.attempt}/${info.maxRetries} untuk ${info.model} dalam ${(info.waitMs / 1000).toFixed(1)} dtk (${info.reason.slice(0, 80)})`);
        },
        onFallback: info => {
          runView.model = info.toModel;
          report(describeModelFallback(info));
        },
        onDelta: (_delta, fullText) => {
          const text = stripThinkingTagsForStream(fullText);
          const display = agentStreamComment(text);
          if (display) setSubagentStream(runId, `assistant:${turn}`, 'assistant', display);
          // Only JSON file writes need a live preview. DSML is decoded at EOF.
          if (/^\s*\{/.test(text) && /"content"\s*:/.test(text)) {
            const preview = formatToolWritePreview(toolNameFromText(text), text);
            setSubagentStream(runId, `tool-text:${turn}`, 'tool', preview.body, preview.title);
            report(preview.title);
          }
        },
        onToolDelta: delta => {
          const preview = formatToolWritePreview(delta.name, delta.argumentsText);
          setSubagentStream(runId, `tool:${turn}:${delta.index}`, 'tool', preview.body, preview.title);
          report(preview.title);
        },
        onReasoning: (_delta, fullReasoning) => {
          setSubagentStream(runId, `thinking:${turn}`, 'thinking', fullReasoning);
        },
      });
      responseText = structured.text;
      responseFinishReason = structured.finishReason ?? null;
      nativeToolCalls = structured.toolCalls;
      if (structured.reasoning && !control.streams.has(`thinking:${turn}`)) {
        setSubagentStream(runId, `thinking:${turn}`, 'thinking', structured.reasoning);
      }
      recordUsage(structured.usage);
      updateContext();
    } catch (e: unknown) {
      if (isCancelled()) throw new Error('Dihentikan oleh pengguna.');
      if (e && typeof e === 'object' && 'emptyResponse' in e && e.emptyResponse) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (sendTools && !retriedWithoutTools && /tool|function/i.test(msg)) {
        sendTools = false;
        retriedWithoutTools = true;
        report('Provider menolak schema tool, mencoba lagi sebagai teks');
        turn--;
        continue;
      }
      throw new Error(/timeout/i.test(msg)
        ? `Subagent request gagal: ${msg} Provider diam saat menyusun file. Isi file tampil di transkrip begitu token masuk; batas tunggu keheningan subagent sekarang minimal 5 menit.`
        : `Subagent request gagal: ${msg}`);
    }

    const cleanResponse = stripThinkingTagsForStream(responseText).trim();
    const hasInvalidNativeArgs = nativeToolCalls.some(call => call.argumentsInvalid === true);
    const finishIsLength = /^(length|max_tokens)$/i.test(String(responseFinishReason || ''));
    const { parsed, malformed, comment } = splitAgentTurn(cleanResponse, hasInvalidNativeArgs ? [] : nativeToolCalls);
    if (parsed?.calls.length || malformed) {
      const key = `assistant:${turn}`;
      if (comment) setSubagentStream(runId, key, 'assistant', comment);
      for (const [streamKey, entry] of control.streams) {
        if (entry.kind === 'tool' || (streamKey === key && !comment)) entry.hidden = true;
      }
      sealSubagentStreams(runId);
    }

    if (malformed || hasInvalidNativeArgs || (finishIsLength && nativeToolCalls.length > 0)) {
      malformedRetries++;
      // Unlimited turns must not mean an infinite malformed-JSON loop.
      if (malformedRetries >= 5) {
        report(finishIsLength || hasInvalidNativeArgs
          ? 'Argumen tool terpotong batas token berulang; meminta laporan akhir'
          : '5 respons malformed; meminta laporan BLOCKED dengan temuan yang tersedia');
        break;
      }
      history.push({ role: 'assistant', content: responseText, _internal: true });
      history.push({
        role: 'user',
        content: hasInvalidNativeArgs || finishIsLength
          ? 'Error: Argumen tool call terpotong atau bukan JSON lengkap (kemungkinan kena batas token output). Panggil ulang HANYA tool call dengan argumen JSON utuh dan lebih ringkas.'
          : 'Error: Tool call-mu tidak bisa diparse. Ulangi HANYA tool call valid berformat JSON {"tool_calls": [...]} atau DSML dengan seluruh tag calls/invoke/parameter tertutup, tanpa teks lain.',
        _internal: true,
      });
      continue;
    }

    const hasFinalMarker = !parsed?.calls.length && SUBAGENT_FINAL_RE.test(cleanResponse);
    const useNativeProtocol = canPairNativeToolCalls(nativeToolCalls, parsed?.calls.length ?? 0);
    let duplicateToolBatch = false;
    if (parsed?.calls.length) {
      const fingerprint = JSON.stringify(parsed.calls.map(call => ({ name: call.name, arguments: call.arguments || {} })));
      duplicateToolBatch = fingerprint === previousToolFingerprint;
      repeatedToolBatches = duplicateToolBatch ? repeatedToolBatches + 1 : 0;
      previousToolFingerprint = fingerprint;
    } else {
      repeatedToolBatches = 0;
      previousToolFingerprint = '';
    }

    history.push({
      role: 'assistant',
      content: responseText || (nativeToolCalls.length
        ? `[Calling tools: ${nativeToolCalls.map(tc => tc.name).join(', ')}]`
        : ''),
      _internal: !!parsed?.calls.length || !hasFinalMarker,
      ...(!duplicateToolBatch && useNativeProtocol ? { _nativeToolCalls: nativeToolCalls } : {}),
    });

    if (duplicateToolBatch) {
      history.push({
        role: 'user',
        content: 'Batch tool ini identik dengan batch sebelumnya dan TIDAK dieksekusi ulang. Gunakan hasil yang sudah ada. Lanjutkan bagian tugas yang belum selesai, atau kirim FINAL: dengan hasil konkret / BLOCKED: dengan hambatan nyata.',
        _internal: true,
      });
      report('Batch tool identik terdeteksi; eksekusi duplikat dilewati');
      if (repeatedToolBatches >= 2) break;
      continue;
    }

    if (!parsed?.calls.length && control.steering.length) {
      drainSteering();
      continue;
    }

    if (parsed && parsed.calls.length > 0) {
      const toolEntries = parsed.calls.map(call => {
        runView.toolCallCount++;
        const preview = formatToolWritePreview(call.name, JSON.stringify(call.arguments || {}));
        const body = typeof call.arguments?.content === 'string'
          ? call.arguments.content : JSON.stringify(call.arguments || {}, null, 2);
        return appendSubagentEntry(runView, 'tool', body, {
          name: preview.title,
          result: 'Berjalan...',
        });
      });
      const parallelReads = parsed.calls.length > 1 && parsed.calls.every(call =>
        isSubagentToolAllowed(call.name) && SUBAGENT_READ_ONLY_TOOLS[call.name] === true
      );
      const executeCall = async (call: { name: string; arguments: Record<string, unknown> }): Promise<string> => {
        if (isCancelled()) throw new Error('Dibatalkan.');
        if (!isSubagentToolAllowed(call.name)) {
          return `Tool "${call.name}" tidak tersedia untuk subagent. Gunakan: ${SUBAGENT_TOOL_NAMES.join(', ')}`;
        }
        const described = `${call.name}(${Object.entries(call.arguments || {}).slice(0, 2).map(([k, v]) => `${k}=${JSON.stringify(v)?.slice(0, 30)}`).join(', ')})`;
        report(described);
        return executeSubagentTool(call.name, call.arguments, tracked, (m) => report(m));
      };
      let results: string[];
      if (parallelReads) {
        results = await Promise.all(parsed.calls.map(executeCall));
      } else {
        results = [];
        for (const call of parsed.calls) results.push(await executeCall(call));
      }
      const toolResults = parsed.calls.map((call, i) => {
        const clipped = call.name !== 'readSkillWorkFile' && results[i].length > SUBAGENT_RESULT_LIMIT
          ? results[i].slice(0, SUBAGENT_RESULT_LIMIT) + '\n…(terpotong)'
          : results[i];
        // Only the model has a per-tool context budget.
        toolEntries[i].result = results[i];
        return `Tool "${call.name}" result:\n${clipped}`;
      });
      notifySubagentRuns();
      if (useNativeProtocol) {
        parsed.calls.forEach((call, index) => {
          history.push({
            role: 'user',
            content: toolResults[index],
            _internal: true,
            _toolCallId: nativeToolCalls[index].id,
            _toolName: call.name,
          });
        });
      } else {
        history.push({ role: 'user', content: toolResults.join('\n\n'), _internal: true });
      }
      malformedRetries = 0;
      nonFinalRetries = 0;
      drainSteering();
      // Unlimited turns accumulate tool results; compact when the subagent's
      // own history grows past the model's context window.
      try {
        await compactAgentContextIfNeeded(history, async (msgs) => {
          const { chatCompletion: cc } = await import('./ai-client');
          return cc(msgs, { role: 'compact', rateLimited: true, scope: abortScope, signal: control.controller.signal, isCancelled,
            onFallback: info => report(describeModelFallback(info)),
          });
        });
      } catch (err: unknown) {
        if (isCancelled()) throw new Error('Dihentikan oleh pengguna.');
        // Compaction is best-effort, never kill the run for it.
        report('Pemadatan konteks subagent gagal; konteks lama dipertahankan');
      }
      updateContext();
      continue;
    }

    if (!hasFinalMarker) {
      nonFinalRetries++;
      if (nonFinalRetries >= 2) {
        report('Respons tanpa FINAL berulang; meminta laporan final paksa');
        break;
      }
      history.push({
        role: 'user',
        content: 'Responsmu belum menyelesaikan run dan belum dianggap laporan. Jika tugas belum selesai, lanjutkan tool yang relevan. Jika deliverable sudah selesai, jawab dengan "FINAL: <hasil konkret dan bukti>". Jika benar-benar terhambat, jawab "BLOCKED: <hambatan dan hasil parsial>". Jangan mengaku selesai hanya karena sudah membuat rencana.',
        _internal: true,
      });
      continue;
    }

    const blockedReport = /^\s*(?:BLOCKED|TERHAMBAT)\s*:/i.test(cleanResponse);
    finalText = cleanResponse.replace(SUBAGENT_FINAL_RE, '').trim();
    if (!finalText || (!blockedReport && SUBAGENT_INTENT_ONLY_RE.test(finalText))) {
      history.push({
        role: 'user',
        content: 'Laporan FINAL/BLOCKED masih kosong atau baru berisi niat/rencana. Selesaikan deliverable dengan tool, lalu sertakan hasil konkret atau hambatan nyata.',
        _internal: true,
      });
      nonFinalRetries++;
      if (nonFinalRetries >= 2) break;
      continue;
    }
    if (blockedReport) {
      finalText = `BLOCKED: ${finalText}`;
      endStatus = 'blocked';
      endDetail = 'Terhambat; laporan blocker diterima';
    }
    setSubagentStream(runId, `assistant:${turn}`, 'assistant', finalText);
    break;
  }

  if (!finalText) {
    // Turn cap exhausted before any text reply (the model kept calling tools).
    // Force ONE final turn with no tools so a big analysis still returns a report.
    report('Kehabisan giliran, meminta laporan final');
    history.push({
      role: 'user',
      content: 'BATAS TURN ATAU LOOP GUARD TERCAPAI. Kamu TIDAK boleh memanggil tool lagi. Berdasarkan hasil yang benar-benar sudah terkumpul, jawab SEKARANG dengan "FINAL: <hasil konkret>" hanya jika deliverable selesai, atau "BLOCKED: <hambatan dan hasil parsial>" jika belum selesai. Jangan menulis rencana baru.',
      _internal: true,
    });
    try {
      runView.requestCount++;
      // No tools on the forced turn: the model must answer with text.
      const forcedRes = await chatCompletionStructured(history, {
        rateLimited: true,
        role: 'subagent',
        scope: abortScope,
        onFallback: info => {
          runView.model = info.toModel;
          report(describeModelFallback(info));
        },
        signal: control.controller.signal,
        isCancelled,
        onRetry: info => {
          report(`Retry laporan akhir ${info.attempt}/${info.maxRetries} dalam ${(info.waitMs / 1000).toFixed(1)} dtk`);
        },
        onDelta: (_delta, fullText) => {
          const display = agentStreamComment(stripThinkingTagsForStream(fullText));
          if (display.trim()) setSubagentStream(runId, 'assistant:forced', 'assistant', display);
        },
        onReasoning: (_delta, fullReasoning) => {
          setSubagentStream(runId, 'thinking:forced', 'thinking', fullReasoning);
        },
      });
      recordUsage(forcedRes.usage);
      if (forcedRes.reasoning && !control.streams.has('thinking:forced')) {
        setSubagentStream(runId, 'thinking:forced', 'thinking', forcedRes.reasoning);
      }
      const forcedText = stripThinkingTagsForStream(forcedRes.text).trim();
      const forcedCalls = forcedRes.toolCalls;
      if (/^(length|max_tokens)$/i.test(String(forcedRes.finishReason || ''))) {
        throw new Error('Laporan final terpotong karena batas token output (finish_reason length/max_tokens).');
      }
      const forcedTurn = splitAgentTurn(forcedText, forcedCalls);
      if (forcedTurn.parsed?.calls.length || forcedTurn.malformed || forcedCalls.some(c => c.argumentsInvalid)) {
        throw new Error('Model memanggil tool saat laporan final diminta.');
      }
      if (!SUBAGENT_FINAL_RE.test(forcedText)) {
        throw new Error('Model tidak memberi FINAL:/BLOCKED: pada laporan paksa.');
      }
      finalText = forcedText.replace(SUBAGENT_FINAL_RE, '').trim();
      if (!finalText) throw new Error('Laporan paksa kosong.');
      if (!/^\s*(?:BLOCKED|TERHAMBAT)\s*:/i.test(forcedText) && SUBAGENT_INTENT_ONLY_RE.test(finalText)) {
        throw new Error('Laporan paksa masih berisi rencana, bukan hasil.');
      }
      if (/^\s*(?:BLOCKED|TERHAMBAT)\s*:/i.test(forcedText)) {
        finalText = `BLOCKED: ${finalText}`;
        endStatus = 'blocked';
        endDetail = 'Terhambat; laporan blocker diterima';
      }
      setSubagentStream(runId, 'assistant:forced', 'assistant', finalText);
      updateContext();
    } catch (e: any) {
      if (e?.emptyResponse) throw e;
      throw new Error(`Subagent belum menyelesaikan tugas: ${e?.message || e}`);
    }
  }
  return finalText.trim();
  } catch (e: unknown) {
    endStatus = 'error';
    if (isCancelled()) {
      endDetail = 'Dihentikan oleh pengguna.';
      throw new Error(endDetail);
    }
    endDetail = e instanceof Error ? e.message : String(e);
    throw e;
  } finally {
    closeSubagentRun(runId, endStatus, endDetail);
    flushSubagentRunPersistence();
  }
}
