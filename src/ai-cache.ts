import type { ChatMessage, StructuredCompletionResult, ChatCompletionOptions } from './ai-client';

const MB = 1024 * 1024;
const ENTRY_LIMIT = 512 * 1024;
const SETTINGS = 'cstl_ai_cache_settings';
const FILE = 'ai-response-cache.json';
const defaults = { enabled: true, ttlHours: 168, maxBytes: 32 * MB, maxEntries: 256 };
type Settings = typeof defaults;
interface Entry {
  key: string;
  created: number;
  text: string;
  toolCalls: StructuredCompletionResult['toolCalls'];
  finishReason: string | null;
}
interface CacheRequest {
  apiType: string;
  url: string;
  model: string;
  messages: ChatMessage[];
  tools?: ChatCompletionOptions['tools'];
  params: Record<string, unknown>;
}
interface Ticket { key: string; generation: number }
const entries = new Map<string, { data: string; bytes: number; created: number }>();
const encoder = new TextEncoder();
let bytes = 2;
let hits = 0, misses = 0, evictions = 0;
let generation = 0;
let loading: Promise<void> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let writing = Promise.resolve();

function settingsOf(raw: Partial<Settings>): Settings {
  const bounded = (n: number | undefined, min: number, max: number, fallback: number) =>
    n != null && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  return {
    enabled: raw.enabled !== false,
    ttlHours: bounded(raw.ttlHours, 1, 720, defaults.ttlHours),
    maxEntries: defaults.maxEntries,
    maxBytes: bounded(raw.maxBytes, MB, 512 * MB, defaults.maxBytes),
  };
}
let settings = defaults;
try { settings = settingsOf(JSON.parse(localStorage.getItem(SETTINGS) || '{}')); } catch { /* Private WebView. */ }
export function getAiCacheSettings(): Readonly<Settings> { return settings; }
export function setAiCacheSettings(next: Partial<Settings>): void {
  settings = settingsOf({ ...settings, ...next });
  try { localStorage.setItem(SETTINGS, JSON.stringify(settings)); } catch { /* Session only. */ }
  if (!settings.enabled) generation++;
  if (loading) void loading.then(() => { prune(); scheduleWrite(); });
}

function canonical(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
}

export async function cacheTicket(request: CacheRequest): Promise<Ticket | null> {
  if (!settings.enabled || !globalThis.crypto?.subtle) return null;
  const epoch = generation;
  const { url, messages, ...rest } = request;
  let endpoint = '';
  if (url) {
    try { const u = new URL(url); endpoint = u.origin + u.pathname.replace(/\/+$/, ''); }
    catch { return null; }
  }
  const payload = JSON.stringify({ ...rest, endpoint, messages: messages.filter(m => !m._displayOnly).map(
    ({ role, content, _nativeToolCalls, _toolCallId, _toolName }) => ({ role, content, _nativeToolCalls, _toolCallId, _toolName }),
  ) }, canonical);
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(payload));
  return { key: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join(''), generation: epoch };
}

function remove(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  bytes -= entry.bytes;
  entries.delete(key);
}
function prune(): void {
  const cutoff = Date.now() - settings.ttlHours * 3600000;
  for (const [key, item] of entries) {
    if (item.created <= cutoff || entries.size > settings.maxEntries || bytes > settings.maxBytes) {
      remove(key);
      evictions++;
    }
  }
}
function store(entry: Entry): boolean {
  const data = JSON.stringify(entry);
  if (data.length > ENTRY_LIMIT) return false;
  const size = encoder.encode(data).length + 1;
  if (size > ENTRY_LIMIT) return false;
  remove(entry.key);
  entries.set(entry.key, { data, created: entry.created, bytes: size });
  bytes += size;
  return true;
}

export async function getCachedAiCompletion(ticket: Ticket): Promise<StructuredCompletionResult | null> {
  await loadAiCache();
  if (!settings.enabled || ticket.generation !== generation) return null;
  const item = entries.get(ticket.key);
  if (!item || Date.now() - item.created >= settings.ttlHours * 3600000) {
    if (item) { remove(ticket.key); scheduleWrite(); }
    misses++;
    return null;
  }
  entries.delete(ticket.key);
  entries.set(ticket.key, item);
  hits++;
  const { text, toolCalls, finishReason } = JSON.parse(item.data) as Entry;
  return { text, toolCalls, finishReason, reasoning: '', usage: null, fromCache: true };
}

export function putCachedAiCompletion(ticket: Ticket, result: StructuredCompletionResult, credentials: readonly string[]): void {
  if (!settings.enabled || ticket.generation !== generation) return;
  const { text, toolCalls, finishReason } = result;
  if ((!text.trim() && !toolCalls.length) || toolCalls.some(c => c.argumentsInvalid)) return;
  if (finishReason && !/^(stop|end_turn|tool_calls|function_call|tool_use|stop_sequence)$/i.test(finishReason)) return;
  const output = toolCalls.length ? text + JSON.stringify(toolCalls) : text;
  if (credentials.some(k => k && output.includes(k)) || /(?:\bsk-[\w-]{16,}|\bAIza[\w-]{30,}|\bBearer\s+\S+|(?:api[_-]?key|password|access_token)["']?\s*[:=]\s*\S+)/i.test(output)) return;
  if (store({ key: ticket.key, created: Date.now(), text, toolCalls, finishReason: finishReason ?? null })) {
    prune();
    scheduleWrite();
  }
}

async function directory(create: boolean): Promise<FileSystemDirectoryHandle | undefined> {
  const native = await import('./native-storage');
  const root = native.isTauri() ? native.getTauriNativeRoot() : await navigator.storage?.getDirectory?.();
  return root?.getDirectoryHandle('_cache', { create });
}
export function loadAiCache(): Promise<void> {
  return loading ??= readDisk();
}
async function readDisk(): Promise<void> {
  try {
    const dir = await directory(false);
    if (!dir) return;
    const file = await (await dir.getFileHandle(FILE)).getFile();
    const rows: Entry[] = JSON.parse(await file.text());
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || !/^[a-f0-9]{64}$/.test(row.key) || !Number.isFinite(row.created) || typeof row.text !== 'string'
        || !Array.isArray(row.toolCalls) || row.toolCalls.some(c => !c || typeof c.name !== 'string' || !c.arguments || typeof c.arguments !== 'object')) continue;
      store(row);
    }
    prune();
    if (entries.size !== rows.length) scheduleWrite();
  } catch { /* Missing, unreadable or corrupt files are cache misses. */ }
}
function scheduleWrite(): void {
  if (timer !== undefined) return;
  timer = setTimeout(() => {
    timer = undefined;
    writing = writing.then(async () => {
      const dir = await directory(true);
      if (!dir) return;
      const writer = await (await dir.getFileHandle(FILE, { create: true })).createWritable();
      await writer.write('[' + Array.from(entries.values(), e => e.data).join(',') + ']');
      await writer.close();
    }).catch(() => { /* The in-memory cache still works without disk space. */ });
  }, 800);
}
export async function clearAiCache(): Promise<void> {
  generation++;
  await loadAiCache();
  clearTimeout(timer);
  timer = undefined;
  entries.clear();
  bytes = 2;
  hits = misses = evictions = 0;
  const deletion = writing.then(async () => {
    try { await (await directory(false))?.removeEntry(FILE); }
    catch (e) {
      if ((e as Error).name !== 'NotFoundError' && !/not found|no such file|cannot find/i.test(String(e))) throw e;
    }
  });
  writing = deletion.catch(() => {});
  return deletion;
}
export function computeCacheHitRatePct(input: number, cached: number | null | undefined): number | null {
  return input > 0 && cached != null ? Math.round(Math.min(input, Math.max(0, cached)) / input * 1000) / 10 : null;
}
export function describeAiCacheStats(): string {
  prune();
  const rate = computeCacheHitRatePct(hits + misses, hits);
  return `${settings.enabled ? 'Aktif' : 'Nonaktif'} · ${entries.size}/${settings.maxEntries} respons (${((bytes - 2) / MB).toFixed(2)} MiB) · ${hits} hit, ${misses} miss${rate === null ? '' : ` (${rate}%)`} · ${evictions} terhapus`;
}
