// The project file is portable. IndexedDB covers the interval between a chat
// update and the next debounced project save, without localStorage's small quota.
import type { AgentSessionMeta } from './agent-sessions';

export interface AgentArchive {
  version: 1;
  revision: number;
  activeId: string;
  sessions: (AgentSessionMeta & { data: string })[];
  runs: string;
}

let current: { id: string; archive: AgentArchive; dirty: () => void } | null = null;
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('copastool-agent-history', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('projects');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function recovery(id: string, value?: AgentArchive | null): Promise<AgentArchive | undefined> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openDatabase();
    return await new Promise<AgentArchive | undefined>((resolve, reject) => {
      const tx = db.transaction('projects', value === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('projects');
      const request = value === undefined ? store.get(id) : value ? store.put(value, id) : store.delete(id);
      tx.oncomplete = () => resolve(value === undefined ? request.result : undefined);
      tx.onabort = () => reject(tx.error);
    });
  } catch (error) {
    console.warn('Chat recovery cache unavailable. Project autosave remains enabled.', error);
  }
}

export function activeArchive(id: string | null): AgentArchive | undefined {
  return current?.id === id ? current.archive : undefined;
}

export function updateArchive(id: string | null, patch: Partial<Pick<AgentArchive, 'activeId' | 'sessions' | 'runs'>>): boolean {
  if (!current || current.id !== id) return false;
  const archive = { ...current.archive, ...patch, revision: current.archive.revision + 1 };
  current.archive = archive;
  void recovery(id, archive);
  current.dirty();
  return true;
}

export async function readArchive(id: string, data: any): Promise<AgentArchive | undefined> {
  const saved = data?.agent_sessions;
  const cached = activeArchive(id) ?? await recovery(id);
  if (cached && (!saved || cached.revision >= saved.revision)) return cached;
  if (saved?.version !== 1 || !Array.isArray(saved.sessions)) return;
  const seen = new Set<string>();
  const sessions = saved.sessions.filter((s: any) => {
    if (!s || typeof s.id !== 'string' || !s.id || seen.has(s.id) || typeof s.data !== 'string'
      || typeof s.name !== 'string' || !Number.isFinite(s.updatedAt) || !Number.isFinite(s.messageCount)) return false;
    seen.add(s.id);
    return true;
  });
  return {
    version: 1, revision: Number.isSafeInteger(saved.revision) ? saved.revision : 0,
    activeId: typeof saved.activeId === 'string' ? saved.activeId : '',
    sessions, runs: typeof data.subagent_runs === 'string' ? data.subagent_runs : '[]',
  };
}

export function bindArchive(id: string, archive: AgentArchive, dirty: () => void): void {
  current = { id, archive, dirty };
}

export function archiveFields(archive: AgentArchive) {
  const { runs, ...agent_sessions } = archive;
  return { agent_sessions, subagent_runs: runs };
}

export function releaseArchive(id: string | null): void {
  if (current?.id === id) current = null;
}

/** Only retire the recovery record once this revision is durable on disk.
 * A newer turn can arrive while the project worker serializes the file. */
export async function archiveSaved(id: string, revision: number): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openDatabase();
    const store = db.transaction('projects', 'readwrite').objectStore('projects');
    const request = store.get(id);
    request.onsuccess = () => {
      if (request.result?.revision <= revision) store.delete(id);
    };
  } catch (error) { console.warn('Could not retire saved chat cache', error); }
}

export async function removeArchive(id: string): Promise<void> {
  releaseArchive(id);
  await recovery(id, null);
}
