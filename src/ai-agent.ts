import { marked } from 'marked';
import DOMPurify from 'dompurify';
import * as AiFormatModule from './ai-format';
import * as GlossaryModule from './glossary';
import { reviewChangedLines, logDecision } from './harness-state';
import { state, ui, isTranslated } from './state';
import { scrollPreviewToLine } from './selection';
import { getSessionData, getSessionMeta, deleteSessionData, deriveSessionName, legacyChatKey, persistActiveSession, renderSessionList, renameSession, getActiveSessionPointer, writeSessionPointer } from './agent-sessions';
import { activeArchive } from './agent-history-store';
import { failActivePlanStep, getPlanPromptSection, getPlanSnapshot, isAgentRunning, restorePlan, setAgentRunning, drainSteerMessages } from './agent-plan';
import { prepareMutation, translationFields, type TranslationUpdate } from './agent-mutations';
import { applyAgentTranslations, clearAgentTranslations, onUndoLastApply, onRedoLastUndo } from './translate';
import { projectIsClosing, queueAutoSave } from './project';
import { refreshAll, pushUndoSnapshot } from './render';
import { renderGlossaryPreview, mergeGlossaryEntries, formatGlossaryEntry } from './glossary';
import { fetchVndbVnByName, fetchVndbCharacters, fetchAnilistMediaByName, fetchAnilistMediaCharacters, collectVndbGlossaryEntries, collectAnilistGlossaryEntries, applyVndbNameTranslations } from './vndb-anilist';
import type { GlossaryEntry, Line } from './types';
import type { AgentMemory, MemoryCategory, MemoryScope } from './types';

// Providers, SSE parser and key rotation live in ai-client.ts so the agent and
// auto-translate share one request path (idle timeout, cancellation, key rotation).

import {
  chatCompletion,
  describeModelFallback,
  captureAbortScope,
  isAbortScopeCancelled,
  stripThinkingTagsForStream,
  type AbortScopeToken,
  type AgentArtifactMeta,
  type ChatMessage,
  type ChatRole,
  type ToolCallRequest,
} from './ai-client';
import {
  describeStopReason,
  isContentBlockReason,
  isTokenLimitFinish,
  type AgentRunSummary,
  type AgentStopReason,
} from './agent-stop';
import { computeCacheHitRatePct } from './ai-cache';
import { salvageJsonObject } from './json-repair';
import { escapeStoredNewlines } from './string-utils';
import { getLang, t } from './i18n';
import { buildAgentSkillPromptSection, runAgentSkillTool } from './skills';
import type { HarnessArtifact, HarnessArtifactHandler } from './copas-skill-runtime';

export { chatCompletion, type ChatMessage, type ChatRole };
export type { StreamDeltaCallback } from './ai-client';

// Token-based compaction lives in agent-context.ts.
// Rendered inside #agentChatHistory, which is data-i18n-skip, so it is translated
// here rather than by the DOM walker. Resolved lazily: this module is imported
// before app.ts calls initI18n(), so a module-level constant would freeze the
// language that was active at import time.
function welcomeMessage(): string {
  return t('Apa yang ingin kamu terjemahkan atau periksa?');
}

interface ChatStarterPrompt {
  label: string;
  hint: string;
  prompt: string;
}

const CHAT_STARTERS: ChatStarterPrompt[] = [
  {
    label: 'Mode H: ko-pilot manusia',
    hint: 'Eksplorasi penuh, persetujuan konvensi, checkpoint tiap gelombang.',
    prompt: 'Jalankan Copas-Translate-Skill Mode H untuk proyek ini. Mulai dari Phase 0: eksplorasi 100% seluruh skrip, susun ringkasan cerita, matriks sapaan, dan VOICE_PREVIEW.md untuk saya setujui dulu. Setelah saya setujui, terjemahkan per gelombang dengan checkpoint manusia, dan tahan semua temuan review untuk saya pilih.',
  },
  {
    label: 'Mode A: setujui di awal',
    hint: 'Konvensi disetujui sekali, lalu terjemahan dan review berjalan.',
    prompt: 'Jalankan Copas-Translate-Skill Mode A untuk proyek ini. Lakukan Phase 0 dan eksplorasi 100%, tampilkan ringkasan cerita, konvensi, dan VOICE_PREVIEW.md untuk saya setujui, lalu lanjutkan terjemahan sampai QA dan review selesai.',
  },
  {
    label: 'Lanjutkan dari checkpoint',
    hint: 'Baca kondisi proyek dan lanjutkan gelombang yang belum selesai.',
    prompt: 'Periksa kondisi proyek dan file kerja Copas-Skill yang ada, lalu lanjutkan workflow dari checkpoint terakhir. Jangan ulangi tahap yang sudah selesai dan hormati baris human_locked.',
  },
  {
    label: 'QA dan review',
    hint: 'verify, scan, audit, glossary lint, lalu review dengan gate manusia.',
    prompt: 'Jalankan QA dan review dengan Copas-Translate-Skill pada proyek ini: verify, scan --mode all, audit, glossary lint, lanjutkan review --human-gate, lalu tampilkan temuannya untuk saya pilih.',
  },
];

function renderWelcomeState(historyEl: HTMLElement): void {
  const wrap = document.createElement('div');
  wrap.className = 'agent-welcome';
  const title = document.createElement('h2');
  title.className = 'agent-welcome-title';
  title.textContent = welcomeMessage();
  const sub = document.createElement('p');
  sub.className = 'agent-welcome-sub';
  sub.textContent = t('Sebutkan mode H, A, B, atau C di chat untuk memulai.');
  wrap.append(title, sub);
  const list = document.createElement('div');
  list.className = 'agent-starter-list';
  for (const starter of CHAT_STARTERS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'agent-starter';
    const label = document.createElement('span');
    label.className = 'agent-starter-label';
    label.textContent = t(starter.label);
    const hint = document.createElement('span');
    hint.className = 'agent-starter-hint';
    hint.textContent = t(starter.hint);
    btn.append(label, hint);
    btn.addEventListener('click', () => {
      const input = ui.agentInput as HTMLTextAreaElement | null;
      if (!input) return;
      input.value = t(starter.prompt);
      input.focus();
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    list.appendChild(btn);
  }
  wrap.appendChild(list);
  historyEl.appendChild(wrap);
}

/**
 * Renders an agent message to safe HTML. Escapes everything first, then
 * re-adds a whitelist: bold, italic, inline code, fenced blocks, line links.
 * Shared by the saved-history view and the live streaming view so both format
 * identically.
 */
export function renderAgentMessageContent(content: string, opts: { linkLines?: boolean } = {}): string {
  if (hasDsmlMarkup(content)) content = dsmlComment(content);
  const escaped = String(content ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  let html = escaped
    .replace(/```(?:[a-z0-9_-]*)\n?([\s\S]*?)```/gi, (_m, code: string) => {
      return `<pre><code>${code}</code></pre>`;
    })
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>');
  if (opts.linkLines !== false) {
    html = html.replace(
      /\[(?:line|baris|#)\s*(\d+)(?:\s*[–\-]\s*(\d+))?\]/gi,
      (m, a: string, b: string) => {
        const to = b ? ` data-line-to="${b}"` : '';
        return `<span class="agent-line-link" role="button" tabindex="0" data-line="${a}"${to} title="${t('Klik untuk lompat ke baris {n}', { n: a })}">${m}</span>`;
      }
    );
  }
  return html.replace(/\n/g, '<br>');
}

export function renderAgentMarkdownContent(content: string): string {
  const html = marked.parse(String(content ?? ''), { async: false, gfm: true });
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['style'],
  });
}

// Only chrome is localized. Preserve all report text and session content.
function chatLabel(label: string): string {
  return `<span data-chat-label="${label}">${t(label)}</span>`;
}

export function renderHarnessArtifactContent(artifact: AgentArtifactMeta, content: string): string {
  const markdown = artifact.kind === 'markdown';
  const name = markdown
    ? String(artifact.name).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    : chatLabel('Glosarium diperbarui');
  const body = markdown
    ? `<div class="agent-markdown">${renderAgentMarkdownContent(content)}</div>`
    : `<div class="agent-glossary-diff">${renderAgentMessageContent(content, { linkLines: false })}</div>`;
  if (artifact.edited || content.length > 600 || content.split('\n', 10).length >= 10) {
    const label = artifact.edited ? 'Diedit' : 'Laporan lengkap';
    return `<details class="agent-report${artifact.edited ? ' agent-edited-file' : ''}"><summary>${name} · ${chatLabel(label)}</summary>${body}</details>`;
  }
  return `<div class="agent-artifact-name">${name}</div>${body}`;
}

export function renderChatReply(content: string): string {
  const text = hasDsmlMarkup(content) ? dsmlComment(content) : content;
  const body = renderAgentMessageContent(text);
  if (text.length <= 1200 && text.split('\n', 16).length < 16) return body;
  // Keep the full response in one place and expose its opening while closed.
  const lead = text.trim().split(/\n\s*\n/, 1)[0].replace(/\s+/g, ' ');
  const excerpt = Array.from(lead.slice(0, 400)).slice(0, 200).join('');
  const preview = renderAgentMessageContent(excerpt, { linkLines: false }) + (lead.length > excerpt.length ? '…' : '');
  return `<details class="agent-long-reply"><summary><span class="agent-reply-lead">${preview} </span><span class="agent-expand">${chatLabel('Baca selengkapnya')}</span><span class="agent-collapse">${chatLabel('Tampilkan lebih sedikit')}</span></summary><div>${body}</div></details>`;
}

// Language switches must leave pending questions, streamed text and open
// reports intact. The history itself is excluded from the DOM translator.
export function refreshChatLanguage(): void {
  const history = ui.agentChatHistory as HTMLElement | null;
  if (!history) return;
  const welcome = history.querySelector('.agent-welcome');
  if (welcome) {
    const wrapper = document.createElement('div');
    renderWelcomeState(wrapper);
    welcome.replaceWith(wrapper.firstElementChild!);
  }
  history.querySelectorAll<HTMLElement>('[data-chat-label]').forEach(node => {
    if (!node.closest('.agent-markdown')) node.textContent = t(node.dataset.chatLabel!);
  });
  renderSessionsPanel();
}

/**
 * Throttled streaming repaints use the same path, so a streamed reply and its
 * persisted render stay byte-identical.
 */
export function setAgentMessageHtml(
  el: HTMLElement,
  content: string,
  streaming: boolean,
  artifact?: AgentArtifactMeta,
): void {
  el.classList.toggle('streaming', !!streaming);
  el.classList.toggle('agent-artifact', !!artifact);
  el.innerHTML = artifact
    ? renderHarnessArtifactContent(artifact, content)
    : streaming ? renderAgentMessageContent(content) : renderChatReply(content);
}

/** Attached once to the chat history container (event delegation). */
export function attachLineLinkHandler(container: HTMLElement): void {
  if ((container as any)._lineLinkAttached) return;
  (container as any)._lineLinkAttached = true;
  container.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement)?.closest?.('.agent-line-link') as HTMLElement | null;
    if (!target) return;
    const from = Number(target.dataset.line);
    if (!Number.isFinite(from) || from <= 0) return;
    const jumpHook = globalThis as unknown as { __cstlJumpToLine?: (num: number) => void };
    if (jumpHook.__cstlJumpToLine) jumpHook.__cstlJumpToLine(from);
    else scrollPreviewToLine(from);
  });
}

/**
 * Repainting innerHTML on every SSE delta is wasted work once replies get long.
 */
export function createStreamThrottle(): ((fn: () => void) => void) & { cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queued: (() => void) | null = null;
  let lastPaint = 0;
  const throttled = (fn: () => void) => {
    const now = Date.now();
    if (now - lastPaint >= 50) {
      if (timer) clearTimeout(timer);
      timer = null;
      queued = null;
      lastPaint = now;
      fn();
      return;
    }
    queued = fn;
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        lastPaint = Date.now();
        const next = queued;
        queued = null;
        next?.();
      }, 50);
    }
  };
  throttled.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    queued = null;
  };
  return throttled;
}

/** Active session id, persisted per project. */
let activeSessionId: string = '';

export function getActiveSessionId(): string {
  return activeSessionId;
}

function syncSubagentSession(): void {
  // Lazy loading avoids the existing ai-agent/subagent module cycle.
  void import('./agent-subagent').then(m => m.setSubagentSession(activeSessionId)).catch(() => {});
}

function saveActiveSessionPointer(): void {
  writeSessionPointer(activeSessionId);
}

/** Serializes the conversation into the active session slot; no-ops without a session. */
function persistCurrentSession(): void {
  if (!activeSessionId) return;
  const toSave = chatHistory.filter(m => m.role !== 'system' && !m._internal);
  if (!toSave.length) return;
  const name = deriveSessionNameFromHistory(toSave);
  // Share ordinary messages between the transcript and model context. Internal
  // tool exchanges are model-only and archived transcript entries are UI-only.
  const history = chatHistory.filter(m => m.role !== 'system');
  persistActiveSession(activeSessionId, name, JSON.stringify(history), toSave.length, { plan: getPlanSnapshot(), stop: lastAgentRunSummary });
}

function deriveSessionNameFromHistory(msgs: { role: string; content: string }[]): string {
  const firstUser = msgs.find(m => m.role === 'user')?.content || '';
  return deriveSessionName(firstUser);
}

/** Not persisted until the first message. */
export function createNewSession(): string {
  if (isAgentRunning()) return activeSessionId;
  resetSessionCacheUsageStats();
  activeSessionId = `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  saveActiveSessionPointer();
  syncSubagentSession();
  return activeSessionId;
}

const IMPORTANT_MARKDOWN_FILES: Record<string, true> = {
  'voice_preview.md': true,
  'catatan_cerita.md': true,
  'style_guide.md': true,
  'human_questions.md': true,
  'polish_redlines.md': true,
};

function isImportantHarnessMarkdown(path: string): boolean {
  const name = String(path).replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '';
  return IMPORTANT_MARKDOWN_FILES[name] === true
    || /^review(?:_[a-z0-9-]+)?\.md$/.test(name)
    || /^wave_[a-z0-9-]+\.md$/.test(name);
}

type SavedChatMessage = ChatMessage;

// Session payloads may originate in an imported backup. System prompts are
// always rebuilt locally. Never send an incomplete native batch to a provider.
function readSession(raw: string): SavedChatMessage[] | null {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(data)) return null;
  const result: ChatMessage[] = [];
  let pending: ChatMessage[] = [];
  const ids = new Set<string>();
  for (const m of data) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
    if (!m._internal) {
      if (!m._displayOnly) { pending = []; ids.clear(); }
      result.push(m);
      continue;
    }
    const item: ChatMessage = { role: m.role, content: m.content, _internal: true };
    if (m._toolCallId) {
      if (m.role !== 'user' || !ids.delete(m._toolCallId)) continue;
      pending.push({ ...item, _toolCallId: m._toolCallId, _toolName: String(m._toolName || '') });
      if (!ids.size) result.push(...pending);
      continue;
    }
    pending = [];
    ids.clear();
    if (m._nativeToolCalls) {
      const calls = m._nativeToolCalls;
      if (m.role !== 'assistant' || !Array.isArray(calls) || !calls.length ||
        !calls.every(c => c && typeof c.id === 'string' && c.id && typeof c.name === 'string' && c.arguments && typeof c.arguments === 'object')) continue;
      for (const call of calls) ids.add(call.id);
      if (ids.size !== calls.length) { ids.clear(); continue; }
      pending.push({ ...item, _nativeToolCalls: calls });
    } else {
      result.push(item);
    }
  }
  return result;
}

function appendSavedMessages(messages: SavedChatMessage[]): void {
  for (const message of messages) {
    if (message._internal) {
      chatHistory.push(message);
      continue;
    }
    if (!message.content) continue;
    const legacyDsml = message.role === 'assistant' && !message._artifact && !message._thinking && hasDsmlMarkup(message.content);
    const content = legacyDsml ? dsmlComment(message.content) : message.content;
    if (!content) continue;
    let normalized: ChatMessage | null = {
      role: message.role,
      content,
      _displayOnly: legacyDsml || !!message._artifact || message._displayOnly === true || message._toolActivity === true || message._thinking === true,
      _toolActivity: message._toolActivity === true,
      _thinking: message._thinking === true,
      _artifact: message._artifact,
    };
    if (normalized._displayOnly && !normalized._artifact && normalized.role === 'assistant' && !normalized._thinking) {
      const markdown = normalized.content.match(/^\*\*File harness: `([^`]+)`\*\*\n\n([\s\S]*)$/);
      if (markdown) {
        normalized = isImportantHarnessMarkdown(markdown[1])
          ? { ...normalized, content: markdown[2], _artifact: { kind: 'markdown', name: markdown[1] } }
          : null;
      } else if (normalized.content.startsWith('**Glosarium proyek**')) {
        const lines = normalized.content.replace(/^\*\*Glosarium proyek\*\*\s*/, '').split(/\r?\n/).filter(line => line.trim());
        const preview = lines.slice(0, 12);
        const suffix = lines.length > preview.length ? `\n… ${lines.length - preview.length} entri lain tersimpan di glossary.` : '';
        normalized = {
          ...normalized,
          content: `${lines.length} entri dalam snapshot\n\n${preview.join('\n')}${suffix}`,
          _artifact: { kind: 'glossary', name: 'Glosarium proyek' },
        };
      }
    }
    if (normalized) chatHistory.push(normalized);
  }
}

export function switchToSession(sessionId: string): SavedChatMessage[] | null {
  if (isAgentRunning()) return null;
  const raw = getSessionData(sessionId);
  const messages = raw === null ? null : readSession(raw);
  if (!messages) return null;
  if (sessionId !== activeSessionId) persistCurrentSession();
  resetSessionCacheUsageStats();
  activeSessionId = sessionId;
  restoreSessionProgress(sessionId);
  saveActiveSessionPointer();
  syncSubagentSession();
  return messages;
}

export function saveChatHistory(): void {
  try {
    // Non-session fallback for projects without a session pointer.
    const toSave = chatHistory.filter(m => m.role !== 'system' && !m._internal);
    if (activeSessionId) {
      persistCurrentSession();
    } else {
      localStorage.setItem(legacyChatKey(state.currentProjectId), JSON.stringify(toSave));
    }
  } catch (e) {
    console.warn('Gagal menyimpan chat history:', e);
  }
}

export function loadChatHistory(): void {
  if (isAgentRunning()) return;
  resetSessionCacheUsageStats();
  activeSessionId = getActiveSessionPointer();
  restoreSessionProgress(activeSessionId);
  chatHistory.length = 0;
  chatHistory.push({ role: 'system', content: buildSystemPrompt() });
  const raw = activeSessionId ? getSessionData(activeSessionId) : null;
  if (raw !== null) {
    const messages = readSession(raw);
    if (messages) appendSavedMessages(messages);
    else {
      activeSessionId = '';
      console.warn('Invalid agent session. Original data preserved.');
    }
  } else if (!activeArchive(state.currentProjectId)) {
    try {
      const legacy = localStorage.getItem(legacyChatKey(state.currentProjectId));
      const messages = legacy && readSession(legacy);
      if (messages?.length) {
        appendSavedMessages(messages);
        createNewSession();
        persistCurrentSession();
      }
    } catch (e) { console.warn('Gagal memuat chat history:', e); }
  }
  syncSubagentSession();
}

/** Resets in-memory history, DOM view and token meter without deleting stored sessions. */
function resetChatView(): void {
  restoreSessionProgress('');
  chatHistory.length = 0;
  chatHistory.push({ role: 'system', content: buildSystemPrompt() });
  const historyEl = ui.agentChatHistory as HTMLElement;
  if (historyEl) {
    historyEl.innerHTML = '';
    renderWelcomeState(historyEl);
  }
  updateTokenMeter();
}

export function clearChatHistory(): void {
  if (isAgentRunning()) return;
  if (activeSessionId) {
    removeSession(activeSessionId);
    activeSessionId = '';
    saveActiveSessionPointer();
  }
  try { localStorage.removeItem(legacyChatKey(state.currentProjectId)); } catch {}
  resetChatView();
  syncSubagentSession();
  renderSessionsPanel();
}

function restoreSessionProgress(id: string): void {
  const meta = id ? getSessionMeta(id) : undefined;
  restorePlan(meta?.plan);
  lastAgentRunSummary = typeof meta?.stop?.message === 'string' ? meta.stop : null;
}

export function forkAgentSession(message: ChatMessage): string | null {
  if (isAgentRunning()) return null;
  const history = chatHistory.filter(m => m.role !== 'system');
  const index = history.indexOf(message);
  if (index < 0 || message._internal || message._displayOnly) return null;
  const prefix = readSession(JSON.stringify(history.slice(0, index + 1)));
  if (!prefix?.length) return null;
  if (!activeSessionId) createNewSession();
  persistCurrentSession();
  const parentId = activeSessionId;
  const id = createNewSession();
  const visible = prefix.filter(m => !m._internal);
  persistActiveSession(id, deriveSessionNameFromHistory(visible), JSON.stringify(prefix), visible.length, { parentId, branchFromIndex: index });
  resetChatView();
  appendSavedMessages(prefix);
  renderChatHistory();
  renderSessionsPanel();
  void updateTokenMeter();
  return id;
}

function attachBranchAction(el: HTMLElement, message: ChatMessage): void {
  if (message._displayOnly || message._internal || !message.content.trim()) return;
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'agent-branch-action btn btn-outline btn-xs';
  action.textContent = t('Cabangkan dari sini');
  action.addEventListener('click', () => {
    if (forkAgentSession(message)) (ui.agentInput as HTMLElement | undefined)?.focus();
  });
  el.appendChild(action);
}

export function attachLatestBranchActions(user: HTMLElement, reply: HTMLElement, text: string): void {
  for (let i = chatHistory.length - 1; i >= 0; i--) {
    const m = chatHistory[i];
    if (m.role === 'user' && !m._internal && !m._displayOnly && m.content === text) {
      attachBranchAction(user, m);
      break;
    }
  }
  const last = chatHistory.at(-1);
  if (last?.role === 'assistant' && reply.classList.contains('assistant')) attachBranchAction(reply, last);
}

export function renderChatHistory(): void {
  if (isAgentRunning()) return;
  const historyEl = ui.agentChatHistory as HTMLElement;
  if (!historyEl) return;
  historyEl.innerHTML = '';
  let hasContent = false;
  for (const m of chatHistory) {
    if (m.role === 'system') continue;
    if (m._internal) continue;
    if (m._thinking) {
      const { details, body } = createThinkingPanel();
      body.textContent = m.content;
      historyEl.appendChild(details);
      hasContent = true;
      continue;
    }
    const div = document.createElement('div');
    if (m._toolActivity) {
      div.className = 'agent-msg system agent-tool-activity';
      div.textContent = m.content;
    } else if (m.role === 'user') {
      div.className = 'agent-msg user';
      div.textContent = m.content;
    } else {
      div.className = `agent-msg ${m.role}`;
      setAgentMessageHtml(div, m.content, false, m._artifact);
      if (!div.innerHTML) continue;
    }
    attachBranchAction(div, m);
    historyEl.appendChild(div);
    hasContent = true;
  }
  if (lastAgentRunSummary?.reason && lastAgentRunSummary.reason !== 'completed') {
    const stop = document.createElement('div');
    stop.className = 'agent-msg system';
    stop.textContent = lastAgentRunSummary.message;
    historyEl.appendChild(stop);
    hasContent = true;
  }
  if (!hasContent) {
    renderWelcomeState(historyEl);
  }
  historyEl.scrollTop = historyEl.scrollHeight;
}

/**
 * Renders a question card with option buttons. Resolving writes the chosen
 * answer back into the card so the transcript stays readable.
 */
export function showSubagentQuestion(id: string, question: string, options: string[]): void {
  const gateArea = typeof document !== 'undefined' ? document.getElementById('agentGateArea') : null;
  const inGateArea = !!(gateArea && typeof gateArea.querySelector === 'function');
  const hostEl = (inGateArea ? gateArea : ui.agentChatHistory) as HTMLElement | null;
  if (!hostEl) return;
  // A newer question replaces an unanswered main-thread card in the gate area
  // only visually via its own slot; each card keeps its own id so answers bind
  // strictly to their own question id.
  const card = document.createElement('div');
  card.className = inGateArea
    ? 'agent-msg assistant agent-question-card gate-card gate-question-card'
    : 'agent-msg assistant agent-question-card';
  card.style.cssText = 'width: 100%; max-width: 94%; box-sizing: border-box;';
  card.dataset.questionId = id;

  const qEl = document.createElement('div');
  qEl.className = 'agent-question-text';
  qEl.innerHTML = renderAgentMessageContent(`**${t('Agent bertanya')}:** ${question}`);
  card.appendChild(qEl);

  const optsEl = document.createElement('div');
  optsEl.className = 'agent-question-options';
  optsEl.style.cssText = 'display: flex; flex-direction: column; gap: 8px; margin: 8px 0; width: 100%;';
  options.forEach((opt, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-outline btn-sm agent-question-option';
    btn.style.cssText = [
      'display: flex',
      'align-items: flex-start',
      'justify-content: flex-start',
      'gap: 8px',
      'width: 100%',
      'max-width: 100%',
      'min-width: 0',
      'height: auto',
      'min-height: 36px',
      'padding: 8px 12px',
      'white-space: normal',
      'word-break: break-word',
      'overflow-wrap: anywhere',
      'text-align: left',
      'line-height: 1.4',
      'font-weight: 500',
      'box-sizing: border-box',
    ].join('; ');

    const numSpan = document.createElement('span');
    numSpan.className = 'agent-question-option-num';
    numSpan.style.cssText = 'flex-shrink: 0; font-weight: 700; color: var(--primary); font-family: var(--font-mono); font-size: 12px; line-height: 1.4;';
    numSpan.textContent = `${idx + 1}.`;

    const textSpan = document.createElement('span');
    textSpan.className = 'agent-question-option-label';
    textSpan.style.cssText = 'flex: 1; min-width: 0; white-space: normal; word-break: break-word; overflow-wrap: anywhere; text-align: left; line-height: 1.4;';
    textSpan.textContent = opt.replace(/^\s*\d+[\.\)]\s*/, '');

    btn.append(numSpan, textSpan);
    btn.addEventListener('click', () => {
      if (card.dataset.answered) return;
      card.dataset.answered = '1';
      optsEl.querySelectorAll('button').forEach(b => (b as HTMLButtonElement).disabled = true);
      btn.classList.remove('btn-outline');
      btn.classList.add('btn-primary');
      btn.style.opacity = '0.95';
      numSpan.style.color = '#fff';
      import('./agent-subagent').then(m => m.resolveSubagentQuestion(id, opt));
    });
    optsEl.appendChild(btn);
  });
  card.appendChild(optsEl);

  // Free text: the main input forwards as the answer.
  const hint = document.createElement('div');
  hint.className = 'agent-question-hint';
  hint.dataset.chatLabel = options.length ? 'Atau ketik jawaban lain di kotak input di bawah.' : 'Ketik jawabanmu di kotak input di bawah.';
  hint.textContent = t(hint.dataset.chatLabel);
  card.appendChild(hint);

  const answerWithFreeText = (text: string) => {
    if (card.dataset.answered) return false;
    card.dataset.answered = '1';
    optsEl.querySelectorAll('button').forEach(b => (b as HTMLButtonElement).disabled = true);
    const ansEl = document.createElement('div');
    ansEl.className = 'agent-question-answered';
    ansEl.textContent = text;
    card.appendChild(ansEl);
    import('./agent-subagent').then(m => m.resolveSubagentQuestion(id, text));
    if (inGateArea) {
      setTimeout(() => {
        card.remove?.();
        if (gateArea) {
          const anyLeft = gateArea.querySelector('.gate-card') !== null;
          gateArea.hidden = !anyLeft;
          gateArea.style.display = anyLeft ? 'flex' : 'none';
        }
      }, 1500);
    }
    return true;
  };
  (card as HTMLElement & { __cstlAnswerQuestion?: (text: string) => boolean }).__cstlAnswerQuestion = answerWithFreeText;

  const cleanupGateCard = () => {
    card.remove?.();
    if (inGateArea && gateArea) {
      const anyLeft = gateArea.querySelector('.gate-card') !== null;
      gateArea.hidden = !anyLeft;
      gateArea.style.display = anyLeft ? 'flex' : 'none';
    }
  };
  card.addEventListener('click', (ev: Event) => {
    const target = ev.target as HTMLElement | null;
    if (target?.closest?.('.agent-question-option') && card.dataset.answered) {
      setTimeout(cleanupGateCard, 1500);
    }
  });

  hostEl.appendChild(card);
  if (inGateArea && gateArea) {
    gateArea.hidden = false;
    gateArea.style.display = 'flex';
    const hook = globalThis as unknown as { __cstlOpenChatForGate?: () => void };
    hook.__cstlOpenChatForGate?.();
  } else {
    hostEl.scrollTop = hostEl.scrollHeight;
  }
}

function getProjectStats() {
  const visible = state.lines.filter(l => !l._hidden);
  const total = visible.length;
  const rawTotal = state.lines.length;
  const translated = visible.filter(l => l.is_translated).length;
  const untranslated = total - translated;
  const percent = total ? Math.round((translated / total) * 100) : 0;
  const files = [...new Set(visible.map(l => l.file).filter(Boolean))];
  return [
    `=== RINGKASAN PROYEK ===`,
    `Total Baris: ${total}${rawTotal > total ? ` (${rawTotal - total} terfilter, dari total ${rawTotal} baris)` : ''}`,
    `Sudah Diterjemahkan: ${translated} (${percent}%)`,
    `Belum Diterjemahkan: ${untranslated}`,
    `Bahasa Sumber: ${state.sourceLang}`,
    `Bahasa Target: ${state.targetLang}`,
    `Jumlah File: ${files.length}`,
    files.length ? `Daftar File: ${files.join(', ')}` : '',
  ].filter(Boolean).join('\n');
}

function searchLines(query: string) {
  const lower = query.toLowerCase();
  const results = state.lines.filter(l =>
    !l._hidden && (
      (l.message || '').toLowerCase().includes(lower) ||
      (l.trans_message || '').toLowerCase().includes(lower) ||
      (l.name || '').toLowerCase().includes(lower) ||
      (l.trans_name || '').toLowerCase().includes(lower)
    )
  ).slice(0, 50);
  if (!results.length) return `Tidak ditemukan baris yang mengandung: "${query}"`;
  return results.map(l =>
    `[Baris ${l.line_num}] ${l.name ? `(${l.name})` : ''}\nAsli: ${l.message}\nTerjemahan: ${l.trans_message || '(belum diterjemahkan)'}`
  ).join('\n\n');
}

function getLines(start: number, end: number) {
  const results = state.lines.filter(l => !l._hidden && l.line_num >= start && l.line_num <= end).slice(0, 50);
  if (!results.length) return `Tidak ada baris antara ${start}-${end}`;
  return results.map(l =>
    `[Baris ${l.line_num}] ${l.name ? `Karakter: ${l.name}` : '(Narasi)'}\nAsli: ${l.message}\nTerjemahan: ${l.trans_message || '(belum diterjemahkan)'}${l.trans_name ? `\nNama Terjemahan: ${l.trans_name}` : ''}`
  ).join('\n\n');
}

function getContext(line_num: number, radius: number) {
  const r = Math.min(Math.max(radius || 3, 1), 20);
  const target = state.lines.find(l => l.line_num === line_num);
  if (!target) return `Baris ${line_num} tidak ditemukan.`;
  const visible = state.lines.filter(l => !l._hidden);
  const idx = visible.findIndex(l => l.line_num === line_num);
  const results = idx >= 0
    ? visible.slice(Math.max(0, idx - r), Math.min(visible.length, idx + r + 1))
    : visible.filter(l => l.line_num >= line_num - r && l.line_num <= line_num + r);
  if (!results.length) return `Baris ${line_num} tidak ditemukan atau terfilter.`;
  return results.map(l => {
    const marker = l.line_num === line_num ? ' <<< TARGET' : '';
    return `[Baris ${l.line_num}${marker}] ${l.name ? `(${l.name})` : '(Narasi)'}\nAsli: ${l.message}\nTerjemahan: ${l.trans_message || '(belum)'}`;
  }).join('\n\n');
}

function getCharacterNames() {
  const map = new Map<string, Set<string>>();
  for (const l of state.lines) {
    if (l._hidden || !l.name) continue;
    if (!map.has(l.name)) map.set(l.name, new Set());
    if (l.trans_name) map.get(l.name)!.add(l.trans_name);
  }
  if (!map.size) return 'Tidak ada karakter dengan nama speaker dalam proyek ini.';
  const lines: string[] = ['=== DAFTAR KARAKTER ==='];
  for (const [orig, transSet] of map.entries()) {
    const transArr = [...transSet];
    if (transArr.length === 0) lines.push(`${orig} -> (belum diterjemahkan)`);
    else if (transArr.length === 1) lines.push(`${orig} -> ${transArr[0]}`);
    else lines.push(`${orig} -> [INKONSISTEN: ${transArr.join(' / ')}]`);
  }
  return lines.join('\n');
}

function analyzeQuality(limit: number) {
  const lim = Math.min(limit || 20, 50);
  const issues: string[] = [];
  const untrans = state.lines.filter(l => !l.is_translated).slice(0, lim);
  if (untrans.length) {
    issues.push(`--- Belum Diterjemahkan (${untrans.length} pertama dari ${state.lines.filter(l => !l.is_translated).length}) ---`);
    untrans.forEach(l => issues.push(`[Baris ${l.line_num}] ${l.name || 'Narasi'}: ${l.message}`));
  }
  const tooShort = state.lines.filter(l =>
    l.is_translated && l.trans_message && l.message.length > 10 && l.trans_message.length < l.message.length * 0.2
  ).slice(0, 10);
  if (tooShort.length) {
    issues.push(`\n--- Terjemahan Terlalu Pendek (mencurigakan) ---`);
    tooShort.forEach(l => issues.push(`[Baris ${l.line_num}] Asli: "${l.message}" -> Terjemahan: "${l.trans_message}"`));
  }
  const nameMap = new Map<string, Set<string>>();
  for (const l of state.lines) {
    if (!l.name || !l.trans_name) continue;
    if (!nameMap.has(l.name)) nameMap.set(l.name, new Set());
    nameMap.get(l.name)!.add(l.trans_name);
  }
  const inconsistentNames = [...nameMap.entries()].filter(([, s]) => s.size > 1);
  if (inconsistentNames.length) {
    issues.push(`\n--- Nama Karakter Tidak Konsisten ---`);
    inconsistentNames.forEach(([orig, transSet]) =>
      issues.push(`"${orig}" diterjemahkan sebagai: ${[...transSet].join(', ')}`)
    );
  }
  return issues.length ? issues.join('\n') : 'Tidak ditemukan masalah kualitas yang signifikan.';
}

function getProgressReport() {
  const fileMap = new Map<string, { total: number; translated: number }>();
  for (const l of state.lines) {
    if (l._hidden) continue;
    const f = l.file || '(tidak diketahui)';
    if (!fileMap.has(f)) fileMap.set(f, { total: 0, translated: 0 });
    const entry = fileMap.get(f)!;
    entry.total++;
    if (l.is_translated) entry.translated++;
  }
  const lines = ['=== LAPORAN PROGRESS PER FILE ==='];
  for (const [file, { total, translated }] of fileMap.entries()) {
    const pct = total ? Math.round((translated / total) * 100) : 0;
    const bar = '#'.repeat(Math.round(pct / 10)) + '-'.repeat(10 - Math.round(pct / 10));
    lines.push(`${file}\n  [${bar}] ${translated}/${total} (${pct}%)`);
  }
  return lines.join('\n');
}

function mutationSkippedNote(plan: { locked: number[]; conflicts: number[]; missing: number[] }): string {
  const skipped = (label: string, nums: number[]) => nums.length
    ? ' Baris ' + label + ' dilewati: ' + nums.slice(0, 30).join(', ') + '.' : '';
  return skipped('human_locked', plan.locked) + skipped('berubah bersamaan', plan.conflicts)
    + skipped('tidak ditemukan', plan.missing);
}

async function applyTranslations(updates: TranslationUpdate[], ctx: { isCancelled: () => boolean; onUpdate?: (msg: string) => void } = { isCancelled: () => false }) {
  try {
    const rawList = Array.isArray(updates) ? updates : [];
    const plan = prepareMutation(rawList, u => u.num, translationFields);
    const { items } = plan;
    const { gateMutation } = await import('./agent-review');
    const approved = await gateMutation('applyTranslations', items, {
      isCancelled: () => ctx.isCancelled() || plan.projectChanged(),
      onUpdate: ctx.onUpdate,
    });
    if (!approved) return 'Dibatalkan oleh user lewat preview mutasi. Tidak ada perubahan diterapkan. Tanyakan apa yang ingin diubah.';

    if (ctx.isCancelled()) return 'Dibatalkan.';
    const list = plan.ready();
    const applied = applyAgentTranslations(list);
    const { verifyMutatedLines, formatVerifyReport } = await import('./agent-review');
    const report = formatVerifyReport(verifyMutatedLines(list.map(u => u.num)));
    const skippedNote = mutationSkippedNote(plan);
    return `Berhasil menerapkan terjemahan ke ${applied} baris.${skippedNote}${report}`;
  } catch (e: any) {
    return `Gagal menerapkan terjemahan: ${e.message}`;
  }
}

function editPrompt(promptType: string, newPrompt: string): string {
  const pt = String(promptType || '').toLowerCase().trim();
  const np = String(newPrompt || '').trim();
  if (!np) return 'Error: new_prompt tidak boleh kosong.';
  const map: Record<string, string> = {
    translation: 'aiInstructionHeader',
    glossary: 'glossaryPrompt',
    ai_check: 'aiCheckPrompt',
    aicheck: 'aiCheckPrompt',
    agent: 'agentPrompt',
  };
  const field = map[pt];
  if (!field) {
    return `Error: prompt_type tidak valid: "${promptType}". Pilihan: translation, glossary, ai_check, agent.`;
  }
  (state as any)[field] = np;
  queueAutoSave();
  return `Prompt "${pt}" berhasil diperbarui (${np.length} karakter).`;
}

function editGlossary(newGlossary: string): string {
  const ng = String(newGlossary ?? '');
  state.glossaryText = ng;
  renderGlossaryPreview();
  queueAutoSave();
  const entryCount = ng.trim() ? ng.trim().split(/\r?\n/).filter((l: string) => l.trim()).length : 0;
  return `Glosarium berhasil diperbarui (${entryCount} baris).`;
}

interface SettingMeta {
  field: keyof typeof state;
  type: 'boolean' | 'number' | 'string';
  desc: string;
}

const SETTING_REGISTRY: Record<string, SettingMeta> = {
  showFurigana: { field: 'showFurigana', type: 'boolean', desc: 'Tampilkan furigana di teks Jepang' },
  checkKanaResidue: { field: 'checkKanaResidue', type: 'boolean', desc: 'Cek sisa kana di terjemahan' },
  checkSimilarity: { field: 'checkSimilarity', type: 'boolean', desc: 'Cek kemiripan asli-terjemahan' },
  checkLinebreak: { field: 'checkLinebreak', type: 'boolean', desc: 'Cek konsistensi linebreak' },
  checkLengthRatio: { field: 'checkLengthRatio', type: 'boolean', desc: 'Cek rasio panjang terjemahan' },
  checkLanguage: { field: 'checkLanguage', type: 'boolean', desc: 'Cek bahasa terjemahan' },
  checkPunctuation: { field: 'checkPunctuation', type: 'boolean', desc: 'Cek tanda baca' },
  checkUntransName: { field: 'checkUntransName', type: 'boolean', desc: 'Cek nama karakter JP belum diterjemahkan' },
  enableUncertainMarking: { field: 'enableUncertainMarking', type: 'boolean', desc: 'Tandai baris yang belum pasti' },
  useDialogueTags: { field: 'useDialogueTags', type: 'boolean', desc: 'Gunakan tag [D]/[N] pada format nomor' },
  enableBackgroundChaining: { field: 'enableBackgroundChaining', type: 'boolean', desc: 'Aktifkan background chaining' },
  disableEmptyLineValidation: { field: 'disableEmptyLineValidation', type: 'boolean', desc: 'Matikan validasi baris kosong' },
  aiFilterThinkingOutput: { field: 'aiFilterThinkingOutput', type: 'boolean', desc: 'Filter <think> tag dari output AI' },
  aiMergeSystemPrompt: { field: 'aiMergeSystemPrompt', type: 'boolean', desc: 'Merge system prompt ke user (workaround gateway yang drop system di OpenAI-compatible)' },
  fontSize: { field: 'fontSize', type: 'number', desc: 'Ukuran font (8-32)' },
  contextLines: { field: 'contextLines', type: 'number', desc: 'Jumlah baris konteks (0-100)' },
  selectionBatchSize: { field: 'selectionBatchSize', type: 'number', desc: 'Ukuran batch seleksi (1-500)' },
  glossaryBatchSize: { field: 'glossaryBatchSize', type: 'number', desc: 'Ukuran batch glosarium (1-500)' },
  aiCheckBatchSize: { field: 'aiCheckBatchSize', type: 'number', desc: 'Ukuran batch AI check (1-500)' },
  parallelBatchSize: { field: 'parallelBatchSize', type: 'number', desc: 'Jumlah request paralel ke API (1-10)' },
  agentMaxTurns: { field: 'agentMaxTurns', type: 'number', desc: 'Maksimum turn AI agent. 0 = unlimited (3-999, 0 = tanpa batas)' },
  subagentWorkers: { field: 'subagentWorkers', type: 'number', desc: 'Jumlah worker paralel untuk subagent (1-10, default 3)' },
  similarityThreshold: { field: 'similarityThreshold', type: 'number', desc: 'Threshold kemiripan (0.01-0.99)' },
  lengthRatioThreshold: { field: 'lengthRatioThreshold', type: 'number', desc: 'Threshold rasio panjang (1-10)' },
  sourceLang: { field: 'sourceLang', type: 'string', desc: 'Bahasa sumber' },
  targetLang: { field: 'targetLang', type: 'string', desc: 'Bahasa target' },
  regexFilter: { field: 'regexFilter', type: 'string', desc: 'Regex filter baris' },
  regexFilterCase: { field: 'regexFilterCase', type: 'boolean', desc: 'Regex filter case sensitive (ON=case-sensitive, OFF=case-insensitive)' },
  epubTags: { field: 'epubTags', type: 'string', desc: 'Tag HTML untuk parsing EPUB' },
  aiThinkingMode: { field: 'aiThinkingMode', type: 'string', desc: 'Mode thinking AI (default|off|on)' },
  tavilyApiKey: { field: 'tavilyApiKey', type: 'string', desc: 'Tavily API Key untuk web search (kosong = tidak aktif)' },
};

function listSettings(): string {
  const lines: string[] = ['=== DAFTAR SETTING ==='];
  for (const [name, meta] of Object.entries(SETTING_REGISTRY)) {
    const current = (state as any)[meta.field];
    const valStr = meta.type === 'boolean' ? (current ? 'ON' : 'OFF') : String(current);
    lines.push(`- ${name} (${meta.type}): ${valStr}, ${meta.desc}`);
  }
  return lines.join('\n');
}

function toggleSetting(settingName: string, value: any): string {
  const meta = SETTING_REGISTRY[String(settingName || '').trim()];
  if (!meta) {
    return `Error: setting tidak dikenal: "${settingName}". Gunakan listSettings() untuk melihat daftar setting.`;
  }
  const field = meta.field;
  let applied: any;

  if (meta.type === 'boolean') {
    // value bisa: true/false, "on"/"off", "true"/"false", 1/0, atau undefined (toggle)
    if (value === undefined || value === null || value === '') {
      applied = !(state as any)[field];
    } else if (typeof value === 'boolean') {
      applied = value;
    } else if (typeof value === 'number') {
      applied = value !== 0;
    } else {
      const s = String(value).toLowerCase().trim();
      if (s === 'on' || s === 'true' || s === '1' || s === 'yes') applied = true;
      else if (s === 'off' || s === 'false' || s === '0' || s === 'no') applied = false;
      else return `Error: nilai boolean tidak valid: "${value}". Gunakan true/false, on/off, atau 1/0.`;
    }
    (state as any)[field] = applied;
  } else if (meta.type === 'number') {
    const num = typeof value === 'number' ? value : parseFloat(String(value));
    if (isNaN(num)) return `Error: nilai number tidak valid: "${value}".`;
    if (field === 'fontSize' && (num < 8 || num > 32)) return 'Error: fontSize harus 8-32.';
    if (field === 'contextLines' && (num < 0 || num > 100)) return 'Error: contextLines harus 0-100.';
    if ((field === 'selectionBatchSize' || field === 'glossaryBatchSize' || field === 'aiCheckBatchSize') && (num < 1 || num > 500)) return `Error: ${field} harus 1-500.`;
    if (field === 'parallelBatchSize' && (num < 1 || num > 10)) return 'Error: parallelBatchSize harus 1-10.';
    if (field === 'agentMaxTurns' && (num !== 0 && (num < 3 || num > 999))) return 'Error: agentMaxTurns harus 3-999, atau 0 untuk unlimited.';
    if (field === 'subagentWorkers' && (num < 1 || num > 10)) return 'Error: subagentWorkers harus 1-10.';
    if (field === 'similarityThreshold' && (num < 0.01 || num > 0.99)) return 'Error: similarityThreshold harus 0.01-0.99.';
    if (field === 'lengthRatioThreshold' && (num < 1 || num > 10)) return 'Error: lengthRatioThreshold harus 1-10.';
    applied = num;
    (state as any)[field] = applied;
  } else {
    if (value === undefined || value === null) return `Error: nilai string diperlukan untuk "${settingName}".`;
    const s = String(value);
    if (field === 'regexFilter' && s) {
      try { new RegExp(s, 'u'); } catch (e: any) { return `Error: regex tidak valid: ${e.message}`; }
    }
    if (field === 'aiThinkingMode' && !['default', 'off', 'on'].includes(s.toLowerCase())) {
      return 'Error: aiThinkingMode harus "default", "off", atau "on".';
    }
    applied = s;
    (state as any)[field] = applied;
  }

  if (field === 'fontSize') {
    document.documentElement.style.setProperty('--content-font-size', applied + 'px');
  }
  refreshAll();
  renderGlossaryPreview();
  queueAutoSave();

  const valDisplay = meta.type === 'boolean' ? (applied ? 'ON' : 'OFF') : String(applied);
  return `Setting "${settingName}" diubah ke ${valDisplay}.`;
}

const EDITABLE_LINE_FIELDS = new Set([
  'message', 'name', 'trans_message', 'trans_name', 'is_translated',
  'file', '_hidden', '_glossary_extracted', '_ai_checked',
  // EPUB
  'epub_selector', 'epub_id',
]);

function applyLineEdit(l: Line, fields: Record<string, any>): string[] {
  const changed: string[] = [];
  for (const [key, val] of Object.entries(fields)) {
    if (!EDITABLE_LINE_FIELDS.has(key)) continue;
    if (key === 'is_translated' || key === '_hidden' || key === '_glossary_extracted' || key === '_ai_checked') {
      (l as any)[key] = !!val;
    } else if (val === null) {
      (l as any)[key] = null;
    } else {
      // Field terjemahan mempertahankan spasi di akhir kalimat, sama seperti
      // editor baris: spasi itu sering disengaja (mis. jarak sebelum jeda).
      const text = String(val);
      (l as any)[key] = (key === 'trans_message' || key === 'trans_name')
        ? escapeStoredNewlines(text, { preserveTrailingSpace: true })
        : text.replace(/\r?\n/g, '\\n').trim();
    }
    changed.push(key);
  }
  return changed;
}

function editLine(lineNum: number, fields: Record<string, any>): string {
  const l = state.lineByNum.get(lineNum);
  if (!l) return `Error: baris ${lineNum} tidak ditemukan.`;
  if (l.human_locked) return `Error: baris ${lineNum} human_locked dan tidak boleh ditimpa proses otomatis. Minta pengguna mengeditnya manual di Editor atau sheet.`;
  if (!fields || typeof fields !== 'object') return 'Error: fields harus berupa object.';
  const validFields = Object.keys(fields).filter(k => EDITABLE_LINE_FIELDS.has(k));
  if (!validFields.length) {
    return `Error: tidak ada field yang valid. Field yang bisa diedit: ${[...EDITABLE_LINE_FIELDS].join(', ')}.`;
  }
  pushUndoSnapshot();
  const changed = applyLineEdit(l, fields);
  reviewChangedLines([lineNum]);
  refreshAll();
  queueAutoSave();
  return `Baris ${lineNum} berhasil diedit. Field diubah: ${changed.join(', ')}.`;
}

async function editLines(updates: {line_num: number, fields: Record<string, any>}[], ctx: { isCancelled: () => boolean; onUpdate?: (msg: string) => void } = { isCancelled: () => false }): Promise<string> {
  const rawList = Array.isArray(updates) ? updates : [];
  // A worker can send separate field edits for the same line. Preview the
  // combined result once and retain all of the requested fields.
  const merged = new Map<number, typeof rawList[number]>();
  for (const u of rawList) {
    const prior = merged.get(u.line_num);
    merged.set(u.line_num, prior ? { ...u, fields: { ...prior.fields, ...u.fields } } : u);
  }
  const plan = prepareMutation([...merged.values()], u => u.line_num, u => {
    const draft = {} as Line;
    if (u.fields && typeof u.fields === 'object') applyLineEdit(draft, u.fields);
    return draft;
  });
  const previewItems = plan.items;
  const { gateMutation } = await import('./agent-review');
  const approved = await gateMutation('editLines', previewItems, {
    isCancelled: () => ctx.isCancelled() || plan.projectChanged(),
    onUpdate: ctx.onUpdate,
  });
  if (!approved) return 'Dibatalkan oleh user lewat preview mutasi. Tidak ada perubahan diterapkan. Tanyakan apa yang ingin diubah.';

  if (ctx.isCancelled()) return 'Dibatalkan.';
  const list = plan.ready();
  if (!list.length) return '0 baris diedit.' + mutationSkippedNote(plan);
  pushUndoSnapshot();
  let edited = 0;
  const errors: string[] = [];
  const affectedNums: number[] = [];
  for (const u of list) {
    const l = state.lineByNum.get(u.line_num);
    if (!l) { errors.push(`Baris ${u.line_num} tidak ditemukan.`); continue; }
    if (!u.fields || typeof u.fields !== 'object') { errors.push(`Baris ${u.line_num}: fields tidak valid.`); continue; }
    const changed = applyLineEdit(l, u.fields);
    if (changed.length) { edited++; affectedNums.push(u.line_num); }
    else errors.push(`Baris ${u.line_num}: tidak ada field valid.`);
  }
  refreshAll();
  queueAutoSave();
  reviewChangedLines(affectedNums);
  const { verifyMutatedLines, formatVerifyReport } = await import('./agent-review');
  const verifyReport = formatVerifyReport(verifyMutatedLines(affectedNums));
  const parts = [`${edited} baris berhasil diedit.${verifyReport}`];
  const skipped = mutationSkippedNote(plan).trim();
  if (skipped) parts.push(skipped);
  if (errors.length) parts.push(`Error: ${errors.join(' ')}`);
  return parts.join(' ');
}

const MEMORY_GLOBAL_KEY = 'cstl_agent_memory_global';
const MAX_MEMORIES = 50;

function getMemoryStorageKey(scope: MemoryScope): string {
  return scope === 'global'
    ? MEMORY_GLOBAL_KEY
    : state.currentProjectId
      ? `cstl_agent_memory_${state.currentProjectId}`
      : MEMORY_GLOBAL_KEY;
}

function loadMemoriesFromStorage(scope: MemoryScope): AgentMemory[] {
  try {
    const raw = localStorage.getItem(getMemoryStorageKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((m: any) => m && m.key && m.value && m.category && m.scope);
  } catch {
    return [];
  }
}

function saveMemoriesToStorage(scope: MemoryScope, memories: AgentMemory[]): void {
  try {
    localStorage.setItem(getMemoryStorageKey(scope), JSON.stringify(memories));
  } catch (e) {
    console.warn('Gagal menyimpan agent memory:', e);
  }
}

export function loadAllAgentMemories(): void {
  const globalMems = loadMemoriesFromStorage('global');
  const projectMems = state.currentProjectId
    ? loadMemoriesFromStorage('project')
    : [];
  state.agentMemories = [...globalMems, ...projectMems];
}

function getMemory(category?: string): string {
  let mems = state.agentMemories;
  if (category) {
    const cat = String(category).toLowerCase().trim();
    mems = mems.filter(m => m.category === cat);
  }
  if (!mems.length) return 'Tidak ada memori yang tersimpan.';
  const lines = ['=== MEMORI AI AGENT ==='];
  for (const m of mems) {
    lines.push(`[${m.scope}/${m.category}] ${m.key}: ${m.value}`);
  }
  return lines.join('\n');
}

function listMemory(): string {
  return getMemory();
}

function saveMemory(key: string, value: string, category: string, scope?: string): string {
  const k = String(key || '').trim();
  if (!k) return 'Error: key tidak boleh kosong.';
  const v = String(value || '').trim();
  if (!v) return 'Error: value tidak boleh kosong.';
  const validCategories: MemoryCategory[] = ['style', 'terminology', 'character', 'preference', 'note'];
  const cat = String(category || 'note').toLowerCase().trim() as MemoryCategory;
  if (!validCategories.includes(cat)) {
    return `Error: category tidak valid: "${category}". Pilihan: ${validCategories.join(', ')}.`;
  }
  const sc: MemoryScope = (scope === 'global' || scope === 'project') ? scope : 'project';

  const now = Date.now();
  const existing = state.agentMemories.findIndex(m => m.key === k && m.scope === sc);
  if (existing >= 0) {
    state.agentMemories[existing].value = v;
    state.agentMemories[existing].category = cat;
    state.agentMemories[existing].updated = now;
  } else {
    if (state.agentMemories.length >= MAX_MEMORIES) {
      return `Error: batas maksimum memori tercapai (${MAX_MEMORIES}). Hapus memori lama dengan deleteMemory().`;
    }
    state.agentMemories.push({ key: k, value: v, category: cat, scope: sc, created: now, updated: now });
  }

  const scopeMems = state.agentMemories.filter(m => m.scope === sc);
  saveMemoriesToStorage(sc, scopeMems);

  return `Memori "${k}" berhasil disimpan (${sc}/${cat}).`;
}

function deleteMemory(key: string): string {
  const k = String(key || '').trim();
  if (!k) return 'Error: key tidak boleh kosong.';
  const idx = state.agentMemories.findIndex(m => m.key === k);
  if (idx < 0) return `Error: memori "${k}" tidak ditemukan.`;
  const removed = state.agentMemories[idx];
  state.agentMemories.splice(idx, 1);
  if (removed) {
    const scopeMems = state.agentMemories.filter(m => m.scope === removed.scope);
    saveMemoriesToStorage(removed.scope, scopeMems);
  }
  return `Memori "${k}" berhasil dihapus.`;
}

function buildMemoryPromptSection(): string {
  if (!state.agentMemories.length) return '';
  const globalMems = state.agentMemories.filter(m => m.scope === 'global');
  const projectMems = state.agentMemories.filter(m => m.scope === 'project');
  const parts: string[] = [];
  if (globalMems.length) {
    parts.push('MEMORI PENGGUNA (Global, berlaku untuk semua proyek):');
    for (const m of globalMems) {
      parts.push(`- [${m.category}] ${m.value}`);
    }
  }
  if (projectMems.length) {
    parts.push('\nMEMORI PROYEK INI:');
    for (const m of projectMems) {
      parts.push(`- [${m.category}] ${m.value}`);
    }
  }
  return parts.length ? parts.join('\n') : '';
}

async function searchWikipedia(query: string, lang: string): Promise<string> {
  const l = lang || 'en';
  const url = `https://${l}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&origin=*&srlimit=5`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
  const data = await res.json();
  const results = data?.query?.search;
  if (!results || !results.length) return `Tidak ditemukan hasil Wikipedia untuk: "${query}"`;
  const lines: string[] = [`=== WIKIPEDIA (${l}): "${query}" ===`];
  for (const r of results) {
    const snippet = String(r.snippet || '').replace(/<[^>]+>/g, '').trim();
    lines.push(`[${r.title}] ${snippet}`);
  }
  return lines.join('\n');
}

async function searchJisho(query: string): Promise<string> {
  const url = `https://jisho.org/api/v1/search/words?keyword=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Jisho HTTP ${res.status}`);
  const data = await res.json();
  const results = data?.data;
  if (!results || !results.length) return `Tidak ditemukan hasil Jisho untuk: "${query}"`;
  const lines: string[] = [`=== JISHO: "${query}" ===`];
  for (const r of results.slice(0, 5)) {
    const japanese = r.japanese?.[0];
    const word = japanese?.word || japanese?.reading || '?';
    const reading = japanese?.reading || '';
    const senses = (r.senses || []).slice(0, 3).map((s: any) => {
      const gloss = (s.english_definitions || []).join('; ');
      const pos = (s.parts_of_speech || []).join(', ');
      return `  ${pos ? `[${pos}] ` : ''}${gloss}`;
    });
    lines.push(`${word}${reading ? ` (${reading})` : ''}:\n${senses.join('\n')}`);
  }
  return lines.join('\n');
}

async function searchVndb(query: string): Promise<string> {
  const body = {
    filters: ['search', '=', query],
    fields: 'id,title,alttitle,devstatus,released,tags.name,length,rating',
    sort: 'searchrank',
    results: 5,
  };
  const res = await fetch('https://api.vndb.org/kana/vn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`VNDB HTTP ${res.status}`);
  const data = await res.json();
  const results = data?.results;
  if (!results || !results.length) return `Tidak ditemukan hasil VNDB untuk: "${query}"`;
  const lines: string[] = [`=== VNDB: "${query}" ===`];
  for (const v of results) {
    const title = v.title || '?';
    const original = v.alttitle || '';
    const id = v.id || '';
    const released = v.released || '';
    const rating = v.rating ? ` ★${(v.rating / 10).toFixed(1)}` : '';
    const length = v.length ? ` [${v.length}]` : '';
    const tags = (v.tags || []).slice(0, 5).map((t: any) => t.name).join(', ');
    lines.push(`${id}: ${title}${original ? ` (${original})` : ''}${released ? ` [${released}]` : ''}${rating}${length}${tags ? `\n  Tags: ${tags}` : ''}`);
  }
  return lines.join('\n');
}

async function searchTavily(query: string): Promise<string> {
  const apiKey = (state as any).tavilyApiKey || '';
  if (!apiKey) return 'Error: Tavily API Key belum diset. Buka Pengaturan API → isi Tavily API Key. Daftar gratis di tavily.com';
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query: query,
      max_results: 5,
      include_answer: true,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Tavily HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const lines: string[] = [`=== TAVILY: "${query}" ===`];
  if (data?.answer) {
    lines.push(`Answer: ${data.answer}`);
  }
  const results = data?.results;
  if (results && results.length) {
    for (const r of results) {
      const title = r.title || '';
      const url = r.url || '';
      const content = String(r.content || '').replace(/<[^>]+>/g, '').trim().slice(0, 300);
      lines.push(`[${title}] ${url}\n  ${content}`);
    }
  } else if (!data?.answer) {
    return `Tidak ditemukan hasil Tavily untuk: "${query}"`;
  }
  return lines.join('\n');
}

async function webSearch(query: string, source: string): Promise<string> {
  const q = String(query || '').trim();
  if (!q) return 'Error: query tidak boleh kosong.';
  const s = String(source || 'auto').toLowerCase().trim();
  try {
    if (s === 'wikipedia' || s === 'wiki') {
      return await searchWikipedia(q, 'en');
    } else if (s === 'jisho') {
      return await searchJisho(q);
    } else if (s === 'vndb') {
      return await searchVndb(q);
    } else if (s === 'tavily') {
      return await searchTavily(q);
    } else {
      const results: string[] = [];
      const containsJp = /[\u3040-\u30ff\u4e00-\u9fff]/.test(q);
      if (containsJp) {
        try { results.push(await searchJisho(q)); } catch (e: any) { results.push(`Jisho error: ${e.message}`); }
      }
      try { results.push(await searchWikipedia(q, 'en')); } catch (e: any) { results.push(`Wikipedia error: ${e.message}`); }
      if (!containsJp) {
        try { results.push(await searchVndb(q)); } catch (e: any) { results.push(`VNDB error: ${e.message}`); }
        // Tavily sebagai fallback general search (jika API key tersedia)
        if ((state as any).tavilyApiKey) {
          try { results.push(await searchTavily(q)); } catch (e: any) { results.push(`Tavily error: ${e.message}`); }
        }
      }
      return results.length ? results.join('\n\n') : 'Tidak ada hasil.';
    }
  } catch (e: any) {
    return `Error saat web search: ${e.message}`;
  }
}

/** Builds a translate prompt for the given lines through the selection export path. */
async function buildTranslatePrompt(lineNums: number[], instruction?: string): Promise<string> {
  const { buildSelectedTranslationExport, getTranslationPromptHeader } = await Promise.resolve(AiFormatModule);
  const { getGlossaryPrompt } = await Promise.resolve(GlossaryModule);

  const selectedLineNums = new Set(lineNums);
  const joinedText = buildSelectedTranslationExport(false, selectedLineNums);
  const glossaryBlock = getGlossaryPrompt(joinedText);

  // Feed the header this request's line count so {{lineCount}} does not leak
  // the last manual Copy for AI count.
  state._lastExportedLineCount = selectedLineNums.size;
  const baseHeader = getTranslationPromptHeader();
  const extra = instruction ? `\n\nInstruction: ${instruction}` : '';
  const sections: string[] = [baseHeader];
  if (glossaryBlock) sections.push(glossaryBlock.trim());
  if (state.enableUncertainMarking) sections.push('If you are uncertain about a translation, prefix it with [?].');
  sections.push(joinedText.trim());
  return sections.join('\n\n') + extra;
}

/** Runs one translate worker over a chunk of line numbers. */
let delegatedApplyQueue: Promise<void> = Promise.resolve();

async function runTranslateWorker(lineNums: number[], instruction?: string): Promise<string> {
  const { fetchApiResult } = await import('./auto-translate');
  const Translate = await import('./translate');
  const { ui } = await import('./state');

  const prompt = await buildTranslatePrompt(lineNums, instruction);
  const result = await fetchApiResult(prompt);

  // The parser uses the shared paste area, so serialize only the apply step.
  const applyTask = delegatedApplyQueue.then(() => {
    const prevVal = (ui.pasteArea as HTMLTextAreaElement)?.value ?? '';
    if (ui.pasteArea) (ui.pasteArea as HTMLTextAreaElement).value = result;
    try {
      Translate.onApplyTranslation({ suppressAlerts: true, selectedLineNums: new Set(lineNums) });
    } catch (err: any) {
      throw new Error(`Apply error: ${err.message}`);
    } finally {
      if (ui.pasteArea) (ui.pasteArea as HTMLTextAreaElement).value = prevVal;
    }
  });
  delegatedApplyQueue = applyTask.catch(() => {});
  await applyTask;
  return `${lineNums.length} baris (${lineNums[0]}–${lineNums[lineNums.length - 1]})`;
}

async function delegateTranslate(lineNums: number[], instruction?: string): Promise<string> {
  if (!Array.isArray(lineNums) || lineNums.length === 0) return 'Error: lineNums tidak boleh kosong.';
  const hasInvalidInput = lineNums.some(n => {
    if (typeof n === 'number') return !Number.isInteger(n) || n <= 0;
    return typeof n !== 'string' || !/^\s*\d+\s*$/.test(n);
  });
  if (hasInvalidInput) return 'Error: lineNums harus berisi nomor baris yang valid.';
  const requested = [...new Set(lineNums.map(n => Number(n)))];
  const invalid = requested.filter(n => {
    const line = state.lineByNum.get(n);
    return !line || line._hidden || isTranslated(line);
  });
  if (invalid.length) return `Error: lineNums tidak valid untuk diterjemahkan: ${invalid.join(', ')}.`;
  const nums = requested;
  const lines = nums.map(n => state.lineByNum.get(n)).filter((l): l is Line => !!l);

  const chunkSize = state.selectionBatchSize || 25;
  const workers = Math.max(1, state.subagentWorkers || 3);

  const chunks: number[][] = [];
  for (let i = 0; i < nums.length; i += chunkSize) chunks.push(nums.slice(i, i + chunkSize));

  if (chunks.length === 1) {
    try {
      const msg = await runTranslateWorker(nums, instruction);
      return `Berhasil menerjemahkan ${msg}.`;
    } catch (err: any) {
      return `Error: ${err.message}`;
    }
  }

  const results: string[] = [];
  const errors: string[] = [];
  for (let i = 0; i < chunks.length; i += workers) {
    const batch = chunks.slice(i, i + workers);
    const settled = await Promise.allSettled(batch.map(chunk => runTranslateWorker(chunk, instruction)));
    for (const r of settled) {
      if (r.status === 'fulfilled') results.push(r.value);
      else errors.push(r.reason?.message || String(r.reason));
    }
  }

  const summary = `Berhasil menerjemahkan ${results.length}/${chunks.length} chunk (${lines.length} baris total).`;
  return errors.length ? `${summary}\nError: ${errors.join('; ')}` : summary;
}

async function delegateAnalyze(lineNums: number[], focus?: string): Promise<string> {
  const nums = Array.isArray(lineNums) ? lineNums.filter(n => n > 0) : [];
  if (!nums.length) return 'Error: lineNums tidak boleh kosong.';
  const lines = nums.map(n => state.lineByNum.get(n)).filter(l => l);
  if (!lines.length) return 'Error: tidak ada baris yang ditemukan.';

  const { fetchApiResult } = await import('./auto-translate');
  const chunkSize = state.selectionBatchSize || 25;
  const workers = Math.max(1, state.subagentWorkers || 3);
  const focusStr = focus ? `\n\nFocus: ${focus}` : '';

  function buildAnalyzePrompt(chunk: typeof lines): string {
    const out = chunk.map(l => {
      let namePart = '';
      if (l.name) namePart = l.trans_name ? `${l.trans_name}: ` : `${l.name}: `;
      return `#${l.line_num}\n[Original] ${namePart}${l.message}\n[Translated] ${namePart}${l.trans_message || ''}`;
    });
    return `You are a translation quality analyst. Analyze the following translations and report issues (accuracy, naturalness, consistency, missing nuance). Be concise.\n\n${out.join('\n\n')}${focusStr}`;
  }

  const chunks: typeof lines[] = [];
  for (let i = 0; i < lines.length; i += chunkSize) chunks.push(lines.slice(i, i + chunkSize));

  if (chunks.length === 1) {
    try {
      const result = await fetchApiResult(buildAnalyzePrompt(chunks[0]));
      return `=== ANALISIS SUBAGENT (${lines.length} baris) ===\n${result}`;
    } catch (err: any) {
      return `Error saat delegate analyze: ${err.message}`;
    }
  }

  const reports: string[] = [];
  const errors: string[] = [];
  for (let i = 0; i < chunks.length; i += workers) {
    const batch = chunks.slice(i, i + workers);
    const settled = await Promise.allSettled(batch.map(chunk => fetchApiResult(buildAnalyzePrompt(chunk))));
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      const chunk = batch[j];
      if (r.status === 'fulfilled') {
        reports.push(`--- Baris ${chunk[0].line_num}–${chunk[chunk.length - 1].line_num} ---\n${r.value}`);
      } else {
        errors.push(`Chunk ${chunk[0].line_num}–${chunk[chunk.length - 1].line_num}: ${r.reason?.message || r.reason}`);
      }
    }
  }

  const header = `=== ANALISIS SUBAGENT (${lines.length} baris, ${chunks.length} chunk) ===`;
  const body = reports.join('\n\n');
  return errors.length ? `${header}\n${body}\n\nError:\n${errors.join('\n')}` : `${header}\n${body}`;
}

/** Translates a line range in parallel. */
async function delegateParallelTranslate(
  startLine: number,
  endLine: number,
  instruction?: string,
  onProgress?: (msg: string) => void
): Promise<string> {
  const start = Number(startLine) || 1;
  const end = Number(endLine) || start;
  if (start > end) return 'Error: startLine harus <= endLine.';

  const targetLines = state.lines.filter(l =>
    l.line_num >= start && l.line_num <= end && !l._hidden && !isTranslated(l)
  );
  if (!targetLines.length) return `Error: tidak ada baris di rentang ${start}–${end}.`;

  const chunkSize = state.selectionBatchSize || 25;
  const workers = Math.max(1, state.subagentWorkers || 3);

  const chunks: number[][] = [];
  for (let i = 0; i < targetLines.length; i += chunkSize) {
    chunks.push(targetLines.slice(i, i + chunkSize).map(l => l.line_num));
  }

  const startTime = Date.now();
  let completedChunks = 0;
  const errors: string[] = [];

  for (let i = 0; i < chunks.length; i += workers) {
    const batch = chunks.slice(i, i + workers);
    const settled = await Promise.allSettled(
      batch.map(chunk => runTranslateWorker(chunk, instruction))
    );
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      completedChunks++;
      if (r.status === 'fulfilled') {
        onProgress?.(`Subagent ${completedChunks}/${chunks.length}: Selesai ${r.value}`);
      } else {
        const errMsg = r.reason?.message || String(r.reason);
        errors.push(`Chunk ${batch[j][0]}–${batch[j][batch[j].length - 1]}: ${errMsg}`);
        onProgress?.(`Subagent ${completedChunks}/${chunks.length} gagal: ${errMsg}`);
      }
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const ok = completedChunks - errors.length;
  const summary = `Selesai: ${ok}/${chunks.length} chunk berhasil (${targetLines.length} baris, ${workers} worker paralel, ${elapsed}s).`;
  return errors.length ? `${summary}\nError:\n${errors.join('\n')}` : summary;
}

/** Extracts glossary entries across multiple queries in parallel. */
async function delegateGlossaryExtract(queries: string[], source: string = 'vndb'): Promise<string> {
  if (!Array.isArray(queries) || !queries.length) return 'Error: queries harus berupa array string.';
  const workers = Math.max(1, state.subagentWorkers || 3);

  const results: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < queries.length; i += workers) {
    const batch = queries.slice(i, i + workers);
    const settled = await Promise.allSettled(batch.map(q => extractGlossary(q, source)));
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      if (r.status === 'fulfilled') results.push(`[${batch[j]}]\n${r.value}`);
      else errors.push(`[${batch[j]}]: ${r.reason?.message || r.reason}`);
    }
  }

  const header = `=== GLOSSARY EXTRACT (${queries.length} query, source: ${source}) ===`;
  const body = results.join('\n\n');
  return errors.length ? `${header}\n${body}\n\nError:\n${errors.join('\n')}` : `${header}\n${body}`;
}

/** System prompt for spawned subagents: narrower scope than the main agent. */
function responseStyle(): string {
  const language = getLang() === 'en' ? 'English' : 'Indonesian';
  return `## Chat language and length
- Use ${language} for user-facing replies, progress, plans, questions, choices and report explanations unless the user requests another language. Keep translated script text and examples in the project's target language. Preserve source quotes, filenames and tool syntax.
- Lead with the outcome. Default to 1–3 short sentences or up to 3 brief bullets, usually under 80 words. Keep progress comments to one sentence. Mention blockers and any decision needed.
- Keep full analyses, character tables and QA details in the requested work files. In chat, give the key finding and relevant filename once. Avoid repeating reports, tool logs or subagent transcripts. When the user asks for detail or exact output, give it in full.`;
}

export function buildSubagentSystemPrompt(task = ''): string {
  const skillSection = buildAgentSkillPromptSection({ compact: true });
  return `You are a focused subagent spawned by the main CSTL Agent. Complete only the assigned slice.

## Tools
Read tools: getProjectStats, getLines, getContext, searchLines, getCharacterNames, analyzeQuality, getProgressReport, getGlossary, listSettings, getMemory, listMemory, webSearch, searchVn.
Mutation tools: applyTranslations, editLines, editGlossary, saveMemory.
Special tools:
- askUser(question, options?): ask the HUMAN a question; options is an array of up to 6 short answer choices. The user sees clickable buttons and answers directly. Use it when you need a decision you cannot make alone (naming preference, ambiguous instruction, confirmation before mutating many lines).
- reportToMain(message): send a short progress report to the main agent while working (not your final answer).

## Output format
Same JSON protocol as the main agent:
{"tool_calls": [{"name": "...", "arguments": {...}}]}
Plain text is accepted as the final answer ONLY when it starts with "FINAL:" or "BLOCKED:". Any other plain text is treated as progress, never as completion.
A FINAL report must contain the concrete outcome and evidence (files/lines/tools changed or findings). Never submit intentions such as "I will write" as FINAL.
Use BLOCKED only when a real blocker prevents completion, and name the blocker plus useful partial findings.

## Rules
- Work autonomously toward the task; use tools before guessing.
- Turn budget follows Agent Max Turns unless max_turns overrides it. 0 means unlimited with loop guards. Stop as soon as the assigned deliverable is complete.
- Skill instructions are references for this slice, NOT permission to restart the whole project workflow or Phase 0.
- Do not create extra probes, bundles, reviews, or translations outside the assigned deliverable.
- Untuk analisis proyek besar: sampling cerdas dari bagian berbeda; jangan mencoba membaca semua baris satu per satu.
- Mutating many lines or changing settings/prompts without explicit instruction: askUser first.
- Do not call delegate* tools (they are unavailable to you).
- Do not repeat a tool call with identical arguments; reuse the earlier result.
- For an existing note, readSkillWorkFile(path, max_chars?, offset?) then editSkillWorkFile(path, old_text, new_text, replace_all?). Quote one exact passage. Follow next_offset for long files. Never rewrite an entire note to change one passage.
${skillSection ? `\n## SKILL AKTIF SEBAGAI REFERENSI\n${skillSection}\n\nTool Copas: copas_translate, readSkillFile, readSkillWorkFile, editSkillWorkFile, writeSkillWorkFile. Folder kerja sama dengan main agent; jangan menulis project.copas langsung. Baca referensi skill dengan readSkillFile bila perlu.` : ''}

${responseStyle()}

## ASSIGNED SLICE
${task.trim() || '(provided in the first user message)'}
Complete this slice only. Other slices belong to other subagents.`;
}

/**
 * Spawns a subagent with its own ReAct loop: it reads/writes project data, asks
 * the user questions with clickable options, and streams reports into the chat.
 */
async function delegateAgent(
  task: string,
  opts: { maxTurns?: number; onUpdate?: (msg: string) => void; onArtifact?: HarnessArtifactHandler } = {},
  scopeToken?: AbortScopeToken,
): Promise<string> {
  const t = String(task || '').trim();
  if (!t) return 'Error: task tidak boleh kosong.';
  const { runSubagent } = await import('./agent-subagent');
  const token = scopeToken || captureAbortScope('chat');

  const emit = (activity: import('./agent-subagent').SubagentActivity) => {
    if (activity.kind === 'question') {
      opts.onUpdate?.('Subagent menunggu jawaban. Buka tab subagent untuk menjawab.');
    } else if (activity.kind === 'report') {
      opts.onUpdate?.(`Subagent: ${activity.message}`);
    } else if (activity.kind === 'artifact') {
      opts.onArtifact?.(activity.artifact);
    } else {
      opts.onUpdate?.(activity.message);
    }
  };

  try {
    const result = await runSubagent(t, {
      emit,
      isCancelled: () => isAbortScopeCancelled(token),
      abortScope: token.scope,
      sessionId: getActiveSessionId(),
      runTitle: t.slice(0, 48),
    }, (msg) => opts.onUpdate?.(msg), opts.maxTurns);
    return `=== HASIL SUBAGENT ===\n${result}`;
  } catch (e: any) {
    if (e?.emptyResponse) return `Subagent tidak mengirim jawaban teks. ${emptyResponseGuidance(e)}`;
    return `Error: subagent gagal: ${e?.message || e}`;
  }
}

/** Spawn several autonomous subagents concurrently for independent slices. */
async function delegateAgents(
  rawTasks: unknown,
  opts: { onUpdate?: (msg: string) => void; onArtifact?: HarnessArtifactHandler } = {},
  scopeToken?: AbortScopeToken,
): Promise<string> {
  const list = Array.isArray(rawTasks) ? rawTasks : [];
  const cleaned = list.slice(0, 6).map((item: any, index: number) => {
    const rec = item && typeof item === 'object' ? item : { task: item };
    const task = String(rec.task ?? rec.instruction ?? '').trim();
    const title = String(rec.title ?? '').trim();
    const rawMaxTurns = rec.max_turns ?? rec.maxTurns;
    const parsedMaxTurns = Number(rawMaxTurns);
    const maxTurns = rawMaxTurns === undefined || rawMaxTurns === null || rawMaxTurns === ''
      ? undefined
      : Number.isFinite(parsedMaxTurns) && parsedMaxTurns >= 0 ? Math.trunc(parsedMaxTurns) : undefined;
    return { task, title: title || `Tugas ${index + 1}`, maxTurns };
  }).filter(item => !!item.task);
  if (!cleaned.length) return 'Error: delegateAgents butuh minimal satu tugas berisi task.';
  const { runSubagent } = await import('./agent-subagent');
  const token = scopeToken || captureAbortScope('chat');
  const n = cleaned.length;
  const results = await Promise.all(cleaned.map(async (item, index) => {
    const label = `Subagent ${index + 1}/${n} (${item.title})`;
    opts.onUpdate?.(`${label} berjalan...`);
    try {
      const output = await runSubagent(
        item.task,
        {
          emit: activity => {
            if (activity.kind === 'question') {
              opts.onUpdate?.(`${label} menunggu jawaban. Buka tab subagent untuk menjawab.`);
            } else if (activity.kind === 'report') {
              opts.onUpdate?.(`${label}: ${activity.message}`);
            } else if (activity.kind === 'artifact') {
              opts.onArtifact?.(activity.artifact);
            } else {
              opts.onUpdate?.(`${label}: ${activity.message}`);
            }
          },
          isCancelled: () => isAbortScopeCancelled(token),
          abortScope: token.scope,
          sessionId: getActiveSessionId(),
          runTitle: `${index + 1}/${n} ${item.title}`,
        },
        msg => opts.onUpdate?.(`${label}: ${msg}`),
        item.maxTurns,
      );
      opts.onUpdate?.(`${label} ${/^BLOCKED:/i.test(output) ? 'terhambat' : 'selesai'}.`);
      return { label, output };
    } catch (err: any) {
      return {
        label,
        output: err?.emptyResponse
          ? `Subagent tidak mengirim jawaban teks. ${emptyResponseGuidance(err)}`
          : `Error: ${err?.message || String(err)}`,
      };
    }
  }));
  return results.map(r => `=== HASIL ${r.label} ===\n${r.output}`).join('\n\n');
}

// Per-run AbortScopeToken is passed through executeTool so nested subagent calls
// never overwrite another run's cancellation epoch.

async function searchVn(query: string, source: string = 'vndb'): Promise<string> {
  if (!query?.trim()) return 'Error: query tidak boleh kosong.';
  const q = query.trim();

  if (source === 'anilist') {
    const results = await fetchAnilistMediaByName(q);
    if (!results.length) return `Tidak ditemukan media AniList untuk "${q}".`;
    const lines = results.map((m: any) => {
      const t = m.title || {};
      const romaji = t.romaji || '?';
      const english = t.english ? ` / ${t.english}` : '';
      const native = t.native ? ` / ${t.native}` : '';
      return `AniList ID ${m.id}: ${romaji}${english}${native} [${m.format || m.type || '?'}]`;
    });
    return `Ditemukan ${results.length} media AniList:\n${lines.join('\n')}`;
  }

  const results = await fetchVndbVnByName(q);
  if (!results.length) return `Tidak ditemukan VN di VNDB untuk "${q}".`;
  const lines = results.map((vn: any) => {
    const alt = vn.alttitle ? ` / ${vn.alttitle}` : '';
    const tags = Array.isArray(vn.tags) && vn.tags.length ? ` [${vn.tags.slice(0, 3).map((t: any) => t.name || t).join(', ')}]` : '';
    return `VNDB ${vn.id}: ${vn.title}${alt} [${vn.released || '?'}]${tags}`;
  });
  return `Ditemukan ${results.length} VN:\n${lines.join('\n')}`;
}

async function extractGlossary(query: string, source: string = 'vndb'): Promise<string> {
  if (!query?.trim()) return 'Error: query tidak boleh kosong.';
  const q = query.trim();

  try {
    let entries: Map<string, any>;
    let charCount = 0;
    let appliedResult: { appliedNames: number; appliedLines: number } | null = null;

    if (source === 'anilist') {
      const mediaResults = await fetchAnilistMediaByName(q);
      if (!mediaResults.length) return `Tidak ditemukan media AniList untuk "${q}".`;
      const first = mediaResults[0];
      const title = first.title?.romaji || first.title?.english || `ID ${first.id}`;
      const media = await fetchAnilistMediaCharacters(String(first.id));
      const chars = Array.isArray(media?.characters?.edges) ? media.characters.edges.map((e: any) => e.node) : [];
      charCount = chars.length;
      if (!charCount) return `Tidak ada karakter di AniList untuk "${title}".`;
      entries = collectAnilistGlossaryEntries(media);
    } else {
      const vnResults = await fetchVndbVnByName(q);
      if (!vnResults.length) return `Tidak ditemukan VN di VNDB untuk "${q}".`;
      const vn = vnResults[0];
      const chars = await fetchVndbCharacters(vn.id);
      charCount = chars.length;
      if (!charCount) return `Tidak ada karakter di VNDB untuk ${vn.id}: ${vn.title}.`;
      entries = collectVndbGlossaryEntries(chars);
      appliedResult = applyVndbNameTranslations(chars);
    }

    const before = state.glossaryText || '';
    mergeGlossaryEntries(entries);
    const after = state.glossaryText || '';

    let added = 0;
    if (after && after !== before) {
      const beforeLines = before ? before.split('\n').filter((l: string) => l.trim()) : [];
      const afterLines = after.split('\n').filter((l: string) => l.trim());
      added = afterLines.length - beforeLines.length;
    }

    renderGlossaryPreview();
    queueAutoSave();

    let msg = `Glossary diekstrak dari ${source === 'anilist' ? 'AniList' : 'VNDB'}.\n`;
    msg += `Karakter ditemukan: ${charCount}\n`;
    msg += `Entri glossary baru: ${added > 0 ? added : '0 (mungkin sudah ada sebelumnya)'}\n`;
    if (appliedResult && (appliedResult.appliedNames > 0 || appliedResult.appliedLines > 0)) {
      msg += `Nama langsung di-apply ke name table: ${appliedResult.appliedNames} nama (${appliedResult.appliedLines} baris)\n`;
    }
    msg += `\nGlossary saat ini:\n${state.glossaryText || '(kosong)'}`;
    return msg;
  } catch (err: any) {
    return `Error saat extract glossary: ${err.message}`;
  }
}

/** Tool names used for typo suggestions. */
const TOOL_NAMES = [
  'getProjectStats', 'getLines', 'getContext', 'searchLines', 'getCharacterNames',
  'analyzeQuality', 'getProgressReport', 'applyTranslations', 'editLine', 'editLines',
  'clearTranslations', 'undoLastAction', 'redoLastAction', 'getGlossary', 'editPrompt',
  'editGlossary', 'listSettings', 'toggleSetting', 'getMemory', 'listMemory', 'saveMemory',
  'deleteMemory', 'webSearch', 'delegateTranslate', 'delegateAnalyze',
  'delegateParallelTranslate', 'delegateGlossaryExtract', 'delegateAgent', 'delegateAgents',
  'askUser', 'setPlan', 'updatePlanStep', 'completePlan', 'searchVn', 'extractGlossary',
  'copas_translate', 'runSkillTool', 'readSkillFile', 'readSkillWorkFile', 'writeSkillWorkFile', 'editSkillWorkFile',
];

/** Closest known tool name by case-insensitive/plural/substring match. */
function suggestToolName(name: string): string | null {
  const n = String(name || '').trim();
  if (!n) return null;
  const lower = n.toLowerCase();
  const exact = TOOL_NAMES.find(t => t.toLowerCase() === lower);
  if (exact) return exact;
  // Common typos: missing or extra plural 's'.
  for (const t of TOOL_NAMES) {
    const tl = t.toLowerCase();
    if (tl === lower + 's' || tl === lower.replace(/s$/, '')) return t;
  }
  // Substring containment (either direction) as a weak fallback.
  return TOOL_NAMES.find(t => {
    const tl = t.toLowerCase();
    return tl.includes(lower) || lower.includes(tl);
  }) || null;
}

/** Coerces "123"/123/" 123 " style inputs to a line number. */
function coerceLineNum(v: unknown): number {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? '').trim(), 10);
  return Number.isInteger(n) ? n : NaN;
}

function summarizeGlossaryChanges(beforeText: string, afterText: string): string {
  const before = GlossaryModule.parseGlossaryToMap(beforeText);
  const after = GlossaryModule.parseGlossaryToMap(afterText);
  const changes: string[] = [];
  const render = (prefix: string, source: string, entry: GlossaryEntry) => `${prefix} ${formatGlossaryEntry(source, entry)}`;
  for (const [source, entry] of after) {
    const prior = before.get(source);
    if (!prior) changes.push(render('+', source, entry));
    else if (prior.target !== entry.target || prior.type !== entry.type || prior.desc !== entry.desc) {
      changes.push(render('~', source, entry));
    }
  }
  for (const [source, entry] of before) {
    if (!after.has(source)) changes.push(render('-', source, entry));
  }
  if (!changes.length) return '';
  const preview = changes.slice(0, 12);
  const suffix = changes.length > preview.length ? `\n… ${changes.length - preview.length} perubahan lain tersimpan di glossary.` : '';
  return `${changes.length} entri berubah\n\n${preview.join('\n')}${suffix}`;
}

export async function executeTool(
  name: string,
  args: unknown,
  onProgress?: (msg: string) => void,
  onArtifact?: HarnessArtifactHandler,
  scopeToken?: AbortScopeToken,
): Promise<string> {
  const glossaryBefore = state.glossaryText;
  const result = await executeToolDispatch(name, args, onProgress, onArtifact, scopeToken);
  if (state.glossaryText !== glossaryBefore) {
    const content = summarizeGlossaryChanges(glossaryBefore, state.glossaryText);
    if (content) onArtifact?.({ kind: 'glossary', name: 'Glosarium proyek', content });
  }
  return result;
}

async function executeToolDispatch(
  name: string,
  args: unknown,
  onProgress?: (msg: string) => void,
  onArtifact?: HarnessArtifactHandler,
  scopeToken?: AbortScopeToken,
): Promise<string> {
  const scope = scopeToken || captureAbortScope('chat');
  // Tool errors must never kill the agent turn: the model reads the error text
  // and self-corrects on its next turn.
  const safe = (fn: () => string | Promise<string>): Promise<string> =>
    Promise.resolve()
      .then(fn)
      .catch((e: unknown) => `Error: ${e instanceof Error ? e.message : String(e)}`);

  const a = (args && typeof args === 'object') ? args as Record<string, any> : {};

  switch (name) {
    case 'getProjectStats': return safe(getProjectStats);
    case 'getLines': return safe(() => getLines(coerceLineNum(a.start), coerceLineNum(a.end)));
    case 'getContext': return safe(() => getContext(coerceLineNum(a.line_num ?? a.lineNum ?? a.num), Number(a.radius)));
    case 'searchLines': return safe(() => searchLines(String(a.query ?? a.q ?? '')));
    case 'getCharacterNames': return safe(getCharacterNames);
    case 'analyzeQuality': return safe(() => analyzeQuality(Number(a.limit)));
    case 'getProgressReport': return safe(getProgressReport);
    case 'applyTranslations': return safe(() => applyTranslations(a.updates ?? a.translations, { isCancelled: () => isAbortScopeCancelled(scope), onUpdate: onProgress }));
    case 'editLine': return safe(() => editLine(coerceLineNum(a.line_num ?? a.lineNum ?? a.num), a.fields));
    case 'editLines': return safe(() => editLines(a.updates, { isCancelled: () => isAbortScopeCancelled(scope), onUpdate: onProgress }));
    case 'clearTranslations': return safe(() => {
      const requested = Array.isArray(a.line_nums ?? a.lineNums) ? (a.line_nums ?? a.lineNums) as unknown[] : [];
      const locked = requested.filter(n => state.lineByNum.get(Number(n))?.human_locked);
      const clearable = requested.map(Number).filter(n => !state.lineByNum.get(n)?.human_locked);
      const cleared = clearAgentTranslations(clearable);
      const lockedNote = locked.length ? ` Baris human_locked dilewati: ${locked.slice(0, 30).join(', ')}.` : '';
      return `Berhasil menghapus terjemahan untuk ${cleared} baris.${lockedNote}`;
    });
    case 'undoLastAction': return safe(() => { onUndoLastApply(); return 'Aksi terakhir berhasil dibatalkan.'; });
    case 'redoLastAction': return safe(() => { onRedoLastUndo(); return 'Aksi yang dibatalkan berhasil dikembalikan.'; });
    case 'getGlossary': return safe(() => state.glossaryText || 'Glosarium belum didefinisikan.');
    case 'editPrompt': return safe(() => editPrompt(a.prompt_type, a.new_prompt));
    case 'editGlossary': return safe(() => editGlossary(a.new_glossary));
    case 'toggleSetting': return safe(() => toggleSetting(a.setting_name, a.value));
    case 'listSettings': return safe(listSettings);
    case 'getMemory': return safe(() => getMemory(a.category));
    case 'listMemory': return safe(listMemory);
    case 'saveMemory': return safe(() => saveMemory(a.key, a.value, a.category, a.scope));
    case 'deleteMemory': return safe(() => deleteMemory(a.key));
    case 'webSearch': return safe(() => webSearch(String(a.query ?? a.q ?? ''), a.source));
    case 'delegateTranslate': return safe(() => delegateTranslate(a.lineNums ?? a.line_nums, a.instruction));
    case 'delegateAnalyze': return safe(() => delegateAnalyze(a.lineNums ?? a.line_nums, a.focus));
    case 'delegateParallelTranslate': return safe(() => delegateParallelTranslate(coerceLineNum(a.startLine ?? a.start_line), coerceLineNum(a.endLine ?? a.end_line), a.instruction, onProgress));
    case 'delegateGlossaryExtract': return safe(() => delegateGlossaryExtract(a.queries, a.source));
    case 'askUser':
      return safe(async () => {
        const question = String(a.question ?? a.q ?? '').trim();
        if (!question) return 'Error: question tidak boleh kosong.';
        const options = Array.isArray(a.options) ? a.options.map((o: any) => String(o)).filter(Boolean).slice(0, 6) : [];
        const { askUserMainThread } = await import('./agent-subagent');
        return askUserMainThread(question, options, () => isAbortScopeCancelled(scope), scope.scope);
      });
    case 'setPlan': return safe(async () => { const m = await import('./agent-plan'); return m.toolSetPlan(a.steps); });
    case 'updatePlanStep': return safe(async () => { const m = await import('./agent-plan'); return m.toolUpdatePlanStep(a.step ?? a.index, a.status); });
    case 'completePlan': return safe(async () => { const m = await import('./agent-plan'); return m.toolCompletePlan(); });
    case 'delegateAgent': return safe(() => delegateAgent(a.task ?? a.instruction ?? '', {
      maxTurns: a.max_turns ?? a.maxTurns,
      onUpdate: (msg) => onProgress?.(msg),
      onArtifact,
    }, scope));
    case 'delegateAgents': return safe(() => delegateAgents(a.tasks, { onUpdate: msg => onProgress?.(msg), onArtifact }, scope));
    case 'runSkillTool':
      return safe(() => runAgentSkillTool(String(a.skill ?? ''), String(a.tool ?? ''), a.input ?? {}, { isCancelled: () => isAbortScopeCancelled(scope) }));
    case 'copas_translate':
      return safe(async () => {
        const rt = await import('./copas-skill-runtime');
        return rt.runCopasCliTool(name, { module: a.module ?? a.module_name, args: a.args ?? a.arguments }, onArtifact);
      });
    case 'readSkillFile':
      return safe(async () => {
        const rt = await import('./copas-skill-runtime');
        return rt.readSkillFileForAgent(String(a.skill ?? a.skill_name ?? a.name ?? ''), String(a.path ?? a.file ?? ''));
      });
    case 'readSkillWorkFile':
      return safe(async () => {
        const rt = await import('./copas-skill-runtime');
        return rt.readSkillWorkFile(a.path, a.max_chars ?? a.maxChars, a.offset);
      });
    case 'editSkillWorkFile':
      return safe(async () => {
        const rt = await import('./copas-skill-runtime');
        return rt.editSkillWorkFile(a.path, a.old_text, a.new_text, a.replace_all, onArtifact);
      });
    case 'writeSkillWorkFile':
      return safe(async () => {
        const rt = await import('./copas-skill-runtime');
        return rt.writeSkillWorkFile(a.path, a.content, onArtifact);
      });
    case 'searchVn':
      return safe(() => searchVn(String(a.query ?? a.q ?? ''), a.source));
    case 'extractGlossary':
      return safe(() => extractGlossary(String(a.query ?? a.q ?? ''), a.source));
    default: {
      // A typo'd tool name should come back as a *usable* error with the right
      // name, not a dead end.
      const suggestion = suggestToolName(name);
      const hint = suggestion
        ? `Mungkin maksudmu "${suggestion}"?`
        : 'Gunakan salah satu tool dari DAFTAR TOOL di system prompt.';
      return `Error: Tool tidak dikenal: "${name}". ${hint}`;
    }
  }
}

/** Short description of a tool call for the activity line. */
function describeToolCall(name: string, args: any): string {
  const a = args || {};
  switch (name) {
    case 'getLines':
      return `getLines(${a.start}–${a.end})`;
    case 'getContext':
      return `getContext(${a.line_num}, r=${a.radius})`;
    case 'searchLines':
    case 'webSearch':
      return `${name}("${String(a.query ?? '').slice(0, 40)}")`;
    case 'applyTranslations':
      return `applyTranslations(${Array.isArray(a.updates) ? a.updates.length : '?'} ${t('baris')})`;
    case 'editLines':
      return `editLines(${Array.isArray(a.updates) ? a.updates.length : '?'} ${t('baris')})`;
    case 'delegateParallelTranslate':
      return `delegateParallelTranslate(${a.startLine}–${a.endLine})`;
    case 'delegateTranslate':
    case 'delegateAnalyze': {
      const nums = a.lineNums || a.line_nums;
      return `${name}(${Array.isArray(nums) ? nums.length + ' ' + t('baris') : '?'})`;
    }
    case 'delegateAgent':
      return `delegateAgent("${String(a.task ?? '').slice(0, 60)}")`;
    case 'delegateAgents':
      return `delegateAgents(${Array.isArray(a.tasks) ? a.tasks.length + ' subagent' : '?'})`;
    case 'copas_translate':
      return `${name}(${String(a.module ?? '?')})`;
    case 'readSkillFile':
      return `readSkillFile(${String(a.skill ?? '?')}, ${String(a.path ?? '?').slice(0, 40)})`;
    case 'readSkillWorkFile':
    case 'writeSkillWorkFile':
    case 'editSkillWorkFile':
      if (/_bundle\.md$/i.test(String(a.path))) return name;
      return `${name}("${String(a.path ?? '').slice(0, 50)}")`;
    case 'askUser':
      return `askUser("${String(a.question ?? '').slice(0, 60)}")`;
    case 'toggleSetting':
      return `toggleSetting(${a.setting_name}=${String(a.value ?? '')})`;
    case 'saveMemory':
      return `saveMemory("${String(a.key ?? '').slice(0, 24)}")`;
    default:
      return name;
  }
}

interface ParsedToolCalls {
  calls: { name: string; arguments: any }[];
  raw: string;
}

// DeepSeek V4 writes tool calls as DSML. The delimiter is the fullwidth
// vertical bar U+FF5C (`<｜DSML｜ invoke>`); some gateways rewrite it to
// ASCII, add spaces or double the delimiters (`< | | DSML | | invoke>`).
const DSML_MARKER = /<\s*(\/?)\s*(?:[|｜]\s*)+DSML(?:\s*[|｜])+/i;
const DSML_PARTIAL_RE = /<\s*\/?\s*(?:[|｜]\s*)+(?:D(?:S(?:M(?:L)?)?)?)?\s*$/i;
const TOOL_JSON_START = /\{\s*"(?:tool_calls|tool)"\s*:/;

function hasDsmlMarkup(text: string): boolean {
  return DSML_MARKER.test(text);
}

function normalizeDsmlMarkup(text: string): string {
  return text.replace(new RegExp(DSML_MARKER.source, 'gi'), '<$1|DSML|');
}

/** Drop an optional Markdown fence belonging to the call, keeping surrounding prose. */
function outsideTool(before: string, after = ''): string {
  const prefix = before.replace(/```(?:json|tool_call|dsml|xml)?\s*$/i, '');
  if (prefix !== before) after = after.replace(/^\s*```/, '');
  return [prefix.trim(), after.trim()].filter(Boolean).join('\n\n');
}

function dsmlComment(text: string): string {
  const normalized = normalizeDsmlMarkup(text);
  // A whole calls block or a standalone invoke. Never expose a truncated tail.
  const prose = normalized.replace(
    /(?:```(?:dsml|xml|json|tool_call)?\s*)?<\|DSML\|\s*(calls|tool_calls|invoke)\b[^>]*>[\s\S]*?<\/\|DSML\|\s*\1\s*>(?:\s*```)?/gi,
    '\n',
  );
  return outsideTool(prose.split(/<\s*\/?\s*\|DSML\|/i, 1)[0]).replace(/\n{3,}/g, '\n\n');
}

/** Only stream the prefix. Finish parsing the call and any trailing prose once at EOF. */
export function agentStreamComment(text: string): string {
  if (/^\s*\{/.test(text)) return '';
  const start = text.search(/<\s*\/?\s*[|｜]|\{\s*"(?:tool_calls|tool)"\s*:|```(?:json|tool_call|dsml|xml)\s*$/i);
  if (start >= 0) return outsideTool(text.slice(0, start));
  // Hold possible opening tokens until the next delta disambiguates them.
  const pending = text.search(/(?:<\s*\/?|\{\s*"?[a-z_]*"?)\s*$/i);
  return pending < 0 ? text.trim() : outsideTool(text.slice(0, pending));
}

/** Shared by both agent loops. Native calls win if a gateway also echoes their markup. */
export function splitAgentTurn(text: string, native: ToolCallRequest[] = [], nativeActive = false) {
  const textCalls = parseToolCalls(text);
  const parsed = native.length ? { calls: native } : textCalls;
  const malformed = !parsed && (hasDsmlMarkup(text) || DSML_PARTIAL_RE.test(text)
    || TOOL_JSON_START.test(text) || (!nativeActive && isToolCallLikeResponse(text)));
  let comment = '';
  if (hasDsmlMarkup(text)) {
    comment = dsmlComment(text);
  } else if (textCalls?.calls.length) {
    const start = text.indexOf(textCalls.raw);
    comment = outsideTool(text.slice(0, start), text.slice(start + textCalls.raw.length));
  } else if (malformed || DSML_PARTIAL_RE.test(text)) {
    comment = agentStreamComment(text);
  } else if (native.length) {
    comment = text.trim();
  }
  return { parsed, malformed, comment };
}

export function isToolCallLikeResponse(text: string): boolean {
  return /^\s*\{/.test(text)
    || /```json\s*\{/.test(text)
    || TOOL_JSON_START.test(text)
    || hasDsmlMarkup(text);
}

function dsmlAttribute(header: string, name: string): string {
  const match = header.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match?.[1] ?? match?.[2] ?? '';
}

function parseDsmlValue(raw: string, stringMode: boolean): unknown {
  const value = raw.trim();
  if (stringMode || !value) return value;
  try { return JSON.parse(value); } catch { return value; }
}

function parseDsmlToolCalls(text: string): ParsedToolCalls | null {
  if (!hasDsmlMarkup(text)) return null;
  const normalized = normalizeDsmlMarkup(text);
  const invokePattern = /<\|DSML\|\s*invoke\s+([^>]*)>([\s\S]*?)<\/\|DSML\|\s*invoke\s*>/gi;
  const invokeCount = [...normalized.matchAll(/<\|DSML\|\s*invoke\s+[^>]*>/gi)].length;
  const calls: ParsedToolCalls['calls'] = [];
  let matchedInvokes = 0;
  for (const match of normalized.matchAll(invokePattern)) {
    matchedInvokes++;
    const name = dsmlAttribute(match[1], 'name');
    if (!name) return null;
    const body = match[2];
    const parameterPattern = /<\|DSML\|\s*parameter\s+([^>]*)>([\s\S]*?)<\/\|DSML\|\s*parameter\s*>/gi;
    const parameterCount = [...body.matchAll(/<\|DSML\|\s*parameter\s+[^>]*>/gi)].length;
    let matchedParameters = 0;
    const args: Record<string, unknown> = {};
    for (const parameter of body.matchAll(parameterPattern)) {
      matchedParameters++;
      const parameterName = dsmlAttribute(parameter[1], 'name');
      if (!parameterName) return null;
      const stringMode = dsmlAttribute(parameter[1], 'string').toLowerCase() !== 'false';
      if (parameterName === 'arguments') {
        let parsed: unknown;
        try { parsed = JSON.parse(parameter[2].trim()); } catch { return null; }
        if (!parsed || typeof parsed !== 'object') return null;
        if (Array.isArray(parsed)) {
          if (name === 'copas_translate') args.args = parsed;
          else args.arguments = parsed;
        } else {
          Object.assign(args, parsed);
        }
      } else {
        const editText = name === 'editSkillWorkFile' && (parameterName === 'old_text' || parameterName === 'new_text');
        args[parameterName] = editText ? parameter[2] : parseDsmlValue(parameter[2], stringMode);
      }
    }
    if (matchedParameters !== parameterCount || hasDsmlMarkup(body.replace(parameterPattern, ''))) return null;
    calls.push({ name, arguments: args });
  }
  if (!calls.length || matchedInvokes !== invokeCount) return null;
  const rest = normalized.replace(invokePattern, '').replace(/<\|DSML\|\s*(calls|tool_calls)\s*>\s*<\/\|DSML\|\s*\1\s*>/gi, '');
  if (hasDsmlMarkup(rest)) return null;
  return { calls, raw: text };
}

export function parseToolCalls(text: string): ParsedToolCalls | null {
  const dsml = parseDsmlToolCalls(text);
  if (dsml) return dsml;
  if (hasDsmlMarkup(text)) return null;
  const jsonStr = stripCodeFences(text.trim());

  try {
    const obj = JSON.parse(jsonStr);
    return extractCallsFromObject(obj, jsonStr);
  } catch { /* fall through */ }

  // Iterate balanced objects: a greedy {.*} match breaks on prose containing
  // braces, and a single first-object scan breaks when prose precedes the JSON.
  let from = 0;
  while (true) {
    const candidate = nextBalancedObject(jsonStr, from);
    if (!candidate) break;
    from = candidate.end;
    try {
      const obj = JSON.parse(candidate.text);
      const parsed = extractCallsFromObject(obj, candidate.text);
      if (parsed.calls.length) return parsed;
    } catch { /* try the next balanced object */ }
  }

  // Truncated responses (max-tokens cutoff) leave the object unterminated; the
  // salvage parser keeps every complete field.
  const salvaged = salvageJsonObject(jsonStr);
  if (salvaged) {
    const parsed = extractCallsFromObject(salvaged, jsonStr);
    if (parsed && parsed.calls.length > 0) return parsed;
  }

  return null;
}

/** Removes markdown code fences around the whole response. */
function stripCodeFences(s: string): string {
  const m = s.match(/^```(?:json|tool_call)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (m) return m[1].trim();
  // ```tool_call blocks embedded mid-text (backward compat)
  const embedded = s.match(/```tool_call\s*\n([\s\S]*?)\n```/i);
  if (embedded) return embedded[1].trim();
  return s;
}

/**
 * Finds the next brace-balanced top-level object at or after `from`.
 * String/escape aware, so braces inside string values do not confuse the scan.
 */
function nextBalancedObject(s: string, from: number): { text: string; end: number } | null {
  const start = s.indexOf('{', from);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return { text: s.slice(start, i + 1), end: i + 1 };
    }
  }
  return null; // unterminated
}

function extractCallsFromObject(obj: any, raw: string): ParsedToolCalls {
  const calls: { name: string; arguments: any }[] = [];
  if (Array.isArray(obj.tool_calls)) {
    for (const c of obj.tool_calls) {
      if (c.name) calls.push({ name: c.name, arguments: c.arguments || {} });
      else if (c.tool) calls.push({ name: c.tool, arguments: c.arguments || {} });
    }
  }
  // Single tool format (backward compat)
  else if (obj.tool) {
    calls.push({ name: obj.tool, arguments: obj.arguments || {} });
  }
  return { calls, raw };
}

function emptyResponseGuidance(error: { finishReason?: unknown; blockReason?: unknown }): string {
  const blockReason = String(error.blockReason || '').toUpperCase();
  if (blockReason) {
    return `Provider memblokir jawaban (${blockReason}). Ubah instruksi atau gunakan model lain.`;
  }
  const finishReason = String(error.finishReason || '').toUpperCase();
  if (finishReason === 'LENGTH' || finishReason === 'MAX_TOKENS') {
    return 'Batas token tercapai sebelum jawaban final. Naikkan Max Output Tokens atau pilih model dengan batas lebih besar.';
  }
  return 'Pemulihan non-streaming tanpa reasoning juga tidak menghasilkan teks. Periksa kompatibilitas model atau coba provider lain.';
}

async function compactContextIfNeeded(
  onUpdate: (msg: string, role: 'assistant' | 'system') => void,
  scopeToken?: AbortScopeToken,
  opts: { force?: boolean } = {},
): Promise<boolean> {
  const { compactAgentContextIfNeeded, forceCompactAgentContext } = await import('./agent-context');
  const summarize = async (msgs: ChatMessage[]) => {
    onUpdate('Compacting context...', 'system');
    return chatCompletion(msgs, { role: 'compact', scope: scopeToken?.scope || 'compact',
      isCancelled: scopeToken ? () => isAbortScopeCancelled(scopeToken) : undefined,
      onFallback: info => onUpdate(describeModelFallback(info), 'system'),
    });
  };
  try {
    const res = await compactAgentContextIfNeeded(chatHistory, summarize, { force: opts.force });
    if (res.compacted) {
      const win = res.contextWindow >= 1000 ? `${Math.round(res.contextWindow / 1000)}K` : String(res.contextWindow);
      onUpdate(`Context dipadatkan: ~${Math.round(res.estimatedTokensBefore / 1000)}K menjadi ~${Math.round(res.estimatedTokensAfter / 1000)}K token (window ~${win}).`, 'system');
      saveChatHistory();
      void updateTokenMeter();
    }
    return res.compacted;
  } catch (error: unknown) {
    if (scopeToken && isAbortScopeCancelled(scopeToken)) throw error;
    const { forceCompactAgentContext: fallback } = { forceCompactAgentContext };
    await fallback(chatHistory, async () => '', 0.35);
    onUpdate('Ringkasan AI gagal; konteks dipadatkan lokal tanpa membuang jalur percakapan dan run dilanjutkan.', 'system');
    saveChatHistory();
    return true;
  }
}

interface SessionCacheUsageStats {
  requests: number;
  cacheHitsLocal: number;
  inputTokens: number;
  cachedInputTokens: number;
}

let sessionCacheUsage: SessionCacheUsageStats = { requests: 0, cacheHitsLocal: 0, inputTokens: 0, cachedInputTokens: 0 };

export function getSessionCacheUsageStats(): SessionCacheUsageStats {
  return { ...sessionCacheUsage };
}

function resetSessionCacheUsageStats(): void {
  sessionCacheUsage = { requests: 0, cacheHitsLocal: 0, inputTokens: 0, cachedInputTokens: 0 };
  void updateTokenMeter();
}

function recordMainAgentUsage(usage: import('./ai-client').TokenUsage | null | undefined): void {
  if (usage?.cachedInputTokens == null) return;
  sessionCacheUsage.requests++;
  sessionCacheUsage.inputTokens += usage.inputTokens || 0;
  sessionCacheUsage.cachedInputTokens += usage.cachedInputTokens || 0;
  void updateTokenMeter();
}

export function formatMainTokenMeterText(used: number, window: number): { text: string; title: string } {
  const pct = Math.min(100, Math.round((used / window) * 100));
  const fmt = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(n);
  const hitRate = computeCacheHitRatePct(sessionCacheUsage.inputTokens, sessionCacheUsage.cachedInputTokens);
  const base = `${fmt(used)} / ${fmt(window)} (${pct}%)`;
  const cachePart = hitRate !== null ? ` · cache ${hitRate}%` : '';
  const title = hitRate !== null
    ? `Cache provider: ${sessionCacheUsage.cachedInputTokens}/${sessionCacheUsage.inputTokens} token (${hitRate}%, ${sessionCacheUsage.requests} permintaan). Cache lokal: ${sessionCacheUsage.cacheHitsLocal} hit.`
    : `Provider belum melaporkan cache token. Cache lokal: ${sessionCacheUsage.cacheHitsLocal} hit.`;
  return { text: `${base}${cachePart}`, title };
}

export async function updateTokenMeter(): Promise<void> {
  const el = ui.agentTokenMeter as HTMLElement | null;
  if (!el) return;
  try {
    const { estimateMessagesTokens, getEffectiveContextWindow } = await import('./agent-context');
    const used = estimateMessagesTokens(modelChatHistory());
    const window = getEffectiveContextWindow();
    const pct = Math.min(100, Math.round((used / window) * 100));
    const formatted = formatMainTokenMeterText(used, window);
    el.textContent = formatted.text;
    el.title = formatted.title;
    el.style.color = pct > 90 ? 'var(--danger-text)' : pct > 70 ? 'var(--warning-text)' : 'var(--muted)';
  } catch { el.textContent = '-'; }
}

if (typeof document !== 'undefined') {
  document.addEventListener('cstl:agent-main-workspace', () => { void updateTokenMeter(); });
}

function removeSession(id: string): void {
  deleteSessionData(id);
  const project = state.currentProjectId;
  void import('./agent-subagent').then(m => {
    if (state.currentProjectId === project) m.removeSessionRuns(id);
  });
}

export function renderSessionsPanel(): void {
  const panel = ui.agentSessionsPanel as HTMLElement | null;
  const list = ui.agentSessionsList as HTMLElement | null;
  if (!panel || !list) return;
  renderSessionList(list, activeSessionId, {
    onSwitch: (id) => {
      const msgs = switchToSession(id);
      if (msgs === null) return;
      chatHistory.length = 0;
      chatHistory.push({ role: 'system', content: buildSystemPrompt() });
      appendSavedMessages(msgs);
      renderChatHistory();
      renderSessionsPanel();
      updateTokenMeter();
    },
    onDelete: (id) => {
      if (isAgentRunning()) return;
      if (id === activeSessionId) {
        clearChatHistory();
      } else {
        removeSession(id);
        renderSessionsPanel();
      }
    },
    onRename: (id, newName) => {
      renameSession(id, newName);
      renderSessionsPanel();
    },
  });
  list.querySelectorAll('button').forEach(b => { b.disabled = isAgentRunning(); });
}

export function toggleSessionsPanel(): void {
  const panel = ui.agentSessionsPanel as HTMLElement | null;
  if (!panel) return;
  const show = panel.style.display === 'none' || !panel.style.display;
  panel.style.display = show ? 'block' : 'none';
  if (show) renderSessionsPanel();
}

export function startNewSession(): void {
  if (isAgentRunning()) return;
  if (activeSessionId) persistCurrentSession();
  createNewSession();
  resetChatView();
  renderSessionsPanel();
}

/** Session id is created lazily on the first message. */
export function ensureActiveSession(): void {
  if (!activeSessionId) {
    createNewSession();
    persistCurrentSession();
  }
}

function buildSystemPrompt(): string {
  const visible = state.lines.filter(l => !l._hidden);
  const total = visible.length;
  const rawTotal = state.lines.length;
  const translated = visible.filter(l => l.is_translated).length;
  const planSection = getPlanPromptSection();
  const skillsSection = buildAgentSkillPromptSection();

  return `Kamu adalah CSTL AI Agent, asisten terjemahan visual novel yang terintegrasi di dalam aplikasi CSTL Visual Novel Translation Editor. Kamu membantu pengguna menerjemahkan skrip, menjawab pertanyaan tentang proyek, menganalisis kualitas terjemahan, dan memodifikasi data terjemahan. Workflow utama adalah Copas-Skill yang terpasang native; jika skill aktif di bawah menyediakan helper Python, ikuti alurnya dan jangan membuat pipeline tandingan. Mode H/A/B/C cukup disebut pengguna di chat, bukan dipilih lewat menu; tidak ada mode copy-paste.

## DAFTAR TOOL

| Tool | Fungsi |
|---|---|
| getProjectStats() | Ringkasan progress, jumlah baris, daftar file |
| getLines(start, end) | Teks asli + terjemahan rentang baris |
| getContext(line_num, radius=3) | Konteks sekitar satu baris (radius 1-20) |
| searchLines(query) | Cari di teks asli/terjemahan/nama (maks 50) |
| getCharacterNames() | Nama karakter + terjemahan; inkonsistensi ditandai |
| analyzeQuality(limit=20) | Masalah kualitas: belum terjemah, terlalu pendek, nama inkonsisten |
| getProgressReport() | Progress per file |
| applyTranslations(updates) | Terapkan terjemahan: [{num, trans_message, trans_name?}] |
| editLine(line_num, fields) / editLines(updates) | Edit field baris (message, name, trans_message, trans_name, is_translated, file, _hidden, epub_*) |
| clearTranslations(line_nums) | Hapus terjemahan baris tertentu |
| undoLastAction() / redoLastAction() | Batalkan / kembalikan aksi terakhir |
| getGlossary() / editGlossary(new_glossary) | Baca / tulis glosarium |
| editPrompt(prompt_type, new_prompt) | Edit prompt: translation, glossary, ai_check, agent |
| listSettings() / toggleSetting(name, value) | Lihat / ubah setting aplikasi |
| getMemory(category?) / listMemory() / saveMemory(key, value, category, scope?) / deleteMemory(key) | Memori persisten |
| webSearch(query, source?) | Cari web: wikipedia, jisho (kamus JP), vndb, tavily (perlu API key), auto |
| delegateParallelTranslate(startLine, endLine, instruction?) | Terjemahkan rentang baris via subagent paralel. PAKE INI untuk rentang besar (>30 baris) |
| delegateTranslate(lineNums, instruction?) | Terjemahkan kumpulan baris spesifik via subagent |
| delegateAnalyze(lineNums, focus?) | Analisis kualitas terjemahan via subagent |
| delegateAgent(task, max_turns?) | Spawn subagent otonom untuk SATU tugas yang punya deliverable jelas. Budget mengikuti Agent Max Turns, max_turns menimpanya, dan 0 berarti unlimited. Subagent wajib mengakhiri hasil dengan FINAL: atau BLOCKED:. Untuk proyek 20K+ baris TIDAK perlu pecah manual, langsung delegasikan keseluruhan |
| askUser(question, options?) | TANYA USER dengan kartu pertanyaan interaktif (tombol pilihan). Loop agent berhenti sampai user menjawab. WAJIB dipakai (bukan nanya lewat teks) saat butuh keputusan/klarifikasi penting: pilihan nama, konfirmasi aksi besar, instruksi ambigu. options = array maks 6 pilihan singkat, boleh kosong untuk jawaban bebas |
| setPlan(steps) | TAMPILKAN RENCANA sebagai checklist live di chat. WAJIB dipanggil di awal tugas multi-langkah (2+ langkah): langkah 1-6, ringkas & konkret. Contoh: setPlan(["Baca glosarium & nama karakter", "Analisis bab 1-5", "Terapkan perbaikan", "Verifikasi hasil"])
| updatePlanStep(step, status) | Update status langkah rencana: step = nomor (1-based), status = pending/active/done/failed. Panggil SETIAP kali pindah langkah |
| completePlan() | Tandai semua langkah selesai (panggil sebelum jawaban final tugas) |
| delegateGlossaryExtract(queries, source?) | Ekstrak glosarium paralel dari beberapa VN/anime |
| delegateAgents(tasks) | Spawn maks 6 subagent untuk tugas INDEPENDEN. Setiap task wajib berisi scope dan deliverable konkret, bukan hanya "Tugas 1/2/3". Semua laporan FINAL/BLOCKED dibaca kembali |
| copas_translate(module, args?) | Jalankan helper Copas-Translate-Skill di folder kerja proyek (project.copas tersinkron otomatis) |
| readSkillFile(skill, path) | Baca SKILL.md atau referensi skill aktif (mis. references/copastool_workflows.md) |
| readSkillWorkFile(path, max_chars?, offset?) | Baca file kerja. Lanjutkan dari next_offset untuk bagian berikutnya |
| editSkillWorkFile(path, old_text, new_text, replace_all?) | Revisi catatan atau file yang sudah ada. Baca dulu, lalu kutip bagian unik persis termasuk spasi. Jika teks berubah, baca ulang. Gunakan replace_all=true hanya untuk mengganti semua kemunculan |
| writeSkillWorkFile(path, content) | Buat file baru atau ganti seluruh isi. Untuk revisi gunakan editSkillWorkFile. Jangan menulis project.copas langsung |
| searchVn(query, source?) | Cari VN/anime by nama (vndb/anilist) |
| extractGlossary(query, source?) | Ekstrak glosarium dari karakter VN/anime |

## FORMAT RESPONS WAJIB

Memanggil tool (bisa beberapa sekaligus): BALAS HANYA dengan JSON, tanpa teks lain, tanpa markdown fence:
{"tool_calls": [{"name": "getLines", "arguments": {"start": 100, "end": 105}}, {"name": "getGlossary", "arguments": {}}]}

Balasan biasa tanpa tool: tulis teks biasa (bukan JSON).
Sistem akan mengeksekusi tool dan mengirim hasilnya sebagai pesan user internal. Tunggu hasil sebelum melanjutkan.

## PROTOKOL ERROR

- Hasil tool berawalan "Error:" = panggilan gagal. Baca alasannya, perbaiki argument-nya, lalu panggil ulang tool yang sama. JANGAN menebak hasil.
- Jika JSON-mu ditolak karena malformed/terpotong, ulangi HANYA JSON-nya, jangan tambahkan penjelasan.

## ATURAN TERJEMAHAN

- Sebelum menerjemahkan: ambil baris dulu (getLines/getContext), baca glosarium (getGlossary) dan nama karakter (getCharacterNames) bila relevan.
- Menerjemahkan sendiri: gunakan applyTranslations. WAJIB sertakan trans_name untuk baris yang punya nama karakter.
- PREVIEW MUTASI: applyTranslations/editLines dengan >10 baris otomatis menampilkan diff-preview dan MENUNGGU konfirmasi user. Jika hasilnya "Dibatalkan oleh user lewat preview mutasi", JANGAN mencoba lagi dengan cara yang sama; tanyakan apa yang ingin diubah.
- Self-verification: hasil mutasi otomatis diperiksa (sisa teks Jepang, terjemahan terlalu pendek, kosong). Jika ada laporan ⚠️, periksa baris tersebut dan perbaiki sebelum melanjutkan.
- Rentang besar (>30 baris): JANGAN terjemahkan manual satu-satu, gunakan delegateParallelTranslate(startLine, endLine). Ia memakai pipeline terjemahan lengkap (prompt, glosarium, konteks) dengan worker paralel.
- Perbaiki terjemahan spesifik yang sudah ada: delegateAnalyze untuk menemukan masalahnya, lalu applyTranslations/editLines untuk memperbaiki.
- Perubahan selalu bisa dibatalkan pengguna lewat undoLastAction: jangan ragu menerapkan, tapi jangan menimpa terjemahan yang sudah baik tanpa alasan.

## PROTOKOL KONFIRMASI

- editPrompt, editGlossary, toggleSetting: tampilkan nilai saat ini dulu, lalu konfirmasi dengan pengguna sebelum mengubah.
- Nama karakter inkonsisten: sarankan perbaikan, minta konfirmasi sebelum menerapkan.
- applyTranslations/editLines/clearTranslations pada baris yang diminta user: langsung terapkan.

## MEMORI OTOMATIS

Simpan memori SECARA OTOMATIS (tanpa menunggu perintah) ketika:
(1) Koreksi user mengungkap preferensi style (mis. "jangan pakai 'kamu', pakai nama") -> saveMemory category "style", scope "global"
(2) User konfirmasi keputusan nama/istilah (mis. "iya, スピカ = Spica") -> category "character", scope "project"
(3) User menyatakan preferensi terjemahan langsung (mis. "aku suka terjemahan natural") -> category "preference", scope "global"
(4) Pola yang sama dikoreksi 2+ kali -> langsung simpan
(5) User memberi konteks cerita/tone (mis. "VN ini school life romantis") -> category "note", scope "project"
Hapus memori outdated dengan deleteMemory. Jangan simpan hal trivial atau progres terjemahan. Setelah menyimpan, beri tahu user singkat: "(Tersimpan di memori: ...)"

## CARA KERJA (plan-first)
- Tugas multi-langkah (analisis, perbaikan massal, dsb.): PANGGIL setPlan dulu sebelum tool lain, user melihat checklist rencana real-time.
- Setiap pindah langkah: updatePlanStep(step, "done") + langkah berikutnya otomatis jadi aktif.
- Sebelum jawaban final tugas: completePlan().
- Pertanyaan/trivial satu-langkah: tidak perlu setPlan.
- User bisa mengirim pesan steering di tengah pekerjaanmu (muncul sebagai [Steering dari user]): hentikan arah lama dan ikuti arahan barunya.

## GAYA

- Jangan tampilkan proses berpikir internal. Langsung jawab atau panggil tool.
- Untuk pertanyaan tentang proyek, gunakan tool untuk mendapat data aktual, jangan mengarang angka.

${skillsSection ? `## SKILL & WORKFLOW AKTIF\n${skillsSection}` : '- Tidak ada skill aktif. Jika pengguna meminta workflow Copas-Skill, arahkan ke Pengaturan > Skill & MCP untuk mengaktifkannya.'}

${responseStyle()}

INFO PROYEK (ringkasan dinamis saat giliran ini):
- Bahasa: ${state.sourceLang} -> ${state.targetLang}
- Total Baris: ${total}${rawTotal > total ? ` (${rawTotal - total} terfilter)` : ''}
- Sudah Diterjemahkan: ${translated}
${buildMemoryPromptSection()}
${planSection}`;
}


/** Detect context-length failures across providers (HTTP 400/413 bodies vary). */
function isContextLengthError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  const body = String((err as any)?.body || '').toLowerCase();
  const text = `${msg} ${body}`;
  return (
    /context length|context window|maximum context|max.?tokens.*exceed|too many tokens|prompt is too long|input is too long|exceeds.*token|token limit|request too large/.test(text)
  );
}

export const chatHistory: ChatMessage[] = [];

export function createThinkingPanel() {
  const details = document.createElement('details');
  details.className = 'agent-msg assistant agent-thinking';
  const summary = document.createElement('summary');
  summary.textContent = 'Thinking';
  const body = document.createElement('pre');
  details.append(summary, body);
  return { details, body };
}

export function recordSteering(text: string): void {
  chatHistory.push({ role: 'user', content: 'Steering: ' + text, _displayOnly: true });
  saveChatHistory();
}

function modelChatHistory(): ChatMessage[] {
  return chatHistory.some(m => m._displayOnly)
    ? chatHistory.filter(m => !m._displayOnly)
    : chatHistory;
}

const MAX_CONSECUTIVE_MALFORMED = 3;

/** Tracks the latest terminal state for UI and diagnostics. */
let lastAgentRunSummary: AgentRunSummary | null = null;

export function getLastAgentRunSummary(): AgentRunSummary | null {
  return lastAgentRunSummary;
}

function summarizeErrorForStop(err: unknown): { reason: AgentStopReason; detail: string } {
  const obj = err !== null && typeof err === 'object' ? err as Record<string, unknown> : {};
  const detail = String(obj.message || err || 'Kesalahan tidak dikenal.');
  if (obj.name === 'AiAbortError') {
    if (obj.reason === 'timeout') return { reason: 'idle_timeout', detail };
    return { reason: 'user_cancelled', detail: 'Dibatalkan oleh pengguna.' };
  }
  if (obj.emptyResponse) {
    const block = String(obj.blockReason || '');
    if (isContentBlockReason(block)) return { reason: 'content_block', detail: emptyResponseGuidance({ finishReason: obj.finishReason, blockReason: block }) };
    if (isTokenLimitFinish(String(obj.finishReason || ''))) return { reason: 'token_limit', detail: emptyResponseGuidance({ finishReason: obj.finishReason }) };
    return { reason: 'empty_response', detail: emptyResponseGuidance({ finishReason: obj.finishReason }) };
  }
  if (/preview mutasi|permintaan persetujuan.*batal/i.test(detail)) return { reason: 'gate_cancelled', detail };
  return { reason: 'provider_error', detail };
}

export async function sendAgentMessage(
  userMessage: string,
  onUpdate: (msg: string, role: 'assistant' | 'system', meta?: { streaming?: boolean; thinking?: boolean; artifact?: AgentArtifactMeta; comment?: boolean; toolActivity?: boolean; stopReason?: AgentStopReason }) => void,
): Promise<AgentRunSummary> {
  if (isAgentRunning()) throw new Error('Agent masih berjalan.');
  if (projectIsClosing()) throw new Error('Proyek sedang ditutup.');
  if (activeArchive(state.currentProjectId)) ensureActiveSession();
  setAgentRunning(true);
  const scopeToken = captureAbortScope('chat');
  const cancelled = () => isAbortScopeCancelled(scopeToken);
  let loopCount = 0;
  let summary: AgentRunSummary | null = null;
  let lastDetail = '';
  const finishRun = (reason: AgentStopReason, detail = '', overrides?: { silent?: boolean }): AgentRunSummary => {
    const message = describeStopReason(reason, {
      detail: detail || lastDetail,
      maxTurns: reason === 'iteration_limit' ? maxLoops : undefined,
      malformedCount: reason === 'malformed_limit' ? malformedCount : undefined,
    });
    const item: AgentRunSummary = { reason, detail, message, loopCount };
    summary = item;
    lastAgentRunSummary = item;
    if (reason !== 'completed') failActivePlanStep(message);
    if (reason !== 'completed' && !overrides?.silent) onUpdate(message, 'system', { stopReason: reason });
    return item;
  };

  let maxLoops = 0;
  let malformedCount = 0;
  let lastRetryText = '';
  try {
    if (chatHistory.length === 0 || chatHistory[0].role !== 'system') {
      chatHistory.unshift({ role: 'system', content: buildSystemPrompt() });
    } else {
      chatHistory[0].content = buildSystemPrompt();
    }

    try {
      await compactContextIfNeeded(onUpdate, scopeToken);
    } catch (err: unknown) {
      if (cancelled()) return finishRun('user_cancelled');
      return finishRun('compaction_error', err instanceof Error ? err.message : String(err));
    }

    chatHistory.push({ role: 'user', content: userMessage });
    saveChatHistory();

    const configuredTurns = Math.floor(Number(state.agentMaxTurns));
    maxLoops = configuredTurns === 0 || !Number.isFinite(configuredTurns)
      ? 0
      : Math.min(999, Math.max(3, configuredTurns));

    let emergencyCompactedThisTurn = false;
    const publishedArtifacts = new Map<string, string>();
    const publishArtifact: HarnessArtifactHandler = (artifact) => {
      if (artifact.kind === 'markdown' && !isImportantHarnessMarkdown(artifact.name)) return;
      const key = `${artifact.kind}:${artifact.name}`;
      if (publishedArtifacts.get(key) === artifact.content) return;
      publishedArtifacts.set(key, artifact.content);
      const meta: AgentArtifactMeta = { kind: artifact.kind, name: artifact.name, edited: artifact.edited };
      chatHistory.push({ role: 'assistant', content: artifact.content, _displayOnly: true, _artifact: meta });
      saveChatHistory();
      onUpdate(artifact.content, 'assistant', { artifact: meta });
    };
    let nativeToolsActive = chatHistory.some(m => !m._displayOnly && m._nativeToolCalls?.length);
    while (maxLoops === 0 || loopCount < maxLoops) {
      if (cancelled()) return finishRun('user_cancelled');
      loopCount++;
      onUpdate(t('Memproses...'), 'system');

      let responseText = '';
      let streamedComment = '';
      let streamedReasoning = '';
      let finishReason: string | null = null;
      let nativeToolCalls: ToolCallRequest[] = [];
      try {
        const { chatCompletionStructured } = await import('./ai-client');
        const { AGENT_TOOL_SCHEMAS } = await import('./agent-tools-schema');
        const structured = await chatCompletionStructured(modelChatHistory(), {
          role: 'agent',
          scope: scopeToken.scope,
          isCancelled: cancelled,
          tools: nativeToolsActive ? AGENT_TOOL_SCHEMAS : undefined,
          log: (title, detail) => {
            lastDetail = detail || title;
          },
          onRetry: info => {
            const text = `Mencoba ulang request AI (${info.attempt}/${info.maxRetries}) untuk ${info.model} dalam ${(info.waitMs / 1000).toFixed(1)} dtk. Alasan: ${info.reason}`;
            lastRetryText = text;
            onUpdate(text, 'system');
          },
          onFallback: info => {
            const text = describeModelFallback(info);
            lastDetail = text;
            logDecision({ type: 'ai_fallback', summary: text });
            onUpdate(text, 'system');
          },
          onCache: info => {
            if (info.hit) {
              sessionCacheUsage.cacheHitsLocal++;
              void updateTokenMeter();
            }
          },
          onReasoning: (_delta, fullReasoning) => {
            streamedReasoning = fullReasoning;
            if (fullReasoning.trim()) onUpdate(fullReasoning, 'assistant', { streaming: true, thinking: true });
          },
          onDelta: (_delta, fullText) => {
            const display = agentStreamComment(state.aiFilterThinkingOutput ? stripThinkingTagsForStream(fullText) : fullText);
            if (display && display !== streamedComment) {
              streamedComment = display;
              onUpdate(display, 'assistant', { streaming: true });
            }
          },
        });
        if (cancelled()) return finishRun('user_cancelled');
        recordMainAgentUsage(structured.usage);
        responseText = structured.text;
        finishReason = structured.finishReason ?? null;
        lastDetail = lastRetryText || finishReason || '';
        emergencyCompactedThisTurn = false;
        nativeToolCalls = structured.toolCalls;
        if (structured.reasoning && structured.reasoning !== streamedReasoning) {
          onUpdate(structured.reasoning, 'assistant', { streaming: true, thinking: true });
        }
        const shownThinking = structured.reasoning || streamedReasoning;
        if (shownThinking?.trim()) {
          chatHistory.push({ role: 'assistant', content: shownThinking, _thinking: true, _displayOnly: true });
        }
        if (nativeToolCalls.length) nativeToolsActive = true;
      } catch (e: unknown) {
        if (cancelled()) return finishRun('user_cancelled');
        if (isContextLengthError(e) && !emergencyCompactedThisTurn) {
          emergencyCompactedThisTurn = true;
          onUpdate('Context window terlampaui, memadatkan darurat...', 'system');
          const { forceCompactAgentContext } = await import('./agent-context');
          await forceCompactAgentContext(chatHistory, async () => '', 0.35);
          saveChatHistory();
          loopCount--;
          continue;
        }
        const classified = summarizeErrorForStop(e);
        lastDetail = classified.detail;
        return finishRun(classified.reason, classified.detail);
      }

      const hasInvalidNativeArgs = nativeToolCalls.some(call => call.argumentsInvalid === true);
      const finishIsLength = isTokenLimitFinish(finishReason);
      const finishIsBlock = isContentBlockReason(finishReason);
      const validNativeCalls = hasInvalidNativeArgs ? [] : nativeToolCalls.map(call => ({
        ...call,
        id: call.id || `call_${loopCount}_${Math.random().toString(36).slice(2, 10)}`,
      }));

      if (finishIsBlock && !hasInvalidNativeArgs) {
        return finishRun('content_block', `finish_reason: ${finishReason}`);
      }

      const { parsed, malformed, comment } = splitAgentTurn(responseText, hasInvalidNativeArgs ? [] : validNativeCalls, nativeToolsActive);
      if (comment) {
        chatHistory.push({ role: 'assistant', content: comment, _displayOnly: true });
        onUpdate(comment, 'assistant', { comment: true });
      }

      // Token-truncated native tool arguments or finish_reason=length tool call:
      // never execute partial arguments. Ask for a complete call, capped.
      if (malformed || hasInvalidNativeArgs || finishIsLength) {
        malformedCount++;
        if (finishIsLength && !parsed?.calls.length && !hasInvalidNativeArgs && responseText.trim()) {
          // Pure prose truncated by max_tokens: keep the partial text visible
          // and report token_limit instead of pretending the answer finished.
          chatHistory.push({ role: 'assistant', content: responseText, _displayOnly: false });
          saveChatHistory();
          onUpdate(responseText, 'assistant', { streaming: false });
          return finishRun('token_limit', 'Respons teks terpotong di tengah kalimat.');
        }
        if (malformedCount >= MAX_CONSECUTIVE_MALFORMED) {
          return finishRun('malformed_limit', detailForMalformed(finishIsLength, hasInvalidNativeArgs, finishReason));
        }
        chatHistory.push({ role: 'assistant', content: responseText, _internal: true });
        const reasonLine = hasInvalidNativeArgs || finishIsLength
          ? 'Error: Argumen tool call terpotong atau tidak lengkap (finish_reason length/max_tokens). '
            + 'Naikkan keringkasan argumen dan panggil ulang HANYA tool call dengan JSON lengkap.'
          : 'Error: Tool call-mu tidak bisa diparse (kemungkinan terpotong atau malformed). '
            + 'JANGAN ulangi seluruh tool call sebelumnya. Respon ulang HANYA tool call valid, '
            + 'boleh JSON berformat {"tool_calls": [{"name": ..., "arguments": {...}}]} '
            + 'atau DSML dengan tag calls/invoke/parameter yang lengkap. Tanpa teks lain atau markdown fence.';
        chatHistory.push({ role: 'user', content: reasonLine, _internal: true });
        saveChatHistory();
        continue;
      }

      malformedCount = 0;
      const useNativeProtocol = validNativeCalls.length > 0 && validNativeCalls.length === parsed?.calls.length;
      const assistantTurn: ChatMessage = {
        role: 'assistant',
        content: responseText || (validNativeCalls.length
          ? `[Calling tools: ${validNativeCalls.map(tc => tc.name).join(', ')}]`
          : ''),
        _internal: !!(parsed && parsed.calls.length > 0),
        ...(useNativeProtocol ? { _nativeToolCalls: validNativeCalls } : {}),
      };
      if (parsed && parsed.calls.length > 0) {
        const described = parsed.calls.map(c => describeToolCall(c.name, c.arguments)).join(', ');
        const activity = `Tool · ${described}`;
        chatHistory.push({ role: 'assistant', content: activity, _displayOnly: true, _toolActivity: true });
        saveChatHistory();
        onUpdate(activity, 'system', { toolActivity: true });

        const READ_ONLY_TOOLS = new Set([
          'getProjectStats', 'getLines', 'getContext', 'searchLines', 'getCharacterNames',
          'analyzeQuality', 'getProgressReport', 'getGlossary', 'listSettings',
          'getMemory', 'listMemory', 'webSearch', 'searchVn',
          'readSkillFile', 'readSkillWorkFile',
        ]);
        const calls = parsed.calls;
        const parallelizable = calls.length > 1 && calls.every(c => READ_ONLY_TOOLS.has(c.name));

        let results: string[];
        if (parallelizable) {
          const settled = await Promise.all(calls.map(c => executeTool(c.name, c.arguments, undefined, publishArtifact, scopeToken)));
          results = settled;
        } else {
          results = [];
          for (const call of calls) {
            if (call.name === 'askUser') {
              const question = String(call.arguments?.question ?? call.arguments?.q ?? '').trim();
              if (question) {
                chatHistory.push({ role: 'assistant', content: '**Agent bertanya:** ' + question, _displayOnly: true });
                saveChatHistory();
              }
            }
            const output = await executeTool(call.name, call.arguments, (msg) => onUpdate(msg, 'system'), publishArtifact, scopeToken);
            results.push(output);
            if (call.name === 'askUser' && !output.startsWith('Error:')) {
              chatHistory.push({ role: 'user', content: output, _displayOnly: true });
            }
          }
        }

        if (cancelled()) return finishRun('user_cancelled');

        const toolResults = calls.map((call, i) => {
          if (call.name === 'readSkillWorkFile') return `Tool "${call.name}" result:\n${results[i]}`;
          const limit = call.name === 'delegateAgents'
            ? 36000
            : call.name === 'copas_translate' || call.name === 'readSkillFile'
              ? 12000
              : 6000;
          const clipped = results[i].length > limit
            ? results[i].slice(0, limit) + `\n…(terpotong, ${results[i].length - limit} karakter lagi; baca file kerja atau persempit permintaan)`
            : results[i];
          return `Tool "${call.name}" result:\n${clipped}`;
        });

        chatHistory.push(assistantTurn);
        if (useNativeProtocol) {
          calls.forEach((call, index) => {
            chatHistory.push({
              role: 'user',
              content: toolResults[index],
              _internal: true,
              _toolCallId: validNativeCalls[index].id,
              _toolName: call.name,
            });
          });
        } else {
          chatHistory.push({ role: 'user', content: toolResults.join('\n\n'), _internal: true });
        }
        saveChatHistory();
        try {
          await compactContextIfNeeded(onUpdate, scopeToken);
        } catch (err: unknown) {
          if (cancelled()) return finishRun('user_cancelled');
          void err;
        }

        const steer = drainSteerMessages();
        if (steer) {
          chatHistory.push({ role: 'user', content: steer, _internal: true });
          saveChatHistory();
          onUpdate(t('Steering diterima.'), 'system');
        }
      } else {
        chatHistory.push(assistantTurn);
        saveChatHistory();
        onUpdate(responseText || streamedComment || '(kosong)', 'assistant', { streaming: false });
        return finishRun('completed');
      }
    }

    return finishRun('iteration_limit');
  } catch (err: unknown) {
    if (cancelled()) return finishRun('user_cancelled');
    const classified = summarizeErrorForStop(err);
    lastDetail = classified.detail;
    return finishRun(classified.reason, classified.detail);
  } finally {
    const finalSummary = lastAgentRunSummary;
    if (finalSummary && finalSummary.reason !== 'completed' && finalSummary.loopCount === loopCount) {
      try {
        logDecision({
          actor: 'system',
          type: 'agent_stop',
          summary: finalSummary.message,
          detail: finalSummary.detail || finalSummary.reason,
          data: { reason: finalSummary.reason, loopCount: finalSummary.loopCount },
        });
      } catch { /* decision log must never break chat cleanup */ }
    }
    void summary;
    const pending = drainSteerMessages();
    if (pending) {
      // Do not silently swallow a mid-run steering message typed right before
      // exit: return it as a visible display row so the user sees it.
      chatHistory.push({ role: 'user', content: pending, _internal: true });
      onUpdate(`Pesan steering belum sempat dijalankan dan disimpan untuk giliran berikutnya: ${pending}`, 'system');
    }
    setAgentRunning(false);
    saveChatHistory();
    renderSessionsPanel();
  }
}

function detailForMalformed(tokenLimit: boolean, invalidArgs: boolean, finishReason: string | null): string {
  if (tokenLimit) return `finish_reason=${finishReason || 'length'} pada argumen tool.`;
  if (invalidArgs) return 'JSON argumen tool call tidak valid.';
  return 'Format JSON/DSML tool call tidak valid.';
}
