// @module harness-engine.ts: deterministic workflow harness for translation.
// Stages: explore 100% -> propose conventions -> approve (human / auto Mode C) ->
// translate in waves -> mechanical validation (+limited correction retries) ->
// AI review A-D -> Mode H checkpoint or auto-apply -> next wave. Checkpoints are
// persisted in project.harness so resume skips completed waves.

import { state, isIlustrasiLine, isTranslated } from './state';
import type { Line } from './types';
import {
  createEmptyHarnessState,
  type CompletedWave,
  DecisionLogEntry,
  ExploreChunkResult,
  HarnessConventions,
  HarnessGate,
  HarnessMode,
  HarnessQuestion,
  HarnessState,
  HarnessStatus,
  ProposedTerm,
  ReviewFinding,
  type VoicePreviewItem,
} from './harness-types';
import {
  applyReviewFindingsState,
  logDecision,
  markWaveCompleted,
  recordNeedsReview,
  saveHarnessState,
} from './harness-state';
import {
  formatValidationIssues,
  hasBlockingIssues,
  validateBatchTranslations,
  type HarnessCandidate,
  type ValidationIssue,
  type ValidationOptions,
} from './harness-validation';
import { serializeWaveSheet, parseWaveSheet, applyWaveSheetEdits } from './harness-sheet';
import {
  createPersistentGate,
  requestRuntimeGate,
  setPersistentGateHandler,
  cancelPendingRuntimeGates,
} from './harness-gates';
import {
  EMPTY_HARNESS_META,
  buildExplorePrompt,
  buildExploreRepairPrompt,
  buildReviewPrompt,
  buildTranslatePrompt,
  extractHarnessMeta,
  parseExploreResponse,
  parseHarnessTranslation,
  parseModelJson,
  parseReviewResponse,
  type HarnessMeta,
} from './harness-prompts';
import { applyAgentTranslations } from './translate';
import { mergeGlossaryEntries } from './glossary';
import {
  getSkillToolBindings,
  formatSkillToolResultForModel,
  runSkillTool,
  skillCodeToolsUnavailableReason,
} from './skills';
import {
  abortActiveRequests,
  chatCompletionStructured,
  currentAbortEpoch,
  type ChatMessage,
} from './ai-client';
import { getDisplayOrderedLines } from './selection';
import { escapeStoredNewlines, unescapeStoredNewlines } from './string-utils';
import { saveOrDownloadBlob } from './download-helper';
import { pushUndoSnapshot, refreshWorkspaceFast } from './render';

export interface HarnessRunSummary {
  status: HarnessStatus;
  stage: HarnessState['stage'];
  mode: HarnessMode;
  currentWave: number;
  totalWaves: number;
  completedWaves: number;
  pendingGates: number;
  needsReview: number;
  message?: string;
  gateId?: string;
}

export interface StartHarnessOptions {
  mode?: HarnessMode;
  waveSize?: number;
  batchSize?: number;
  exploreChunkLines?: number;
  reviewChunkLines?: number;
  maxValidationRetries?: number;
  aiPath?: HarnessState['config']['aiPath'];
  confirmUnattended?: boolean;
}

interface HarnessGlobalHooks {
  __cstlRefreshHarnessUI?: () => void;
}

class HarnessStoppedError extends Error {
  constructor() {
    super('Harness dihentikan.');
    this.name = 'HarnessStoppedError';
  }
}

const MAX_SKILL_TOOL_ROUNDS = 4;
let activeDrive: Promise<HarnessRunSummary> | null = null;
let stopRequested = false;

function globalHooks(): HarnessGlobalHooks {
  return globalThis as unknown as HarnessGlobalHooks;
}

function notifyUI(): void {
  try { globalHooks().__cstlRefreshHarnessUI?.(); } catch { /* UI hook is best-effort */ }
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
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function ensureNotStopped(): void {
  if (stopRequested) throw new HarnessStoppedError();
}

export function isHarnessRunning(): boolean {
  return !!activeDrive;
}

function apiPathIsPaste(): boolean {
  const h = state.harness;
  if (h.config.aiPath === 'paste') return true;
  if (h.config.aiPath === 'api') return false;
  return !(String(state.aiApiKey || '').trim() || String(state.aiBackupKeys || '').trim());
}

/**
 * One model call for a harness stage. API path supports native function calling
 * for active skill code tools; copy-paste path shows a paste gate instead.
 * Returns null when the user cancelled the gate.
 */
async function callStageModel(
  stage: 'explore' | 'translate' | 'review',
  messages: Array<{ system: string; user: string }>,
  opts: { pasteTitle?: string; pasteDescription?: string } = {},
): Promise<string | null> {
  ensureNotStopped();
  if (apiPathIsPaste()) {
    const prompt = messages.map(m => `${m.system}\n\n${m.user}`).join('\n\n')
      + '\n\n=== COPY-PASTE MODE ===\nJawab langsung pada format yang diminta. Tool kode skill tidak dapat dipanggil otomatis di jalur copy-paste.';
    const decision = await requestRuntimeGate({
      type: 'paste',
      title: opts.pasteTitle || `Tempel hasil AI — tahap ${stage}`,
      description: opts.pasteDescription || 'Salin prompt ke AI, lalu tempel jawaban lengkapnya di kartu ini.',
      payload: { prompt, stage },
    });
    const rec = asRecord(decision) || {};
    if (rec.cancelled === true) return null;
    const text = asString(rec.text);
    if (!text.trim()) return null;
    return text;
  }

  const bindings = getSkillToolBindings(stage);
  const toolSchemas = bindings.map(b => ({
    name: b.providerName,
    description: `[Skill ${b.skill.name}] ${b.tool.description || b.tool.name}`,
    parameters: b.tool.schema,
  }));
  const chat: ChatMessage[] = [];
  for (const m of messages) {
    if (m.system) chat.push({ role: 'system', content: m.system });
    if (m.user) chat.push({ role: 'user', content: m.user });
  }
  const startEpoch = currentAbortEpoch();
  for (let round = 0; round < MAX_SKILL_TOOL_ROUNDS; round++) {
    ensureNotStopped();
    const result = await chatCompletionStructured(chat, {
      rateLimited: true,
      tools: toolSchemas.length ? toolSchemas : undefined,
    });
    if (currentAbortEpoch() > startEpoch && stopRequested) throw new HarnessStoppedError();
    const calls = result.toolCalls || [];
    if (!calls || !calls.length) return result.text;
    const knownCalls = calls.filter(c => bindings.some(b => b.providerName === c.name));
    if (!knownCalls.length) return result.text;
    chat.push({
      role: 'assistant',
      content: result.text || `[Calling skill tools: ${knownCalls.map(c => c.name).join(', ')}]`,
      _internal: true,
    });
    const toolResults: string[] = [];
    for (const call of knownCalls) {
      ensureNotStopped();
      const binding = bindings.find(b => b.providerName === call.name);
      if (!binding) continue;
      const run = await runSkillTool(binding.skill.id, binding.tool.name, call.arguments);
      toolResults.push(formatSkillToolResultForModel(binding.skill.name, binding.tool.name, run));
    }
    chat.push({ role: 'user', content: toolResults.join('\n\n'), _internal: true });
  }
  return '';
}

function validationOptions(): ValidationOptions {
  return {
    glossaryText: state.glossaryText,
    exceptions: state.harness.exceptions,
    disableEmptyLineValidation: state.disableEmptyLineValidation,
    lengthRatioThreshold: state.lengthRatioThreshold,
    useDialogueTags: state.useDialogueTags,
  };
}

function orderedTranslatableLines(): Line[] {
  return getDisplayOrderedLines().filter(l => !l._hidden && !isIlustrasiLine(l) && !l.epub_img_src);
}

function buildWaves(): Line[][] {
  const lines = orderedTranslatableLines();
  const size = Math.max(50, Math.trunc(state.harness.config.waveSize) || 1500);
  const waves: Line[][] = [];
  for (let i = 0; i < lines.length; i += size) waves.push(lines.slice(i, i + size));
  return waves;
}

function waveSignature(lines: Line[]): string {
  if (!lines.length) return '';
  return `${lines[0].line_num}:${lines[lines.length - 1].line_num}:${lines.length}`;
}

function isWaveCompleted(waveIndex: number, waveLines: Line[]): boolean {
  const sig = waveSignature(waveLines);
  return state.harness.completedWaves.some(w => w.index === waveIndex && `${w.fromLine}:${w.toLine}:${w.lineCount}` === sig);
}

function findPendingGate(type: HarnessGate['type'], predicate?: (gate: HarnessGate) => boolean): HarnessGate | undefined {
  return state.harness.gates.find(g => g.status === 'pending' && g.type === type && (!predicate || predicate(g)));
}

function buildSummary(message?: string, gateId?: string): HarnessRunSummary {
  const h = state.harness;
  return {
    status: h.status,
    stage: h.stage,
    mode: h.mode,
    currentWave: h.currentWave,
    totalWaves: h.totalWaves,
    completedWaves: h.completedWaves.length,
    pendingGates: h.gates.filter(g => g.status === 'pending').length,
    needsReview: h.needsReview.length,
    ...(message ? { message } : {}),
    ...(gateId ? { gateId } : {}),
  };
}

function resetHarnessForNewRun(mode: HarnessMode, opts: StartHarnessOptions): void {
  const h = state.harness;
  const keptLog = h.decisionLog;
  const fresh = createEmptyHarnessState();
  h.version = fresh.version;
  h.mode = mode;
  h.status = 'running';
  h.stage = 'explore';
  h.config = {
    ...fresh.config,
    ...(opts.waveSize !== undefined ? { waveSize: Math.max(50, Math.min(10000, Math.trunc(Number(opts.waveSize)) || fresh.config.waveSize)) } : {}),
    ...(opts.batchSize !== undefined ? { batchSize: Math.max(5, Math.min(500, Math.trunc(Number(opts.batchSize)) || fresh.config.batchSize)) } : {}),
    ...(opts.exploreChunkLines !== undefined ? { exploreChunkLines: Math.max(50, Math.min(5000, Math.trunc(Number(opts.exploreChunkLines)) || fresh.config.exploreChunkLines)) } : {}),
    ...(opts.reviewChunkLines !== undefined ? { reviewChunkLines: Math.max(10, Math.min(500, Math.trunc(Number(opts.reviewChunkLines)) || fresh.config.reviewChunkLines)) } : {}),
    ...(opts.maxValidationRetries !== undefined ? { maxValidationRetries: Math.max(0, Math.min(5, Math.trunc(Number(opts.maxValidationRetries)) || 0)) } : {}),
    ...(opts.aiPath ? { aiPath: opts.aiPath } : {}),
  };
  h.currentWave = 0;
  h.totalWaves = 0;
  h.completedWaves = [];
  h.exploreChunks = [];
  h.conventions = null;
  h.conventionsStatus = 'none';
  h.conventionsApprovedBy = undefined;
  h.conventionsApprovedAt = undefined;
  h.gates = [];
  h.questions = [];
  h.pendingWaveTerms = [];
  h.reviewFindings = [];
  h.needsReview = [];
  h.lastError = null;
  h.startedAt = Date.now();
  h.updatedAt = Date.now();
  // Keep historical decisions, approvals, enabled skills and exceptions.
  h.decisionLog = keptLog;
}

export async function startHarness(opts: StartHarnessOptions = {}): Promise<HarnessRunSummary> {
  if (!state.currentProjectId) {
    return { ...buildSummary('Tidak ada proyek yang terbuka.'), status: 'error' };
  }
  if (!orderedTranslatableLines().length) {
    return { ...buildSummary('Proyek belum memiliki baris yang bisa diterjemahkan.'), status: 'error' };
  }
  if (activeDrive) return activeDrive;
  const requestedMode: HarnessMode = opts.mode || state.harness.mode || 'H';
  if (requestedMode === 'C' && opts.confirmUnattended !== true) {
    return {
      ...buildSummary('Mode C (unattended) hanya boleh dimulai setelah pengguna memilihnya secara eksplisit di awal.'),
      status: 'error',
      stage: state.harness.stage,
    };
  }
  resetHarnessForNewRun(requestedMode, opts);
  logDecision({
    actor: 'user',
    type: 'harness_start',
    summary: `Harness dimulai dalam Mode ${requestedMode} (gelombang ${state.harness.config.waveSize} baris, batch ${state.harness.config.batchSize}, jalur ${apiPathIsPaste() ? 'copy-paste' : 'API'}).`,
  });
  saveHarnessState();
  notifyUI();
  return runDrive();
}

export async function resumeHarness(): Promise<HarnessRunSummary> {
  if (activeDrive) return activeDrive;
  if (!state.currentProjectId) {
    return { ...buildSummary('Tidak ada proyek yang terbuka.'), status: 'error' };
  }
  const h = state.harness;
  if (h.status === 'waiting_conventions' || h.status === 'waiting_checkpoint') {
    if (findPendingGate(h.status === 'waiting_conventions' ? 'conventions' : 'checkpoint')) {
      return buildSummary('Harness menunggu keputusan gate yang masih terbuka.');
    }
  }
  if (h.status === 'completed') return buildSummary('Harness sudah selesai.');
  if (!h.startedAt && h.conventionsStatus === 'none' && !h.exploreChunks.length) {
    return buildSummary('Belum ada sesi harness untuk dilanjutkan. Mulai harness terlebih dahulu.');
  }
  stopRequested = false;
  h.status = 'running';
  h.lastError = null;
  if (h.stage === 'idle' || h.stage === 'done') h.stage = h.conventionsStatus === 'approved' ? 'translate' : 'explore';
  logDecision({ actor: 'user', type: 'harness_resume', summary: 'Harness dilanjutkan.' });
  saveHarnessState();
  notifyUI();
  return runDrive();
}

export async function pauseHarness(): Promise<void> {
  stopRequested = true;
  cancelPendingRuntimeGates();
  abortActiveRequests();
  if (!activeDrive) {
    const h = state.harness;
    if (h.status === 'running' || h.status === 'error') {
      h.status = 'paused';
      h.stage = h.stage === 'done' ? h.stage : h.stage;
      logDecision({ actor: 'user', type: 'harness_pause', summary: 'Harness dijeda.' });
      saveHarnessState();
      notifyUI();
    }
  }
}

function mergeProposedTerms(terms: ProposedTerm[], actor: DecisionLogEntry['actor'], reason: string): { added: number; updated: number } {
  const map = new Map<string, { target: string; type: string; desc: string }>();
  for (const t of terms) {
    if (!t || !t.source || !t.target) continue;
    map.set(t.source, { target: t.target, type: t.type || 'term', desc: t.desc || '' });
  }
  if (!map.size) return { added: 0, updated: 0 };
  const res = mergeGlossaryEntries(map);
  logDecision({
    actor,
    type: 'glossary_merge',
    summary: `${reason}: ${res.added} istilah baru, ${res.updated} diperbarui.`,
    detail: terms.slice(0, 60).map(t => `[${t.type || 'term'}] ${t.source} = ${t.target}`).join('\n'),
  });
  return res;
}

function buildConventionsFromExplore(chunks: ExploreChunkResult[]): { conventions: HarnessConventions; questions: HarnessQuestion[] } {
  const sorted = [...chunks].sort((a, b) => a.index - b.index);
  const storySummary = sorted
    .map(c => `[baris ${c.fromLine}–${c.toLine}] ${c.summary}`.trim())
    .filter(Boolean)
    .join('\n\n');
  const termBySource = new Map<string, ProposedTerm>();
  const openQuestions: string[] = [];
  for (const c of sorted) {
    for (const ch of c.characters) {
      if (!ch.source || !ch.romaji || termBySource.has(ch.source)) continue;
      termBySource.set(ch.source, { source: ch.source, target: ch.romaji, type: 'character', desc: ch.voice || 'character name' });
    }
    for (const t of c.terms) {
      if (!t.source) continue;
      if (!t.target) {
        openQuestions.push(`Terjemahan istilah "${t.source}" belum diusulkan (${t.desc || t.type || 'term'}).`);
        continue;
      }
      const existing = termBySource.get(t.source);
      if (existing && existing.target !== t.target) {
        openQuestions.push(`Konflik istilah "${t.source}": "${existing.target}" vs "${t.target}".`);
        continue;
      }
      if (!existing) termBySource.set(t.source, t);
    }
    for (const q of c.questions) openQuestions.push(q.question);
  }
  const tone = [...new Set(sorted.map(c => c.style.tone).filter(Boolean))];
  const register = [...new Set(sorted.map(c => c.style.register).filter(Boolean))];
  const honorifics = [...new Set(sorted.map(c => c.style.honorifics).filter(Boolean))];
  const sfx = [...new Set(sorted.map(c => c.style.sfx).filter(Boolean))];
  const pronouns = new Map<string, string>();
  for (const c of sorted) {
    for (const p of c.style.pronouns || []) {
      if (!p.from && !p.to) continue;
      const key = `${p.from || ''}->${p.to || ''}`;
      if (!pronouns.has(key)) pronouns.set(key, `${p.from || '?'} → ${p.to || '?'}${p.form ? ` (${p.form})` : ''}`);
    }
  }
  const pronounPolicy = [...pronouns.values()].join('; ');
  const styleGuide = [
    tone.length ? `Nada: ${tone.join('; ')}` : '',
    register.length ? `Register: ${register.join('; ')}` : '',
    pronouns.size ? `Pronoun/address: ${pronouns.size} pasangan dari matriks explore` : '',
  ].filter(Boolean).join('\n');
  const voiceMap = new Map<string, VoicePreviewItem>();
  for (const c of sorted) {
    for (const v of c.voicePreview) {
      const key = `${v.line_num ?? ''}:${v.source}`;
      if (!voiceMap.has(key)) voiceMap.set(key, v);
    }
  }
  const voicePreview = [...voiceMap.values()].slice(0, 25);
  const conventions: HarnessConventions = {
    storySummary,
    styleGuide,
    honorificPolicy: honorifics.join('; ') || 'Pertahankan honorifik Jepang dalam romanisasi konsisten (san/chan/kun/senpai/sensei/sama) kecuali glosarium menentukan lain.',
    pronounPolicy,
    sfxPolicy: sfx.join('; ') || 'Gunakan onomatopoeia Indonesia yang natural, bukan huruf latin mentah dari bahasa Inggris.',
    terms: [...termBySource.values()],
    voicePreview,
    openQuestions: [...new Set(openQuestions)].slice(0, 80),
  };
  const questions: HarnessQuestion[] = [];
  const seenQuestions = new Set<string>();
  for (const c of sorted) {
    for (const q of c.questions) {
      const key = `${q.line_num ?? ''}:${q.question}`;
      if (seenQuestions.has(key)) continue;
      seenQuestions.add(key);
      questions.push({ ...q, id: q.id || `q${questions.length + 1}`, status: 'pending', createdAt: q.createdAt || Date.now() });
    }
  }
  return { conventions, questions };
}

async function repairExploreResponse(
  prompt: { system: string; user: string },
  previous: string,
  parseError: string,
  chunkIndex: number,
): Promise<string | null> {
  const repaired = buildExploreRepairPrompt(previous, parseError);
  const decision = await callStageModel(
    'explore',
    [{ system: repaired.system, user: repaired.user }],
    { pasteTitle: `Perbaiki JSON explore — chunk ${chunkIndex + 1}`, pasteDescription: `Respons sebelumnya tidak valid JSON (${parseError}). Tempel JSON yang sudah diperbaiki.` },
  );
  void prompt;
  return decision;
}

async function ensureExploreAndConventions(): Promise<'continue' | 'blocked' | 'cancelled'> {
  const h = state.harness;
  if (h.conventionsStatus === 'approved') return 'continue';

  const ordered = orderedTranslatableLines();
  const chunkSize = Math.max(50, Math.trunc(h.config.exploreChunkLines) || 500);
  const chunks: Line[][] = [];
  for (let i = 0; i < ordered.length; i += chunkSize) chunks.push(ordered.slice(i, i + chunkSize));
  h.stage = 'explore';
  h.status = 'running';
  h.totalWaves = Math.max(1, Math.ceil(ordered.length / Math.max(50, h.config.waveSize)));

  for (let idx = 0; idx < chunks.length; idx++) {
    ensureNotStopped();
    const chunkLines = chunks[idx];
    const fromLine = chunkLines[0].line_num;
    const toLine = chunkLines[chunkLines.length - 1].line_num;
    const existing = h.exploreChunks.find(c => c.index === idx && c.lineCount === chunkLines.length && c.fromLine === fromLine && c.toLine === toLine);
    if (existing) continue;

    const startIdx = idx * chunkSize;
    const before = ordered.slice(Math.max(0, startIdx - 5), Math.max(0, startIdx));
    const lastIdx = startIdx + chunkLines.length - 1;
    const after = ordered.slice(lastIdx + 1, Math.min(ordered.length, lastIdx + 6));
    const storySoFar = h.exploreChunks
      .filter(c => c.index < idx)
      .sort((a, b) => a.index - b.index)
      .map(c => c.summary)
      .join('\n')
      .slice(-4000);
    const prompt = buildExplorePrompt(chunkLines, {
      chunkIndex: idx,
      totalChunks: chunks.length,
      contextBefore: before,
      contextAfter: after,
      storySoFar,
      conventions: h.conventions,
    });
    let raw = await callStageModel('explore', [{ system: prompt.system, user: prompt.user }], {
      pasteTitle: `Explore chunk ${idx + 1}/${chunks.length} (baris ${fromLine}–${toLine})`,
    });
    if (raw === null) return 'cancelled';
    let parsed: ExploreChunkResult | null = null;
    let lastErr = '';
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        parsed = parseExploreResponse(raw, { index: idx, fromLine, toLine, lineCount: chunkLines.length });
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        logDecision({ actor: 'auto', type: 'explore_parse_retry', summary: `Chunk ${idx + 1} explore tidak valid JSON; mencoba perbaikan (percobaan ${attempt + 1}).`, detail: lastErr });
        const repaired = await repairExploreResponse(prompt, raw, lastErr, idx);
        if (repaired === null) return 'cancelled';
        raw = repaired;
      }
    }
    if (!parsed) throw new Error(`Explore chunk ${idx + 1} gagal diparse setelah perbaikan: ${lastErr}`);
    h.exploreChunks = h.exploreChunks.filter(c => c.index !== idx);
    h.exploreChunks.push(parsed);
    h.exploreChunks.sort((a, b) => a.index - b.index);
    logDecision({
      actor: 'auto',
      type: 'explore_chunk',
      summary: `Explore chunk ${idx + 1}/${chunks.length} selesai (baris ${fromLine}–${toLine}, ${chunkLines.length} baris).`,
    });
    saveHarnessState();
    notifyUI();
  }

  if (!h.exploreChunks.length) throw new Error('Tidak ada hasil explore.');
  const built = buildConventionsFromExplore(h.exploreChunks);
  h.conventions = built.conventions;
  h.conventionsStatus = 'pending';
  const existingQuestions = new Set(h.questions.map(q => `${q.line_num ?? ''}:${q.question}`));
  for (const q of built.questions) {
    const key = `${q.line_num ?? ''}:${q.question}`;
    if (existingQuestions.has(key)) continue;
    existingQuestions.add(key);
    h.questions.push(q);
  }
  // Unmatched voices are not fatal; still surface open questions in conventions.
  for (const qText of built.conventions.openQuestions) {
    if (!h.questions.some(q => q.question === qText)) {
      h.questions.push({
        id: `q${h.questions.length + 1}`,
        kind: 'other',
        question: qText,
        status: 'pending',
        createdAt: Date.now(),
      });
    }
  }

  if (h.mode === 'C') {
    mergeProposedTerms(h.conventions.terms, 'auto', 'Konvensi Mode C disetujui otomatis');
    h.conventionsStatus = 'approved';
    h.conventionsApprovedBy = 'auto';
    h.conventionsApprovedAt = Date.now();
    h.stage = 'translate';
    logDecision({
      actor: 'auto',
      type: 'conventions_approved',
      summary: `Konvensi cerita & pratinjau suara disetujui otomatis (Mode C, ${h.exploreChunks.length} chunk, ${built.conventions.voicePreview.length} baris pratinjau).`,
    });
    saveHarnessState();
    return 'continue';
  }

  const existingGate = findPendingGate('conventions');
  if (!existingGate) {
    createPersistentGate({
      type: 'conventions',
      title: `Persetujuan Konvensi Cerita — Mode ${h.mode}`,
      description: 'Periksa ringkasan cerita, gaya, kebijakan honorifik/pronoun, istilah baru, dan pratinjau suara sebelum terjemahan dimulai.',
      payload: {
        mode: h.mode,
        exploredLines: ordered.length,
        chunks: h.exploreChunks.length,
        conventions: h.conventions,
      },
    });
    logDecision({
      actor: 'auto',
      type: 'conventions_proposed',
      summary: `Konvensi cerita diusulkan setelah explore 100% (${ordered.length} baris, ${h.exploreChunks.length} chunk); menunggu persetujuan pengguna.`,
    });
  }
  h.stage = 'conventions';
  h.status = 'waiting_conventions';
  saveHarnessState();
  notifyUI();
  return 'blocked';
}

function mergeDirectTerms(terms: ProposedTerm[], actor: DecisionLogEntry['actor'], reason: string): void {
  if (!terms.length) return;
  mergeProposedTerms(terms, actor, reason);
}

function addWaveQuestions(questions: HarnessQuestion[]): void {
  if (!questions.length) return;
  const h = state.harness;
  const seen = new Set(h.questions.map(q => `${q.line_num ?? ''}:${q.question}`));
  for (const q of questions) {
    const key = `${q.line_num ?? ''}:${q.question}`;
    if (seen.has(key)) continue;
    seen.add(key);
    h.questions.push({ ...q, status: 'pending' });
  }
}

function collectMeta(meta: HarnessMeta, waveIndex: number, batchIndex: number): void {
  const h = state.harness;
  for (const t of meta.new_terms) {
    if (!t.source || !t.target) continue;
    if (!h.pendingWaveTerms.some(x => x.source === t.source && x.target === t.target)) {
      h.pendingWaveTerms.push(t);
    }
  }
  if (h.pendingWaveTerms.length > 300) h.pendingWaveTerms.splice(0, h.pendingWaveTerms.length - 300);
  addWaveQuestions(meta.questions);
  for (const u of meta.uncertain) {
    recordNeedsReview({
      line_num: u.line_num,
      kind: 'uncertain',
      detail: u.reason,
      wave: waveIndex,
      data: { batchIndex },
    });
    addWaveQuestions([{
      id: `q${Date.now().toString(36)}${Math.floor(Math.random() * 999)}`,
      ...(u.line_num != null ? { line_num: u.line_num } : {}),
      kind: 'uncertain',
      question: u.reason,
      status: 'pending',
      createdAt: Date.now(),
      wave: waveIndex,
    }]);
  }
  if (h.mode === 'C') {
    for (const q of meta.questions) {
      recordNeedsReview({
        line_num: q.line_num,
        kind: q.kind || 'question',
        detail: q.question,
        wave: waveIndex,
        data: { options: q.options },
      });
    }
  }
}

interface BatchOutcome {
  status: 'ok' | 'skipped' | 'cancelled';
}

async function translateOneBatch(
  batch: Line[],
  ordered: Line[],
  waveIndex: number,
  batchIndex: number,
  totalBatches: number,
): Promise<BatchOutcome> {
  ensureNotStopped();
  const h = state.harness;
  const mode = h.mode;
  let candidates: HarnessCandidate[] = [];
  let issues: ValidationIssue[] = [];
  let meta: HarnessMeta = { ...EMPTY_HARNESS_META, new_terms: [], questions: [], uncertain: [] };
  let attempt = 0;
  const maxRetries = Math.max(0, Math.min(5, h.config.maxValidationRetries));

  while (true) {
    ensureNotStopped();
    const prompt = buildTranslatePrompt(batch, ordered, attempt > 0 ? {
      correction: true,
      correctionIssues: issues,
      previousCandidates: candidates,
    } : {});
    const raw = await callStageModel('translate', [{ system: prompt.system, user: prompt.user }], {
      pasteTitle: attempt > 0
        ? `Koreksi validasi Gelombang ${waveIndex} batch ${batchIndex} (percobaan ${attempt}/${maxRetries})`
        : `Terjemahkan Gelombang ${waveIndex} batch ${batchIndex}/${totalBatches} (${batch.length} baris)`,
      pasteDescription: attempt > 0
        ? 'Tempel ulang hasil terjemahan yang sudah dikoreksi sesuai temuan validasi.'
        : undefined,
    });
    if (raw === null) return { status: 'cancelled' };

    const extracted = extractHarnessMeta(raw);
    const parsed = parseHarnessTranslation(raw, batch);
    meta = extracted.meta;
    candidates = parsed.items;
    issues = parsed.errors.map(detail => ({
      line_num: null,
      kind: 'parse_error',
      severity: 'error' as const,
      detail,
    }));
    if (!issues.length) issues = validateBatchTranslations(batch, candidates, validationOptions());
    if (!hasBlockingIssues(issues)) break;

    if (attempt < maxRetries) {
      attempt++;
      logDecision({
        actor: 'auto',
        type: 'validation_retry',
        summary: `Validasi mekanis gagal di Gelombang ${waveIndex} batch ${batchIndex}; retry koreksi otomatis ${attempt}/${maxRetries}.`,
        detail: formatValidationIssues(issues, 12),
      });
      ensureNotStopped();
      continue;
    }

    if (mode === 'H' || mode === 'B') {
      let resolved = false;
      let acceptedCandidates = candidates;
      let acceptedMeta = meta;
      for (let userRound = 0; userRound < 3 && !resolved; userRound++) {
        const decision = await requestRuntimeGate({
          type: 'validation',
          title: `Validasi mekanis gagal — Gelombang ${waveIndex} batch ${batchIndex}`,
          description: `Masih ada ${issues.filter(i => i.severity === 'error').length} error setelah ${maxRetries} retry koreksi otomatis.`,
          payload: {
            issues,
            wave: waveIndex,
            batchIndex,
            attempts: attempt + 1,
            batch: batch.map(l => ({ line_num: l.line_num, name: l.name, message: l.message })),
          },
        });
        const rec = asRecord(decision) || {};
        if (rec.cancelled === true) return { status: 'cancelled' };
        const action = asString(rec.action);
        if (action === 'skip') {
          for (const l of batch) {
            recordNeedsReview({ line_num: l.line_num, kind: 'validation_skipped', detail: 'Batch dilewati pengguna setelah validasi gagal.', wave: waveIndex, data: { batchIndex } });
          }
          logDecision({ actor: 'user', type: 'validation_skipped', summary: `Batch ${batchIndex} Gelombang ${waveIndex} dilewati pengguna.` });
          return { status: 'skipped' };
        }
        if (action === 'accept') {
          resolved = true;
          break;
        }
        if (action === 'correct' && typeof rec.text === 'string') {
          const corrExtracted = extractHarnessMeta(rec.text);
          const corrParsed = parseHarnessTranslation(rec.text, batch);
          let corrIssues: ValidationIssue[] = corrParsed.errors.map(detail => ({
            line_num: null,
            kind: 'parse_error',
            severity: 'error' as const,
            detail,
          }));
          if (!corrIssues.length) corrIssues = validateBatchTranslations(batch, corrParsed.items, validationOptions());
          if (!hasBlockingIssues(corrIssues)) {
            acceptedCandidates = corrParsed.items;
            acceptedMeta = corrExtracted.meta;
            resolved = true;
            issues = [];
            break;
          }
          candidates = corrParsed.items;
          issues = corrIssues;
          continue;
        }
      }
      if (!resolved) return { status: 'skipped' };
      candidates = acceptedCandidates;
      meta = acceptedMeta;
      issues = [];
      break;
    }

    // Mode A / C: unattended after upfront approval. Record uncertainty, do not guess silently.
    for (const issue of issues) {
      recordNeedsReview({
        line_num: issue.line_num,
        kind: issue.kind,
        detail: issue.detail,
        wave: waveIndex,
        data: { batchIndex, severity: issue.severity },
      });
    }
    logDecision({
      actor: mode === 'C' ? 'auto' : 'auto',
      type: 'validation_needs_review',
      summary: `Validasi mekanis Gelombang ${waveIndex} batch ${batchIndex} dicatat ke needs_review (${issues.filter(i => i.severity === 'error').length} error).`,
      detail: formatValidationIssues(issues, 12),
    });
    if (!candidates.length) {
      for (const l of batch) {
        recordNeedsReview({
          line_num: l.line_num,
          kind: 'translation_failed',
          detail: 'Tidak ada kandidat terjemahan yang bisa diparse setelah retry.',
          wave: waveIndex,
        });
      }
      return { status: 'skipped' };
    }
    break;
  }

  ensureNotStopped();
  collectMeta(meta, waveIndex, batchIndex);

  const batchNums = new Set(batch.map(l => l.line_num));
  const items = candidates.filter(c => batchNums.has(c.line_num));
  if (!items.length) {
    for (const l of batch) {
      recordNeedsReview({ line_num: l.line_num, kind: 'no_candidate', detail: 'Tidak ada kandidat untuk baris ini.', wave: waveIndex });
    }
    return { status: 'skipped' };
  }

  if (mode === 'B') {
    const previewItems = items.map(it => {
      const l = state.lineByNum.get(it.line_num);
      return {
        line_num: it.line_num,
        oldText: l ? unescapeStoredNewlines(l.trans_message || '') : '',
        newText: unescapeStoredNewlines(it.trans_message || ''),
      };
    });
    const decision = await requestRuntimeGate({
      type: 'batch_approval',
      title: `Persetujuan Batch — Gelombang ${waveIndex} batch ${batchIndex}/${totalBatches}`,
      payload: { wave: waveIndex, batchIndex, items: previewItems },
    });
    const rec = asRecord(decision) || {};
    if (rec.cancelled === true) return { status: 'cancelled' };
    if (rec.approved !== true) {
      for (const l of batch) {
        recordNeedsReview({ line_num: l.line_num, kind: 'batch_skipped', detail: 'Batch tidak disetujui pengguna (Mode B).', wave: waveIndex, data: { batchIndex } });
      }
      logDecision({ actor: 'user', type: 'batch_skipped', summary: `Batch ${batchIndex} Gelombang ${waveIndex} dilewati pengguna (Mode B).` });
      return { status: 'skipped' };
    }
  }

  const writable = items.filter(it => {
    const l = state.lineByNum.get(it.line_num);
    return !!l && !l.human_locked;
  });
  if (!writable.length) {
    logDecision({ actor: 'auto', type: 'batch_locked_skipped', summary: `Batch ${batchIndex} Gelombang ${waveIndex}: semua baris human_locked, dilewati.` });
    return { status: 'ok' };
  }
  const updates = writable.map(it => ({
    num: it.line_num,
    trans_message: unescapeStoredNewlines(it.trans_message || ''),
    ...(it.trans_name ? { trans_name: it.trans_name } : {}),
  }));
  const applied = applyAgentTranslations(updates);
  for (const it of writable) {
    const l = state.lineByNum.get(it.line_num);
    if (!l) continue;
    if (l.needs_review) {
      delete l.needs_review;
      delete l.needs_review_reason;
    }
  }
  logDecision({
    actor: 'auto',
    type: 'batch_translated',
    summary: `Gelombang ${waveIndex} batch ${batchIndex}/${totalBatches}: ${applied} baris ditulis${applied < writable.length ? ` (${writable.length - applied} gagal)` : ''}.`,
  });
  saveHarnessState();
  notifyUI();
  return { status: 'ok' };
}

function applyReviewSuggestion(
  finding: ReviewFinding,
  opts: { force: boolean; actor: DecisionLogEntry['actor'] },
): { ok: boolean; reason?: string; issues?: ValidationIssue[] } {
  const line = state.lineByNum.get(finding.line_num);
  if (!line) return { ok: false, reason: 'Baris tidak ditemukan.' };
  if (line.human_locked) return { ok: false, reason: 'Baris human_locked.' };
  const suggestion = String(finding.suggestion || '').trim();
  if (!suggestion) return { ok: false, reason: 'Tidak ada saran terjemahan (perlu keputusan manusia).' };
  const candidate: HarnessCandidate = {
    line_num: line.line_num,
    trans_message: escapeStoredNewlines(suggestion),
    trans_name: line.trans_name ?? null,
  };
  const issues = validateBatchTranslations([line], [candidate], validationOptions());
  if (!opts.force && hasBlockingIssues(issues)) {
    return { ok: false, reason: 'Saran review gagal validasi mekanis.', issues };
  }
  const applied = applyAgentTranslations([{
    num: line.line_num,
    trans_message: suggestion,
    ...(line.trans_name ? { trans_name: line.trans_name } : {}),
  }]);
  if (!applied) return { ok: false, reason: 'Gagal menerapkan saran.' };
  if (opts.force) {
    line.human_locked = true;
    if (line.needs_review) {
      delete line.needs_review;
      delete line.needs_review_reason;
    }
    saveHarnessState();
  }
  return { ok: true, issues };
}

async function runReviewForWave(waveIndex: number, waveLines: Line[]): Promise<ReviewFinding[] | null> {
  ensureNotStopped();
  const h = state.harness;
  const reviewable = waveLines.filter(l => isTranslated(l) && !l.human_locked && !l.epub_img_src);
  if (!reviewable.length) return [];
  const chunkSize = Math.max(10, Math.trunc(h.config.reviewChunkLines) || 100);
  const allFindings: ReviewFinding[] = [];
  for (let i = 0; i < reviewable.length; i += chunkSize) {
    ensureNotStopped();
    const chunk = reviewable.slice(i, i + chunkSize);
    const chunkNums = new Set(chunk.map(l => l.line_num));
    const prompt = buildReviewPrompt(chunk, waveIndex);
    let raw = await callStageModel('review', [{ system: prompt.system, user: prompt.user }], {
      pasteTitle: `Review Gelombang ${waveIndex} (baris ${chunk[0].line_num}–${chunk[chunk.length - 1].line_num})`,
    });
    if (raw === null) return null;
    let parsedJson = parseModelJson(raw);
    if (!parsedJson) {
      logDecision({ actor: 'auto', type: 'review_parse_retry', summary: `Respons review Gelombang ${waveIndex} bukan JSON valid; meminta format ulang.` });
      const repairPrompt = `Respons review sebelumnya bukan JSON valid. Balas HANYA JSON {"findings":[...]} untuk baris ${[...chunkNums].join(', ')}. Jangan menambah teks lain.\n\nRespons sebelumnya:\n${raw.slice(0, 5000)}`;
      raw = await callStageModel('review', [{ system: prompt.system, user: repairPrompt }], {
        pasteTitle: `Perbaiki JSON review Gelombang ${waveIndex}`,
      });
      if (raw === null) return null;
      parsedJson = parseModelJson(raw);
    }
    if (!parsedJson) {
      logDecision({ actor: 'auto', type: 'review_invalid_json', summary: `Review Gelombang ${waveIndex} dilewati: JSON tetap tidak valid setelah perbaikan.` });
      continue;
    }
    const findings = parseReviewResponse(raw, waveIndex)
      .filter(f => chunkNums.has(f.line_num))
      .map(f => {
        const line = state.lineByNum.get(f.line_num);
        if (!line) return f;
        return {
          ...f,
          source: f.source || line.message,
          old_translation: f.old_translation || unescapeStoredNewlines(line.trans_message || ''),
        };
      });
    const added = applyReviewFindingsState(findings);
    allFindings.push(...added);
  }
  logDecision({
    actor: 'auto',
    type: 'review_completed',
    summary: `Review Gelombang ${waveIndex}: ${allFindings.length} temuan baru (A/B/C/D).`,
  });
  saveHarnessState();
  return allFindings;
}

function applyAutoReviewFindings(findings: ReviewFinding[], waveIndex: number): { applied: number; rejected: number } {
  let applied = 0;
  let rejected = 0;
  for (const f of findings) {
    if (f.status !== 'pending') continue;
    const res = applyReviewSuggestion(f, { force: false, actor: 'auto' });
    if (res.ok) {
      f.status = 'applied';
      applied++;
      logDecision({
        actor: 'auto',
        type: 'review_finding_applied',
        summary: `Temuan [${f.category}] baris ${f.line_num} diterapkan otomatis.`,
        detail: `${f.issue}\nSaran: ${f.suggestion || ''}`.trim(),
      });
    } else {
      f.status = 'deferred';
      rejected++;
      recordNeedsReview({
        line_num: f.line_num,
        kind: `review_${f.category}`,
        detail: `${f.issue}${res.reason ? ` (${res.reason})` : ''}`,
        wave: waveIndex,
        data: { suggestion: f.suggestion || '' },
      });
      logDecision({
        actor: 'auto',
        type: 'review_finding_deferred',
        summary: `Temuan [${f.category}] baris ${f.line_num} ditahan ke needs_review: ${res.reason || 'tidak dapat diterapkan otomatis'}.`,
        detail: f.issue,
      });
    }
  }
  saveHarnessState();
  return { applied, rejected };
}

function completedWaveEntry(
  waveIndex: number,
  waveLines: Line[],
  reviewApplied: number,
  reviewRejected: number,
): CompletedWave {
  const translated = waveLines.filter(l => isTranslated(l)).length;
  const locked = waveLines.filter(l => l.human_locked).length;
  const needsCount = state.harness.needsReview.filter(n => !n.resolved && n.wave === waveIndex).length;
  return {
    index: waveIndex,
    mode: state.harness.mode,
    fromLine: waveLines[0]?.line_num ?? 0,
    toLine: waveLines[waveLines.length - 1]?.line_num ?? 0,
    lineCount: waveLines.length,
    completedAt: Date.now(),
    translatedCount: translated,
    humanLockedCount: locked,
    reviewApplied,
    reviewRejected,
    needsReviewCount: needsCount,
  };
}

async function runTranslationFlow(): Promise<'continue' | 'blocked' | 'cancelled' | 'done'> {
  const h = state.harness;
  const ordered = orderedTranslatableLines();
  if (!ordered.length) return 'done';
  const waves = buildWaves();
  h.totalWaves = waves.length;
  if (h.conventionsStatus !== 'approved') return 'blocked';

  for (let w = 0; w < waves.length; w++) {
    ensureNotStopped();
    const waveIndex = w + 1;
    const waveLines = waves[w];
    if (isWaveCompleted(waveIndex, waveLines)) continue;
    h.currentWave = waveIndex;
    h.stage = 'translate';
    h.status = 'running';
    notifyUI();

    const pendingCheckpoint = findPendingGate('checkpoint', g => Number(asRecord(g.payload)?.wave) === waveIndex);
    if (pendingCheckpoint) {
      h.status = 'waiting_checkpoint';
      h.stage = 'review';
      saveHarnessState();
      notifyUI();
      return 'blocked';
    }

    const toTranslate = waveLines.filter(l => !l.human_locked && !isTranslated(l));
    const batchSize = Math.max(5, Math.min(500, Math.trunc(h.config.batchSize) || 100));
    const batches: Line[][] = [];
    for (let i = 0; i < toTranslate.length; i += batchSize) batches.push(toTranslate.slice(i, i + batchSize));
    for (let b = 0; b < batches.length; b++) {
      const outcome = await translateOneBatch(batches[b], ordered, waveIndex, b + 1, batches.length);
      if (outcome.status === 'cancelled') return 'cancelled';
      notifyUI();
    }

    const translatedLinesInWave = waveLines.filter(l => isTranslated(l) && !l.epub_img_src);
    const findings = translatedLinesInWave.length
      ? await runReviewForWave(waveIndex, waveLines)
      : [];
    if (findings === null) return 'cancelled';

    if (h.mode === 'H') {
      const pendingTerms = [...h.pendingWaveTerms];
      const pendingQuestions = h.questions.filter(q => q.status === 'pending');
      const pendingFindings = h.reviewFindings.filter(f => f.status === 'pending' && f.wave === waveIndex);
      if (!findingsPendingGateExists(waveIndex)) {
        createPersistentGate({
          type: 'checkpoint',
          title: `Checkpoint Gelombang ${waveIndex}/${waves.length} — Mode H`,
          description: 'Tinjau istilah baru, pertanyaan manusia, temuan review A/B/C/D, dan edit manual lewat sheet sebelum lanjut.',
          payload: {
            wave: waveIndex,
            totalWaves: waves.length,
            fromLine: waveLines[0]?.line_num,
            toLine: waveLines[waveLines.length - 1]?.line_num,
            lineCount: waveLines.length,
            translatedCount: waveLines.filter(l => isTranslated(l)).length,
            humanLockedCount: waveLines.filter(l => l.human_locked).length,
            terms: pendingTerms,
            questions: pendingQuestions,
            findings: pendingFindings,
          },
        });
        logDecision({
          actor: 'auto',
          type: 'checkpoint_created',
          summary: `Checkpoint Gelombang ${waveIndex}/${waves.length} dibuat (${pendingTerms.length} istilah, ${pendingQuestions.length} pertanyaan, ${pendingFindings.length} temuan review ditahan).`,
        });
      }
      h.status = 'waiting_checkpoint';
      h.stage = 'review';
      saveHarnessState();
      notifyUI();
      return 'blocked';
    }

    // Mode A/B/C: apply review findings automatically, merge terms, save checkpoint.
    const auto = applyAutoReviewFindings(findings, waveIndex);
    mergeDirectTerms(h.pendingWaveTerms, 'auto', `Istilah baru Gelombang ${waveIndex}`);
    h.pendingWaveTerms = [];
    const entry = completedWaveEntry(waveIndex, waveLines, auto.applied, auto.rejected);
    markWaveCompleted(entry);
    logDecision({
      actor: 'auto',
      type: 'wave_completed',
      summary: `Gelombang ${waveIndex}/${waves.length} selesai dan checkpoint tersimpan (${entry.translatedCount}/${entry.lineCount} diterjemahkan, ${entry.humanLockedCount} human_locked, review ${auto.applied} diterapkan/${auto.rejected} ditahan).`,
    });
    saveHarnessState();
    notifyUI();
  }

  return 'done';
}

function findingsPendingGateExists(waveIndex: number): boolean {
  return !!findPendingGate('checkpoint', g => Number(asRecord(g.payload)?.wave) === waveIndex);
}

async function driveLoop(): Promise<HarnessRunSummary> {
  const h = state.harness;
  try {
    while (true) {
      ensureNotStopped();
      if (h.conventionsStatus !== 'approved') {
        const res = await ensureExploreAndConventions();
        if (res === 'blocked') return buildSummary('Harness menunggu persetujuan konvensi cerita.');
        if (res === 'cancelled') {
          h.status = 'paused';
          logDecision({ actor: 'user', type: 'harness_pause', summary: 'Harness dijeda saat explore.' });
          saveHarnessState();
          return buildSummary('Harness dijeda.');
        }
        continue;
      }
      const res = await runTranslationFlow();
      if (res === 'blocked') {
        const gate = findPendingGate('checkpoint');
        return buildSummary('Harness menunggu checkpoint gelombang.', gate?.id);
      }
      if (res === 'cancelled') {
        h.status = 'paused';
        logDecision({ actor: 'user', type: 'harness_pause', summary: 'Harness dijeda saat terjemahan.' });
        saveHarnessState();
        return buildSummary('Harness dijeda.');
      }
      if (res === 'done') {
        h.status = 'completed';
        h.stage = 'done';
        h.lastError = null;
        logDecision({
          actor: 'auto',
          type: 'harness_completed',
          summary: `Harness selesai (${h.completedWaves.length} gelombang, ${h.needsReview.length} item needs_review).`,
        });
        saveHarnessState();
        notifyUI();
        return buildSummary('Harness selesai.');
      }
    }
  } catch (err) {
    if (err instanceof HarnessStoppedError || stopRequested) {
      h.status = 'paused';
      logDecision({ actor: 'user', type: 'harness_pause', summary: 'Harness dijeda.' });
      saveHarnessState();
      notifyUI();
      return buildSummary('Harness dijeda.');
    }
    const msg = err instanceof Error ? err.message : String(err);
    h.status = 'error';
    h.lastError = msg;
    logDecision({ actor: 'system', type: 'harness_error', summary: 'Harness berhenti karena error.', detail: msg });
    saveHarnessState();
    notifyUI();
    return buildSummary(`Harness error: ${msg}`);
  }
}

function runDrive(): Promise<HarnessRunSummary> {
  if (activeDrive) return activeDrive;
  const p = driveLoop().finally(() => {
    if (activeDrive === p) activeDrive = null;
    stopRequested = false;
    notifyUI();
  });
  activeDrive = p;
  return p;
}

function applyQuestionAnswers(answers: Record<string, unknown>, actor: DecisionLogEntry['actor']): number {
  let count = 0;
  const h = state.harness;
  for (const [qid, rawAnswer] of Object.entries(answers)) {
    const answer = asString(rawAnswer).trim();
    if (!answer) continue;
    const q = h.questions.find(x => x.id === qid);
    if (!q) continue;
    q.answer = answer;
    q.status = 'answered';
    count++;
    logDecision({
      actor,
      type: 'question_answered',
      summary: `Pertanyaan dijawab${q.line_num != null ? ` (baris ${q.line_num})` : ''}.`,
      detail: `${q.question}\nJawaban: ${answer}`,
    });
  }
  return count;
}

function applySelectedReviewFindings(
  findings: ReviewFinding[],
  selectedIds: string[],
  actor: DecisionLogEntry['actor'],
): { applied: number; rejected: number } {
  let applied = 0;
  let rejected = 0;
  const selected = new Set(selectedIds);
  for (const f of findings) {
    if (f.status !== 'pending') continue;
    if (selected.has(f.id)) {
      const res = applyReviewSuggestion(f, { force: true, actor });
      if (res.ok) {
        f.status = 'applied';
        applied++;
        logDecision({
          actor,
          type: 'review_finding_applied',
          summary: `Temuan [${f.category}] baris ${f.line_num} dipilih dan diterapkan pengguna; baris human_locked.`,
          detail: `${f.issue}\nSaran: ${f.suggestion || ''}`.trim(),
        });
      } else {
        f.status = 'deferred';
        rejected++;
        logDecision({
          actor,
          type: 'review_finding_deferred',
          summary: `Temuan [${f.category}] baris ${f.line_num} dipilih tetapi tidak bisa diterapkan: ${res.reason || 'tidak diketahui'}.`,
          detail: f.issue,
        });
      }
    } else {
      f.status = 'rejected';
      rejected++;
      logDecision({
        actor,
        type: 'review_finding_rejected',
        summary: `Temuan [${f.category}] baris ${f.line_num} tidak dipilih (ditolak/ditahan) oleh pengguna.`,
        detail: f.issue,
      });
    }
  }
  return { applied, rejected };
}

export async function handlePersistentGateResolution(gate: HarnessGate, decision: unknown): Promise<void> {
  const h = state.harness;
  const rec = asRecord(decision) || {};
  if (gate.type === 'conventions') {
    if (rec.approved !== true) {
      h.status = 'paused';
      logDecision({ actor: 'user', type: 'conventions_rejected', summary: 'Konvensi cerita ditolak / harness dijeda sebelum terjemahan.' });
      saveHarnessState();
      notifyUI();
      return;
    }
    const editedRaw = asRecord(rec.conventions) || {};
    const prev: HarnessConventions = h.conventions || {
      storySummary: '', styleGuide: '', honorificPolicy: '', pronounPolicy: '', sfxPolicy: '',
      terms: [], voicePreview: [], openQuestions: [],
    };
    const merged: HarnessConventions = {
      storySummary: asString(editedRaw.storySummary, prev.storySummary),
      styleGuide: asString(editedRaw.styleGuide, prev.styleGuide),
      honorificPolicy: asString(editedRaw.honorificPolicy, prev.honorificPolicy),
      pronounPolicy: asString(editedRaw.pronounPolicy, prev.pronounPolicy),
      sfxPolicy: asString(editedRaw.sfxPolicy, prev.sfxPolicy),
      terms: Array.isArray(editedRaw.terms) ? editedRaw.terms as ProposedTerm[] : prev.terms,
      voicePreview: Array.isArray(editedRaw.voicePreview) ? editedRaw.voicePreview as VoicePreviewItem[] : prev.voicePreview,
      openQuestions: Array.isArray(editedRaw.openQuestions) ? editedRaw.openQuestions as string[] : prev.openQuestions,
    };
    h.conventions = merged;
    h.conventionsStatus = 'approved';
    h.conventionsApprovedBy = 'user';
    h.conventionsApprovedAt = Date.now();
    const terms = merged.terms;
    mergeProposedTerms(terms, 'user', 'Konvensi disetujui pengguna');
    h.status = 'running';
    h.stage = 'translate';
    logDecision({
      actor: 'user',
      type: 'conventions_approved',
      summary: `Konvensi cerita & pratinjau suara disetujui (${merged.voicePreview.length} pratinjau, ${terms.length} istilah).`,
    });
    saveHarnessState();
    notifyUI();
    void resumeHarness();
    return;
  }

  if (gate.type === 'checkpoint') {
    const payload = asRecord(gate.payload) || {};
    const waveIndex = Math.max(1, Math.trunc(Number(payload.wave) || h.currentWave || 1));
    if (rec.action === 'pause' || rec.cancelled === true) {
      h.status = 'paused';
      logDecision({ actor: 'user', type: 'checkpoint_paused', summary: `Checkpoint Gelombang ${waveIndex} dijeda.` });
      saveHarnessState();
      notifyUI();
      return;
    }
    const acceptedTerms = asArray<ProposedTerm>(rec.terms);
    if (acceptedTerms.length) mergeProposedTerms(acceptedTerms, 'user', `Istilah baru Gelombang ${waveIndex} disetujui pengguna`);
    h.pendingWaveTerms = [];
    const answersRaw = asRecord(rec.answers) || {};
    applyQuestionAnswers(answersRaw, 'user');
    const findings = h.reviewFindings.filter(f => f.status === 'pending' && f.wave === waveIndex);
    const selectedIds = asArray<unknown>(rec.selectedFindings).map(x => asString(x)).filter(Boolean);
    const review = applySelectedReviewFindings(findings, selectedIds, 'user');

    const waves = buildWaves();
    const waveLines = waves[waveIndex - 1] || [];
    const entry = completedWaveEntry(waveIndex, waveLines, review.applied, review.rejected);
    markWaveCompleted(entry);
    logDecision({
      actor: 'user',
      type: 'checkpoint_continued',
      summary: `Checkpoint Gelombang ${waveIndex} disetujui: ${acceptedTerms.length} istilah, ${Object.keys(answersRaw).length} jawaban, review ${review.applied} diterapkan/${review.rejected} ditolak.`,
    });
    h.status = 'running';
    h.stage = 'translate';
    saveHarnessState();
    notifyUI();
    void resumeHarness();
    return;
  }

  if (gate.type === 'review') {
    const payload = asRecord(gate.payload) || {};
    const findings = asArray<ReviewFinding>(payload.findings);
    const ids = asArray<unknown>(rec.selectedFindings).map(x => asString(x)).filter(Boolean);
    applySelectedReviewFindings(findings, ids, 'user');
    saveHarnessState();
    notifyUI();
  }
}

setPersistentGateHandler(handlePersistentGateResolution);

export async function runHarnessStage(
  stage: 'explore' | 'translate' | 'review',
  opts: StartHarnessOptions = {},
): Promise<HarnessRunSummary> {
  const h = state.harness;
  if (!state.currentProjectId) return { ...buildSummary('Tidak ada proyek yang terbuka.'), status: 'error' };
  if (stage === 'explore') {
    if (h.status === 'idle' || h.status === 'completed' || (h.exploreChunks.length === 0 && h.conventionsStatus === 'none')) {
      return startHarness({ ...opts, mode: opts.mode || h.mode || 'H' });
    }
    if (h.conventionsStatus === 'approved') return buildSummary('Tahap explore sudah disetujui sebelumnya.');
    return resumeHarness();
  }
  if (stage === 'translate') {
    if (h.conventionsStatus !== 'approved') {
      return { ...buildSummary('Konvensi cerita belum disetujui. Jalankan tahap explore dan setujui gate konvensi terlebih dahulu.'), status: 'error' };
    }
    return resumeHarness();
  }
  // review: drive/resume continues the current wave, which includes validation + review.
  if (findPendingGate('checkpoint')) {
    return buildSummary('Review menunggu checkpoint gate yang sedang terbuka.', findPendingGate('checkpoint')?.id);
  }
  if (h.conventionsStatus !== 'approved') {
    return { ...buildSummary('Konvensi cerita belum disetujui; review belum bisa dijalankan.'), status: 'error' };
  }
  return resumeHarness();
}

export function buildSheetForWave(waveIndex: number): { markdown: string; filename: string } {
  const waves = buildWaves();
  const waveLines = waves[waveIndex - 1] || [];
  const markdown = serializeWaveSheet(waveIndex, waveLines);
  const safeName = String(state.projectName || 'project').replace(/[<>:"/\\|?*]/g, '_').trim() || 'project';
  return { markdown, filename: `${safeName}_wave_${waveIndex}_sheet.md` };
}

export async function exportWaveSheetForCurrentCheckpoint(waveIndex: number): Promise<void> {
  const { markdown, filename } = buildSheetForWave(waveIndex);
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  await saveOrDownloadBlob(blob, filename);
}

export async function importWaveSheetText(waveIndex: number, markdown: string): Promise<{ changed: number; unchanged: number; unknown: number }> {
  const waves = buildWaves();
  const waveLines = waves[waveIndex - 1] || [];
  const waveNums = new Set(waveLines.map(l => l.line_num));
  const edits = parseWaveSheet(markdown);
  const scoped = new Map<number, string>();
  for (const [num, text] of edits) {
    if (waveNums.has(num)) scoped.set(num, text);
  }
  const undoNums = [...scoped.keys()];
  if (undoNums.length) {
    pushUndoSnapshot(true, undoNums);
    const res = applyWaveSheetEdits(state.lineByNum, scoped, { disableEmptyLineValidation: state.disableEmptyLineValidation });
    refreshWorkspaceFast();
    logDecision({
      actor: 'user',
      type: 'sheet_import',
      summary: `Sheet Gelombang ${waveIndex} diimpor: ${res.changed.length} baris diubah & human_locked, ${res.unchanged.length} tidak berubah.`,
      detail: res.changed.length ? `Baris diubah: ${res.changed.slice(0, 80).join(', ')}` : undefined,
    });
    saveHarnessState();
    notifyUI();
    return { changed: res.changed.length, unchanged: res.unchanged.length, unknown: res.unknown.length };
  }
  return { changed: 0, unchanged: 0, unknown: edits.size };
}

export function getHarnessProgressSnapshot(): {
  wavesTotal: number;
  wavesCompleted: number;
  translatedLines: number;
  totalLines: number;
} {
  let translatedLines = 0;
  let totalLines = 0;
  for (const l of orderedTranslatableLines()) {
    totalLines++;
    if (isTranslated(l)) translatedLines++;
  }
  const waveSize = Math.max(50, Math.trunc(state.harness.config.waveSize) || 1500);
  return {
    wavesTotal: Math.max(1, Math.ceil(totalLines / waveSize)),
    wavesCompleted: state.harness.completedWaves.length,
    translatedLines,
    totalLines,
  };
}
