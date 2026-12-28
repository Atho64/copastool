// @module harness-ui.ts: full-screen Chat page controls, harness status,
// wave progress, decision log, Editor/Chat navigation, and line jump bridge.

import { state } from './state';
import type { HarnessMode } from './harness-types';
import {
  getHarnessProgressSnapshot,
  isHarnessRunning,
  pauseHarness,
  resumeHarness,
  startHarness,
  type StartHarnessOptions,
} from './harness-engine';
import { renderHarnessGates } from './harness-gates';
import { flashHint } from './render';
import { scrollPreviewToLine } from './selection';
import { initSkillsAndMcpSettings } from './skills-ui';

type WorkspacePage = 'editor' | 'chat';

interface HarnessUiHooks {
  __cstlRefreshHarnessUI?: () => void;
  __cstlJumpToLine?: (num: number) => void;
  __cstlOpenChatForGate?: () => void;
  __cstlPauseHarnessForClose?: () => void;
}

let currentPage: WorkspacePage = 'editor';
let uiInitialized = false;
let lastProgressAt = 0;

function hooks(): HarnessUiHooks {
  return globalThis as unknown as HarnessUiHooks;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function setVisible(id: string, visible: boolean): void {
  const el = byId(id);
  if (el) el.style.display = visible ? '' : 'none';
}

function formatStatusLabel(status: string): string {
  const map: Record<string, string> = {
    idle: 'idle',
    running: 'berjalan',
    waiting_conventions: 'menunggu konvensi',
    waiting_checkpoint: 'menunggu checkpoint',
    waiting_review: 'menunggu review',
    waiting_gate: 'menunggu gate',
    paused: 'dijeda',
    completed: 'selesai',
    error: 'error',
  };
  return map[status] || status;
}

function formatStageLabel(stage: string): string {
  const map: Record<string, string> = {
    idle: 'Belum mulai',
    explore: 'Explore 100%',
    conventions: 'Persetujuan konvensi',
    translate: 'Terjemahan',
    review: 'Review A/B/C/D',
    done: 'Selesai',
  };
  return map[stage] || stage;
}

export function showWorkspacePage(page: WorkspacePage): void {
  currentPage = page;
  const editor = byId('editorPage');
  const chat = byId('chatPage');
  if (editor) editor.style.display = page === 'editor' ? '' : 'none';
  if (chat) chat.style.display = page === 'chat' ? 'grid' : 'none';
  const btnEditor = byId('btnNavEditor');
  const btnChat = byId('btnNavChat');
  if (btnEditor) {
    btnEditor.classList.toggle('btn-primary', page === 'editor');
    btnEditor.classList.toggle('btn-outline', page !== 'editor');
    btnEditor.setAttribute('aria-selected', String(page === 'editor'));
  }
  if (btnChat) {
    btnChat.classList.toggle('btn-primary', page === 'chat');
    btnChat.classList.toggle('btn-outline', page !== 'chat');
    btnChat.setAttribute('aria-selected', String(page === 'chat'));
  }
  if (page === 'chat') {
    renderHarnessPanel();
    renderHarnessGates();
    renderDecisionLog();
  }
  updateAttentionBadge();
}

export function jumpToEditorLine(num: number): void {
  if (!Number.isFinite(num) || num <= 0) return;
  showWorkspacePage('editor');
  setTimeout(() => {
    scrollPreviewToLine(num);
    flashHint(`Lompat ke baris ${num}.`);
  }, 60);
}

function getPendingGateCount(): number {
  return state.harness.gates.filter(g => g.status === 'pending').length;
}

function updateAttentionBadge(): void {
  const badge = byId('chatAttentionBadge');
  if (!badge) return;
  const pending = getPendingGateCount();
  badge.style.display = pending > 0 && currentPage !== 'chat' ? '' : 'none';
  badge.textContent = pending > 0 ? String(pending) : '';
}

function syncHarnessControlsFromState(): void {
  const h = state.harness;
  const modeSel = byId<HTMLSelectElement>('harnessModeSelect');
  if (modeSel) modeSel.value = h.mode || 'H';
  const waveInput = byId<HTMLInputElement>('harnessWaveSizeInput');
  if (waveInput) waveInput.value = String(h.config.waveSize || 1500);
  const batchInput = byId<HTMLInputElement>('harnessBatchSizeInput');
  if (batchInput) batchInput.value = String(h.config.batchSize || 100);
  const aiSel = byId<HTMLSelectElement>('harnessAiPathSelect');
  if (aiSel) aiSel.value = h.config.aiPath || 'auto';
}

export function renderHarnessPanel(): void {
  const h = state.harness;
  const badge = byId('harnessStatusBadge');
  if (badge) {
    badge.textContent = formatStatusLabel(h.status);
    badge.className = `harness-status-badge is-${h.status}`;
  }
  const active = isHarnessRunning();
  const showPause = active || h.status === 'running';
  const pendingPersistent = h.gates.some(g => g.status === 'pending' && !g.ephemeral);
  const waitingWithoutGate = (h.status === 'waiting_conventions' || h.status === 'waiting_checkpoint' || h.status === 'waiting_gate') && !pendingPersistent;
  const showResume = !active && (h.status === 'paused' || h.status === 'error' || (h.status === 'running' && !active) || waitingWithoutGate);
  const showStart = !active && (h.status === 'idle' || h.status === 'completed' || h.status === 'paused' || h.status === 'error' || waitingWithoutGate);
  setVisible('btnHarnessStart', showStart);
  setVisible('btnHarnessResume', showResume);
  setVisible('btnHarnessPause', showPause);
  const startBtn = byId<HTMLButtonElement>('btnHarnessStart');
  if (startBtn) startBtn.disabled = active;

  const detail = byId('harnessStatusDetail');
  if (detail) {
    const hState = state.harness;
    const apiKeyPresent = !!(String(state.aiApiKey || '').trim() || String(state.aiBackupKeys || '').trim());
    const pathLabel = hState.config.aiPath === 'paste'
      ? 'Copy-paste'
      : hState.config.aiPath === 'api'
        ? 'API'
        : apiKeyPresent ? 'API (auto)' : 'Copy-paste (auto)';
    const lines: string[] = [
      `Mode ${hState.mode} · Jalur ${pathLabel}`,
      `Tahap: ${formatStageLabel(hState.stage)}`,
      hState.totalWaves > 0
        ? `Gelombang: ${hState.completedWaves.length}/${hState.totalWaves} selesai (aktif: ${hState.currentWave || '-'})`
        : 'Gelombang: belum dihitung',
      `Konvensi: ${hState.conventionsStatus}`,
      `Gate menunggu: ${getPendingGateCount()} · needs_review: ${hState.needsReview.length}`,
    ];
    if (hState.lastError) lines.push(`Error terakhir: ${hState.lastError}`);
    detail.textContent = lines.join('\n');
  }

  const now = Date.now();
  if (now - lastProgressAt > 400) {
    lastProgressAt = now;
    try {
      const prog = getHarnessProgressSnapshot();
      const fill = byId('harnessWaveProgressFill');
      if (fill) {
        const pct = prog.wavesTotal > 0
          ? Math.round((prog.wavesCompleted / prog.wavesTotal) * 100)
          : (prog.totalLines > 0 ? Math.round((prog.translatedLines / prog.totalLines) * 100) : 0);
        fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      }
      const stageEl = byId('harnessStageProgress');
      if (stageEl) {
        const chunkCount = state.harness.exploreChunks.length;
        stageEl.textContent = `Baris diterjemahkan: ${prog.translatedLines}/${prog.totalLines} · Gelombang ${prog.wavesCompleted}/${prog.wavesTotal} · Explore chunk: ${chunkCount}`;
      }
    } catch {
      /* progress snapshot is best-effort */
    }
  }

  const nrEl = byId('harnessNeedsReview');
  if (nrEl) {
    nrEl.innerHTML = '';
    const total = h.needsReview.length;
    if (!total) {
      nrEl.textContent = 'Tidak ada item needs_review.';
      nrEl.className = 'harness-needs-review gate-muted';
    } else {
      nrEl.className = 'harness-needs-review';
      const title = document.createElement('div');
      title.className = 'harness-needs-review-title';
      title.textContent = `needs_review (${total}) — 5 terakhir:`;
      nrEl.appendChild(title);
      for (const item of h.needsReview.slice(-5).reverse()) {
        const row = document.createElement('div');
        row.className = 'harness-needs-review-row';
        if (item.line_num != null) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'gate-line-link';
          btn.textContent = `[line ${item.line_num}]`;
          btn.addEventListener('click', () => jumpToEditorLine(Number(item.line_num)));
          row.appendChild(btn);
        }
        const text = document.createElement('span');
        text.textContent = `${item.kind}: ${item.detail}`;
        row.appendChild(text);
        nrEl.appendChild(row);
      }
      if (total > 5) {
        const more = document.createElement('div');
        more.className = 'gate-muted';
        more.textContent = `…dan ${total - 5} item lain (lihat decision log / project).`;
        nrEl.appendChild(more);
      }
    }
  }
  updateAttentionBadge();
}

export function renderDecisionLog(): void {
  const container = byId('harnessDecisionLog');
  if (!container) return;
  container.innerHTML = '';
  const entries = state.harness.decisionLog.slice(-120).reverse();
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'gate-muted';
    empty.textContent = 'Belum ada keputusan tercatat.';
    container.appendChild(empty);
    return;
  }
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = `decision-row actor-${e.actor}`;
    const head = document.createElement('div');
    head.className = 'decision-head';
    const time = new Date(e.ts);
    const timeText = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}:${String(time.getSeconds()).padStart(2, '0')}`;
    head.appendChild(Object.assign(document.createElement('span'), { className: 'decision-time', textContent: timeText }));
    head.appendChild(Object.assign(document.createElement('span'), { className: 'decision-actor', textContent: e.actor }));
    head.appendChild(Object.assign(document.createElement('span'), { className: 'decision-type', textContent: e.type }));
    row.appendChild(head);
    const summary = document.createElement('div');
    summary.className = 'decision-summary';
    summary.textContent = e.summary;
    row.appendChild(summary);
    if (e.detail) {
      const details = document.createElement('details');
      details.className = 'decision-detail';
      const sum = document.createElement('summary');
      sum.textContent = 'Detail';
      const pre = document.createElement('pre');
      pre.textContent = e.detail;
      details.append(sum, pre);
      row.appendChild(details);
    }
    container.appendChild(row);
  }
}

export function renderHarnessDecisionLog(): void {
  renderDecisionLog();
  renderHarnessPanel();
}

let decisionRenderTimer: number | null = null;

function scheduleDecisionLogRender(): void {
  if (decisionRenderTimer) return;
  decisionRenderTimer = setTimeout(() => {
    decisionRenderTimer = null;
    renderDecisionLog();
  }, 120);
}

function refreshHarnessUI(): void {
  renderHarnessPanel();
  updateAttentionBadge();
  scheduleDecisionLogRender();
}

async function runHarnessAction(action: () => Promise<unknown>): Promise<void> {
  try {
    renderHarnessPanel();
    await action();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    flashHint(`Harness: ${msg}`, false);
  } finally {
    renderHarnessPanel();
    renderDecisionLog();
    renderHarnessGates();
  }
}

function onStartClick(): void {
  const modeSel = byId<HTMLSelectElement>('harnessModeSelect');
  const waveInput = byId<HTMLInputElement>('harnessWaveSizeInput');
  const batchInput = byId<HTMLInputElement>('harnessBatchSizeInput');
  const aiSel = byId<HTMLSelectElement>('harnessAiPathSelect');
  const mode = (modeSel?.value || 'H') as HarnessMode;
  if (mode === 'C') {
    const ok = window.confirm(
      'Mode C (unattended) berjalan tanpa gerbang manusia setelah explore 100%. Pilihan ragu akan dicatat ke needs_review, bukan ditebak diam-diam.\n\nPilih Mode C secara eksplisit dan mulai sekarang?',
    );
    if (!ok) return;
  }
  const opts: StartHarnessOptions = {
    mode,
    waveSize: Number(waveInput?.value) || undefined,
    batchSize: Number(batchInput?.value) || undefined,
    aiPath: (aiSel?.value || 'auto') as StartHarnessOptions['aiPath'],
    confirmUnattended: mode === 'C',
  };
  void runHarnessAction(async () => {
    const summary = await startHarness(opts);
    if (summary.message) flashHint(summary.message, false);
  });
}

function onResumeClick(): void {
  void runHarnessAction(async () => {
    const summary = await resumeHarness();
    if (summary.message) flashHint(summary.message, false);
  });
}

function onPauseClick(): void {
  void runHarnessAction(async () => {
    await pauseHarness();
    flashHint('Harness dijeda (gate runtime dibatalkan).', false);
  });
}

export function initHarnessUI(): void {
  if (uiInitialized) return;
  uiInitialized = true;

  const h = hooks();
  h.__cstlRefreshHarnessUI = refreshHarnessUI;
  h.__cstlJumpToLine = jumpToEditorLine;
  h.__cstlOpenChatForGate = () => {
    if (currentPage !== 'chat') showWorkspacePage('chat');
  };
  h.__cstlPauseHarnessForClose = () => { void pauseHarness(); };

  byId('btnNavEditor')?.addEventListener('click', () => showWorkspacePage('editor'));
  byId('btnNavChat')?.addEventListener('click', () => showWorkspacePage('chat'));
  byId('btnHarnessStart')?.addEventListener('click', onStartClick);
  byId('btnHarnessResume')?.addEventListener('click', onResumeClick);
  byId('btnHarnessPause')?.addEventListener('click', onPauseClick);
  byId('btnChatDecisionsRefresh')?.addEventListener('click', renderHarnessDecisionLog);
  byId('harnessDecisionLog')?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement | null)?.closest('.gate-line-link') as HTMLElement | null;
    if (target) jumpToEditorLine(Number(target.textContent?.replace(/\D+/g, '') || 0));
  });

  showWorkspacePage('editor');
  syncHarnessControlsFromState();
  renderHarnessPanel();
  renderHarnessGates();
  renderDecisionLog();
  void initSkillsAndMcpSettings();
}

export function onHarnessProjectOpened(): void {
  syncHarnessControlsFromState();
  showWorkspacePage('editor');
  renderHarnessPanel();
  renderHarnessGates();
  renderDecisionLog();
  const pending = getPendingGateCount();
  if (pending > 0) flashHint(`${pending} gate harness menunggu di menu Chat.`, true);
}

export function onHarnessProjectClosed(): void {
  // Do not leave stale project cards visible next time; gate state is persisted.
  renderHarnessGates();
}
