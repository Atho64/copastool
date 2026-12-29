// @module agent-memory.ts: standalone agent memory store with project-scoped
// persistence in .copas (`agent_memories`), global persistence in localStorage,
// legacy migration, scope-aware CRUD and bounded selective recall.
// No project/state imports and no automatic project saves: callers pass project
// data in and queue autosaves from the returned `needsAutoSave` flags.

import type { AgentMemory, MemoryCategory, MemoryScope } from './types';
export type { AgentMemory, MemoryCategory, MemoryScope } from './types';

export const MEMORY_GLOBAL_KEY = 'cstl_agent_memory_global';
export const AGENT_MEMORY_VERSION = 1;
export const MAX_AGENT_MEMORIES = 50;
export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'style', 'terminology', 'character', 'preference', 'note',
];

const LEGACY_MEMORY_KEY_PREFIX = 'cstl_agent_memory_';

export interface MemoryStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AgentMemoryData {
  version: number;
  items: AgentMemory[];
}

export interface AgentMemoryInitOptions {
  /** Parsed .copas payload. Field presence (`agent_memories` in data) is authoritative. */
  data?: { agent_memories?: unknown } | Record<string, unknown> | null;
  /** Current project ID. Null/undefined loads global memories only. */
  projectId?: string | null;
  /** Additional former project IDs whose legacy localStorage keys may hold memories. */
  legacyProjectIds?: string[];
  /** Injected localStorage-compatible storage (defaults to globalThis.localStorage). */
  storage?: MemoryStorageLike | null;
  now?: number;
}

export interface AgentMemoryInitResult {
  /** Live shared array reference; also kept updated by every CRUD call. */
  memories: AgentMemory[];
  globalCount: number;
  projectCount: number;
  migratedFromLegacy: boolean;
  /** Caller must call queueAutoSave() when true to persist agent_memories into .copas. */
  needsAutoSave: boolean;
}

export interface AgentMemoryUpsertInput {
  key: string;
  value: string;
  category?: string;
  scope?: string;
}

export interface AgentMemoryUpsertOptions {
  storage?: MemoryStorageLike | null;
  now?: number;
  /** Previous key when the UI renames an existing entry (prevents leaving a duplicate). */
  originalKey?: string;
  /** Previous scope when the UI moves an entry between global and project. */
  originalScope?: MemoryScope;
}

export interface AgentMemoryMutationResult {
  ok: boolean;
  changed: boolean;
  message: string;
  scope?: MemoryScope;
  /** True when project-scope items changed and queueAutoSave() should run. */
  needsAutoSave: boolean;
  item?: AgentMemory;
  /** Set when in-memory CRUD succeeded but localStorage rejected the global write. */
  storageError?: string;
}

export interface AgentMemoryRecallContext {
  userMessage?: string;
  speakerNames?: string[];
  characterNames?: string[];
  activeFile?: string | null;
  fileNames?: string[];
  /** Preferred categories: boosts score only after another match signal exists. */
  categories?: MemoryCategory[];
  /** Extra matching text (for example batch source/target lines). */
  texts?: string[];
}

export interface AgentMemoryRecallOptions {
  maxItems?: number;
  maxChars?: number;
  scope?: MemoryScope;
  minScore?: number;
}

export interface AiCheckMemoryLineLike {
  name?: string | null;
  trans_name?: string | null;
  file?: string | null;
  message?: string | null;
  trans_message?: string | null;
}

const liveMemories: AgentMemory[] = [];
let activeProjectId: string | null = null;

function defaultStorage(): MemoryStorageLike | null {
  try {
    const g = globalThis as Record<string, unknown>;
    return 'localStorage' in g && g.localStorage ? g.localStorage as MemoryStorageLike : null;
  } catch {
    return null;
  }
}

function storageGet(storage: MemoryStorageLike | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(storage: MemoryStorageLike | null, key: string, value: string): string | undefined {
  try {
    if (!storage) throw new Error('localStorage tidak tersedia.');
    storage.setItem(key, value);
    return undefined;
  } catch (err) {
    console.warn('Gagal menyimpan agent memory:', err);
    if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string') return err.message;
    return String(err || 'Gagal menyimpan agent memory.');
  }
}

function parseJsonArray(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function finiteTime(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function normalizeCategory(raw: unknown): MemoryCategory {
  const cat = String(raw || 'note').toLowerCase().trim() as MemoryCategory;
  return (MEMORY_CATEGORIES as readonly string[]).includes(cat) ? cat : 'note';
}

function normalizeScope(raw: unknown): MemoryScope {
  return String(raw || '').trim().toLowerCase() === 'global' ? 'global' : 'project';
}

/** Sanitizes stored items to one scope and deduplicates by key (newest updated wins). */
function sanitizeItems(raw: unknown, scope: MemoryScope, now: number): AgentMemory[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, AgentMemory>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const key = String(r.key ?? '').trim();
    const value = String(r.value ?? '').trim();
    if (!key || !value) continue;
    const updated = finiteTime(r.updated, finiteTime(r.created, now));
    const created = finiteTime(r.created, updated);
    const item: AgentMemory = { key, value, category: normalizeCategory(r.category), scope, created, updated };
    const prev = byKey.get(key);
    if (!prev || item.updated > prev.updated) byKey.set(key, item);
  }
  return [...byKey.values()];
}

function mergeProjectLists(base: AgentMemory[], incoming: AgentMemory[]): AgentMemory[] {
  const out = base.map(m => ({ ...m }));
  const indexByKey = new Map(out.map((m, i) => [m.key, i] as const));
  for (const item of incoming) {
    const idx = indexByKey.get(item.key);
    if (idx === undefined) {
      indexByKey.set(item.key, out.length);
      out.push({ ...item, scope: 'project' });
    } else if (item.updated > out[idx].updated) {
      out[idx] = { ...item, scope: 'project' };
    }
  }
  return out;
}

function replaceLiveMemories(next: AgentMemory[]): void {
  liveMemories.splice(0, liveMemories.length, ...next);
}

function persistGlobalItems(storage: MemoryStorageLike | null): string | undefined {
  const globalItems = liveMemories.filter(m => m.scope === 'global').map(m => ({ ...m }));
  return storageSet(storage, MEMORY_GLOBAL_KEY, JSON.stringify(globalItems));
}

/**
 * Initializes global + project memories. When `data.agent_memories` exists (even
 * with empty items), it is authoritative and legacy localStorage is never merged,
 * so deletions cannot resurrect. Project data is kept independent of projectId,
 * so snapshots/reloads under a new project ID preserve project memories.
 */
export function initAgentMemories(options: AgentMemoryInitOptions = {}): AgentMemoryInitResult {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const now = options.now ?? Date.now();
  const projectId = options.projectId ? String(options.projectId) : null;
  activeProjectId = projectId;

  const globalItems = sanitizeItems(parseJsonArray(storageGet(storage, MEMORY_GLOBAL_KEY)), 'global', now);
  const dataObj = options.data && typeof options.data === 'object'
    ? options.data as Record<string, unknown>
    : null;
  const hasField = !!dataObj && dataObj.agent_memories !== undefined && dataObj.agent_memories !== null;

  let projectItems: AgentMemory[] = [];
  let migratedFromLegacy = false;
  let needsAutoSave = false;

  if (projectId) {
    if (hasField) {
      const field = dataObj!.agent_memories;
      const items = field && typeof field === 'object' && 'items' in field
        ? field.items
        : [];
      projectItems = sanitizeItems(items, 'project', now);
    } else {
      for (const id of new Set([projectId, ...(options.legacyProjectIds || [])])) {
        const legacy = sanitizeItems(parseJsonArray(storageGet(storage, LEGACY_MEMORY_KEY_PREFIX + id)), 'project', now);
        projectItems = mergeProjectLists(projectItems, legacy);
      }
      // Only the saved .copas field is a migration marker; a failed save can retry.
      migratedFromLegacy = needsAutoSave = projectItems.length > 0;
    }
  }

  replaceLiveMemories([...globalItems, ...projectItems]);
  return {
    memories: liveMemories,
    globalCount: globalItems.length,
    projectCount: projectItems.length,
    migratedFromLegacy,
    needsAutoSave,
  };
}

/** Live array suitable for `state.agentMemories` (CRUD mutates it in place). */
export function getAgentMemories(): AgentMemory[] {
  return liveMemories;
}

export function getAgentMemoryProjectId(): string | null {
  return activeProjectId;
}

/** Top-level `.copas` field value: only project-scope items, deep-copied. */
export function buildAgentMemorySnapshot(): AgentMemoryData {
  return {
    version: AGENT_MEMORY_VERSION,
    items: liveMemories.filter(m => m.scope === 'project').map(m => ({ ...m })),
  };
}

export function upsertAgentMemory(
  input: AgentMemoryUpsertInput,
  options: AgentMemoryUpsertOptions = {},
): AgentMemoryMutationResult {
  const k = String(input?.key || '').trim();
  if (!k) return { ok: false, changed: false, needsAutoSave: false, message: 'Error: key tidak boleh kosong.' };
  const v = String(input?.value || '').trim();
  if (!v) return { ok: false, changed: false, needsAutoSave: false, message: 'Error: value tidak boleh kosong.' };
  const rawCat = String(input?.category || 'note').toLowerCase().trim();
  if (!(MEMORY_CATEGORIES as readonly string[]).includes(rawCat)) {
    return {
      ok: false,
      changed: false,
      needsAutoSave: false,
      message: `Error: category tidak valid: "${input?.category}". Pilihan: ${MEMORY_CATEGORIES.join(', ')}.`,
    };
  }
  const cat = rawCat as MemoryCategory;
  const scope = normalizeScope(input?.scope || 'project');
  const now = options.now ?? Date.now();
  const storage = options.storage !== undefined ? options.storage : defaultStorage();

  let targetIdx = liveMemories.findIndex(m => m.key === k && m.scope === scope);
  let removeIdx = -1;
  if (options.originalKey !== undefined) {
    const origKey = String(options.originalKey).trim();
    const origScope = options.originalScope === 'global' || options.originalScope === 'project'
      ? options.originalScope
      : undefined;
    if (origKey && (origKey !== k || (origScope && origScope !== scope))) {
      removeIdx = liveMemories.findIndex(m => m.key === origKey && (origScope ? m.scope === origScope : m.scope === scope));
      if (removeIdx === targetIdx) removeIdx = -1;
    }
  }

  if (targetIdx < 0 && removeIdx < 0 && liveMemories.length >= MAX_AGENT_MEMORIES) {
    return {
      ok: false,
      changed: false,
      needsAutoSave: false,
      message: `Error: batas maksimum memori tercapai (${MAX_AGENT_MEMORIES}). Hapus memori lama dengan deleteMemory().`,
    };
  }

  let removedScope: MemoryScope | undefined;
  if (removeIdx >= 0) {
    removedScope = liveMemories[removeIdx].scope;
    liveMemories.splice(removeIdx, 1);
    if (removeIdx < targetIdx) targetIdx--;
  }

  let item: AgentMemory;
  if (targetIdx >= 0) {
    const existing = liveMemories[targetIdx];
    existing.value = v;
    existing.category = cat;
    existing.updated = now;
    item = existing;
  } else {
    item = { key: k, value: v, category: cat, scope, created: now, updated: now };
    liveMemories.push(item);
  }

  let storageError: string | undefined;
  if (scope === 'global' || removedScope === 'global') {
    storageError = persistGlobalItems(storage);
  }

  return {
    ok: true,
    changed: true,
    message: `Memori "${k}" berhasil disimpan (${scope}/${cat}).`,
    scope,
    needsAutoSave: scope === 'project' || removedScope === 'project',
    item: { ...item },
    ...(storageError ? { storageError } : {}),
  };
}

export function deleteAgentMemory(
  key: string,
  scope?: MemoryScope | string | null,
  options: { storage?: MemoryStorageLike | null } = {},
): AgentMemoryMutationResult {
  const k = String(key || '').trim();
  if (!k) return { ok: false, changed: false, needsAutoSave: false, message: 'Error: key tidak boleh kosong.' };
  const exactScope = scope === 'global' || scope === 'project' ? scope : undefined;
  const idx = liveMemories.findIndex(m => m.key === k && (exactScope ? m.scope === exactScope : true));
  if (idx < 0) {
    return { ok: false, changed: false, needsAutoSave: false, message: `Error: memori "${k}" tidak ditemukan.` };
  }
  const [removed] = liveMemories.splice(idx, 1);
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const storageError = removed.scope === 'global'
    ? persistGlobalItems(storage)
    : undefined;
  return {
    ok: true,
    changed: true,
    message: `Memori "${k}" berhasil dihapus.`,
    scope: removed.scope,
    needsAutoSave: removed.scope === 'project',
    item: { ...removed },
    ...(storageError ? { storageError } : {}),
  };
}

/** Tool-compatible `getMemory(category?)` text (returns all matching, not recall). */
export function getMemoryText(category?: string): string {
  let mems = liveMemories;
  if (category) {
    const cat = String(category).toLowerCase().trim();
    mems = mems.filter(m => m.category === cat);
  }
  if (!mems.length) return 'Tidak ada memori yang tersimpan.';
  const lines = ['=== MEMORI AI AGENT ==='];
  for (const m of mems) lines.push(`[${m.scope}/${m.category}] ${m.key}: ${m.value}`);
  return lines.join('\n');
}

export function listMemoryText(): string {
  return getMemoryText();
}

export function saveMemoryText(
  key: string,
  value: string,
  category: string,
  scope?: string,
  options: { storage?: MemoryStorageLike | null; now?: number } = {},
): string {
  return upsertAgentMemory({ key, value, category, scope }, options).message;
}

export function deleteMemoryText(
  key: string,
  scope?: string,
  options: { storage?: MemoryStorageLike | null } = {},
): string {
  return deleteAgentMemory(key, scope, options).message;
}

// ---------------------------------------------------------------------------
// Selective recall
// ---------------------------------------------------------------------------

const STOPWORDS: Record<string, true> = {
  yang: true, dan: true, di: true, ke: true, dari: true, untuk: true, dengan: true,
  pada: true, ini: true, itu: true, atau: true, tolong: true, bisa: true,
  the: true, and: true, for: true, with: true, please: true,
};

const CATEGORY_KEYWORDS: Record<MemoryCategory, string[]> = {
  style: ['gaya bahasa', 'gaya bicara', 'style', 'panggilan', 'sopan', 'formal'],
  terminology: ['terminologi', 'terminology', 'istilah', 'glosarium', 'glossary'],
  character: ['karakter', 'character', 'nama tokoh', 'tokoh'],
  preference: ['preferensi', 'preference'],
  note: ['catatan', 'lore', 'tone', 'alur cerita'],
};

function isCjk(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(text);
}

function tokenize(text: string): string[] {
  const lower = String(text || '').toLowerCase();
  const out = new Set<string>();
  for (const match of lower.matchAll(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]+/g)) {
    const run = match[0];
    if (run.length >= 2) {
      out.add(run);
      for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
    }
  }
  for (const match of lower.matchAll(/[a-z0-9_]+/g)) {
    const token = match[0];
    if (token.length >= 2 && !STOPWORDS[token]) out.add(token);
    for (const part of token.split('_')) {
      if (part.length >= 2 && part !== token && !STOPWORDS[part]) out.add(part);
    }
  }
  return [...out];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasPhrase(haystackLower: string, needleLower: string): boolean {
  if (!needleLower) return false;
  if (/^[a-z0-9_]+(?: [a-z0-9_]+)*$/.test(needleLower)) {
    return new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(needleLower)}(?:$|[^a-z0-9_])`).test(haystackLower);
  }
  return haystackLower.includes(needleLower);
}

function fileBaseName(file: string): string {
  return String(file || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').trim().toLowerCase();
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function scoreMemories(
  context: AgentMemoryRecallContext,
  options: AgentMemoryRecallOptions,
): AgentMemory[] {
  const minScore = Number.isFinite(Number(options.minScore)) ? Number(options.minScore) : 1;
  const queryLower = String(context.userMessage || '').toLowerCase();
  const allTextLower = [
    queryLower,
    context.activeFile || '',
    ...(context.fileNames || []),
    ...(context.texts || []).map(t => String(t || '').toLowerCase()),
  ].join('\n');
  const queryTokens = tokenize(allTextLower).slice(0, 500);

  const speakerNames = [...(context.speakerNames || []), ...(context.characterNames || [])]
    .map(n => String(n || '').trim().toLowerCase())
    .filter(n => n.length >= 2 || (n.length === 1 && isCjk(n)));
  const uniqueSpeakers = [...new Set(speakerNames)];

  const bases = [context.activeFile || '', ...(context.fileNames || [])]
    .map(fileBaseName)
    .filter(b => b.length >= 3);
  const uniqueBases = [...new Set(bases)];
  const preferredCats = new Set(context.categories || []);

  const scored: Array<{ item: AgentMemory; score: number }> = [];
  for (const item of liveMemories) {
    if (options.scope && item.scope !== options.scope) continue;
    const keyLower = item.key.toLowerCase();
    const valueLower = item.value.toLowerCase();
    const keyTokens = new Set(tokenize(item.key));
    const valueTokens = new Set(tokenize(item.value));
    let score = 0;
    let matched = false;

    if (keyLower.length >= 3 && hasPhrase(queryLower, keyLower)) {
      score += 12;
      matched = true;
    }
    for (const t of queryTokens) {
      if (keyTokens.has(t) || (isCjk(t) && t.length >= 2 && keyLower.includes(t))) {
        score += 5;
        matched = true;
      } else if (valueTokens.has(t) || (isCjk(t) && t.length >= 2 && valueLower.includes(t))) {
        score += 2;
        matched = true;
      }
    }
    for (const name of uniqueSpeakers) {
      if (hasPhrase(keyLower, name)) {
        score += 14;
        matched = true;
      } else if (hasPhrase(valueLower, name)) {
        score += 8;
        matched = true;
      }
    }
    for (const base of uniqueBases) {
      if (hasPhrase(keyLower, base) || hasPhrase(valueLower, base)) {
        score += 8;
        matched = true;
      }
    }
    if (queryLower) {
      for (const keyword of CATEGORY_KEYWORDS[item.category]) {
        if (queryLower.includes(keyword)) {
          score += 4;
          matched = true;
          break;
        }
      }
    }
    if (!matched) continue;
    if (preferredCats.has(item.category)) score += 3;
    if (score >= minScore) scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score || b.item.updated - a.item.updated || a.item.key.localeCompare(b.item.key));
  const maxItems = clampInt(options.maxItems, 8, 0, MAX_AGENT_MEMORIES);
  return scored.slice(0, maxItems).map(s => s.item);
}

/** Relevant memories sorted by score (capped by `maxItems`, default 8). */
export function selectAgentMemories(
  context: AgentMemoryRecallContext = {},
  options: AgentMemoryRecallOptions = {},
): AgentMemory[] {
  return scoreMemories(context, options).map(m => ({ ...m }));
}

function recallLine(m: AgentMemory): string {
  return `- [${m.category}] ${m.key}: ${m.value}`;
}

/** Bounded prompt block (both maxItems and maxChars). Empty string when no match. */
export function buildAgentMemoryRecallBlock(
  context: AgentMemoryRecallContext = {},
  options: AgentMemoryRecallOptions = {},
): string {
  const maxChars = clampInt(options.maxChars, 1600, 0, 50000);
  if (maxChars <= 0) return '';
  const chosen = scoreMemories(context, options);
  if (!chosen.length) return '';

  const header = 'MEMORI RELEVAN (dipilih otomatis untuk giliran ini):';
  let out = header;
  const groups: Array<{ label: string; items: AgentMemory[] }> = [
    { label: 'MEMORI PENGGUNA (Global, berlaku untuk semua proyek):', items: chosen.filter(m => m.scope === 'global') },
    { label: 'MEMORI PROYEK INI:', items: chosen.filter(m => m.scope === 'project') },
  ];

  for (const group of groups) {
    if (!group.items.length) continue;
    const labelChunk = `\n${group.label}`;
    let groupOut = '';
    for (const item of group.items) {
      const lineChunk = `\n${recallLine(item)}`;
      if (out.length + labelChunk.length + groupOut.length + lineChunk.length <= maxChars) {
        groupOut += lineChunk;
      } else {
        // Fit a truncated first line rather than dropping a strong match silently.
        const avail = maxChars - (out.length + labelChunk.length + groupOut.length);
        if (!groupOut && avail >= 24) {
          groupOut += '\n' + recallLine(item).slice(0, avail - 1 - 3) + '...';
        }
        break;
      }
    }
    if (groupOut) out += labelChunk + groupOut;
  }

  return out.length > header.length ? out.slice(0, maxChars) : '';
}

export function withAgentMemoryRecall<T extends { role: string; content: string }>(
  messages: T[],
  context: AgentMemoryRecallContext = {},
  options: AgentMemoryRecallOptions = {},
): Array<T | { role: 'system'; content: string }> {
  const block = buildAgentMemoryRecallBlock(context, options);
  return block ? [...messages, { role: 'system', content: block }] : messages;
}

/** AI Check subset scored against batch speaker names, files and sample text. */
export function buildAiCheckAgentMemoryRecall(
  lines: readonly AiCheckMemoryLineLike[],
  options: AgentMemoryRecallOptions = {},
): string {
  const speakers: string[] = [];
  const files: string[] = [];
  const texts: string[] = [];
  for (const line of lines.slice(0, 60)) {
    for (const raw of [line.trans_name, line.name]) {
      const name = String(raw || '').trim();
      if (name && !speakers.includes(name)) speakers.push(name);
    }
    const file = String(line.file || '').trim();
    if (file && !files.includes(file)) files.push(file);
    if (line.message) texts.push(String(line.message));
    if (line.trans_message) texts.push(String(line.trans_message));
  }
  return buildAgentMemoryRecallBlock(
    {
      userMessage: speakers.join(' '),
      speakerNames: speakers,
      fileNames: files,
      texts,
      categories: ['character', 'style', 'terminology', 'preference'],
    },
    { maxItems: 10, maxChars: 1800, ...options },
  );
}
