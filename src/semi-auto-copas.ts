import { state, ui, isTranslated, isIlustrasiLine } from './state';
import type { Line, ParsedTranslationItem } from './types';
import { buildCopyForAiPrompt, onApplyTranslation, extractSummaryAndPayload } from './translate';
import {
  detectTranslationPasteFormat, parseTranslationBlocks, parseTranslationXml,
  parseTranslationJsonl, parseTranslationJsonArray, parseTranslationNumberedPaste,
} from './ai-format';
import {
  AI_TRANSLATION_FORMAT_BLOCK, AI_TRANSLATION_FORMAT_XML,
  AI_TRANSLATION_FORMAT_JSONL, AI_TRANSLATION_FORMAT_JSON_ARRAY,
  DEFAULT_SELECTION_BATCH_SIZE,
} from './constants';
import { readClipboardText, writeClipboardText } from './native-clipboard';
import { flashHint, syncCheckboxUI, updateButtonStates } from './render';
import { getDisplayOrderedLines, scrollPreviewToLine, normalizeSelectionBatchSize } from './selection';

interface SemiAutoSession {
  projectId: string;
  lines: Line[];
  phase: 'copying' | 'waiting' | 'applying';
  expectedLineNums: Set<number>;
  lastCopiedPrompt: string;
  lastAppliedContent: string;
  lastObservedClipboard: string;
  batchNumber: number;
  readingClipboard: boolean;
}

interface AndroidSemiAutoBridge {
  isAppInForeground?(): boolean;
  canDrawOverlays?(): boolean;
  requestOverlayPermission?(): string;
  showFloatingBubble?(badge: string): string;
  hideFloatingBubble?(): string;
  isFloatingBubbleVisible?(): boolean;
  writeClipboardAndRestoreOverlay?(prompt: string, badge: string): string;
  cancelOverlayFocus?(badge: string): string;
  setBackgroundWork?(active: boolean): string;
}

let currentSession: SemiAutoSession | null = null;
let pollIntervalTimer: number | null = null;

function getAndroidBridge(): AndroidSemiAutoBridge | null {
  return (window as Window & { AndroidBridge?: AndroidSemiAutoBridge }).AndroidBridge || null;
}

export function isAndroidPlatform(): boolean {
  return !!getAndroidBridge()?.showFloatingBubble;
}

function setStatus(message: string, isError = false): void {
  const el = document.getElementById('semiAutoCopasStatus');
  if (!el) return;
  el.hidden = false;
  if (el.textContent !== message) el.textContent = message;
  el.classList.toggle('is-error', isError);
}

function updateUiButton(active: boolean): void {
  const btn = document.getElementById('btnSemiAutoCopas') as HTMLButtonElement | null;
  if (btn) {
    btn.textContent = active ? 'Hentikan Semi-Auto' : 'Mulai Semi-Auto';
    btn.classList.toggle('btn-outline', !active);
    btn.classList.toggle('btn-danger', active);
    btn.setAttribute('aria-pressed', String(active));
    btn.title = active
      ? 'Hentikan pemantauan clipboard Semi-Auto'
      : 'Salin prompt, tempel di AI, lalu salin balasannya untuk diterapkan';
  }
  document.dispatchEvent(new CustomEvent('cstl:semi-auto-state'));
}

function updateBubbleButtonUI(visible: boolean): void {
  const btn = document.getElementById('btnToggleFloatingBubble') as HTMLButtonElement | null;
  if (!btn) return;
  btn.textContent = visible ? 'Tutup Bubble' : 'Bubble';
  btn.classList.toggle('btn-primary', visible);
  btn.classList.toggle('btn-outline', !visible);
  btn.setAttribute('aria-pressed', String(visible));
  btn.title = visible ? 'Tutup bubble mengambang' : 'Tampilkan bubble di atas aplikasi AI';
}

function getBatchBadgeText(session = currentSession): string {
  return 'B' + (session?.batchNumber ?? 1);
}

function callNativeCancelOverlayFocus(fallbackBadge = getBatchBadgeText()): void {
  try { getAndroidBridge()?.cancelOverlayFocus?.(fallbackBadge); } catch (_) {}
}

function isCurrentSession(session: SemiAutoSession): boolean {
  if (currentSession !== session) return false;
  if (state.currentProjectId === session.projectId && state.lines === session.lines) return true;
  stopSemiAutoCopas();
  setStatus('Proyek berubah. Mulai ulang Semi-Auto untuk proyek ini.');
  return false;
}

function canTranslate(line: Line): boolean {
  return !isTranslated(line) && !line._hidden && !line.human_locked && !isIlustrasiLine(line);
}

function batchIsUnchanged(session: SemiAutoSession): boolean {
  return Array.from(session.expectedLineNums).every(num => {
    const line = state.lineByNum.get(num);
    return !!line && canTranslate(line);
  });
}

export function selectNextUntranslatedBatch(): { count: number; firstLineNum: number | null } {
  const ordered = getDisplayOrderedLines();
  const untranslated = ordered.filter(canTranslate);
  const batchSize = normalizeSelectionBatchSize(state.selectionBatchSize, DEFAULT_SELECTION_BATCH_SIZE);
  const batch = untranslated.slice(0, batchSize);

  state.selectedLines.clear();
  for (const line of batch) state.selectedLines.add(line.line_num);
  syncCheckboxUI();
  updateButtonStates();
  if (batch[0]) scrollPreviewToLine(batch[0].line_num);
  return { count: batch.length, firstLineNum: batch[0]?.line_num ?? null };
}

/** Reject clipboard text unless every expected line appears exactly once. */
export function validateAiTranslationClipboard(
  rawText: string, expectedLines: Set<number>
): { valid: boolean; cleanText?: string; reason?: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { valid: false, reason: 'Clipboard kosong. Salin jawaban AI dulu.' };
  if (trimmed.length < 2) return { valid: false, reason: 'Teks terlalu pendek.' };
  if (!expectedLines.size) return { valid: false, reason: 'Tidak ada batch yang ditunggu.' };
  if (trimmed === currentSession?.lastCopiedPrompt.trim()) {
    return { valid: false, reason: 'Clipboard masih berisi prompt CopasTool.' };
  }
  if (trimmed.includes('<Context>') && trimmed.includes('These lines are for context only')) {
    return { valid: false, reason: 'Teks mengandung tag prompt context.' };
  }
  const header = state.aiInstructionHeader.trim();
  if (header && trimmed.startsWith(header.slice(0, 30))) {
    return { valid: false, reason: 'Teks diawali header prompt instruksi.' };
  }
  if (trimmed === currentSession?.lastAppliedContent.trim()) {
    return { valid: false, reason: 'Terjemahan ini sudah diterapkan.' };
  }

  const { cleanText, summary } = extractSummaryAndPayload(trimmed);
  const hasSummarySection = /<\s*(?:summary|background)\s*>|(?:^|\n)(?:===+|#+)\s*(?:SUMMARY|BACKGROUND|RINGKASAN|STORY(?:_CONTEXT)?)\b/i.test(trimmed);
  if (!hasSummarySection && /^(?:\s*[\[{]|\s*\d+\s*[.):|]|\s*<\/?(?:line|lines)\b)/m.test(summary)) {
    return { valid: false, reason: 'Ada potongan payload rusak di luar hasil terjemahan.' };
  }
  if (!cleanText || cleanText.length < 2) {
    return { valid: false, reason: 'Format payload terjemahan tidak ditemukan.' };
  }
  const format = detectTranslationPasteFormat(cleanText);
  let parsed: ParsedTranslationItem[] = [];
  let errors: string[] = [];
  try {
    if (format === AI_TRANSLATION_FORMAT_BLOCK) {
      parsed = parseTranslationBlocks(cleanText);
    } else if (format === AI_TRANSLATION_FORMAT_XML) {
      parsed = parseTranslationXml(cleanText);
    } else if (format === AI_TRANSLATION_FORMAT_JSON_ARRAY) {
      ({ parsed, errors } = parseTranslationJsonArray(cleanText));
    } else if (format === AI_TRANSLATION_FORMAT_JSONL) {
      ({ parsed, errors } = parseTranslationJsonl(cleanText));
    } else {
      ({ parsed, errors } = parseTranslationNumberedPaste(cleanText, { ignoreNames: !!state.ignorePasteNames }));
    }
  } catch (_) {
    return { valid: false, reason: 'Gagal membaca format terjemahan.' };
  }
  if (errors.length) return { valid: false, reason: errors[0] };
  if (parsed.length !== expectedLines.size) {
    return { valid: false, reason: 'Batch memerlukan ' + expectedLines.size + ' baris, hasil berisi ' + parsed.length + ' baris.' };
  }
  const seen = new Set<number>();
  for (const item of parsed) {
    if (!expectedLines.has(item.num)) {
      return { valid: false, reason: 'Baris #' + item.num + ' bukan bagian dari batch yang ditunggu.' };
    }
    if (seen.has(item.num)) return { valid: false, reason: 'Baris #' + item.num + ' muncul lebih dari sekali.' };
    seen.add(item.num);
  }
  return { valid: true, cleanText: trimmed };
}

/** Apply the captured answer, then copy the next batch for the user. */
export async function applyTranslationFromClipboard(rawText: string, fromBubble = false): Promise<boolean> {
  const session = currentSession;
  if (!session || !isCurrentSession(session) || session.phase !== 'waiting') {
    if (fromBubble) callNativeCancelOverlayFocus();
    return false;
  }
  if (!batchIsUnchanged(session)) {
    stopSemiAutoCopas();
    setStatus('Batch berubah atau baris dikunci. Mulai ulang Semi-Auto; jawaban belum diterapkan.', true);
    if (fromBubble) callNativeCancelOverlayFocus(getBatchBadgeText(session));
    return false;
  }

  session.phase = 'applying';
  try {
    const validation = validateAiTranslationClipboard(rawText, session.expectedLineNums);
    if (!validation.valid || !validation.cleanText) {
      if (fromBubble) callNativeCancelOverlayFocus();
      setStatus(validation.reason || 'Bukan hasil terjemahan AI.', true);
      return false;
    }
    const pasteArea = ui.pasteArea as HTMLTextAreaElement | null;
    if (!pasteArea) {
      setStatus('Kotak terjemahan belum tersedia. Buka panel alat dan coba lagi.', true);
      if (fromBubble) callNativeCancelOverlayFocus();
      return false;
    }
    setStatus('Menerapkan hasil AI untuk ' + session.expectedLineNums.size + ' baris...');
    pasteArea.value = validation.cleanText;
    const appliedNums = new Set(session.expectedLineNums);
    try {
      onApplyTranslation({ suppressAlerts: true, selectedLineNums: appliedNums });
    } catch (error) {
      setStatus('Gagal menerapkan: ' + (error instanceof Error ? error.message : String(error)), true);
      if (fromBubble) callNativeCancelOverlayFocus();
      return false;
    }
    if (!Array.from(appliedNums).every(num => isTranslated(state.lineByNum.get(num)!))) {
      session.lastObservedClipboard = session.lastCopiedPrompt;
      setStatus('Penerapan sebelumnya masih selesai. Jawaban akan dicoba lagi.');
      if (fromBubble) callNativeCancelOverlayFocus();
      return false;
    }
    session.lastAppliedContent = validation.cleanText;
    flashHint(appliedNums.size + ' baris diterapkan.');
    try { navigator.vibrate?.([100, 50, 100]); } catch (_) {}
    session.batchNumber++;
    await prepareAndCopyNextBatch(session, fromBubble);
    return true;
  } catch (error) {
    if (isCurrentSession(session)) {
      setStatus('Semi-Auto gagal: ' + (error instanceof Error ? error.message : String(error)), true);
      if (fromBubble) callNativeCancelOverlayFocus();
    }
    return false;
  } finally {
    if (isCurrentSession(session) && session.phase === 'applying') session.phase = 'waiting';
  }
}

async function copyBatchPrompt(session: SemiAutoSession, fromBubble: boolean): Promise<boolean> {
  if (!isCurrentSession(session)) return false;
  const prompt = buildCopyForAiPrompt();
  if (!prompt) {
    stopSemiAutoCopas();
    setStatus('Gagal membuat prompt batch. Mulai ulang setelah memilih baris.', true);
    return false;
  }
  session.phase = 'copying';
  let copied = false;
  try {
    if (fromBubble) {
      const result = getAndroidBridge()?.writeClipboardAndRestoreOverlay?.(prompt, getBatchBadgeText(session));
      copied = typeof result === 'string' && !result.startsWith('__CSTL_ERROR__');
    } else {
      copied = await writeClipboardText(prompt);
    }
  } catch (_) {}
  if (!isCurrentSession(session)) return false;
  if (!copied) {
    stopSemiAutoCopas();
    setStatus('Prompt gagal disalin. Periksa izin clipboard, lalu mulai ulang Semi-Auto.', true);
    if (fromBubble) callNativeCancelOverlayFocus(getBatchBadgeText(session));
    return false;
  }
  session.lastCopiedPrompt = prompt;
  session.lastObservedClipboard = prompt;
  session.phase = 'waiting';
  if (!fromBubble) {
    const bridge = getAndroidBridge();
    if (bridge?.isFloatingBubbleVisible?.()) bridge.showFloatingBubble?.(getBatchBadgeText(session));
  }
  const linesList = Array.from(session.expectedLineNums);
  const rangeStr = linesList.length > 1
    ? '#' + linesList[0] + '-#' + linesList[linesList.length - 1] : '#' + linesList[0];
  setStatus('Batch ' + session.batchNumber + ', ' + linesList.length + ' baris (' + rangeStr + ') siap. Tempel di AI, lalu salin balasannya.');
  flashHint('Prompt ' + rangeStr + ' disalin ke clipboard.');
  return true;
}

async function prepareAndCopyNextBatch(session: SemiAutoSession, fromBubble = false): Promise<void> {
  if (!isCurrentSession(session)) return;
  const next = selectNextUntranslatedBatch();
  if (next.count === 0) {
    stopSemiAutoCopas();
    setStatus('Selesai.');
    flashHint('Batch selesai. Semi-Auto berhenti.');
    try { navigator.vibrate?.([150, 80, 150]); } catch (_) {}
    return;
  }
  session.expectedLineNums = new Set(state.selectedLines);
  await copyBatchPrompt(session, fromBubble);
}

async function checkClipboardOnce(): Promise<void> {
  const session = currentSession;
  if (!session || !isCurrentSession(session) || document.hidden || getAndroidBridge()?.isAppInForeground?.() === false ||
    session.phase !== 'waiting' || session.readingClipboard) return;
  session.readingClipboard = true;
  try {
    const rawText = await readClipboardText();
    if (!isCurrentSession(session) || document.hidden || getAndroidBridge()?.isAppInForeground?.() === false || session.phase !== 'waiting') return;
    if (!rawText || rawText === session.lastObservedClipboard) return;
    session.lastObservedClipboard = rawText;
    await applyTranslationFromClipboard(rawText);
  } catch (error) {
    if (isCurrentSession(session)) console.warn('[SemiAuto] Clipboard read failed:', error);
  } finally {
    session.readingClipboard = false;
  }
}

const onVisibilityChange = () => { if (!document.hidden) void checkClipboardOnce(); };
const onWindowFocus = () => { void checkClipboardOnce(); };

export async function startSemiAutoCopas(autoShowBubble = true): Promise<void> {
  if (currentSession && isCurrentSession(currentSession)) return;
  if (!state.currentProjectId || !state.lines.length) {
    flashHint('Buka atau muat proyek terlebih dahulu.');
    return;
  }
  const selected = Array.from(state.selectedLines).filter(num => {
    const line = state.lineByNum.get(num);
    return !!line && canTranslate(line);
  });
  if (selected.length) {
    state.selectedLines = new Set(selected);
    syncCheckboxUI();
  } else if (!selectNextUntranslatedBatch().count) {
    setStatus('Tidak ada baris belum diterjemahkan yang dapat diproses. Baris terkunci dilewati.');
    return;
  }
  const session: SemiAutoSession = {
    projectId: state.currentProjectId, lines: state.lines, phase: 'copying',
    expectedLineNums: new Set(state.selectedLines), lastCopiedPrompt: '',
    lastAppliedContent: '', lastObservedClipboard: '', batchNumber: 1, readingClipboard: false,
  };
  currentSession = session;
  updateUiButton(true);
  if (!await copyBatchPrompt(session, false) || !isCurrentSession(session)) return;

  const bridge = getAndroidBridge();
  if (autoShowBubble && bridge?.canDrawOverlays?.()) {
    const result = bridge.showFloatingBubble?.(getBatchBadgeText(session));
    const visible = typeof result === 'string' && !result.startsWith('__CSTL_ERROR__');
    updateBubbleButtonUI(visible);
    try { bridge.setBackgroundWork?.(visible); } catch (_) {}
  }
  if (pollIntervalTimer !== null) clearInterval(pollIntervalTimer);
  pollIntervalTimer = window.setInterval(() => { void checkClipboardOnce(); }, 1000);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('focus', onWindowFocus);
}

export function stopSemiAutoCopas(): void {
  const wasRunning = !!currentSession;
  currentSession = null;
  if (pollIntervalTimer !== null) {
    clearInterval(pollIntervalTimer);
    pollIntervalTimer = null;
  }
  document.removeEventListener('visibilitychange', onVisibilityChange);
  window.removeEventListener('focus', onWindowFocus);
  try {
    const bridge = getAndroidBridge();
    bridge?.setBackgroundWork?.(false);
    bridge?.hideFloatingBubble?.();
  } catch (_) {}
  updateBubbleButtonUI(false);
  updateUiButton(false);
  if (wasRunning) setStatus('Semi-Auto dihentikan.');
}

export function toggleSemiAutoCopas(): void {
  if (isSemiAutoRunning()) stopSemiAutoCopas();
  else void startSemiAutoCopas(true);
}

export async function toggleFloatingBubble(): Promise<void> {
  const bridge = getAndroidBridge();
  if (!bridge?.showFloatingBubble) {
    flashHint('Bubble hanya tersedia di Android.');
    return;
  }
  if (bridge.isFloatingBubbleVisible?.()) {
    bridge.hideFloatingBubble?.();
    try { bridge.setBackgroundWork?.(false); } catch (_) {}
    updateBubbleButtonUI(false);
    return;
  }
  if (!bridge.canDrawOverlays?.()) {
    try { bridge.requestOverlayPermission?.(); } catch (_) {}
    setStatus('Aktifkan izin Tampil di atas aplikasi lain, lalu ketuk Bubble lagi.');
    return;
  }
  if (!isSemiAutoRunning()) await startSemiAutoCopas(false);
  const session = currentSession;
  if (!session || !isCurrentSession(session) || session.phase !== 'waiting') return;
  const result = bridge.showFloatingBubble(getBatchBadgeText(session));
  const visible = typeof result === 'string' && !result.startsWith('__CSTL_ERROR__');
  updateBubbleButtonUI(visible);
  try { bridge.setBackgroundWork?.(visible); } catch (_) {}
  if (!visible) setStatus('Bubble gagal ditampilkan. Coba lagi setelah memeriksa izin overlay.', true);
}

export function isSemiAutoRunning(): boolean {
  return !!currentSession && isCurrentSession(currentSession);
}

declare global {
  interface Window {
    __cstlOnBubbleTriggered?: (text: string) => Promise<void>;
    __cstlOnBubbleRecopy?: () => Promise<void>;
    __cstlOnBubbleClosed?: () => void;
    __cstlRequestOverlay?: () => void;
  }
}

window.__cstlOnBubbleTriggered = async (text: string) => {
  await applyTranslationFromClipboard(text, true);
};

window.__cstlOnBubbleRecopy = async () => {
  const session = currentSession;
  if (!session || !isCurrentSession(session) || session.phase !== 'waiting') {
    callNativeCancelOverlayFocus();
    return;
  }
  if (!batchIsUnchanged(session)) {
    stopSemiAutoCopas();
    setStatus('Batch berubah atau baris dikunci. Mulai ulang Semi-Auto.', true);
    return;
  }
  try {
    const result = getAndroidBridge()?.writeClipboardAndRestoreOverlay?.(session.lastCopiedPrompt, getBatchBadgeText(session));
    if (typeof result !== 'string' || result.startsWith('__CSTL_ERROR__')) throw new Error('Clipboard tidak tersedia.');
    session.lastObservedClipboard = session.lastCopiedPrompt;
    flashHint('Prompt batch aktif disalin ulang.');
  } catch (_) {
    callNativeCancelOverlayFocus();
    setStatus('Prompt gagal disalin ulang. Periksa izin clipboard.', true);
  }
};

window.__cstlOnBubbleClosed = () => {
  updateBubbleButtonUI(false);
  try { getAndroidBridge()?.setBackgroundWork?.(false); } catch (_) {}
};
window.__cstlRequestOverlay = () => { void toggleFloatingBubble(); };
document.addEventListener('cstl:project-change', stopSemiAutoCopas);
document.addEventListener('cstl:translation-start', stopSemiAutoCopas);
