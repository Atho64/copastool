// @module native-backend.ts: typed bridge to CopasTool's native Rust Tauri
// commands. Every caller checks `isTauri()` (or catches null) and keeps its JS
// implementation as fallback for browser/PWA and Node unit test environments.

import { isTauri } from './native-storage';
import type { Line, QaMatch } from './types';

type InvokeFn = <T = any>(cmd: string, args?: Record<string, any>) => Promise<T>;

let cachedInvoke: InvokeFn | null = null;

async function getInvoke(): Promise<InvokeFn | null> {
  if (cachedInvoke) return cachedInvoke;
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    cachedInvoke = invoke;
    return cachedInvoke;
  } catch (err) {
    console.warn('[NativeBackend] Failed to load Tauri invoke:', err);
    return null;
  }
}

const B64_CHUNK = 0x8000;

export function u8ToBase64Chunked(u8: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < u8.length; i += B64_CHUNK) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + B64_CHUNK) as unknown as number[]);
  }
  return btoa(bin);
}

export function ipcResponseToUint8Array(data: unknown): Uint8Array<ArrayBuffer> {
  if (data instanceof Uint8Array) return data as Uint8Array<ArrayBuffer>;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(data as number[]);
  return new Uint8Array(0);
}

// ---------------------------------------------------------------------------
// 1. Project Store, Dashboard Scan, Repair & Native ZIP
// ---------------------------------------------------------------------------

export interface NativeProjectMetaEntry {
  id: string;
  name: string;
  updatedAt: number;
  fileCount: number;
  lineCount: number;
  totalLines: number;
  translatedLines: number;
  projectType?: string | null;
  customParserId?: string | null;
  corrupt?: boolean;
}

export interface NativeScanProjectsMetaResult {
  disk_ids: string[];
  entries: NativeProjectMetaEntry[];
}

export async function nativeScanProjectsMeta(
  skipIds: string[],
): Promise<NativeScanProjectsMetaResult | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  return invoke<NativeScanProjectsMetaResult>('native_scan_projects_meta', { skipIds });
}

export interface NativeRepairProjectResult {
  repaired: boolean;
  message: string;
  line_count: number;
  est_lost: number;
}

export async function nativeRepairProject(id: string): Promise<NativeRepairProjectResult | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  return invoke<NativeRepairProjectResult>('native_repair_project', { id });
}

export interface NativeZipEntryInput {
  path: string;
  text?: string;
  base64?: string;
  store?: boolean;
}

export async function nativePackZip(
  entries: NativeZipEntryInput[],
  compressionLevel = 6,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  const raw = await invoke<ArrayBuffer | Uint8Array>('native_pack_zip', {
    entries,
    compressionLevel,
  });
  return ipcResponseToUint8Array(raw);
}

export interface NativeBackupAllProjectSpec {
  id: string;
  name: string;
}

export async function nativeBackupAllProjectsZip(
  projects: NativeBackupAllProjectSpec[],
): Promise<Uint8Array<ArrayBuffer> | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  const raw = await invoke<ArrayBuffer | Uint8Array>('native_backup_all_projects_zip', {
    projects,
  });
  return ipcResponseToUint8Array(raw);
}

// ---------------------------------------------------------------------------
// 2. Native QA Validation Engine
// ---------------------------------------------------------------------------

export interface NativeQaOptions {
  check_kana: boolean;
  check_sim: boolean;
  check_gloss: boolean;
  check_linebreak: boolean;
  check_length: boolean;
  check_language: boolean;
  check_punct: boolean;
  check_uncertain: boolean;
  check_untrans_name: boolean;
  disable_empty_line_validation: boolean;
  sim_threshold: number;
  length_threshold: number;
}

export interface NativeQaCounts {
  kana: number;
  sim: number;
  gloss: number;
  linebreak: number;
  length: number;
  lang: number;
  punct: number;
  uncertain: number;
  untrans_name: number;
}

export interface NativeQaRunResult {
  matches: QaMatch[];
  counts: NativeQaCounts;
}

export async function nativeRunQa(
  lines: Line[],
  glossary: Array<{ source: string; target: string }>,
  options: NativeQaOptions,
): Promise<NativeQaRunResult | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  const compactLines = lines.map((l) => ({
    line_num: l.line_num,
    file: l.file,
    name: l.name ?? null,
    message: l.message || '',
    trans_name: l.trans_name ?? null,
    trans_message: l.trans_message ?? null,
    is_translated: Boolean(l.is_translated),
    epub_img_src: l.epub_img_src ?? null,
  }));
  return invoke<NativeQaRunResult>('native_run_qa', {
    lines: compactLines,
    glossary,
    options,
  });
}

// ---------------------------------------------------------------------------
// 3. Native Proofread Search & Bulk Replace
// ---------------------------------------------------------------------------

export interface NativeProofreadSearchQuery {
  query: string;
  is_regex: boolean;
  is_case: boolean;
  is_exact: boolean;
  only_trans: boolean;
  is_jump: boolean;
  scope: string;
}

export interface NativeProofreadReplaceQuery {
  query: string;
  replacement: string;
  is_regex: boolean;
  is_case: boolean;
  is_exact: boolean;
  preserve_case: boolean;
  only_trans: boolean;
  scope: string;
  excluded_line_nums: number[];
}

export interface NativeProofreadLinePatch {
  line_num: number;
  name?: string;
  message?: string;
  trans_name?: string;
  trans_message?: string;
}

export interface NativeProofreadReplaceResult {
  patches: NativeProofreadLinePatch[];
  lockedSkipped: number;
}

export async function nativeProofreadSync(
  lines: Line[],
  disableEmptyValidation: boolean,
): Promise<number | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  const compact = lines.map((l) => ({
    line_num: l.line_num,
    name: l.name ?? null,
    message: l.message || '',
    trans_name: l.trans_name ?? null,
    trans_message: l.trans_message ?? null,
    is_translated: Boolean(l.is_translated),
    hidden: Boolean(l._hidden),
    human_locked: Boolean(l.human_locked),
    epub_img_src: l.epub_img_src ?? null,
  }));
  return invoke<number>('native_proofread_sync', {
    lines: compact,
    disableEmptyValidation,
  });
}

export async function nativeProofreadSearch(
  query: NativeProofreadSearchQuery,
): Promise<number[] | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  return invoke<number[]>('native_proofread_search', { query });
}

export async function nativeProofreadReplaceAll(
  query: NativeProofreadReplaceQuery,
): Promise<NativeProofreadReplaceResult | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  return invoke<NativeProofreadReplaceResult>('native_proofread_replace_all', { query });
}

