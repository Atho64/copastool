// Single request layer for every AI provider call (OpenAI-compatible, Anthropic,
// Gemini): the one place a request is built, sent, timed out, cancelled and retried.

import { state } from './state';
import { applyOpenAIOptions, applyAnthropicOptions, applyGeminiOptions, type RequestParameters } from './api-request-options';
import { getModelRoleTargets, resolveRoleTargets, type ModelRole } from './model-roles';
import { cacheTicket, getCachedAiCompletion, putCachedAiCompletion } from './ai-cache';
import { httpFetch } from './http-fetch';

export type ChatRole = 'system' | 'user' | 'assistant';

export interface AgentArtifactMeta {
  kind: 'markdown' | 'glossary';
  name: string;
  edited?: boolean;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  _internal?: boolean;
  /** Visible in the transcript, but never sent back to the model. */
  _displayOnly?: boolean;
  /** A compact tool description kept in the visible transcript. */
  _toolActivity?: boolean;
  /** A reasoning panel already shown in the UI, excluded from provider requests. */
  _thinking?: boolean;
  _artifact?: AgentArtifactMeta;
  /** Provider-native assistant calls and their matching tool responses. */
  _nativeToolCalls?: ToolCallRequest[];
  _toolCallId?: string;
  _toolName?: string;
}

export interface ApiConfig {
  key: string;
  url: string;
  model: string;
}

interface ModelTarget extends ApiConfig {
  apiType: typeof state.aiApiType;
  params: RequestParameters;
}

export function canPairNativeToolCalls(calls: readonly ToolCallRequest[], expectedCount: number): boolean {
  if (!calls.length || calls.length !== expectedCount) return false;
  const ids = new Set<string>();
  for (const call of calls) {
    if (!call.id?.trim() || ids.has(call.id)) return false;
    ids.add(call.id);
  }
  return true;
}

export type StreamDeltaCallback = (delta: string, fullText: string) => void;
export type ReasoningDeltaCallback = (delta: string, fullReasoning: string) => void;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens: number | null;
  cachedInputTokens: number | null;
  /** Tokens written to Anthropic prompt cache on this request (not yet a cache read hit). */
  cacheCreationInputTokens?: number | null;
}

export interface RetryStatusInfo {
  /** 1-based retry attempt currently being scheduled (attempt 1 = first retry). */
  attempt: number;
  maxRetries: number;
  waitMs: number;
  reason: string;
  keyIndex: number;
  totalKeys: number;
  model: string;
}

export interface FallbackStatusInfo {
  fromModel: string;
  toModel: string;
  fromProvider: ModelTarget['apiType'];
  toProvider: ModelTarget['apiType'];
  fromKeyIndex: number;
  toKeyIndex: number;
  reason: string;
}

export function describeModelFallback({ fromModel, toModel, fromProvider, toProvider, reason }: FallbackStatusInfo): string {
  return `Beralih dari ${fromProvider}/${fromModel} ke ${toProvider}/${toModel}: ${reason}`;
}

export interface ChatCompletionOptions {
  role?: ModelRole;
  onDelta?: StreamDeltaCallback;
  translationRules?: import('./stream-rules').StreamRuleOptions;
  /** Native provider reasoning and explicit <think> blocks, kept out of final text. */
  onReasoning?: ReasoningDeltaCallback;
  /** Partial native tool-call arguments, including a file body while it is still being generated. */
  onToolDelta?: (delta: ToolStreamDelta) => void;
  /** Latest provider-reported usage for this request; never estimated here. */
  onUsage?: (usage: TokenUsage) => void;
  /** Cancel only this request without aborting sibling subagents. */
  signal?: AbortSignal;
  /**
   * Cancellation scope label (e.g. 'chat', 'subagent', 'auto-translate').
   * Requests in one scope ignore aborts targeted at another scope.
   */
  scope?: string;
  /** Internal: chatCompletionStructured requests metadata alongside text. */
  returnMetadata?: boolean;
  /** Override the idle timeout for this call (ms). 0 disables the timeout. */
  idleTimeoutMs?: number;
  /** Optional logger so callers can route messages to the project log. */
  log?: (title: string, detail?: string) => void;
  /** Called before each backoff wait so the UI can show retry status. */
  onRetry?: (info: RetryStatusInfo) => void;
  /** Called when the request gives up on one key/model and moves to the next. */
  onFallback?: (info: FallbackStatusInfo) => void;
  /** Set when the caller already knows a user cancellation is in progress. */
  isCancelled?: () => boolean;
  /**
   * Wait for a slot in the shared RPM limiter before sending. Set by the
   * automated pipelines (auto translate, agent translate, glossary, AI check,
   * subagents) so parallel batches respect the configured request rate.
   * Interactive callers (agent chat) leave it off.
   */
  rateLimited?: boolean;
  /**
   * Native function calling: JSON tool schemas + prior conversation.
   * When set, providers that support tools declare them and the returned
   * ToolCalls (if any) are surfaced via the structured return value of
   * `chatCompletionStructured`. Plain `chatCompletion` callers are unaffected.
   */
  tools?: { name: string; description: string; parameters: Record<string, any> }[];
  /** Empty-response recovery retries without model reasoning. */
  disableThinking?: boolean;
  /** Empty-response recovery uses a plain JSON response instead of SSE. */
  disableStreaming?: boolean;
  /** Subagent file writes must stream even when the global streaming toggle is off. */
  forceStreaming?: boolean;
  /** Custom backoff sleep strategy. Default uses cancellable scoped delay. */
  sleep?: (ms: number) => Promise<void>;
  /** Total attempts per key including the first request (1 = no retries). Default 3 or state.aiRetryMaxAttempts. */
  maxAttempts?: number;
  /** Bypass the local response cache for this call (still subject to settings.enabled). */
  disableCache?: boolean;
  /** Called when local response cache serves or skips a request. */
  onCache?: (info: { hit: boolean; elapsedMs: number }) => void;
}

export interface ToolStreamDelta {
  index: number;
  id?: string;
  name: string;
  argumentsText: string;
}

/** A tool invocation requested by the model (native function calling). */
export interface ToolCallRequest {
  name: string;
  arguments: Record<string, unknown>;
  /** Provider-native call id when available. */
  id?: string;
  /** True when arguments could not be parsed as JSON (e.g. token-truncated). */
  argumentsInvalid?: boolean;
}

/** Structured result: text reply and/or requested tool calls. */
export interface StructuredCompletionResult {
  text: string;
  toolCalls: ToolCallRequest[];
  reasoning: string;
  usage: TokenUsage | null;
  finishReason?: string | null;
  /** True when this result came from the local response cache (0 network calls). */
  fromCache?: boolean;
}

/** Max characters of a provider error body kept in the message. */
const ERROR_BODY_LIMIT = 300;

/** HTTP failure carrying the status code, so retry logic never parses strings. */
export class ApiHttpError extends Error {
  readonly status: number;
  readonly body: string;
  /** Parsed Retry-After header in ms (capped at 60s), when the server sent one. */
  readonly retryAfterMs: number | null;
  readonly providerCode?: string;

  constructor(status: number, body: string, retryAfterMs: number | null = null, providerCode?: string) {
    const trimmed = String(body ?? '');
    const text = trimmed.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const shown = text.length > ERROR_BODY_LIMIT
      ? text.slice(0, ERROR_BODY_LIMIT) + '…'
      : text;
    super(`HTTP ${status}: ${shown}`);
    this.name = 'ApiHttpError';
    this.status = status;
    this.body = trimmed;
    this.retryAfterMs = retryAfterMs;
    if (providerCode) this.providerCode = String(providerCode);
  }
}

/** Actionable Indonesian hint for a failed AI request. Never includes secrets. */
export function describeApiErrorAction(err: unknown): string {
  if (isInsufficientQuotaError(err)) return 'Kuota/billing provider habis. Ganti model/key, isi ulang kuota provider, atau atur fallback model.';
  if (err instanceof ApiHttpError) {
    if (err.status === 401 || err.status === 403) return 'API key ditolak atau tidak punya izin. Periksa API key dan URL provider di Pengaturan API.';
    if (err.status === 404) return 'Endpoint atau nama model tidak ditemukan. Periksa nama model di Pengaturan API.';
    if (err.status === 429) return 'Rate limit (RPM) provider tercapai. Naikkan jeda RPM atau gunakan fallback key/model.';
    if (err.status === 408 || err.status === 425) return 'Provider meminta menunggu sebentar sebelum request berikutnya.';
  }
  if ((err as any)?.reason === 'timeout') {
    return 'Provider diam melebihi batas Timeout Diam. Naikkan Timeout Diam di Pengaturan API (model reasoning sering berpikir lama sebelum token pertama) atau cek koneksi.';
  }
  return '';
}

/** Parses a `Retry-After` header (delay-seconds or HTTP-date) into ms. */
function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.min(60000, secs * 1000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.min(60000, Math.max(0, date - Date.now()));
  return null;
}

/** Request stopped deliberately, by the user or by the idle timeout. */
export class AiAbortError extends Error {
  readonly reason: 'user' | 'timeout';
  readonly idleMs?: number;

  constructor(reason: 'user' | 'timeout', idleMs?: number) {
    const durasi = idleMs && idleMs < 1000 ? `${idleMs} ms` : `${Math.round((idleMs || 0) / 1000)} detik`;
    super(reason === 'user'
      ? 'Dibatalkan oleh pengguna.'
      : idleMs && idleMs > 0
        ? `Request AI timeout: provider diam selama ${durasi} tanpa mengirim data.`
        : 'Request AI timeout (tidak ada respons).');
    this.name = 'AiAbortError';
    this.reason = reason;
    if (idleMs !== undefined) this.idleMs = idleMs;
  }
}

const THINKING_TAGS = [
  '<think>', '</think>',
  '<|think|>', '</|think|>',
  '<thinking>', '</thinking>',
  '<|thinking|>', '</|thinking|>',
  '<reasoning>', '</reasoning>',
];

const THINKING_BLOCK_RE = /<\|?think(?:ing)?\|?>[\s\S]*?<\/\|?think(?:ing)?\|?>|<reasoning>[\s\S]*?<\/reasoning>/gi;
// Same pattern without /g: `.test()` on a /g regex is stateful (lastIndex advances
// between calls), which would make the streaming filter behave differently depending
// on how many chunks happened to arrive before it.
const THINKING_BLOCK_TEST_RE = /<\|?think(?:ing)?\|?>[\s\S]*?<\/\|?think(?:ing)?\|>|<reasoning>[\s\S]*?<\/reasoning>/i;
const THINKING_TAIL_RE = /<\|?think(?:ing)?\|?>[\s\S]*$|<reasoning>[\s\S]*$/i;
const THINKING_ANY_RE = /<\|?think(?:ing)?\|?>|<reasoning>/i;
const THINKING_CONTENT_RE = /<\|?think(?:ing)?\|?>([\s\S]*?)(?:<\/\|?think(?:ing)?\|?>|$)|<reasoning>([\s\S]*?)(?:<\/reasoning>|$)/gi;

function wantsStructured(options: ChatCompletionOptions): boolean {
  return options.returnMetadata === true || !!options.tools?.length;
}

function structuredText(
  text: string,
  toolCalls: ToolCallRequest[],
  reasoning: string,
  usage: TokenUsage | null,
  finishReason: string | null = null,
): StructuredCompletionResult {
  return { text, toolCalls, reasoning, usage, finishReason };
}

function readTokenUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const details = (key: string): Record<string, unknown> => {
    const value = data[key];
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  };
  const numberOrNull = (...values: unknown[]): number | null => {
    for (const value of values) {
      if (value === null || value === undefined || value === '') continue;
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return null;
  };
  const cacheCreation = numberOrNull(data.cache_creation_input_tokens);
  const cachedRead = numberOrNull(details('prompt_tokens_details').cached_tokens, data.cache_read_input_tokens, data.cachedContentTokenCount, data.prompt_cache_hit_tokens);
  const inputRaw = numberOrNull(data.prompt_tokens, data.input_tokens, data.promptTokenCount);
  // Anthropic reports input_tokens EXCLUDING cache_read/cache_creation tokens;
  // normalize so inputTokens is total prompt tokens (cache_read + cache_creation + uncached).
  const anthropicTotalIn = inputRaw !== null && (data.cache_read_input_tokens !== undefined || cacheCreation !== null)
    ? inputRaw + (cachedRead || 0) + (cacheCreation || 0)
    : inputRaw;
  const output = numberOrNull(data.completion_tokens, data.output_tokens, data.candidatesTokenCount);
  const total = numberOrNull(data.total_tokens, data.totalTokenCount);
  const reasoning = numberOrNull(
    details('completion_tokens_details').reasoning_tokens,
    details('output_tokens_details').reasoning_tokens,
    data.thoughtsTokenCount,
  );
  const cached = cachedRead;
  if (anthropicTotalIn === null && output === null && total === null && reasoning === null && cached === null && cacheCreation === null) return null;
  const inputTokens = anthropicTotalIn ?? (cached || 0);
  const outputTokens = output ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: total !== null && data.cache_read_input_tokens === undefined ? total : (inputTokens + outputTokens),
    reasoningTokens: reasoning,
    cachedInputTokens: cached,
    cacheCreationInputTokens: cacheCreation,
  };
}

function extractThinkingContent(text: string): string {
  if (!THINKING_ANY_RE.test(text)) return '';
  let out = '';
  for (const match of text.matchAll(THINKING_CONTENT_RE)) out += match[1] ?? match[2] ?? '';
  return out;
}

/** Forwards monotonically growing reasoning without re-painting every provider delta. */
function createReasoningTracker(options: ChatCompletionOptions) {
  let tagged = '';
  let combined = '';
  const publish = (delta: string) => {
    if (!delta) return;
    combined += delta;
    options.onReasoning?.(delta, combined);
  };
  return {
    addNative(delta: string) {
      publish(delta);
    },
    syncTags(fullText: string) {
      const next = extractThinkingContent(fullText);
      if (next.startsWith(tagged)) publish(next.slice(tagged.length));
      tagged = next;
    },
    value(): string { return combined; },
  };
}

/**
 * Removes model reasoning blocks, including an unterminated opening tag through to
 * the end of the text: a stream cut off mid-reasoning must not leak raw thinking.
 */
export function stripThinkingTags(text: string): string {
  const t = String(text ?? '');
  if (!THINKING_ANY_RE.test(t)) return t.trim();
  return t.replace(THINKING_BLOCK_RE, '').replace(THINKING_TAIL_RE, '').trim();
}

/**
 * Cheap per-delta display filter: stripping the whole accumulated text on every
 * chunk is quadratic, and while a block is open there is nothing safe to show,
 * so this returns '' until it closes.
 */
export function stripThinkingTagsForStream(text: string): string {
  const t = String(text ?? '');
  if (!THINKING_ANY_RE.test(t)) return t;
  // An opening tag with no matching close yet: the model is still thinking.
  if (THINKING_TAIL_RE.test(t) && !THINKING_BLOCK_TEST_RE.test(t)) return '';
  return stripThinkingTags(t);
}

export function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Builds the ordered list of API configurations to try.
 *
 * Backup-keys box line format: `key`, `key|url`, or `key|url|model`. Lines
 * starting with `#` are comments. Duplicates are dropped so a key pasted twice
 * is not spent twice.
 */
export function parseBackupKeys(): ApiConfig[] {
  const configs: ApiConfig[] = [];
  const seen = new Set<string>();
  const push = (key: string, url: string, model: string) => {
    const k = key.trim();
    if (!k) return;
    // A key is a single opaque token; internal whitespace means the line was
    // malformed (e.g. two keys pasted without a separator). Sending it would only
    // waste a round-trip on a guaranteed 401.
    if (/\s/.test(k)) return;
    const dedup = `${k}\u0000${url}\u0000${model}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    configs.push({ key: k, url, model });
  };

  if (state.aiApiKey) push(state.aiApiKey, state.aiApiUrl, state.aiModel);

  const lines = String(state.aiBackupKeys || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));

  for (const line of lines) {
    const parts = line.split('|').map(p => p.trim());
    if (parts.length === 1) push(parts[0], state.aiApiUrl, state.aiModel);
    else if (parts.length === 2) push(parts[0], parts[1], state.aiModel);
    else push(parts[0], parts[1], parts[2]);
  }
  return configs;
}

/**
 * Decides whether a failure justifies spending the next configured key. Reads the
 * HTTP status instead of matching substrings, so an invalid or expired key
 * (401/403) rotates to the backups instead of aborting the run.
 */
interface ErrorLike {
  name?: unknown;
  message?: unknown;
  body?: unknown;
  providerCode?: unknown;
  status?: unknown;
  emptyResponse?: unknown;
  retryable?: unknown;
  reason?: unknown;
}

function asErrorLike(err: unknown): ErrorLike | null {
  return err !== null && typeof err === 'object' ? err as ErrorLike : null;
}

export function isInsufficientQuotaError(err: unknown): boolean {
  const e = asErrorLike(err);
  const text = `${e?.providerCode || ''} ${e?.message || ''} ${e?.body || ''}`.toLowerCase();
  return /insufficient_quota|billing_hard_limit|billing_not_active|insufficient.*balance|credit_balance_exhausted/.test(text);
}

export function shouldTryNextKey(err: unknown): boolean {
  // The user pressed Stop: do not keep spending keys.
  if (err instanceof AiAbortError) return err.reason === 'timeout';

  // Provider refusals and safety blocks are deterministic, not gateway failures.
  const e = asErrorLike(err);
  if (e?.emptyResponse) return e.retryable !== false;

  if (isInsufficientQuotaError(err)) return true;

  if (err instanceof ApiHttpError) {
    const s = err.status;
    return s === 401 || s === 403 || s === 404 || s === 408 || s === 409 || s === 425
        || s === 429 || s >= 500;
  }

  // fetch() rejects with TypeError when the connection itself fails.
  if (e?.name === 'TypeError') return true;

  // A DOMException AbortError that did not go through our wrapper (e.g. the
  // signal was aborted by an outer scope) is treated as a user cancellation.
  if (e?.name === 'AbortError') return false;

  return false;
}

interface ActiveRequest {
  controller: AbortController;
  reason: 'user' | 'timeout';
  scope: string;
}

const activeRequests = new Set<ActiveRequest>();

/**
 * Epoch for unscoped callers. Scoped callers compare only their own scope epoch
 * so Stop in Auto Translate never cancels a running Chat agent.
 */
let abortEpoch = 0;
const scopeEpochs = new Map<string, number>();

export function currentScopeEpoch(scope = 'default'): number {
  return scopeEpochs.get(scope) || 0;
}

export interface AbortScopeToken {
  scope: string;
  scopeEpoch: number;
  globalEpoch: number;
}

export function captureAbortScope(scope = 'default'): AbortScopeToken {
  const resolved = scope || 'default';
  return { scope: resolved, scopeEpoch: currentScopeEpoch(resolved), globalEpoch: abortEpoch };
}

function isScopeCancelled(scope: string | undefined, startScopeEpoch: number, startGlobalEpoch: number, options?: ChatCompletionOptions): boolean {
  if (options?.isCancelled?.() || options?.signal?.aborted) return true;
  if (abortEpoch !== startGlobalEpoch) return true;
  const resolved = scope || 'default';
  return currentScopeEpoch(resolved) !== startScopeEpoch;
}

export function isAbortScopeCancelled(token: AbortScopeToken, options?: Pick<ChatCompletionOptions, 'isCancelled' | 'signal'>): boolean {
  return isScopeCancelled(token.scope, token.scopeEpoch, token.globalEpoch, options);
}

/** True while at least one AI request is in flight. */
export function hasActiveRequest(): boolean {
  return activeRequests.size > 0;
}

/**
 * Aborts in-flight AI requests. With a scope, only that scope's requests and
 * backoff waits are cancelled; without a scope, everything is cancelled.
 */
export function abortActiveRequests(scope?: string): number {
  let n = 0;
  if (scope && scope !== 'default') {
    scopeEpochs.set(scope, currentScopeEpoch(scope) + 1);
    for (const req of activeRequests) {
      if (req.scope !== scope) continue;
      try { req.reason = 'user'; req.controller.abort(); n++; } catch { /* already settled */ }
    }
    return n;
  }
  // Unscoped stop: cancels every scope via the shared global epoch.
  abortEpoch++;
  for (const req of activeRequests) {
    try { req.reason = 'user'; req.controller.abort(); n++; } catch { /* already settled */ }
  }
  activeRequests.clear();
  return n;
}

/** Cancellable delay used by the RPM gate and retry backoff. */
function abortableDelay(
  ms: number,
  startGlobalEpoch: number,
  startScopeEpoch: number,
  options?: ChatCompletionOptions,
): Promise<void> {
  // Target is Chrome 105 / ES2022, so Promise.withResolvers is not available.
  return new Promise((resolve, reject) => {
    const scope = options?.scope;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    const finish = (err?: AiAbortError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onSignal);
      if (err) reject(err);
      else resolve();
    };
    const onSignal = () => finish(new AiAbortError('user'));
    const check = () => {
      if (isScopeCancelled(scope, startScopeEpoch, startGlobalEpoch, options)) {
        finish(new AiAbortError('user'));
        return;
      }
      if (Date.now() - startedAt >= ms) {
        finish();
        return;
      }
      timer = setTimeout(check, Math.min(100, Math.max(1, ms - (Date.now() - startedAt))));
    };
    if (isScopeCancelled(scope, startScopeEpoch, startGlobalEpoch, options)) {
      finish(new AiAbortError('user'));
      return;
    }
    options?.signal?.addEventListener('abort', onSignal, { once: true });
    timer = setTimeout(check, Math.min(100, Math.max(1, ms)));
  });
}

function rpmIntervalMs(rpm: number): number | null {
  if (!Number.isFinite(rpm) || rpm <= 0) return null;
  return Math.max(50, Math.ceil(60000 / rpm));
}

let rpmLastStartAt = 0;
let rpmChain: Promise<void> = Promise.resolve();

/**
 * Serializes request *starts* so automated pipelines, including parallel
 * sub-batches, respect their target's configured RPM.
 */
async function acquireRequestSlot(options: ChatCompletionOptions, rpm: number): Promise<void> {
  const interval = rpmIntervalMs(rpm);
  if (interval === null) return;
  const epoch = abortEpoch;
  const scopeEpoch = currentScopeEpoch(options.scope || 'default');
  const run = async () => {
    const waitMs = rpmLastStartAt + interval - Date.now();
    if (waitMs > 0) {
      if (waitMs > 1000) {
        options.log?.('Menunggu jeda RPM', `${(waitMs / 1000).toFixed(1)}s sebelum request berikutnya (limit ${rpm} RPM).`);
      }
      await abortableDelay(waitMs, epoch, scopeEpoch, options);
    }
    rpmLastStartAt = Date.now();
  };
  const slot = rpmChain.then(run, run);
  rpmChain = slot.then(() => {}, () => {});
  await slot;
}

export const DEFAULT_TRANSIENT_ATTEMPTS_PER_KEY = 3;
export const BACKOFF_BASE_MS = 1500;
export const BACKOFF_MAX_MS = 30000;

/**
 * True for failures worth retrying on the SAME key with a backoff wait:
 * 429/5xx/408/425, network errors, idle timeouts, empty completions.
 * Auth failures (401/403), invalid requests and quota exhaustion are not
 * transient: quota and auth rotate to the next key, invalid requests stop.
 */
export function isTransientError(err: unknown): boolean {
  if (isInsufficientQuotaError(err)) return false;
  if (err instanceof AiAbortError) return err.reason === 'timeout';
  if (err instanceof ApiHttpError) {
    return err.status === 408 || err.status === 425 || err.status === 429 || err.status >= 500;
  }
  const e = asErrorLike(err);
  if (e?.emptyResponse) return e.retryable !== false;
  if (e?.name === 'TypeError') return true; // fetch() network failure
  return false;
}

/** Exponential backoff with positive jitter and Retry-After support, capped. */
export function backoffDelayMs(
  attempt: number,
  retryAfterMs?: number | null,
  random: () => number = Math.random,
): number {
  if (retryAfterMs !== null && retryAfterMs !== undefined && retryAfterMs > 0) return Math.min(60000, retryAfterMs);
  const jitter = 1 + random() * 0.5;
  return Math.min(BACKOFF_MAX_MS, Math.round(BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempt - 1)) * jitter));
}

export function maxAttemptsForKey(options: ChatCompletionOptions): number {
  const raw = options.maxAttempts ?? Number(state.aiRetryMaxAttempts);
  if (!Number.isFinite(Number(raw))) return DEFAULT_TRANSIENT_ATTEMPTS_PER_KEY;
  return Math.min(10, Math.max(1, Math.trunc(Number(raw))));
}

/** Epoch for legacy unscoped callers. Scoped callers use currentScopeEpoch. */
export function currentAbortEpoch(scope?: string): number {
  return scope ? currentScopeEpoch(scope) : abortEpoch;
}

/** Streaming is on unless the user explicitly disabled it in API settings. */
function useStreaming(options: ChatCompletionOptions, params: RequestParameters): boolean {
  if (options.disableStreaming) return false;
  if (options.forceStreaming) return true;
  return params.aiStreaming !== false;
}

function emitToolDeltas(options: ChatCompletionOptions, deltas: ToolStreamDelta[]): void {
  if (!options.onToolDelta) return;
  for (const delta of deltas) {
    if (delta.name || delta.argumentsText) options.onToolDelta(delta);
  }
}

const DEFAULT_IDLE_TIMEOUT_MS = 120000;

function resolveIdleTimeout(options: ChatCompletionOptions, configured: number): number {
  if (typeof options.idleTimeoutMs === 'number') return options.idleTimeoutMs;
  const fromState = Number(configured);
  return Number.isFinite(fromState) && fromState >= 0 ? fromState : DEFAULT_IDLE_TIMEOUT_MS;
}

interface RequestCtx {
  signal: AbortSignal;
  idleMs: number;
  /** (Re)starts the idle countdown. Called on every received chunk. */
  arm: () => void;
  disarm: () => void;
}

/**
 * Runs `run` under an abortable, idle-timed request scope. The timer measures
 * *silence*, not total duration: a reasoning model may think for a minute before
 * the first token, but must not be killed while bytes keep arriving.
 */
async function withAiRequest<T>(options: ChatCompletionOptions, timeout: number, run: (ctx: RequestCtx) => Promise<T>): Promise<T> {
  const scope = options.scope && options.scope !== 'default' ? options.scope : '';
  const entry: ActiveRequest = { controller: new AbortController(), reason: 'user', scope: scope || 'default' };
  activeRequests.add(entry);
  const abortExternal = () => {
    entry.reason = 'user';
    try { entry.controller.abort(); } catch { /* already settled */ }
  };
  if (options.signal?.aborted) abortExternal();
  else options.signal?.addEventListener('abort', abortExternal, { once: true });

  const idleMs = resolveIdleTimeout(options, timeout);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const disarm = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const arm = () => {
    disarm();
    if (idleMs > 0) {
      timer = setTimeout(() => {
        entry.reason = 'timeout';
        try { entry.controller.abort(); } catch { /* noop */ }
      }, idleMs);
    }
  };

  const ctx: RequestCtx = { signal: entry.controller.signal, idleMs, arm, disarm };
  arm();

  try {
    return await run(ctx);
  } catch (err: unknown) {
    if (asErrorLike(err)?.name === 'AbortError') throw new AiAbortError(entry.reason, entry.reason === 'timeout' ? idleMs : undefined);
    throw err;
  } finally {
    disarm();
    options.signal?.removeEventListener('abort', abortExternal);
    activeRequests.delete(entry);
  }
}

interface StreamOutcome {
  /** finish_reason / stop_reason / finishReason seen on the wire, if any. */
  finishReason: string | null;
}

/**
 * Parses a streaming HTTP body into individual JSON payloads. Handles `data:`
 * framed SSE, `[DONE]`, CRLF, and gateways that stream NDJSON instead.
 */
async function readSseDataLines(
  res: Response,
  ctx: RequestCtx,
  onEvent: (data: string) => void
): Promise<StreamOutcome> {
  if (!res.body) {
    const text = await res.text();
    ctx.arm();
    const trimmed = text.trim();
    if (trimmed) onEvent(trimmed);
    return { finishReason: null };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const rawLines: string[] = [];
  let sawSseData = false;
  let pendingData: string[] = [];

  const dispatchSse = () => {
    if (!pendingData.length) return;
    const data = pendingData.join('\n').trim();
    pendingData = [];
    if (data && data !== '[DONE]') onEvent(data);
  };
  const handleLine = (line: string) => {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) {
      if (sawSseData) dispatchSse();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      sawSseData = true;
      if (pendingData.length && isJsonPayload(pendingData.join('\n'))) dispatchSse();
      pendingData.push(line.slice(5).trimStart());
    } else if (!sawSseData && line.trim()) {
      // Some gateways return plain JSON or NDJSON despite a streaming request.
      rawLines.push(line);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      ctx.arm();
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) handleLine(buffer);
    if (sawSseData) dispatchSse();
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }

  if (sawSseData) return { finishReason: null };
  const rawText = rawLines.join('\n').trim();
  if (isJsonPayload(rawText)) onEvent(rawText);
  else for (const line of rawLines) {
    const text = line.trim();
    if (isJsonPayload(text)) onEvent(text);
  }
  return { finishReason: null };
}

function isJsonPayload(text: string): boolean {
  if (!text || text === '[DONE]') return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

function openAiUrl(baseUrl: string): string {
  let url = baseUrl || 'https://api.openai.com/v1/chat/completions';
  if (!url.includes('/chat/completions')) {
    if (!url.endsWith('/')) url += '/';
    url += 'chat/completions';
  }
  return url;
}

/** Collects system messages and optionally folds them into the first user turn. */
function prepareMessagesForApi(messages: ChatMessage[], mergeSystem: boolean): { system: string; messages: ChatMessage[] } {
  const systems: string[] = [];
  const rest: ChatMessage[] = [];
  for (const m of messages) {
    if (m._displayOnly) continue;
    if (m.role === 'system') systems.push(m.content);
    else rest.push({ ...m });
  }
  const system = systems.join('\n\n').trim();

  if (mergeSystem && system) {
    const merged = rest.slice();
    const firstUserIdx = merged.findIndex(m => m.role === 'user');
    const prefix = `[System instructions]\n${system}\n\n`;
    if (firstUserIdx >= 0) {
      merged[firstUserIdx] = { role: 'user', content: prefix + merged[firstUserIdx].content };
    } else {
      merged.unshift({ role: 'user', content: prefix.trim() });
    }
    return { system: '', messages: merged };
  }
  return { system, messages: rest };
}

function throwIfProviderError(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return;
  const raw = payload.error;
  if (!raw) return;
  let message = String(raw);
  let code: unknown = null;
  if (raw && typeof raw === 'object') {
    message = 'Error provider tidak dikenal.';
    if ('message' in raw && typeof raw.message === 'string') message = raw.message;
    if ('code' in raw) code = raw.code;
    else if ('status' in raw) code = raw.status;
    if (code == null && 'type' in raw) code = raw.type;
  }
  const status = Number(code);
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    throw new ApiHttpError(status, message, null, code != null ? String(code) : undefined);
  }
  const codeText = String(code || '').toLowerCase();
  if (/rate_limit|overload|too_many|unavailable|timeout|temporarily|server_error|internal_error|bad_gateway/.test(codeText)) {
    throw new ApiHttpError(503, message, null, codeText);
  }
  if (/insufficient_quota|quota_exceeded|billing/.test(codeText)) {
    throw new ApiHttpError(429, message, null, codeText);
  }
  if (/invalid_api_key|authentication|unauthorized|permission_denied/.test(codeText)) {
    throw new ApiHttpError(401, message, null, codeText);
  }
  throw new Error(`Provider AI: ${message}`);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part: unknown) => {
    if (typeof part === 'string') return part;
    if (part && typeof part === 'object') {
      if ('text' in part && typeof part.text === 'string') return part.text;
      if ('content' in part && typeof part.content === 'string') return part.content;
    }
    return '';
  }).join('');
}

async function chatCompletionOpenAI(
  messages: ChatMessage[],
  config: ModelTarget,
  options: ChatCompletionOptions
): Promise<string | StructuredCompletionResult> {
  const url = openAiUrl(config.url);
  const prepared = prepareMessagesForApi(messages, config.params.aiMergeSystemPrompt);

  const apiMessages: {
    role: string;
    content: string;
    tool_call_id?: string;
    name?: string;
    tool_calls?: { id?: string; type: 'function'; function: { name: string; arguments: string } }[];
  }[] = [];
  if (prepared.system) apiMessages.push({ role: 'system', content: prepared.system });
  for (const m of prepared.messages) {
    if (m._toolCallId) {
      apiMessages.push({ role: 'tool', content: m.content, tool_call_id: m._toolCallId, name: m._toolName });
      continue;
    }
    apiMessages.push({
      role: m.role,
      content: m.content,
      tool_calls: m._nativeToolCalls?.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments || {}) },
      })),
    });
  }

  const body: any = {
    model: config.model || 'gpt-4o-mini',
    messages: apiMessages,
    stream: useStreaming(options, config.params),
  };
  applyOpenAIOptions(body, config.model, config.url || '', options.disableThinking, config.params);
  if (body.stream) body.stream_options = { include_usage: true };
  const reasoning = createReasoningTracker(options);
  let usage: TokenUsage | null = null;
  const captureUsage = (raw: unknown) => {
    const next = readTokenUsage(raw);
    if (!next) return;
    usage = next;
    options.onUsage?.(next);
  };
  if (options.tools?.length) {
    body.tools = options.tools.map(t => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    // Stable key per project + model + toolset so OpenAI prompt prefix cache
    // routes consecutive turns of the same session to the same cache bucket.
    let h = 2166136261;
    const seedStr = `${state.currentProjectId || 'global'}:${config.model}:${options.tools.length}:${options.tools[0]?.name || ''}`;
    for (let i = 0; i < seedStr.length; i++) h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619) >>> 0;
    if (/^https:\/\/api\.openai\.com\//i.test(url)) body.prompt_cache_key = `cstl_${h.toString(16)}`;
  }

  return withAiRequest(options, config.params.aiRequestTimeoutMs, async (ctx) => {
    const res = await httpFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.key}`,
        'Accept': 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    if (!res.ok) throw new ApiHttpError(res.status, await res.text(), parseRetryAfterMs(res.headers.get('retry-after')));
    ctx.arm();

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    // A provider asked for non-streaming JSON (stream disabled or ignored).
    if (ct.includes('application/json') && !ct.includes('event-stream')) {
      const data = await res.json();
      throwIfProviderError(data);
      const msg = data.choices?.[0]?.message;
      const rawText = contentText(msg?.content);
      const finish = data.choices?.[0]?.finish_reason ?? null;
      const text = config.params.aiFilterThinkingOutput ? stripThinkingTags(rawText) : rawText;
      const toolCalls = extractOpenAiToolCalls(msg);
      emitToolDeltas(options, toolCalls.map((call, index) => ({
        index,
        id: call.id,
        name: call.name,
        argumentsText: JSON.stringify(call.arguments || {}),
      })));
      captureUsage(data.usage);
      reasoning.addNative(contentText(msg?.reasoning_content ?? msg?.reasoning));
      reasoning.syncTags(rawText);
      warnOnFinish(finish, options, config);
      if (!text.trim() && !toolCalls.length) {
        const refusal = typeof msg?.refusal === 'string' && msg.refusal.trim() ? 'refusal' : null;
        throw makeEmptyResponseError(finish, refusal);
      }
      if (onDeltaSafe(options) && text) options.onDelta!(text, text);
      return wantsStructured(options)
        ? structuredText(text, toolCalls, reasoning.value(), usage, finish)
        : text;
    }

    let full = '';
    let finishReason: string | null = null;
    let refusalReason: string | null = null;
    const toolCallAcc = createOpenAiToolCallAccumulator();
    const onDelta = onDeltaSafe(options);

    await readSseDataLines(res, ctx, (data) => {
      let chunk: any;
      try { chunk = JSON.parse(data); } catch { return; }
      throwIfProviderError(chunk);

      const choice = chunk.choices?.[0];
      const delta = contentText(choice?.delta?.content ?? choice?.message?.content);
      captureUsage(chunk.usage);
      reasoning.addNative(contentText(
        choice?.delta?.reasoning_content ?? choice?.delta?.reasoning
        ?? choice?.message?.reasoning_content ?? choice?.message?.reasoning
      ));
      if (choice?.finish_reason) finishReason = String(choice.finish_reason);
      const nativeDeltas = choice?.delta?.tool_calls ?? choice?.message?.tool_calls;
      toolCallAcc.add(nativeDeltas);
      if (!Array.isArray(nativeDeltas) || !nativeDeltas.length) {
        toolCallAcc.addLegacy(choice?.delta?.function_call ?? choice?.message?.function_call);
      }
      emitToolDeltas(options, toolCallAcc.deltas());
      if (typeof (choice?.delta?.refusal ?? choice?.message?.refusal) === 'string') refusalReason = 'refusal';

      if (delta) {
        full += delta;
        reasoning.syncTags(full);
        if (onDelta) {
          const display = config.params.aiFilterThinkingOutput ? stripThinkingTagsForStream(full) : full;
          options.onDelta!(delta, display);
        }
      }
    });

    warnOnFinish(finishReason, options, config);
    const finalText = config.params.aiFilterThinkingOutput ? stripThinkingTags(full) : full;
    const toolCalls = toolCallAcc.finish();
    if (!finalText.trim() && !toolCalls.length) throw makeEmptyResponseError(finishReason, refusalReason);
    return wantsStructured(options)
      ? structuredText(finalText, toolCalls, reasoning.value(), usage, finishReason)
      : finalText;
  });
}

/** Extract native tool calls from a non-streaming OpenAI response message. */
function extractOpenAiToolCalls(msg: Record<string, unknown> | undefined): ToolCallRequest[] {
  if (!msg) return [];
  const raw = msg.tool_calls;
  const calls: ToolCallRequest[] = Array.isArray(raw) ? raw.map((tc: unknown) => {
    const rec = tc as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const parsed = parseToolArgsChecked(rec.function?.arguments);
    return {
      id: typeof rec.id === 'string' ? rec.id : undefined,
      name: String(rec.function?.name || ''),
      arguments: parsed.args,
      ...(parsed.invalid ? { argumentsInvalid: true } : {}),
    };
  }) : [];
  const legacyFn = msg.function_call as { name?: unknown; arguments?: unknown } | undefined;
  if (legacyFn?.name) {
    const parsed = parseToolArgsChecked(legacyFn.arguments);
    calls.push({
      name: String(legacyFn.name),
      arguments: parsed.args,
      ...(parsed.invalid ? { argumentsInvalid: true } : {}),
    });
  }
  return calls.filter(tc => tc.name);
}

/** Accumulates streamed OpenAI tool_call deltas (name/arguments arrive in pieces). */
function createOpenAiToolCallAccumulator() {
  const parts = new Map<number, { id?: string; name: string; args: string }>();
  return {
    add(deltas: any) {
      if (!Array.isArray(deltas)) return;
      for (const d of deltas) {
        const idx = Number(d?.index) || 0;
        const cur = parts.get(idx) || { name: '', args: '' };
        if (typeof d?.id === 'string') cur.id = d.id;
        if (typeof d?.function?.name === 'string') cur.name += d.function.name;
        if (typeof d?.function?.arguments === 'string') cur.args += d.function.arguments;
        parts.set(idx, cur);
      }
    },
    addLegacy(delta: any) {
      if (!delta) return;
      const cur = parts.get(0) || { name: '', args: '' };
      if (typeof delta.name === 'string') cur.name += delta.name;
      if (typeof delta.arguments === 'string') cur.args += delta.arguments;
      parts.set(0, cur);
    },
    finish(): ToolCallRequest[] {
      return [...parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, p]) => {
          const parsed = parseToolArgsChecked(p.args);
          return { id: p.id, name: p.name, arguments: parsed.args, ...(parsed.invalid ? { argumentsInvalid: true } : {}) };
        })
        .filter(tc => tc.name);
    },
    deltas(): ToolStreamDelta[] {
      return [...parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, part]) => ({ index, id: part.id, name: part.name, argumentsText: part.args }));
    },
  };
}

function parseToolArgsChecked(raw: unknown): { args: Record<string, unknown>; invalid: boolean } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { args: raw as Record<string, unknown>, invalid: false };
  }
  const s = String(raw || '').trim();
  if (!s) return { args: {}, invalid: false };
  try {
    const parsed: unknown = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown>, invalid: false };
    }
    return { args: {}, invalid: true };
  } catch {
    return { args: {}, invalid: true };
  }
}

function onDeltaSafe(options: ChatCompletionOptions): boolean {
  return typeof options.onDelta === 'function';
}

/**
 * A response that parsed but carries no text. Worth retrying on the same key and
 * rotating keys: some gateways intermittently return an empty completion.
 */
const PROVIDER_BLOCK_REASONS: Record<string, true> = {
  CONTENT_FILTER: true,
  REFUSAL: true,
  SAFETY: true,
  RECITATION: true,
  BLOCKLIST: true,
  PROHIBITED_CONTENT: true,
};

function providerBlockReason(value: unknown): string | null {
  const reason = String(value || '').trim().toUpperCase();
  return PROVIDER_BLOCK_REASONS[reason] === true ? reason : null;
}

export class AiEmptyResponseError extends Error {
  readonly emptyResponse = true;
  readonly blockReason: string | null;
  readonly retryable: boolean;

  constructor(readonly finishReason: string | null = null, blockReason: string | null = null) {
    super('Respons AI kosong (tidak ada teks).');
    this.name = 'AiEmptyResponseError';
    this.blockReason = blockReason || providerBlockReason(finishReason);
    this.retryable = this.blockReason === null;
  }
}

function makeEmptyResponseError(
  finishReason: string | null = null,
  blockReason: string | null = null,
): AiEmptyResponseError {
  return new AiEmptyResponseError(finishReason, blockReason);
}

let warnedMissingFinishReason = false;

/**
 * Surfaces truncated or abnormally-ended responses. Warns rather than throws on
 * purpose: a missing marker may just mean the gateway does not emit one, and
 * throwing would break endpoints that currently work.
 */
function warnOnFinish(finish: string | null, options: ChatCompletionOptions, config: ApiConfig): void {
  const model = config.model || '(model tidak diset)';

  if (finish === null) {
    // Report once per session: a gateway that never sends a marker would otherwise
    // add one log line to every request.
    if (!warnedMissingFinishReason) {
      warnedMissingFinishReason = true;
      options.log?.(
        'Provider tidak mengirim penanda selesai',
        `Model: ${model}. Keutuhan respons tidak bisa dipastikan. Kalau hasil terjemahan sering terpotong, periksa koneksi atau gateway-nya.`
      );
    }
    return;
  }
  const normalized = finish.toUpperCase();
  if (normalized === 'LENGTH' || normalized === 'MAX_TOKENS') {
    options.log?.('Respons terpotong karena batas token', `Model: ${model}. Naikkan Max Output Tokens lalu ulangi.`);
  } else if (providerBlockReason(normalized)) {
    options.log?.('Respons diblokir provider', `Model: ${model} | alasan: ${normalized}`);
  }
}

function anthropicMessagesUrl(baseUrl: string): string {
  let url = (baseUrl || '').trim() || 'https://api.anthropic.com/v1/messages';
  if (/\/messages\/?$/.test(url)) return url.replace(/\/$/, '');
  url = url.replace(/\/chat\/completions\/?$/, '');
  url = url.replace(/\/$/, '');
  if (!url.endsWith('/messages')) url += '/messages';
  return url;
}

function extractAnthropicText(data: any): string {
  if (!data) return '';
  if (Array.isArray(data.content)) {
    return data.content
      .filter((p: any) => p && (p.type === 'text' || typeof p.text === 'string'))
      .map((p: any) => p.text || '')
      .join('');
  }
  if (data.choices?.[0]?.message?.content) return contentText(data.choices[0].message.content);
  if (typeof data.completion === 'string') return data.completion;
  return '';
}

async function chatCompletionAnthropic(
  messages: ChatMessage[],
  config: ModelTarget,
  options: ChatCompletionOptions
): Promise<string | StructuredCompletionResult> {
  const url = anthropicMessagesUrl(config.url || '');
  const prepared = prepareMessagesForApi(messages, config.params.aiMergeSystemPrompt);

  type Block = { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
    | { type: 'tool_result'; tool_use_id: string; content: string };
  const anthMessages: { role: 'user' | 'assistant'; content: Block[] }[] = [];
  for (const m of prepared.messages) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const last = anthMessages.at(-1);
    const blocks: Block[] = [];
    if (m._toolCallId) blocks.push({ type: 'tool_result', tool_use_id: m._toolCallId, content: m.content });
    else if (m.content) blocks.push({ type: 'text', text: m.content });
    for (const c of m._nativeToolCalls || []) {
      if (c.id) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
    }
    if (!blocks.length) continue;
    if (last?.role === role) last.content.push(...blocks);
    else anthMessages.push({ role, content: blocks });
  }
  if (anthMessages[0]?.role !== 'user') anthMessages.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] });

  const body: any = {
    model: config.model || 'claude-haiku-4-5-20251001',
    max_tokens: 8192,
    messages: anthMessages,
    stream: useStreaming(options, config.params),
  };
  const nativeAnthropicHost = /^https:\/\/api\.anthropic\.com\//i.test(url);
  if (prepared.system) {
    body.system = nativeAnthropicHost
      ? [{ type: 'text', text: prepared.system, cache_control: { type: 'ephemeral' } }]
      : prepared.system;
  }
  applyAnthropicOptions(body, options.disableThinking, config.params);
  if (options.tools?.length) {
    body.tools = options.tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(nativeAnthropicHost && idx === options.tools!.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  }
  const reasoning = createReasoningTracker(options);
  let usage: TokenUsage | null = null;
  const captureUsage = (raw: unknown) => {
    const next = readTokenUsage(raw);
    if (!next) return;
    if (usage) {
      const inputTokens = next.inputTokens || usage.inputTokens;
      const outputTokens = Math.max(next.outputTokens, usage.outputTokens);
      usage = {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens + (next.reasoningTokens ?? usage.reasoningTokens ?? 0),
        reasoningTokens: next.reasoningTokens ?? usage.reasoningTokens,
        cachedInputTokens: next.cachedInputTokens ?? usage.cachedInputTokens,
        cacheCreationInputTokens: next.cacheCreationInputTokens ?? usage.cacheCreationInputTokens ?? null,
      };
    } else {
      usage = next;
    }
    options.onUsage?.(usage);
  };

  return withAiRequest(options, config.params.aiRequestTimeoutMs, async (ctx) => {
    const res = await httpFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Native Anthropic reads x-api-key; OpenAI-shaped proxies in front of
        // Claude expect Bearer. Sending both keeps either deployment working.
        'x-api-key': config.key,
        'Authorization': `Bearer ${config.key}`,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'Accept': 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    if (!res.ok) throw new ApiHttpError(res.status, await res.text(), parseRetryAfterMs(res.headers.get('retry-after')));
    ctx.arm();

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json') && !ct.includes('event-stream')) {
      const data = await res.json();
      throwIfProviderError(data);
      const rawText = extractAnthropicText(data);
      const text = config.params.aiFilterThinkingOutput ? stripThinkingTags(rawText) : rawText;
      const toolCalls = [...extractAnthropicToolCalls(data), ...extractOpenAiToolCalls(data.choices?.[0]?.message)];
      emitToolDeltas(options, toolCalls.map((call, index) => ({
        index,
        id: call.id,
        name: call.name,
        argumentsText: JSON.stringify(call.arguments || {}),
      })));
      captureUsage(data.usage ?? data.message?.usage);
      const thinkingText = Array.isArray(data.content)
        ? data.content.filter((part: { type?: string }) => part?.type === 'thinking').map((part: { thinking?: string }) => part.thinking || '').join('')
        : '';
      reasoning.addNative(thinkingText + contentText(data.choices?.[0]?.message?.reasoning_content));
      reasoning.syncTags(rawText);
      warnOnFinish(data?.stop_reason ?? null, options, config);
      if (!text.trim() && !toolCalls.length) throw makeEmptyResponseError(data?.stop_reason ?? null);
      if (onDeltaSafe(options) && text) options.onDelta!(text, text);
      return wantsStructured(options)
        ? structuredText(text, toolCalls, reasoning.value(), usage, data?.stop_reason ?? null)
        : text;
    }

    let full = '';
    let finishReason: string | null = null;
    const toolCallAcc = createAnthropicToolCallAccumulator();
    const openAiToolCallAcc = createOpenAiToolCallAccumulator();
    const onDelta = onDeltaSafe(options);

    await readSseDataLines(res, ctx, (data) => {
      let chunk: any;
      try { chunk = JSON.parse(data); } catch { return; }
      throwIfProviderError(chunk);

      const openAiChoice = chunk.choices?.[0];
      captureUsage(chunk.usage ?? chunk.message?.usage);
      reasoning.addNative(contentText(openAiChoice?.delta?.reasoning_content ?? openAiChoice?.message?.reasoning_content));
      if (chunk.type === 'content_block_delta' && chunk.delta?.type === 'thinking_delta') {
        reasoning.addNative(String(chunk.delta.thinking || ''));
      }
      const openAiDeltas = openAiChoice?.delta?.tool_calls ?? openAiChoice?.message?.tool_calls;
      openAiToolCallAcc.add(openAiDeltas);
      if (!Array.isArray(openAiDeltas) || !openAiDeltas.length) {
        openAiToolCallAcc.addLegacy(openAiChoice?.delta?.function_call ?? openAiChoice?.message?.function_call);
      }

      let piece = '';
      if (chunk.type === 'content_block_delta' && chunk.delta?.type === 'text_delta') {
        piece = chunk.delta.text || '';
      } else if (chunk.type === 'content_block_delta' && typeof chunk.delta?.text === 'string') {
        piece = chunk.delta.text;
      } else if (chunk.delta?.text) {
        piece = chunk.delta.text;
      } else if (chunk.choices?.[0]?.delta?.content) {
        piece = chunk.choices[0].delta.content;
      } else if (chunk.choices?.[0]?.message?.content) {
        piece = chunk.choices[0].message.content;
      } else if (Array.isArray(chunk.content)) {
        piece = extractAnthropicText(chunk);
      }

      // input_json_delta streams tool_use arguments in pieces.
      if (chunk.type === 'content_block_delta' && chunk.delta?.type === 'input_json_delta') {
        toolCallAcc.addJson(chunk.delta.partial_json || '');
      }
      if (chunk.type === 'content_block_start' && chunk.content_block?.type === 'tool_use') {
        toolCallAcc.start(Number(chunk.index) || 0, chunk.content_block.id, chunk.content_block.name);
      }
      emitToolDeltas(options, [...toolCallAcc.deltas(), ...openAiToolCallAcc.deltas()]);

      // message_delta carries stop_reason; some proxies use choices[].finish_reason.
      if (chunk.type === 'message_delta' && chunk.delta?.stop_reason) {
        finishReason = String(chunk.delta.stop_reason);
      }
      if (chunk.choices?.[0]?.finish_reason) finishReason = String(chunk.choices[0].finish_reason);

      if (piece) {
        full += piece;
        reasoning.syncTags(full);
        if (onDelta) {
          const display = config.params.aiFilterThinkingOutput ? stripThinkingTagsForStream(full) : full;
          options.onDelta!(piece, display);
        }
      }
    });

    warnOnFinish(finishReason, options, config);
    const finalText = config.params.aiFilterThinkingOutput ? stripThinkingTags(full) : full;
    const toolCalls = [...toolCallAcc.finish(), ...openAiToolCallAcc.finish()];
    if (!finalText.trim() && !toolCalls.length) throw makeEmptyResponseError(finishReason);
    return wantsStructured(options)
      ? structuredText(finalText, toolCalls, reasoning.value(), usage, finishReason)
      : finalText;
  });
}

/** Extract tool_use blocks from a non-streaming Anthropic response. */
function extractAnthropicToolCalls(data: any): ToolCallRequest[] {
  if (!Array.isArray(data?.content)) return [];
  return data.content
    .filter((p: any) => p?.type === 'tool_use' && p?.name)
    .map((p: any) => ({
      id: typeof p.id === 'string' ? p.id : undefined,
      name: String(p.name),
      arguments: (p.input && typeof p.input === 'object') ? p.input : {},
    }));
}

/** Accumulates streamed Anthropic tool_use blocks (input arrives as JSON fragments). */
function createAnthropicToolCallAccumulator() {
  const parts = new Map<number, { id?: string; name: string; json: string }>();
  return {
    start(index: number, id: string | undefined, name: string) {
      parts.set(index, { id, name: String(name || ''), json: '' });
    },
    addJson(fragment: string) {
      // Fragment belongs to the most recently started block.
      const lastIdx = Math.max(-1, ...parts.keys());
      if (lastIdx < 0) return;
      const cur = parts.get(lastIdx)!;
      cur.json += fragment;
    },
    finish(): ToolCallRequest[] {
      return [...parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, p]) => {
          const parsed = parseToolArgsChecked(p.json);
          return { id: p.id, name: p.name, arguments: parsed.args, ...(parsed.invalid ? { argumentsInvalid: true } : {}) };
        })
        .filter(tc => tc.name);
    },
    deltas(): ToolStreamDelta[] {
      return [...parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, part]) => ({ index, id: part.id, name: part.name, argumentsText: part.json }));
    },
  };
}

function appendQueryParams(rawUrl: string, values: Record<string, string>, overwrite = false): string {
  const hashIndex = rawUrl.indexOf('#');
  const hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : '';
  const withoutHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
  const queryIndex = withoutHash.indexOf('?');
  const base = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const params = new URLSearchParams(queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '');
  for (const [key, value] of Object.entries(values)) {
    if (overwrite || !params.has(key)) params.set(key, value);
  }
  const query = params.toString();
  return base + (query ? `?${query}` : '') + hash;
}

function geminiStreamUrl(baseUrl: string, model: string, stream: boolean): string {
  let url = (baseUrl || '').trim();
  if (!url) {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:${stream ? 'streamGenerateContent' : 'generateContent'}`;
  } else if (stream && url.includes(':generateContent')) {
    url = url.replace(':generateContent', ':streamGenerateContent');
  }
  // The API key travels in the `x-goog-api-key` header rather than the query string,
  // so it cannot leak into browser history, proxy logs or error reports. A key the
  // user already embedded in a custom URL is left untouched.
  const qIdx = url.indexOf('?');
  let query = '';
  if (qIdx >= 0) { query = url.slice(qIdx + 1); url = url.slice(0, qIdx); }
  const params = new URLSearchParams(query);
  if (stream && !params.has('alt')) params.set('alt', 'sse');
  return `${url}?${params.toString()}`;
}

function geminiParts(item: any): string {
  const parts: any[] = item?.candidates?.[0]?.content?.parts || [];
  return parts.filter((p: any) => !p.thought).map((p: any) => p.text || '').join('');
}

function geminiThoughtParts(item: {
  candidates?: { content?: { parts?: { thought?: boolean; text?: string }[] } }[];
}): string {
  const parts = item?.candidates?.[0]?.content?.parts || [];
  return parts.filter(part => part.thought).map(part => part.text || '').join('');
}

async function chatCompletionGemini(
  messages: ChatMessage[],
  config: ModelTarget,
  options: ChatCompletionOptions
): Promise<string | StructuredCompletionResult> {
  const model = config.model || 'gemini-1.5-flash';
  const stream = useStreaming(options, config.params);
  const url = geminiStreamUrl(config.url || '', model, stream);

  const prepared = prepareMessagesForApi(messages, config.params.aiMergeSystemPrompt);
  const contents: { role: string; parts: Record<string, unknown>[] }[] = [];
  for (const msg of prepared.messages) {
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const last = contents.at(-1);
    const parts: Record<string, unknown>[] = [];
    if (msg._toolCallId && msg._toolName) parts.push({ functionResponse: { name: msg._toolName, response: { result: msg.content } } });
    else if (msg.content) parts.push({ text: msg.content });
    for (const c of msg._nativeToolCalls || []) parts.push({ functionCall: { name: c.name, args: c.arguments } });
    if (!parts.length) continue;
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  const buildBody = (includeThinking: boolean) => {
    const genConfig: any = {};
    applyGeminiOptions(genConfig, model, includeThinking, options.disableThinking, config.params);
    const body: any = { contents, generationConfig: genConfig };
    if (prepared.system) body.systemInstruction = { parts: [{ text: prepared.system }] };
    if (options.tools?.length) {
      body.tools = [{
        functionDeclarations: options.tools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      }];
    }
    return body;
  };

  const firstBody = buildBody(true);
  // Only worth a retry when a thinking config was attached: with everything left on
  // `default` the field is absent and a 400 must be a different problem.
  const hasThinkingConfig = !!firstBody.generationConfig?.thinkingConfig;

  const post = (ctx: RequestCtx, body: any) => httpFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.key,
      'Accept': 'text/event-stream',
    },
    body: JSON.stringify(body),
    signal: ctx.signal,
  });

  const reasoning = createReasoningTracker(options);
  let usage: TokenUsage | null = null;
  const captureUsage = (raw: unknown) => {
    const next = readTokenUsage(raw);
    if (!next) return;
    usage = next;
    options.onUsage?.(next);
  };

  return withAiRequest(options, config.params.aiRequestTimeoutMs, async (ctx) => {
    let res = await post(ctx, firstBody);

    // Models without thinking support reject `thinkingConfig` with a bare 400
    // INVALID_ARGUMENT that never names the field. Drop it and try once more.
    if (!res.ok && res.status === 400 && hasThinkingConfig) {
      const detail = await res.text();
      options.log?.(
        'Gemini menolak thinkingConfig, mengulang tanpa thinking',
        `Model: ${model} | ${detail.slice(0, 160)}`
      );
      ctx.arm();   // the retry is a fresh request, so it gets a fresh idle budget
      res = await post(ctx, buildBody(false));
    }
    if (!res.ok) throw new ApiHttpError(res.status, await res.text(), parseRetryAfterMs(res.headers.get('retry-after')));
    ctx.arm();

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json') && !ct.includes('event-stream') && !ct.includes('text/plain')) {
      const data = await res.json();
      const chunks = Array.isArray(data) ? data : [data];
      let full = '';
      let finishReason: string | null = null;
      let blockReason: string | null = null;
      const toolCalls: ToolCallRequest[] = [];
      for (const item of chunks) {
        throwIfProviderError(item);
        blockReason = blockReason || providerBlockReason(item?.promptFeedback?.blockReason);
        const piece = geminiParts(item);
        captureUsage(item?.usageMetadata);
        reasoning.addNative(geminiThoughtParts(item));
        if (item?.candidates?.[0]?.finishReason) finishReason = String(item.candidates[0].finishReason);
        toolCalls.push(...extractGeminiToolCalls(item));
        if (piece) {
          full += piece;
          if (onDeltaSafe(options)) {
            const display = config.params.aiFilterThinkingOutput ? stripThinkingTagsForStream(full) : full;
            options.onDelta!(piece, display);
          }
        }
      }
      warnOnFinish(finishReason, options, config);
      reasoning.syncTags(full);
      const finalText = config.params.aiFilterThinkingOutput ? stripThinkingTags(full) : full;
      if (!finalText.trim() && !toolCalls.length) throw makeEmptyResponseError(finishReason, blockReason);
      return wantsStructured(options)
        ? structuredText(finalText, toolCalls, reasoning.value(), usage, finishReason)
        : finalText;
    }

    let full = '';
    let finishReason: string | null = null;
    let blockReason: string | null = null;
    const toolCalls: ToolCallRequest[] = [];
    const onDelta = onDeltaSafe(options);

    await readSseDataLines(res, ctx, (data) => {
      let parsed: any;
      try { parsed = JSON.parse(data); } catch { return; }
      const chunks = Array.isArray(parsed) ? parsed : [parsed];
      for (const chunk of chunks) {
        throwIfProviderError(chunk);
        blockReason = blockReason || providerBlockReason(chunk?.promptFeedback?.blockReason);
        const piece = geminiParts(chunk);
        captureUsage(chunk?.usageMetadata);
        reasoning.addNative(geminiThoughtParts(chunk));
        if (chunk?.candidates?.[0]?.finishReason) finishReason = String(chunk.candidates[0].finishReason);
        const geminiCalls = extractGeminiToolCalls(chunk);
        toolCalls.push(...geminiCalls);
        emitToolDeltas(options, geminiCalls.map((call, index) => ({
          index,
          id: call.id,
          name: call.name,
          argumentsText: JSON.stringify(call.arguments || {}),
        })));
        if (piece) {
          full += piece;
          reasoning.syncTags(full);
          if (onDelta) {
            const display = config.params.aiFilterThinkingOutput ? stripThinkingTagsForStream(full) : full;
            options.onDelta!(piece, display);
          }
        }
      }
    });

    warnOnFinish(finishReason, options, config);
    reasoning.syncTags(full);
    const finalText = config.params.aiFilterThinkingOutput ? stripThinkingTags(full) : full;
    if (!finalText.trim() && !toolCalls.length) throw makeEmptyResponseError(finishReason, blockReason);
    return wantsStructured(options)
      ? structuredText(finalText, toolCalls, reasoning.value(), usage, finishReason)
      : finalText;
  });
}

/** Extract functionCall parts from a Gemini response chunk. */
function extractGeminiToolCalls(item: any): ToolCallRequest[] {
  const parts: any[] = item?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter((p: any) => p?.functionCall?.name)
    .map((p: any) => ({
      name: String(p.functionCall.name),
      arguments: (p.functionCall.args && typeof p.functionCall.args === 'object') ? p.functionCall.args : {},
    }));
}

function requestTicket(config: ModelTarget, messages: ChatMessage[], options: ChatCompletionOptions) {
  const p = config.params;
  return cacheTicket({
    apiType: config.apiType,
    url: config.url,
    model: config.model,
    messages,
    tools: options.tools,
    params: {
      project: state.currentProjectId,
      temperature: p.aiTemperature,
      topP: p.aiTopP,
      maxTokens: p.aiMaxTokens,
      frequencyPenalty: p.aiFrequencyPenalty,
      presencePenalty: p.aiPresencePenalty,
      seed: p.aiSeed,
      reasoningEffort: p.aiReasoningEffort,
      thinkingMode: options.disableThinking ? 'off' : p.aiThinkingMode,
      mergeSystemPrompt: p.aiMergeSystemPrompt,
      filterThinkingOutput: p.aiFilterThinkingOutput,
    },
  });
}

export function getModelTargets(role?: ModelRole): ModelTarget[] {
  const profiles = role && getModelRoleTargets(role).length ? resolveRoleTargets(role, state) : [];
  const base: RequestParameters = {
    aiTemperature: state.aiTemperature, aiTopP: state.aiTopP, aiMaxTokens: state.aiMaxTokens,
    aiFrequencyPenalty: state.aiFrequencyPenalty, aiPresencePenalty: state.aiPresencePenalty, aiSeed: state.aiSeed,
    aiReasoningEffort: state.aiReasoningEffort, aiThinkingMode: state.aiThinkingMode, aiStreaming: state.aiStreaming,
    aiFilterThinkingOutput: state.aiFilterThinkingOutput, aiMergeSystemPrompt: state.aiMergeSystemPrompt,
    aiRpm: state.aiRpm, aiRequestTimeoutMs: state.aiRequestTimeoutMs,
  };
  if (profiles.length) return profiles.map(target => ({ ...target, params: { ...base, ...target.params } }));
  const active = parseBackupKeys();
  const ordered = state.aiKeyStrategy === 'random' ? shuffleArray(active) : active;
  return ordered.map(target => ({ ...target, apiType: state.aiApiType, params: base }));
}

export async function chatCompletion(
  messages: ChatMessage[],
  options: ChatCompletionOptions = {}
): Promise<string> {
  const ordered = getModelTargets(options.role);
  if (!ordered.length) throw new Error('API Key belum diatur.');
  const credentials = ordered.map(target => target.key);

  const maxAttempts = maxAttemptsForKey(options);
  let lastError: unknown = null;
  const scope = options.scope || 'default';
  const startScopeEpoch = currentScopeEpoch(scope);
  const startGlobalEpoch = abortEpoch;
  let requestMessages = messages;
  let requestOptions = options;
  let emptyRecoveryAdded = false;
  const rules = options.translationRules;
  const streamRules = rules ? await import('./stream-rules') : null;
  let ruleRetries = 0;

  for (let i = 0; i < ordered.length; i++) {
    const config = ordered[i];
    if (isScopeCancelled(options.scope, startScopeEpoch, startGlobalEpoch, options)) throw new AiAbortError('user');

    const started = Date.now();
    const ticket = options.disableCache || emptyRecoveryAdded || ruleRetries ? null : await requestTicket(config, messages, options);
    if (ticket) {
      let hit = await getCachedAiCompletion(ticket);
      if (hit && streamRules && !streamRules.validateTranslation(hit.text, rules).ok) hit = null;
      if (isScopeCancelled(options.scope, startScopeEpoch, startGlobalEpoch, options)) throw new AiAbortError('user');
      options.onCache?.({ hit: !!hit, elapsedMs: Date.now() - started });
      if (hit) {
        options.onDelta?.(hit.text, hit.text);
        return (wantsStructured(options) ? hit : hit.text) as string;
      }
    }

    let attempt = 0;
    while (true) {
      if (isScopeCancelled(options.scope, startScopeEpoch, startGlobalEpoch, options)) throw new AiAbortError('user');
      try {
        if (requestOptions.rateLimited) await acquireRequestSlot(requestOptions, config.params.aiRpm);
        if (isScopeCancelled(options.scope, startScopeEpoch, startGlobalEpoch, options)) throw new AiAbortError('user');
        requestOptions.log?.(
          `Mengirim request AI via ${config.apiType}`,
          `Model: ${config.model}${useStreaming(requestOptions, config.params) ? ' | streaming' : ''} | key ${i + 1}/${ordered.length}${attempt > 0 ? ` | percobaan ${attempt + 1}` : ''}`
        );
        const guard = streamRules?.createStreamGuard(rules);
        let guardedLength = 0;
        let wire = ticket ? { ...requestOptions, returnMetadata: true } : requestOptions;
        if (guard) {
          wire = {
            ...wire,
            onDelta: (delta, full) => {
              const visible = stripThinkingTagsForStream(full);
              guard.push(visible.slice(guardedLength));
              guardedLength = visible.length;
              options.onDelta?.(delta, full);
            },
          };
        }
        const completion = config.apiType === 'gemini'
          ? await chatCompletionGemini(requestMessages, config, wire)
          : config.apiType === 'anthropic'
            ? await chatCompletionAnthropic(requestMessages, config, wire)
            : await chatCompletionOpenAI(requestMessages, config, wire);
        if (isScopeCancelled(options.scope, startScopeEpoch, startGlobalEpoch, options)) throw new AiAbortError('user');
        guard?.finish(typeof completion === 'string' ? completion : completion.text);
        if (ticket && typeof completion !== 'string' && !emptyRecoveryAdded && !ruleRetries) {
          putCachedAiCompletion(ticket, completion, credentials);
        }
        return (typeof completion === 'string' || wantsStructured(options) ? completion : completion.text) as string;
      } catch (err: unknown) {
        lastError = err;
        let errText = err instanceof Error ? err.message : String(err);
        for (const key of credentials) errText = errText.replaceAll(key, '[disamarkan]');
        if (err instanceof Error) err.message = errText;
        options.log?.('Request AI gagal', errText);

        if (isScopeCancelled(options.scope, startScopeEpoch, startGlobalEpoch, options)) throw new AiAbortError('user');
        if (err instanceof AiAbortError && err.reason === 'user') throw err;
        if (streamRules && err instanceof streamRules.StreamRuleViolationError) {
          if (ruleRetries >= streamRules.MAX_STREAM_RULE_RETRIES) throw err;
          ruleRetries++;
          requestMessages = [...messages, { role: 'user', content: err.correctiveInstruction }];
          options.onRetry?.({
            attempt: ruleRetries, maxRetries: streamRules.MAX_STREAM_RULE_RETRIES, waitMs: 0,
            reason: errText.slice(0, 160), keyIndex: i + 1, totalKeys: ordered.length, model: config.model,
          });
          continue;
        }

        const e = asErrorLike(err);
        if (e?.emptyResponse && e.retryable !== false && !emptyRecoveryAdded) {
          requestMessages = [...requestMessages, {
            role: 'user',
            content: '[Instruksi sistem internal] Respons sebelumnya tidak memiliki teks jawaban. Jawab permintaan terakhir sekarang, tetap ikuti format output atau tool call yang diminta, dan berikan jawaban final, bukan hanya reasoning.',
          }];
          requestOptions = { ...options, disableThinking: true, disableStreaming: true };
          emptyRecoveryAdded = true;
        }

        if (attempt < maxAttempts - 1 && isTransientError(err)) {
          attempt++;
          const waitMs = backoffDelayMs(attempt, err instanceof ApiHttpError ? err.retryAfterMs : null);
          options.onRetry?.({
            attempt,
            maxRetries: maxAttempts - 1,
            waitMs,
            reason: errText.slice(0, 160),
            keyIndex: i + 1,
            totalKeys: ordered.length,
            model: config.model,
          });
          options.log?.(
            `Menunggu ${(waitMs / 1000).toFixed(1)}s sebelum mencoba lagi`,
            `Gangguan sementara (percobaan ${attempt + 1}/${maxAttempts}): ${errText}`
          );
          if (options.sleep) {
            await options.sleep(waitMs);
            if (isScopeCancelled(options.scope, startScopeEpoch, startGlobalEpoch, options)) throw new AiAbortError('user');
          } else {
            try {
              await abortableDelay(waitMs, startGlobalEpoch, startScopeEpoch, options);
            } catch {
              throw new AiAbortError('user');
            }
          }
          continue;
        }

        if (i < ordered.length - 1 && shouldTryNextKey(err)) {
          const next = ordered[i + 1];
          options.log?.('Mencoba API key/model berikutnya', `Model ${config.model} gagal: ${errText}`);
          options.onFallback?.({
            fromModel: config.model,
            toModel: next.model,
            fromProvider: config.apiType,
            toProvider: next.apiType,
            fromKeyIndex: i + 1,
            toKeyIndex: i + 2,
            reason: errText.slice(0, 160),
          });
          break;
        }
        throw err;
      }
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(lastError ? String(lastError) : 'Semua API key gagal.');
}

/** Wrapper for callers that only have a single prompt string. */
export async function chatCompletionText(
  prompt: string,
  options: ChatCompletionOptions = {}
): Promise<string> {
  return chatCompletion([{ role: 'user', content: prompt }], options);
}

/**
 * Like chatCompletion, but with `options.tools` set the providers' native tool
 * calls are returned instead of being embedded in text. Callers must parse text
 * themselves when tools are unsupported.
 */
export async function chatCompletionStructured(
  messages: ChatMessage[],
  options: ChatCompletionOptions = {}
): Promise<StructuredCompletionResult> {
  // The legacy public signature exposes string only; tool requests already use this internal union.
  const result = await chatCompletion(messages, { ...options, returnMetadata: true }) as unknown as string | StructuredCompletionResult;
  if (result && typeof result === 'object' && Array.isArray(result.toolCalls)) {
    return {
      text: String(result.text ?? ''),
      toolCalls: result.toolCalls,
      reasoning: String(result.reasoning ?? ''),
      usage: result.usage ?? null,
      finishReason: result.finishReason ?? null,
      fromCache: result.fromCache === true,
    };
  }
  return { text: String(result ?? ''), toolCalls: [], reasoning: '', usage: null, finishReason: null, fromCache: false };
}

export { THINKING_TAGS };
