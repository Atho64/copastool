// @module agent-sessions.ts: named chat sessions for the AI Agent. Each project
// can hold multiple conversations; switching saves the active one and loads the
// target. Unnamed legacy chats keep working.

import { state } from './state';
import { t } from './i18n';
import { activeArchive, updateArchive, type AgentArchive } from './agent-history-store';
import type { PlanStep } from './agent-plan';
import type { AgentRunSummary } from './agent-stop';

export interface AgentSessionMeta {
  id: string;
  name: string;
  updatedAt: number;
  messageCount: number;
  createdAt?: number;
  parentId?: string;
  branchFromIndex?: number;
  plan?: PlanStep[];
  stop?: AgentRunSummary | null;
}

type SessionProgress = Pick<AgentSessionMeta, 'plan' | 'stop' | 'parentId' | 'branchFromIndex'>;

const SESSIONS_INDEX_KEY = (projectId: string) => `cstl_agent_sessions_${projectId || 'global'}`;
const SESSION_DATA_KEY = (projectId: string, sessionId: string) => `cstl_agent_chat_${projectId || 'global'}_${sessionId}`;

// Legacy single-slot key (kept for migration).
export function legacyChatKey(projectId: string): string {
  return projectId ? `cstl_agent_chat_${projectId}` : 'cstl_agent_chat_global';
}

const activeKey = (id: string | null) => 'cstl_agent_session_active_' + (id || 'global');

export function getActiveSessionPointer(): string {
  const archive = activeArchive(state.currentProjectId);
  if (archive) return archive.activeId;
  try { return localStorage.getItem(activeKey(state.currentProjectId)) || ''; } catch { return ''; }
}

export function writeSessionPointer(activeId: string): void {
  if (updateArchive(state.currentProjectId, { activeId })) return;
  try { localStorage.setItem(activeKey(state.currentProjectId), activeId); } catch { /* legacy storage */ }
}

function loadIndex(id = state.currentProjectId): AgentSessionMeta[] {
  const archive = activeArchive(id);
  if (archive) return archive.sessions.map(({ data, ...meta }) => meta);
  try {
    const list = JSON.parse(localStorage.getItem(SESSIONS_INDEX_KEY(id)) || '[]');
    return Array.isArray(list) ? list.filter(s => s && typeof s.id === 'string' && typeof s.name === 'string') : [];
  } catch { return []; }
}

/** Adopt named sessions and the original single-slot format on first open. */
export function legacyArchive(id: string, runs: string): AgentArchive {
  const archive: AgentArchive = { version: 1, revision: 0, activeId: '', sessions: [], runs };
  try {
    archive.activeId = localStorage.getItem(activeKey(id)) || '';
    const index = loadIndex(id);
    if (archive.activeId && !index.some(s => s.id === archive.activeId)) {
      index.push({ id: archive.activeId, name: 'Sesi baru', updatedAt: Date.now(), messageCount: 0 });
    }
    for (const meta of index) {
      const data = localStorage.getItem(SESSION_DATA_KEY(id, meta.id));
      if (data) archive.sessions.push({ ...meta, data });
    }
    const data = localStorage.getItem(legacyChatKey(id));
    if (data && !archive.sessions.some(s => s.data === data)) {
      const messages = JSON.parse(data);
      if (Array.isArray(messages) && messages.length) {
        const name = deriveSessionName(messages.find(m => m?.role === 'user')?.content);
        const sessionId = 'legacy-' + id;
        archive.sessions.push({ id: sessionId, name, updatedAt: Date.now(), messageCount: messages.length, data });
        if (!archive.activeId) archive.activeId = sessionId;
      }
    }
  } catch (error) { console.warn('Could not migrate legacy agent history', error); }
  return archive;
}

export function deleteLegacySessions(id: string): void {
  try {
    for (const s of loadIndex(id)) localStorage.removeItem(SESSION_DATA_KEY(id, s.id));
    localStorage.removeItem(SESSIONS_INDEX_KEY(id));
    localStorage.removeItem(legacyChatKey(id));
    localStorage.removeItem(activeKey(id));
  } catch { /* storage unavailable */ }
}

function saveIndex(list: AgentSessionMeta[]): void {
  try {
    localStorage.setItem(SESSIONS_INDEX_KEY(state.currentProjectId), JSON.stringify(list));
  } catch { /* quota, ignore */ }
}

export function listSessions(): AgentSessionMeta[] {
  return loadIndex().sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getSessionMeta(sessionId: string): AgentSessionMeta | undefined {
  return loadIndex().find(s => s.id === sessionId);
}

export function getSessionData(sessionId: string): string | null {
  const archive = activeArchive(state.currentProjectId);
  if (archive) return archive.sessions.find(s => s.id === sessionId)?.data ?? null;
  try {
    return localStorage.getItem(SESSION_DATA_KEY(state.currentProjectId, sessionId));
  } catch { return null; }
}

export function saveSessionData(sessionId: string, data: string): void {
  try {
    localStorage.setItem(SESSION_DATA_KEY(state.currentProjectId, sessionId), data);
  } catch { /* quota, ignore */ }
}

export function deleteSessionData(sessionId: string): void {
  const archive = activeArchive(state.currentProjectId);
  if (archive) {
    updateArchive(state.currentProjectId, { sessions: archive.sessions.filter(s => s.id !== sessionId) });
    return;
  }
  try {
    localStorage.removeItem(SESSION_DATA_KEY(state.currentProjectId, sessionId));
  } catch { /* ignore */ }
  // Also drop the index entry, otherwise a ghost row stays in the list forever.
  try {
    const list = loadIndex().filter(s => s.id !== sessionId);
    saveIndex(list);
  } catch { /* ignore */ }
}

function upsertIndex(sessionId: string, name: string, messageCount: number, progress: SessionProgress): void {
  const list = loadIndex();
  const existing = list.find(s => s.id === sessionId);
  if (existing) {
    if (!existing.name || existing.name === 'Sesi baru') {
      existing.name = name;
    }
    existing.updatedAt = Date.now();
    existing.messageCount = messageCount;
    Object.assign(existing, progress);
  } else {
    const now = Date.now();
    list.push({ id: sessionId, name, updatedAt: now, createdAt: now, messageCount, ...progress });
  }
  saveIndex(list);
}

/** Rename a session without touching its data or timestamp. */
export function renameSession(sessionId: string, newName: string): void {
  const list = loadIndex();
  const s = list.find(x => x.id === sessionId);
  if (!s) return;
  s.name = String(newName || '').trim().slice(0, 60) || s.name;
  const archive = activeArchive(state.currentProjectId);
  if (archive) {
    updateArchive(state.currentProjectId, { sessions: archive.sessions.map(item => item.id === sessionId ? { ...item, name: s.name } : item) });
    return;
  }
  saveIndex(list);
}

export function persistActiveSession(sessionId: string, name: string, serialized: string, messageCount: number, progress: SessionProgress = {}): void {
  const archive = activeArchive(state.currentProjectId);
  if (archive) {
    const existing = archive.sessions.find(s => s.id === sessionId);
    if (existing?.data === serialized && Object.entries(progress).every(([k, v]) =>
      JSON.stringify(existing[k as keyof SessionProgress]) === JSON.stringify(v))) return;
    const now = Date.now();
    const session = {
      ...existing, ...progress, id: sessionId, data: serialized, updatedAt: now, createdAt: existing?.createdAt ?? existing?.updatedAt ?? now, messageCount,
      name: existing?.name && existing.name !== 'Sesi baru' ? existing.name : name,
    };
    updateArchive(state.currentProjectId, { sessions: [...archive.sessions.filter(s => s.id !== sessionId), session] });
    return;
  }
  saveSessionData(sessionId, serialized);
  upsertIndex(sessionId, name, messageCount, progress);
}

/** Auto session name from the first user message. */
export function deriveSessionName(firstUserMessage: string): string {
  const t = String(firstUserMessage || '').trim().replace(/\s+/g, ' ');
  if (!t) return 'Sesi baru';
  return t.length > 32 ? t.slice(0, 30) + '…' : t;
}

export function renderSessionList(
  container: HTMLElement,
  activeId: string,
  callbacks: {
    onSwitch: (id: string) => void;
    onDelete: (id: string) => void;
    onRename: (id: string, newName: string) => void;
  }
): void {
  container.innerHTML = '';
  const sessions = listSessions();
  if (!sessions.length) {
    const empty = document.createElement('div');
    empty.className = 'agent-session-empty';
    // Inside #agentSessionsList, which is data-i18n-skip, so translated here.
    empty.textContent = t('Belum ada sesi tersimpan. Sesi dibuat otomatis saat kamu mengirim pesan pertama.');
    container.appendChild(empty);
    return;
  }
  const children = new Map<string, AgentSessionMeta[]>();
  const ids = new Set(sessions.map(s => s.id));
  for (const s of sessions) {
    const parent = s.parentId && ids.has(s.parentId) ? s.parentId : '';
    const group = children.get(parent);
    if (group) group.push(s);
    else children.set(parent, [s]);
  }
  const visited = new Set<string>();
  function* tree(group: AgentSessionMeta[], depth: number): Generator<{ s: AgentSessionMeta; depth: number }> {
    for (const s of group) {
      if (visited.has(s.id)) continue;
      visited.add(s.id);
      yield { s, depth };
      yield* tree(children.get(s.id) ?? [], depth + 1);
    }
  }
  for (const { s, depth } of tree([...(children.get('') ?? []), ...sessions.filter(s => s.parentId)], 0)) {
    const row = document.createElement('div');
    row.className = 'agent-session-row' + (s.id === activeId ? ' active' : '');
    row.style.marginInlineStart = `${Math.min(depth, 4) * 8}px`;

    const nameBtn = document.createElement('button');
    nameBtn.type = 'button';
    nameBtn.className = 'agent-session-name';
    nameBtn.title = t(s.messageCount === 1 ? '1 pesan, klik untuk buka' : '{n} pesan, klik untuk buka', { n: s.messageCount });
    nameBtn.textContent = (s.parentId ? `${t('Cabang')}: ` : '') + (s.name === 'Sesi baru' ? t(s.name) : s.name);
    if (s.id === activeId) nameBtn.setAttribute('aria-current', 'true');
    nameBtn.addEventListener('click', () => callbacks.onSwitch(s.id));

    const startRename = () => {
      const input = document.createElement('input');
      input.className = 'text-input agent-session-rename';
      input.value = s.name;
      input.maxLength = 60;
      input.setAttribute('aria-label', t('Nama sesi'));
      nameBtn.replaceWith(input);
      input.focus();
      input.select();
      const commit = () => {
        const newName = input.value.trim() || s.name;
        callbacks.onRename(s.id, newName);
      };
      input.addEventListener('blur', commit);
      input.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Enter') { e.preventDefault(); input.blur(); }
        if ((e as KeyboardEvent).key === 'Escape') input.value = s.name;
      });
    };
    nameBtn.addEventListener('dblclick', startRename);

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'icon-btn agent-session-rename-btn';
    renameBtn.title = t('Ganti nama sesi');
    renameBtn.setAttribute('aria-label', t('Ganti nama sesi "{name}"', { name: s.name }));
    renameBtn.innerHTML = '<svg class="lucide-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startRename();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn agent-session-delete';
    delBtn.title = t('Hapus sesi');
    delBtn.textContent = '✕';
    // Two-step confirm: the first click arms the button ("?" style), the second
    // within 3s deletes. Any other click, timeout, or re-render disarms it.
    let armed = false;
    let disarmTimer: ReturnType<typeof setTimeout> | null = null;
    const disarm = () => {
      armed = false;
      delBtn.textContent = '✕';
      delBtn.classList.remove('agent-session-delete-armed');
      delBtn.title = t('Hapus sesi');
      if (disarmTimer) { clearTimeout(disarmTimer); disarmTimer = null; }
    };
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!armed) {
        armed = true;
        delBtn.textContent = '?';
        delBtn.classList.add('agent-session-delete-armed');
        delBtn.title = t('Klik lagi untuk hapus "{name}"', { name: s.name });
        disarmTimer = setTimeout(disarm, 3000);
        return;
      }
      disarm();
      callbacks.onDelete(s.id);
    });
    delBtn.addEventListener('blur', () => { if (armed) disarm(); });

    const meta = document.createElement('span');
    meta.className = 'agent-session-meta';
    const dt = new Date(s.updatedAt);
    meta.textContent = `${t(s.messageCount === 1 ? '1 pesan' : '{n} pesan', { n: s.messageCount })} · ${dt.toLocaleDateString()} ${dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

    const copy = document.createElement('div');
    copy.className = 'agent-session-copy';
    copy.append(nameBtn, meta);
    row.append(copy, renameBtn, delBtn);
    container.appendChild(row);
  }
}
