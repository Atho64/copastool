// @module storage-worker.ts: main-thread client for storage-worker.worker.ts. Keeps
// JSON.stringify / JSON.parse of whole projects off the UI thread so autosave,
// project open, and back-to-dashboard do not jank the interface.

import { projectSummary } from './project-summary';
import type { TauriFileHandle } from './native-storage';
import type { Line } from './types';

let worker: Worker | null = null;
let seq = 0;
let disabled = false;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; lines?: Line[] }>();
class WorkerDataError extends Error {}

function getWorker(): Worker | null {
  if (disabled) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./storage-worker.worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', (e: MessageEvent<any>) => {
      const { id, ok, text, data, error, batch, batchedLineCount } = e.data || {};
      const p = pending.get(id);
      if (!p) return;
      if (batch) {
        (p.lines ??= []).push(...batch);
        return;
      }
      pending.delete(id);
      if (ok) {
        if (batchedLineCount !== undefined) {
          // Never expose a partial project to the editor or to autosave.
          if (p.lines?.length !== batchedLineCount) {
            p.reject(new Error('Incomplete project from storage worker'));
            return;
          }
          data.lines = p.lines;
        }
        p.resolve({ text, data });
      } else p.reject(new WorkerDataError(error || 'Worker error'));
    });
    const disableWorker = (e: Event) => {
      console.warn('[StorageWorker] worker error, falling back to main thread:', e);
      disabled = true;
      const failedWorker = worker;
      worker = null;
      failedWorker?.terminate();
      for (const [, p] of pending) p.reject(new Error('worker-disabled'));
      pending.clear();
    };
    worker.addEventListener('error', disableWorker);
    worker.addEventListener('messageerror', disableWorker);
    return worker;
  } catch (err) {
    console.warn('[StorageWorker] unavailable, falling back to main thread:', err);
    disabled = true;
    return null;
  }
}

function run(op: 'stringify' | 'parse' | 'parse-json-entries' | 'export-json-lines', payload: {
  payload?: unknown;
  text?: string;
  bytes?: ArrayBuffer;
  summary?: boolean;
  normalize?: boolean;
  fileName?: string;
  startLineNum?: number;
  disableEmptyLineValidation?: boolean;
}): Promise<{ text?: string; data?: any }> {
  const w = getWorker();
  if (!w) return Promise.reject(new Error('worker-disabled'));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      w.postMessage({ id, op, ...payload }, payload.bytes ? [payload.bytes] : []);
    } catch (err: any) {
      // e.g. DataCloneError; the caller falls back to the synchronous path.
      pending.delete(id);
      reject(new Error(String(err?.message || err)));
    }
  });
}

/** Transfer file bytes into the worker. A native string response would first
 * escape the entire JSON document and decode it again on the WebView thread. */
export async function parseStoredProject(file: File | TauriFileHandle, mode: 'open' | 'summary' | 'raw'): Promise<any> {
  const normalize = mode === 'open';
  const summary = mode === 'summary';
  if (getWorker()) {
    try {
      const bytes = 'readBytes' in file ? await file.readBytes() : await file.arrayBuffer();
      return (await run('parse', { bytes, normalize, summary })).data;
    } catch (err) {
      // Bad JSON is a data error. Retrying a damaged project on the UI thread
      // just doubles the work. Only retry a failed bridge or worker transport.
      if (err instanceof WorkerDataError) throw err;
    }
  }
  // A transferred buffer may be detached after a worker failure.
  const text = 'readText' in file ? await file.readText() : await file.text();
  const data = await parseAsync(text, normalize);
  if (summary) return data && typeof data === 'object' ? projectSummary(data) : null;
  return data;
}

/** JSON.stringify off the main thread; sync fallback if the worker is unavailable. */
export async function stringifyAsync(data: unknown): Promise<string> {
  try {
    const res = await run('stringify', { payload: data });
    return res.text as string;
  } catch (err: any) {
    // WebView builds without a worker still work via the synchronous path;
    // normal Android builds use the worker.
    return JSON.stringify(data);
  }
}

/**
 * JSON.parse off the main thread. With `normalizeLines`, `lines` is passed through
 * normalizeLineDict in the worker and flagged `__linesNormalized` so callers skip
 * the main-thread mapping.
 */
export async function parseAsync(text: string, normalizeLines = false): Promise<any> {
  try {
    const res = await run('parse', { text, normalize: normalizeLines });
    return res.data;
  } catch (err: any) {
    const data = JSON.parse(text);
    if (normalizeLines && data && typeof data === 'object' && Array.isArray(data.lines)) {
      const { normalizeLineDict } = await import('./state');
      data.lines = data.lines.map((l: unknown) => normalizeLineDict(l));
      data.__linesNormalized = true;
    }
    return data;
  }
}

function parseJsonEntriesFallback(text: string, fileName: string, startLineNum: number): any[] {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error(`File ${fileName} bukan array JSON.`);
  let lineNum = startLineNum;
  return rows.filter((entry: any) => entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'message'))
    .map((entry: any) => ({
      line_num: lineNum++,
      file: fileName,
      name: entry.name == null ? null : String(entry.name).replace(/\r?\n/g, '\\n').trim(),
      message: String(entry.message ?? '').replace(/\r?\n/g, '\\n').trim(),
      trans_name: null,
      trans_message: null,
      is_translated: false,
    }));
}

/** Parse and project imported JSON rows in the worker, avoiding a large
 * JSON.parse + mapping pass on Android's UI thread. */
export async function parseJsonEntriesAsync(text: string, fileName: string, startLineNum: number): Promise<any[]> {
  try {
    const res = await run('parse-json-entries', { text, fileName, startLineNum });
    return res.data as any[];
  } catch (_) { return parseJsonEntriesFallback(text, fileName, startLineNum); }
}

function stringifyExportLinesFallback(lines: any[], disableEmptyLineValidation: boolean): string {
  const rows = lines.map((line: any) => {
    const translated = !!line.is_translated && (disableEmptyLineValidation || !!String(line.trans_message || '').trim());
    const entry: any = {};
    entry.name = translated
      ? (String(line.trans_name || line.name || '').replace(/^\[\?\]\s*/, '') || line.name)
      : line.name;
    entry.message = translated
      ? String(line.trans_message || '').replace(/^\[\?\]\s*/, '')
      : line.message;
    if (entry.name) entry.name = String(entry.name).replace(/\\n/g, '\n');
    else delete entry.name;
    if (entry.message) entry.message = String(entry.message).replace(/\\n/g, '\n');
    return entry;
  });
  return JSON.stringify(rows, null, 2);
}

/** Convert project lines to the compact export JSON representation off-thread. */
export async function stringifyExportLinesAsync(lines: unknown[], disableEmptyLineValidation: boolean): Promise<string> {
  try {
    const res = await run('export-json-lines', { payload: lines, disableEmptyLineValidation });
    return res.text as string;
  } catch (_) { return stringifyExportLinesFallback(lines, disableEmptyLineValidation); }
}
