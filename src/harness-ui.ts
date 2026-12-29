// @module harness-ui.ts: Chat page shell, project/session rail, workflow
// inspector, decision log, and Editor/Chat navigation. Workflow modes live in
// the conversation; this module only renders live project state.

import { t, onLangChange } from './i18n';
import { state, isIlustrasiLine, isTranslated } from './state';
import { scrollPreviewToLine } from './selection';
import { flashHint } from './render';
import { listInstalledSkills, isSkillEnabled, isPrimaryBuiltinSkill } from './skills';
import { getPendingSkillApprovalCount } from './skill-approval';
import { initSkillsAndMcpSettings, refreshSkillsAfterProjectChange } from './skills-ui';
import { isAgentRunning } from './agent-plan';
import { computeCacheHitRatePct } from './ai-cache';

type WorkspacePage = 'editor' | 'chat';

interface HarnessUiHooks {
  __cstlRefreshHarnessUI?: () => void;
  __cstlJumpToLine?: (num: number) => void;
  __cstlOpenChatForGate?: () => void;
}

let currentPage: WorkspacePage = 'editor';
let renderInitialChat: (() => void) | undefined;
let uiInitialized = false;
let lastProgressAt = 0;
let reviewLimit = 6;
let reviewProject: string | null = null;
let drawerReturnFocus: HTMLElement | null = null;
const INSPECTOR_HIDDEN_KEY = 'cstl_chat_inspector_hidden';

function isInspectorHidden(): boolean {
  try {
    return localStorage.getItem(INSPECTOR_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function setInspectorHidden(hidden: boolean): void {
  try {
    localStorage.setItem(INSPECTOR_HIDDEN_KEY, hidden ? '1' : '0');
  } catch {
    // Private mode can deny storage; the current session still reflects the choice.
  }
  applyInspectorPreference();
}

function applyInspectorPreference(): void {
  const page = byId('chatPage');
  if (!page) return;
  page.classList.toggle('is-inspector-hidden', isInspectorHidden());
  syncInspectorToggle();
}

function syncInspectorToggle(): void {
  const page = byId('chatPage');
  const btn = byId('btnChatInspector');
  if (!page || !btn) return;
  const drawerLayout = window.matchMedia('(max-width: 1120px)').matches;
  const expanded = drawerLayout
    ? page.classList.contains('inspector-open')
    : !page.classList.contains('is-inspector-hidden');
  btn.setAttribute('aria-expanded', String(expanded));
  btn.setAttribute('aria-label', expanded ? 'Sembunyikan panel alat' : 'Tampilkan panel alat');
  btn.title = expanded ? 'Sembunyikan panel alat' : 'Tampilkan panel alat';
}

function setChatBackdrop(visible: boolean): void {
  const backdrop = byId('chatBackdrop');
  if (backdrop) backdrop.hidden = !visible;
}

function hooks(): HarnessUiHooks {
  return globalThis as unknown as HarnessUiHooks;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

export function showWorkspacePage(page: WorkspacePage): void {
  currentPage = page;
  const editor = byId('editorPage');
  const chat = byId('chatPage');
  if (editor) editor.style.display = page === 'editor' ? '' : 'none';
  if (chat) chat.style.display = page === 'chat' ? 'grid' : 'none';
  const workspace = byId('workspaceView');
  if (workspace) workspace.classList.toggle('page-chat', page === 'chat');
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
    applyInspectorPreference();
    const render = renderInitialChat;
    renderInitialChat = undefined;
    render?.();
    renderHarnessPanel();
    renderDecisionLog();
  } else {
    closeChatDrawers();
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

function unresolvedNeedsReviewCount(): number {
  return state.harness.needsReview.filter(item => !item.resolved).length;
}

function updateAttentionBadge(): void {
  const badge = byId('chatAttentionBadge');
  if (!badge) return;
  const attention = getPendingSkillApprovalCount() + unresolvedNeedsReviewCount();
  const show = attention > 0 && currentPage !== 'chat';
  badge.style.display = show ? '' : 'none';
  badge.textContent = attention > 0 ? String(attention) : '';
  badge.classList.toggle('is-zero', attention === 0);
}

export function renderHarnessPanel(): void {
  const projectName = byId('chatProjectName');
  if (projectName) projectName.textContent = state.currentProjectId ? state.projectName || t('Tanpa nama') : t('Belum ada proyek');

  const pendingApprovals = getPendingSkillApprovalCount();
  const needsReview = unresolvedNeedsReviewCount();
  const working = isAgentRunning();
  const badge = byId('harnessStatusBadge');
  if (badge) {
    let label = state.currentProjectId ? 'Siap' : 'Belum ada proyek';
    let tone = 'ready';
    if (!state.currentProjectId) tone = 'idle';
    if (state.currentProjectId && needsReview > 0) { label = 'Perlu tinjau'; tone = 'warn'; }
    if (pendingApprovals > 0) { label = 'Menunggu izin'; tone = 'warn'; }
    if (working) { label = 'Bekerja'; tone = 'busy'; }
    badge.textContent = t(label);
    badge.className = `workflow-state is-${tone}`;
  }

  const skills = listInstalledSkills();
  const activeSkills = skills.filter(s => isSkillEnabled(s.id));
  const primaryActive = activeSkills.filter(s => isPrimaryBuiltinSkill(s.id));
  const chip = byId('chatSkillChip');
  if (chip) {
    if (primaryActive.length >= 1) chip.textContent = 'Copas-Skill';
    else if (activeSkills.length) chip.textContent = activeSkills[0].name;
    else chip.textContent = 'Tanpa skill';
    chip.classList.toggle('is-off', activeSkills.length === 0);
  }

  const total = state.lines.reduce((acc, l) => acc + (!l._hidden && !isIlustrasiLine(l) ? 1 : 0), 0);
  const translated = state.lines.reduce((acc, l) => acc + (!l._hidden && !isIlustrasiLine(l) && isTranslated(l) ? 1 : 0), 0);
  const pct = total > 0 ? Math.round((translated / total) * 100) : 0;

  const detail = byId('harnessStatusDetail');
  if (detail) {
    const lines: string[] = [
      `${translated}/${total} baris diterjemahkan (${pct}%)`,
      `${activeSkills.length} skill aktif · ${state.harness.decisionLog.length} keputusan tercatat`,
    ];
    if (needsReview > 0) lines.push(`${needsReview} item perlu ditinjau`);
    void import('./ai-agent').then(({ getSessionCacheUsageStats }) => {
      const u = getSessionCacheUsageStats();
      const hitRate = computeCacheHitRatePct(u.inputTokens, u.cachedInputTokens);
      if (hitRate !== null) {
        lines.push(`Cache prompt provider: ${hitRate}% (${u.cachedInputTokens}/${u.inputTokens} token input)`);
      } else {
        lines.push('Cache prompt provider: belum ada laporan token');
      }
      const liveEl = byId('harnessStatusDetail');
      if (liveEl) liveEl.textContent = lines.map(line => t(line)).join('\n');
    }).catch(() => {});
    detail.textContent = lines.map(line => t(line)).join('\n');
  }

  const now = Date.now();
  if (now - lastProgressAt > 300) {
    lastProgressAt = now;
    const fill = byId('harnessWaveProgressFill');
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    const stageEl = byId('harnessStageProgress');
    if (stageEl) stageEl.textContent = `Progres terjemahan ${translated}/${total} baris (${pct}%)`;
  }

  const skillList = byId('chatActiveSkills');
  if (skillList) {
    skillList.innerHTML = '';
    if (!skills.length) {
      const empty = document.createElement('p');
      empty.className = 'inspector-empty';
      empty.textContent = 'Belum ada skill terpasang.';
      skillList.appendChild(empty);
    } else {
      for (const skill of skills) {
        const row = document.createElement('div');
        row.className = 'inspector-skill-row';
        const name = document.createElement('span');
        name.className = 'inspector-skill-name';
        name.textContent = skill.name;
        const status = document.createElement('span');
        const enabled = isSkillEnabled(skill.id);
        status.className = `inspector-skill-status ${enabled ? 'is-on' : 'is-off'}`;
        status.textContent = enabled ? 'Aktif' : 'Nonaktif';
        row.append(name, status);
        skillList.appendChild(row);
      }
    }
  }

  const nrEl = byId('harnessNeedsReview');
  if (nrEl) {
    nrEl.innerHTML = '';
    const pending = state.harness.needsReview.filter(item => !item.resolved);
    if (!pending.length) {
      nrEl.textContent = 'Belum ada item yang perlu ditinjau.';
      nrEl.className = 'harness-needs-review inspector-empty';
    } else {
      nrEl.className = 'harness-needs-review';
      if (reviewProject !== state.currentProjectId) {
        reviewProject = state.currentProjectId;
        reviewLimit = 6;
      }
      for (const item of pending.slice(-reviewLimit).reverse()) {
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
        text.textContent = `${item.kind}: ${t(item.detail)}`;
        row.appendChild(text);
        nrEl.appendChild(row);
      }
      if (pending.length > reviewLimit) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'btn btn-sm btn-outline';
        more.textContent = 'Tampilkan lagi (' + (pending.length - reviewLimit) + ')';
        more.addEventListener('click', () => {
          reviewLimit += 25;
          renderHarnessPanel();
        });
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
    const empty = document.createElement('p');
    empty.className = 'inspector-empty';
    empty.textContent = t('Belum ada keputusan tercatat.');
    container.appendChild(empty);
    return;
  }
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = `decision-row actor-${e.actor}`;
    const head = document.createElement('div');
    head.className = 'decision-head';
    const time = new Date(e.ts);
    const timeText = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
    head.appendChild(Object.assign(document.createElement('span'), { className: 'decision-time', textContent: timeText }));
    head.appendChild(Object.assign(document.createElement('span'), { className: 'decision-actor', textContent: e.actor }));
    row.appendChild(head);
    const summary = document.createElement('div');
    summary.className = 'decision-summary';
    summary.textContent = t(e.summary);
    row.appendChild(summary);
    if (e.detail) {
      const details = document.createElement('details');
      details.className = 'decision-detail';
      const sum = document.createElement('summary');
      sum.textContent = `${e.type} · detail`;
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

let decisionRenderTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleDecisionLogRender(): void {
  if (decisionRenderTimer) return;
  decisionRenderTimer = setTimeout(() => {
    decisionRenderTimer = null;
    renderDecisionLog();
  }, 120);
}

function refreshHarnessUI(): void {
  updateAttentionBadge();
  // showWorkspacePage refreshes both panels when Chat becomes visible.
  if (currentPage !== 'chat') return;
  renderHarnessPanel();
  scheduleDecisionLogRender();
}

function closeChatDrawers(restoreFocus = false): void {
  const page = byId('chatPage');
  if (!page) return;
  page.classList.remove('rail-open', 'inspector-open');
  setChatBackdrop(false);
  byId('btnChatRail')?.setAttribute('aria-expanded', 'false');
  syncInspectorToggle();
  if (restoreFocus) {
    const returnTo = drawerReturnFocus;
    drawerReturnFocus = null;
    returnTo?.focus();
  }
}

function toggleDrawer(drawer: 'rail' | 'inspector'): void {
  const page = byId('chatPage');
  if (!page) return;
  if (drawer === 'inspector' && !window.matchMedia('(max-width: 1120px)').matches) {
    setInspectorHidden(!isInspectorHidden());
    closeChatDrawers();
    byId('btnChatInspector')?.focus();
    return;
  }
  if (drawer === 'rail' && !window.matchMedia('(max-width: 760px)').matches) return;
  const cls = drawer === 'rail' ? 'rail-open' : 'inspector-open';
  const willOpen = !page.classList.contains(cls);
  if (willOpen) drawerReturnFocus = byId(drawer === 'rail' ? 'btnChatRail' : 'btnChatInspector');
  closeChatDrawers();
  if (!willOpen) return;
  page.classList.add(cls);
  setChatBackdrop(true);
  syncInspectorToggle();
  const closeBtn = byId(drawer === 'rail' ? 'btnChatRailClose' : 'btnChatInspectorClose');
  closeBtn?.focus();
}

export function initHarnessUI(): void {
  if (uiInitialized) return;
  uiInitialized = true;

  const h = hooks();
  h.__cstlRefreshHarnessUI = refreshHarnessUI;
  onLangChange(refreshHarnessUI);
  h.__cstlJumpToLine = jumpToEditorLine;
  h.__cstlOpenChatForGate = () => {
    if (currentPage !== 'chat') showWorkspacePage('chat');
  };

  byId('btnNavEditor')?.addEventListener('click', () => showWorkspacePage('editor'));
  byId('btnNavChat')?.addEventListener('click', () => showWorkspacePage('chat'));
  byId('btnChatDecisionsRefresh')?.addEventListener('click', renderHarnessDecisionLog);
  byId('btnChatRail')?.addEventListener('click', () => toggleDrawer('rail'));
  byId('btnChatInspector')?.addEventListener('click', () => toggleDrawer('inspector'));
  byId('btnChatRailClose')?.addEventListener('click', () => closeChatDrawers(true));
  byId('btnChatInspectorClose')?.addEventListener('click', () => {
    if (!window.matchMedia('(max-width: 1120px)').matches) {
      setInspectorHidden(true);
      byId('btnChatInspector')?.focus();
      return;
    }
    closeChatDrawers(true);
  });
  byId('chatBackdrop')?.addEventListener('click', () => closeChatDrawers(true));
  document.addEventListener('cstl:inspector-preference', applyInspectorPreference);
  window.matchMedia('(max-width: 1120px)').addEventListener('change', () => {
    closeChatDrawers();
    applyInspectorPreference();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || currentPage !== 'chat') return;
    const page = byId('chatPage');
    if (page?.classList.contains('rail-open') || page?.classList.contains('inspector-open')) {
      closeChatDrawers(true);
    }
  });
  byId('harnessDecisionLog')?.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement | null)?.closest('.gate-line-link') as HTMLElement | null;
    if (target) jumpToEditorLine(Number(target.textContent?.replace(/\D+/g, '') || 0));
  });

  showWorkspacePage('editor');
  applyInspectorPreference();
  renderHarnessPanel();
  renderDecisionLog();
  void initSkillsAndMcpSettings();
}

export function onHarnessProjectOpened(renderChat: () => void): void {
  // History is already loaded. Leave Markdown and session list DOM work
  // until the first time Chat is shown, including via an agent approval.
  renderInitialChat = renderChat;
  showWorkspacePage('editor');
  void refreshSkillsAfterProjectChange();
}

export function onHarnessProjectClosed(): void {
  renderInitialChat = undefined;
  closeChatDrawers();
  renderHarnessPanel();
  renderDecisionLog();
}
