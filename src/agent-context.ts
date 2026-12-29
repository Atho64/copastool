// @module agent-context.ts: context window management for the AI Agent. Token
// estimation, per-model context window lookup, and the compaction routine shared
// by the main agent and subagents.

import { state } from './state';
import type { ChatMessage } from './ai-client';
import { getCachedModelInfo } from './model-catalog';

/**
 * Script-aware token estimate: CJK ~1 token per character (safe upper bound),
 * Latin ~0.25 (≈4 chars/token), digits/punctuation ~0.5. Good enough for
 * compaction thresholds, not for billing.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let digits = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    if ((code >= 0x3040 && code <= 0x30ff) ||   // hiragana + katakana
        (code >= 0x3400 && code <= 0x4dbf) ||   // CJK ext A
        (code >= 0x4e00 && code <= 0x9fff) ||   // CJK unified
        (code >= 0xf900 && code <= 0xfaff) ||   // CJK compat
        (code >= 0xac00 && code <= 0xd7af) ||   // Hangul
        (code >= 0xff66 && code <= 0xff9f)) {   // halfwidth katakana
      cjk++;
    } else if (code >= 0x30 && code <= 0x39) {
      digits++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 1.0 + digits * 0.5 + other * 0.25);
}

function contextText(m: ChatMessage): string {
  return m._nativeToolCalls?.length ? m.content + '\n' + JSON.stringify(m._nativeToolCalls) : m.content;
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  // ~4 tokens overhead per message (role framing).
  return messages.reduce((sum, m) => sum + (m._displayOnly ? 0 : estimateTokens(contextText(m)) + 4), 0);
}

/**
 * Known context windows (tokens) by model name substring, matched
 * case-insensitively; the longest matching key wins so "gemini-1.5-flash-8b"
 * beats "gemini-1.5-flash".
 */
const MODEL_CONTEXT_WINDOWS: [string, number][] = [
  // Google
  ['gemini-2', 1_000_000],
  ['gemini-1.5', 1_000_000],
  ['gemini-1.0', 32_000],
  ['gemma', 128_000],
  // OpenAI
  ['gpt-5', 400_000],
  ['gpt-4.1', 1_000_000],
  ['gpt-4o', 128_000],
  ['gpt-4-turbo', 128_000],
  ['gpt-4-32k', 32_000],
  ['gpt-4', 8_000],
  ['gpt-3.5-turbo-16k', 16_000],
  ['gpt-3.5', 4_000],
  ['o1', 200_000],
  ['o3', 200_000],
  ['o4', 200_000],
  // Anthropic
  ['claude', 200_000],
  // DeepSeek
  ['deepseek-chat', 128_000],
  ['deepseek-reasoner', 128_000],
  ['deepseek', 64_000],
  // Meta Llama
  ['llama-4', 1_000_000],
  ['llama-3.3', 128_000],
  ['llama-3.1', 128_000],
  ['llama-3', 8_000],
  // Mistral
  ['mistral-large', 128_000],
  ['mistral-small', 128_000],
  ['mixtral', 32_000],
  ['mistral', 32_000],
  // Qwen
  ['qwen2.5', 128_000],
  ['qwen2', 32_000],
  ['qwen3', 128_000],
  ['qwen', 32_000],
  // GLM
  ['glm-4', 128_000],
  ['glm', 8_000],
  // Others
  ['kimi', 200_000],
  ['minimax', 1_000_000],
  ['command-r', 128_000],
];

/** Fallback when the model is unknown. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

export function lookupContextWindow(model: string): number {
  const m = String(model || '').toLowerCase();
  if (!m) return DEFAULT_CONTEXT_WINDOW;
  const fetchedWindow = getCachedModelInfo(model)?.contextWindow;
  if (fetchedWindow && fetchedWindow > 0) return fetchedWindow;
  let best = 0;
  let bestLen = -1;
  for (const [key, window] of MODEL_CONTEXT_WINDOWS) {
    if (m.includes(key) && key.length > bestLen) {
      best = window;
      bestLen = key.length;
    }
  }
  return best || DEFAULT_CONTEXT_WINDOW;
}

/** Effective window for the current settings; manual aiContextWindow (0 = auto) wins. */
export function getEffectiveContextWindow(model = state.aiModel): number {
  const manual = Math.trunc(Number(state.aiContextWindow) || 0);
  if (manual > 0) return manual;
  return lookupContextWindow(model);
}

/** Default share of the context window that triggers auto-compaction. */
export const COMPACT_RATIO = 0.75;

export function getCompactRatio(): number {
  const r = Number(state.aiCompactRatio);
  return Number.isFinite(r) && r >= 0.35 && r <= 0.95 ? r : COMPACT_RATIO;
}

export interface CompactionOptions {
  /** Bypass the threshold check (manual compaction button). */
  force?: boolean;
  /** Override threshold ratio (0.35 to 0.95). */
  ratio?: number;
  contextWindow?: number;
}

/** Hard cap for the summarizer request itself: it must fit in the window too. */
const SUMMARY_MAX_CHARS = 120_000;

export interface CompactionResult {
  compacted: boolean;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  contextWindow: number;
}

// Compact only the model context. Keep comments, tool rows and artifacts in
// their original positions relative to the turns that survive compaction.
function transcriptWithRecentTurns(history: ChatMessage[], recent: ChatMessage[]): ChatMessage[] {
  const retained = new Set(recent);
  const result: ChatMessage[] = [];
  for (const message of history) {
    if (message.role === 'system') continue;
    if (message._displayOnly || retained.has(message)) result.push(message);
    else if (!message._internal) result.push({ ...message, _displayOnly: true });
  }
  return result;
}

function batchStart(messages: ChatMessage[], start: number): number {
  while (start > 0 && messages[start]?._toolCallId) start--;
  return start;
}

/**
 * Compact the history in place past COMPACT_RATIO of the context window;
 * returns stats for status logging.
 */
export async function compactAgentContextIfNeeded(
  history: ChatMessage[],
  summarize: (messages: ChatMessage[]) => Promise<string>,
  options: CompactionOptions = {},
): Promise<CompactionResult> {
  const window = options.contextWindow ?? getEffectiveContextWindow();
  const modelHistory = history.filter(m => !m._displayOnly);
  const before = estimateMessagesTokens(modelHistory);
  const result: CompactionResult = { compacted: false, estimatedTokensBefore: before, estimatedTokensAfter: before, contextWindow: window };
  const ratio = options.ratio ?? getCompactRatio();
  if (!options.force && before <= window * ratio) return result;

  // Tool calls and their results are internal in the UI, but still consume the
  // model context and must participate in compaction for long autonomous runs.
  const summarizeMessages = modelHistory.filter(m => m.role !== 'system');
  const compactable = summarizeMessages.length > 1; // keep at least one real message
  if (!compactable) return result;

  // Keep the system prompt and the last few messages verbatim (recent turns
  // carry the most actionable context); summarize the rest.
  const keepRecent = 4;
  const split = batchStart(summarizeMessages, Math.max(0, summarizeMessages.length - keepRecent));
  const toSummarize = summarizeMessages.slice(0, split);
  const recent = summarizeMessages.slice(split);
  if (!toSummarize.length) return result;

  const summaryInput = toSummarize.map(m => `[${m.role}]: ${contextText(m)}`).join('\n\n');
  const clipped = summaryInput.length > SUMMARY_MAX_CHARS
    ? summaryInput.slice(-SUMMARY_MAX_CHARS) // keep the tail, newest context matters most
    : summaryInput;

  const summary = await summarize([
    { role: 'system', content: 'You are a conversation summarizer. Summarize the following conversation concisely. Include important context, decisions made, character names established, terminology, and any data gathered. Be concise but preserve key details and line numbers.' },
    { role: 'user', content: clipped },
  ]);

  // Rebuild: leading system messages verbatim, then the summary, then the
  // recent turns. The caller's system prompt is message 0.
  const systemHead = modelHistory.filter(m => m.role === 'system');
  const transcript = transcriptWithRecentTurns(history, recent);
  history.length = 0;
  for (const m of systemHead) history.push(m);
  history.push({ role: 'assistant', content: `[Summary of previous conversation]\n${summary}`, _internal: true });
  for (const m of transcript) history.push(m);

  result.compacted = true;
  result.estimatedTokensAfter = estimateMessagesTokens(history.filter(m => !m._displayOnly));
  return result;
}

/**
 * Emergency compaction: force the history down to `targetRatio` of the window by
 * dropping oldest non-system turns and inserting a short literal digest. No AI
 * summarization: the request that just failed was already too big.
 */
export async function forceCompactAgentContext(
  history: ChatMessage[],
  _summarize: (messages: ChatMessage[]) => Promise<string>,
  targetRatio = 0.35,
  window = getEffectiveContextWindow(),
): Promise<void> {
  const target = window * targetRatio;
  const systemHead = history.filter(m => m.role === 'system');
  const nonSystem = history.filter(m => m.role !== 'system' && !m._displayOnly);

  // Walk from newest to oldest, keeping as many recent turns as fit.
  let start = nonSystem.length;
  let keptTokens = estimateTokens('[Context truncated by emergency compaction: earlier messages were dropped]');
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const t = estimateTokens(contextText(nonSystem[i])) + 4;
    if (keptTokens + t > target && nonSystem.length - start >= 2) break;
    start = i;
    keptTokens += t;
  }

  const kept = nonSystem.slice(batchStart(nonSystem, start));
  const transcript = transcriptWithRecentTurns(history, kept);
  history.length = 0;
  for (const m of systemHead) history.push(m);
  if (kept.length && kept[0].role === 'user') {
    history.push({ role: 'assistant', content: '[Context truncated by emergency compaction: earlier messages were dropped to fit the model context window.]', _internal: true });
  }
  for (const m of transcript) history.push(m);
}
