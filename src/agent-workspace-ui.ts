// @module agent-workspace-ui.ts: Main-agent/subagent tabs, live transcripts,
// run metrics, and the pinned subagent jump list for the harness workspace.

import {
  clearFinishedSubagentRuns,
  listSubagentRuns,
  resolveSubagentQuestion,
  subscribeSubagentRuns,
} from './agent-subagent';
import type {
  SubagentRunStatus,
  SubagentRunView,
  SubagentTranscriptEntry,
} from './agent-subagent';
import { getLang, onLangChange, t } from './i18n';
import { isAgentRunning } from './agent-plan';
import { flashHint } from './render';

interface BoardRowNodes {
  button: HTMLButtonElement;
  title: HTMLElement;
  meta: HTMLElement;
  detail: HTMLElement;
}

interface TranscriptNodes {
  root: HTMLElement;
  body: HTMLElement;
  result?: HTMLElement;
  answer?: HTMLElement;
}

let initialized = false;
let focusedRunId: string | null = null;
let renderedTranscriptRunId: string | null = null;
let renderTimer: ReturnType<typeof setTimeout> | null = null;
const tabNodes = new Map<string, HTMLButtonElement>();
const boardRows = new Map<string, BoardRowNodes>();
const transcriptNodes = new Map<string, TranscriptNodes>();

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export function getFocusedSubagentRunId(): string | null {
  return focusedRunId;
}

function statusLabel(status: SubagentRunStatus): string {
  if (status === 'waiting') return t('Menunggu jawaban');
  if (status === 'done') return t('Selesai');
  if (status === 'blocked') return t('Terhambat');
  if (status === 'error') return t('Gagal');
  return t('Berjalan');
}

function formatElapsed(run: SubagentRunView): string {
  const seconds = Math.max(0, Math.floor(((run.endedAt ?? Date.now()) - run.startedAt) / 1000));
  if (getLang() === 'en') return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's';
  if (seconds < 60) return `${seconds} dtk`;
  return `${Math.floor(seconds / 60)} mnt ${seconds % 60} dtk`;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  return String(value);
}

function scrollTranscriptToLatest(): void {
  const transcript = byId('subagentTranscript');
  if (!transcript) return;
  transcript.scrollTop = transcript.scrollHeight;
  byId('btnSubagentLatest')!.hidden = true;
}

function makeTranscriptNode(entry: SubagentTranscriptEntry): TranscriptNodes {
  let root: HTMLElement;
  let body: HTMLElement;
  let result: HTMLElement | undefined;
  let answer: HTMLElement | undefined;

  if (entry.kind === 'thinking' || entry.kind === 'tool') {
    const details = document.createElement('details');
    details.className = `subagent-entry is-${entry.kind}`;
    details.open = entry.kind === 'thinking';
    const summary = document.createElement('summary');
    summary.textContent = entry.kind === 'thinking' ? 'Thinking' : entry.name || 'Tool';
    body = document.createElement('pre');
    body.className = 'subagent-entry-body';
    details.append(summary, body);
    if (entry.kind === 'tool') {
      result = document.createElement('pre');
      result.className = 'subagent-tool-result';
      details.appendChild(result);
    }
    root = details;
  } else {
    root = document.createElement('article');
    root.className = `subagent-entry is-${entry.kind}`;
    body = document.createElement('div');
    body.className = 'subagent-entry-body';
    root.appendChild(body);
  }

  if (entry.kind === 'question') {
    const options = document.createElement('div');
    options.className = 'subagent-question-options';
    for (const option of entry.options || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-outline btn-sm';
      button.textContent = option;
      button.dataset.answer = option;
      button.addEventListener('click', () => {
        if (entry.questionId) resolveSubagentQuestion(entry.questionId, option);
      });
      options.appendChild(button);
    }
    answer = document.createElement('div');
    answer.className = 'subagent-question-answer';
    answer.hidden = true;
    root.append(options, answer);
  }

  return { root, body, result, answer };
}

function renderTranscript(run: SubagentRunView): void {
  const transcript = byId('subagentTranscript');
  if (!transcript) return;
  if (renderedTranscriptRunId !== run.id) {
    transcript.replaceChildren();
    transcriptNodes.clear();
    renderedTranscriptRunId = run.id;
    transcript.scrollTop = 0;
  }
  const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
  for (const entry of run.entries) {
    let nodes = transcriptNodes.get(entry.id);
    if (entry.hidden) {
      nodes?.root.remove();
      transcriptNodes.delete(entry.id);
      continue;
    }
    if (!nodes) {
      nodes = makeTranscriptNode(entry);
      nodes.root.dataset.entryId = entry.id;
      transcriptNodes.set(entry.id, nodes);
      transcript.appendChild(nodes.root);
    }
    if (nodes.body.textContent !== entry.text) nodes.body.textContent = entry.text;
    if (nodes.result && nodes.result.textContent !== (entry.result || '')) {
      nodes.result.textContent = entry.result || '';
    }
    if (entry.kind === 'thinking' || entry.kind === 'tool') {
      const summary = nodes.root.querySelector('summary');
      const label = entry.kind === 'thinking'
        ? (entry.streaming ? 'Thinking · live' : 'Thinking')
        : (entry.streaming ? `${entry.name || 'Tool'} · live` : (entry.name || 'Tool'));
      if (summary && summary.textContent !== label) summary.textContent = label;
      if (entry.streaming && nodes.root instanceof HTMLDetailsElement) nodes.root.open = true;
    }
    if (entry.kind === 'question') {
      nodes.root.querySelectorAll<HTMLButtonElement>('button[data-answer]').forEach(button => {
        button.disabled = !!entry.answer;
        button.classList.toggle('btn-primary', button.dataset.answer === entry.answer);
        button.classList.toggle('btn-outline', button.dataset.answer !== entry.answer);
      });
      if (nodes.answer) {
        nodes.answer.hidden = !entry.answer;
        nodes.answer.textContent = entry.answer ? t('Jawaban') + ': ' + entry.answer : '';
      }
    }
  }
  const latest = byId('btnSubagentLatest');
  if (latest) latest.hidden = nearBottom;
  if (nearBottom) transcript.scrollTop = transcript.scrollHeight;
}

function renderTabs(runs: SubagentRunView[]): void {
  const list = byId('agentWorkspaceTabList');
  const mainTab = byId<HTMLButtonElement>('agentMainWorkspaceTab');
  if (!list || !mainTab) return;
  const liveIds = new Set(runs.map(run => run.id));
  for (const [id, button] of tabNodes) {
    if (liveIds.has(id)) continue;
    button.remove();
    tabNodes.delete(id);
  }
  for (const run of runs) {
    let button = tabNodes.get(run.id);
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.id = `agentWorkspaceTab-${run.id}`;
      button.className = 'agent-workspace-tab';
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', 'agentConversationPanel');
      button.addEventListener('click', () => focusSubagentRun(run.id));
      list.appendChild(button);
      tabNodes.set(run.id, button);
    }
    const active = focusedRunId === run.id;
    button.className = `agent-workspace-tab is-${run.status}${active ? ' is-active' : ''}`;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    button.title = `${run.title} · ${statusLabel(run.status)}`;
    button.textContent = run.title;
  }
  const mainActive = focusedRunId === null;
  mainTab.classList.toggle('is-active', mainActive);
  mainTab.setAttribute('aria-selected', String(mainActive));
  mainTab.tabIndex = mainActive ? 0 : -1;
  byId('agentConversationPanel')?.setAttribute(
    'aria-labelledby',
    mainActive ? mainTab.id : `agentWorkspaceTab-${focusedRunId}`,
  );
}

function renderBoard(runs: SubagentRunView[]): void {
  const board = byId('subagentBoard');
  const list = byId('subagentBoardList');
  if (!board || !list) return;
  board.hidden = focusedRunId !== null || runs.length === 0;
  const active = runs.filter(run => run.status === 'running' || run.status === 'waiting').length;
  const summary = byId('subagentBoardSummary');
  if (summary) summary.textContent = t(active ? `${active} berjalan · ${runs.length} total` : `${runs.length} tidak aktif`);
  const clear = byId<HTMLButtonElement>('btnSubagentClearFinished');
  if (clear) clear.disabled = !runs.some(run => run.status === 'done' || run.status === 'blocked' || run.status === 'error');

  const liveIds = new Set(runs.map(run => run.id));
  for (const [id, nodes] of boardRows) {
    if (liveIds.has(id)) continue;
    nodes.button.remove();
    boardRows.delete(id);
  }
  for (const run of runs) {
    let nodes = boardRows.get(run.id);
    if (!nodes) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.runId = run.id;
      button.addEventListener('click', () => focusSubagentRun(run.id));
      const title = document.createElement('span');
      title.className = 'subagent-title';
      const meta = document.createElement('span');
      meta.className = 'subagent-meta';
      const detail = document.createElement('span');
      detail.className = 'subagent-detail';
      button.append(title, meta, detail);
      list.appendChild(button);
      nodes = { button, title, meta, detail };
      boardRows.set(run.id, nodes);
    }
    nodes.button.className = `subagent-row is-${run.status}`;
    nodes.button.setAttribute('aria-label', `${t('Buka')} ${run.title}, ${statusLabel(run.status)}`);
    nodes.title.textContent = run.title;
    nodes.meta.textContent = `${statusLabel(run.status)} · ${formatElapsed(run)}`;
    nodes.detail.textContent = t(run.detail);
  }
}

function renderWorkspace(): void {
  renderTimer = null;
  const runs = listSubagentRuns();
  if (focusedRunId && !runs.some(run => run.id === focusedRunId)) focusedRunId = null;
  const focused = focusedRunId ? runs.find(run => run.id === focusedRunId) || null : null;
  renderTabs(runs);
  renderBoard(runs);

  const history = byId('agentChatHistory');
  const conversation = byId('subagentConversation');
  if (history) history.hidden = !!focused;
  if (conversation) conversation.hidden = !focused;
  const gateArea = byId('agentGateArea');
  if (gateArea) gateArea.hidden = !!focused && !gateArea.querySelector('.gate-card');
  const back = byId('btnAgentBack');
  if (back) back.hidden = !focused;
  const clearChat = byId('btnAgentClear');
  if (clearChat) clearChat.hidden = !!focused;
  const compact = byId('btnAgentCompact');
  if (compact) compact.hidden = !!focused;

  const input = byId<HTMLTextAreaElement>('agentInput');
  const send = byId<HTMLButtonElement>('btnAgentSend');
  const stop = byId('btnAgentStop');
  const title = byId('agentWorkspaceTitle');
  const hint = byId('chatComposerHint');
  const meter = byId('agentTokenMeter');

  if (!focused) {
    if (title) title.textContent = 'Agent';
    if (input) {
      input.disabled = false;
      input.placeholder = t('Tulis pesan…');
    }
    if (send) send.disabled = isAgentRunning();
    if (stop) {
      stop.style.display = isAgentRunning() ? '' : 'none';
      stop.title = 'Hentikan agent';
      stop.setAttribute('aria-label', 'Hentikan agent');
    }
    if (hint) hint.textContent = 'Enter mengirim, Shift+Enter baris baru. Alt+A membuka subagent terbaru.';
    if (meter) meter.title = 'Estimasi token percakapan dibanding context window model';
    return;
  }

  if (title) title.textContent = focused.title;
  const meta = byId('subagentRunMeta');
  if (meta) {
    const tools = t(focused.toolCallCount === 1 ? '1 tool' : '{n} tool', { n: focused.toolCallCount });
    const requests = t(focused.requestCount === 1 ? '1 request' : '{n} request', { n: focused.requestCount });
    meta.textContent = `${statusLabel(focused.status)} · ${formatElapsed(focused)} · ${t('giliran')} ${focused.turn} · ${tools} · ${requests}`;
  }
  const model = byId('subagentRunModel');
  if (model) model.textContent = focused.model || 'Model tidak diketahui';
  const usage = byId('subagentRunUsage');
  const contextPct = focused.contextWindow > 0
    ? Math.min(100, Math.round(focused.estimatedContextTokens / focused.contextWindow * 100))
    : 0;
  const contextText = focused.contextWindow > 0
    ? `Context ~${formatTokens(focused.estimatedContextTokens)} / ${formatTokens(focused.contextWindow)} (${contextPct}%)`
    : t('Context belum tersedia');
  const subCached = Number(focused.usage.cachedInputTokens) || 0;
  const subHitRate = focused.hasProviderUsage && focused.usage.cachedInputTokens != null && focused.usage.inputTokens > 0
    ? Math.round((subCached / focused.usage.inputTokens) * 1000) / 10
    : null;
  const usageText = focused.hasProviderUsage
    ? `${formatTokens(focused.usage.inputTokens)} input · ${formatTokens(focused.usage.outputTokens)} output · ${formatTokens(focused.usage.totalTokens)} total${subHitRate !== null ? ` · cache ${subHitRate}%` : ''}`
    : t('Usage token belum dilaporkan provider');
  if (usage) usage.textContent = `${contextText} · ${usageText}`;
  if (meter) {
    meter.textContent = focused.contextWindow > 0
      ? `~${formatTokens(focused.estimatedContextTokens)} / ${formatTokens(focused.contextWindow)} (${contextPct}%)`
      : '-';
    meter.title = `${contextText}\n${usageText}\n${t('Estimasi context ditandai ~; usage berasal dari provider.')}`;
  }

  const active = focused.status === 'running' || focused.status === 'waiting';
  if (input) {
    input.disabled = !active;
    input.placeholder = active
      ? focused.status === 'waiting' ? 'Ketik jawaban untuk subagent...' : 'Kirim steering ke subagent...'
      : 'Subagent sudah selesai. Kembali ke Agent utama untuk tugas baru.';
  }
  if (send) send.disabled = !active;
  if (stop) {
    stop.style.display = active ? '' : 'none';
    stop.title = 'Hentikan subagent ini';
    stop.setAttribute('aria-label', 'Hentikan subagent ini');
  }
  if (hint) {
    hint.textContent = active
      ? 'Enter mengirim steering. Esc kembali ke Agent utama tanpa menghentikan subagent.'
      : 'Run selesai. Esc kembali ke Agent utama.';
  }
  renderTranscript(focused);
}

function scheduleRender(): void {
  if (renderTimer !== null) return;
  renderTimer = setTimeout(renderWorkspace, 40);
}

export function focusSubagentRun(id: string): void {
  if (!listSubagentRuns().some(run => run.id === id)) return;
  focusedRunId = id;
  renderWorkspace();
  const transcript = byId('subagentTranscript');
  if (transcript) transcript.scrollTop = transcript.scrollHeight;
}

export function showMainAgentWorkspace(): void {
  focusedRunId = null;
  renderWorkspace();
  document.dispatchEvent(new CustomEvent('cstl:agent-main-workspace'));
  byId('agentMainWorkspaceTab')?.focus();
}

async function copyFocusedTranscript(): Promise<void> {
  const run = listSubagentRuns().find(item => item.id === focusedRunId);
  if (!run) return;
  const sections = run.entries.filter(entry => !entry.hidden).map(entry => {
    const title = entry.kind === 'thinking' ? 'Thinking' : entry.kind === 'tool' ? `Tool: ${entry.name || ''}` : entry.kind.toUpperCase();
    const result = entry.result ? `\n${t('Hasil')}:\n${entry.result}` : '';
    const answer = entry.answer ? `\n${t('Jawaban')}: ${entry.answer}` : '';
    return `[${title}]\n${entry.text}${result}${answer}`;
  });
  const text = `${run.title}\n${run.model}\n\n${sections.join('\n\n')}`;
  try {
    await navigator.clipboard.writeText(text);
    flashHint('Transkrip subagent disalin.');
  } catch {
    flashHint('Clipboard tidak tersedia. Pilih teks transkrip lalu salin manual.');
  }
}

function moveTab(direction: number): void {
  const ids = ['main', ...listSubagentRuns().map(run => run.id)];
  const current = focusedRunId || 'main';
  const index = Math.max(0, ids.indexOf(current));
  const next = ids[(index + direction + ids.length) % ids.length];
  if (next === 'main') showMainAgentWorkspace();
  else focusSubagentRun(next);
  byId<HTMLButtonElement>(next === 'main' ? 'agentMainWorkspaceTab' : `agentWorkspaceTab-${next}`)?.focus();
}

export function initAgentWorkspaceUI(): void {
  if (initialized) return;
  initialized = true;
  subscribeSubagentRuns(scheduleRender);
  onLangChange(scheduleRender);
  byId('agentMainWorkspaceTab')?.addEventListener('click', showMainAgentWorkspace);
  byId('btnAgentBack')?.addEventListener('click', showMainAgentWorkspace);
  byId('btnSubagentCopy')?.addEventListener('click', () => void copyFocusedTranscript());
  byId('btnSubagentClearFinished')?.addEventListener('click', clearFinishedSubagentRuns);
  byId('btnSubagentLatest')?.addEventListener('click', scrollTranscriptToLatest);
  byId('subagentTranscript')?.addEventListener('scroll', event => {
    const transcript = event.currentTarget as HTMLElement;
    const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
    const latest = byId('btnSubagentLatest');
    if (latest) latest.hidden = nearBottom;
  }, { passive: true });
  byId('agentWorkspaceTabList')?.addEventListener('keydown', event => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      moveTab(event.key === 'ArrowRight' ? 1 : -1);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const runs = listSubagentRuns();
      if (event.key === 'Home') showMainAgentWorkspace();
      else if (runs.length) focusSubagentRun(runs[runs.length - 1].id);
    }
  });
  document.addEventListener('keydown', event => {
    const chatPage = byId('chatPage');
    if (!chatPage || chatPage.style.display === 'none') return;
    if (event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      if (focusedRunId) showMainAgentWorkspace();
      else {
        const runs = listSubagentRuns();
        const target = runs.find(run => run.status === 'running' || run.status === 'waiting') || runs[runs.length - 1];
        if (target) focusSubagentRun(target.id);
      }
    } else if (event.key === 'Escape' && focusedRunId) {
      event.preventDefault();
      showMainAgentWorkspace();
    } else if (event.ctrlKey && (event.key === 'PageDown' || event.key === 'PageUp')) {
      event.preventDefault();
      moveTab(event.key === 'PageDown' ? 1 : -1);
    }
  });
  renderWorkspace();
}
