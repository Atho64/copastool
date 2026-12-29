// @module agent-review.ts: mutation preview (diff-gate) and self-verification for
// the AI Agent. Large applyTranslations/editLines mutations pause the agent and
// render a diff card; after an applied mutation a deterministic sweep runs.

import { t } from './i18n';
import { state, ui } from './state';
import { isTranslated } from './state';
import { logDecision } from './harness-state';
import { beginPlanActivity } from './agent-plan';

// Token LCS, same algorithm as ai-check.ts.
function tokenize(text: string): string[] {
  return String(text || '').split(/(\s+)/).filter(t => t.length > 0);
}

function computeDiff(oldText: string, newText: string): { type: 'same' | 'del' | 'add'; text: string }[] {
  const oldTokens = tokenize(oldText);
  const newTokens = tokenize(newText);
  const m = oldTokens.length;
  const n = newTokens.length;
  if (m === 0) return newTokens.map(t => ({ type: 'add', text: t }));
  if (n === 0) return oldTokens.map(t => ({ type: 'del', text: t }));
  if (m * n > 50000) {
    return [
      ...oldTokens.map(t => ({ type: 'del' as const, text: t })),
      ...newTokens.map(t => ({ type: 'add' as const, text: t })),
    ];
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = oldTokens[i - 1] === newTokens[j - 1]
        ? dp[i - 1][j - 1] + 1
        : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const result: { type: 'same' | 'del' | 'add'; text: string }[] = [];
  let i = m, j = n;
  while (i > 0 && j > 0) {
    if (oldTokens[i - 1] === newTokens[j - 1]) {
      result.unshift({ type: 'same', text: oldTokens[i - 1] });
      i--; j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      result.unshift({ type: 'del', text: oldTokens[i - 1] }); i--;
    } else {
      result.unshift({ type: 'add', text: newTokens[j - 1] }); j--;
    }
  }
  while (i > 0) { result.unshift({ type: 'del', text: oldTokens[i - 1] }); i--; }
  while (j > 0) { result.unshift({ type: 'add', text: newTokens[j - 1] }); j--; }
  return result;
}

function renderDiffHtml(oldText: string, newText: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return computeDiff(oldText, newText).map(p => {
    if (p.type === 'del') return `<del class="agent-diff-del">${esc(p.text)}</del>`;
    if (p.type === 'add') return `<ins class="agent-diff-add">${esc(p.text)}</ins>`;
    return esc(p.text);
  }).join('');
}

/** Mutations larger than this trigger the diff preview. */
const PREVIEW_THRESHOLD = 10;

let nextMutationId = 0;
const pendingMutations = new Map<string, (approved: boolean) => void>();

export function hasPendingMutation(): boolean {
  return pendingMutations.size > 0;
}

export function resolvePendingMutation(id: string, approved: boolean): void {
  pendingMutations.get(id)?.(approved);
}

export function cancelPendingMutations(): number {
  const ids = [...pendingMutations.keys()];
  for (const id of ids) pendingMutations.get(id)?.(false);
  return ids.length;
}

function syncGateAreaVisibility(area: HTMLElement): void {
  const hasGates = area.querySelector ? area.querySelector('.gate-card') !== null : (area.children?.length ?? 0) > 0;
  area.hidden = !hasGates;
  if (area.style) area.style.display = hasGates ? 'flex' : 'none';
}

function getGateContainer(): HTMLElement | null {
  const area = typeof document !== 'undefined' && typeof document.getElementById === 'function'
    ? document.getElementById('agentGateArea')
    : null;
  // Prefer the dedicated gate area when it is a real element in the document;
  // fall back to chat history in unit-test hosts without #agentGateArea.
  if (area && typeof area.querySelector === 'function') return area;
  return (ui.agentChatHistory as HTMLElement | null) || null;
}

export interface MutationPreviewItem {
  num: number;
  oldText: string;
  newText: string;
}

/** Diff-preview card in the agent chat; resolves true = apply, false = cancel. */
function awaitMutationApproval(
  kind: string,
  items: MutationPreviewItem[],
  isCancelled: () => boolean
): Promise<boolean> {
  return new Promise(resolve => {
    const host = getGateContainer();
    if (!host || isCancelled()) { resolve(false); return; }
    const id = 'm' + (++nextMutationId);
    const project = state.currentProjectId;
    const cancelled = () => isCancelled() || project !== state.currentProjectId;
    const card = document.createElement('div');
    card.className = 'agent-msg assistant agent-mutation-card gate-card';
    card.dataset.mutationId = id;

    const title = document.createElement('div');
    title.className = 'agent-mutation-title';
    title.dataset.chatLabel = `Preview mutasi ${kind}: ${items.length} baris, menunggu konfirmasi`;
    title.textContent = t(title.dataset.chatLabel);
    card.appendChild(title);

    const list = document.createElement('div');
    list.className = 'agent-mutation-list';
    // Show at most 8 rows; the rest summarized.
    const shown = items.slice(0, 8);
    for (const it of shown) {
      const row = document.createElement('div');
      row.className = 'agent-mutation-row';
      const num = document.createElement('span');
      num.className = 'agent-mutation-num';
      num.textContent = `[${it.num}]`;
      const diff = document.createElement('span');
      diff.className = 'agent-mutation-diff';
      diff.innerHTML = renderDiffHtml(it.oldText, it.newText) || t('(kosong → teks baru)');
      row.append(num, diff);
      list.appendChild(row);
    }
    if (items.length > shown.length) {
      const more = document.createElement('div');
      more.className = 'agent-mutation-more';
      more.dataset.chatLabel = `…dan ${items.length - shown.length} baris lainnya`;
      more.textContent = t(more.dataset.chatLabel);
      list.appendChild(more);
    }
    card.appendChild(list);

    const btns = document.createElement('div');
    btns.className = 'agent-question-options';
    const mkBtn = (label: string, primary: boolean, val: boolean) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn btn-sm ${primary ? 'btn-primary' : 'btn-outline'}`;
      b.dataset.chatLabel = label;
      b.textContent = t(label);
      b.addEventListener('click', () => {
        if (!pendingMutations.has(id)) return;
        if (cancelled()) { resolvePendingMutation(id, false); return; }
        resolvePendingMutation(id, val);
        logDecision({
          actor: 'user',
          type: val ? 'mutation_approved' : 'mutation_rejected',
          summary: `Preview mutasi ${kind} (${items.length} baris) ${val ? 'disetujui' : 'ditolak'} pengguna.`,
        });
      });
      btns.appendChild(b);
    };
    mkBtn(`Terapkan (${items.length})`, true, true);
    mkBtn('Batal', false, false);
    card.appendChild(btns);

    const check = setInterval(() => {
      // While mounted in the persistent gate area the card survives history
      // re-renders; only cancel when cancelled or removed from the DOM.
      if (cancelled() || (!host.contains(card) && !(card.isConnected && host.id === 'agentGateArea'))) {
        resolvePendingMutation(id, false);
      }
    }, 500);
    pendingMutations.set(id, approved => {
      clearInterval(check);
      pendingMutations.delete(id);
      const accepted = approved && !cancelled();
      card.dataset.answered = '1';
      btns.querySelectorAll('button').forEach(x => { x.disabled = true; });
      // Answered cards live in the gate area; remove after a brief confirmation
      // so settled gates never pile up above the conversation.
      const note = document.createElement('div');
      note.className = 'agent-question-answered';
      note.dataset.chatLabel = accepted ? 'Disetujui' : 'Dibatalkan';
      note.textContent = t(note.dataset.chatLabel);
      card.appendChild(note);
      const finishCleanup = () => {
        card.remove?.();
        syncGateAreaVisibility(host);
      };
      if (host.id === 'agentGateArea') setTimeout(finishCleanup, 1800);
      resolve(accepted);
    });
    host.appendChild(card);
    if (host.id === 'agentGateArea') {
      host.hidden = false;
      syncGateAreaVisibility(host);
    } else {
      host.scrollTop = host.scrollHeight;
    }
    const openChatHook = globalThis as unknown as { __cstlOpenChatForGate?: () => void };
    openChatHook.__cstlOpenChatForGate?.();
  });
}

/** If the mutation is large (or preview is forced), show it and wait; true = proceed. */
export async function gateMutation(
  kind: string,
  items: MutationPreviewItem[],
  opts: { threshold?: number; forcePreview?: boolean; isCancelled: () => boolean; onUpdate?: (msg: string) => void }
): Promise<boolean> {
  if (opts.isCancelled()) return false;
  const threshold = opts.threshold ?? PREVIEW_THRESHOLD;
  const needsPreview = !!opts.forcePreview || items.length > threshold;
  if (!needsPreview) return true;
  opts.onUpdate?.(t('Menunggu konfirmasi preview mutasi ({n} baris)...', { n: items.length }));
  const finish = beginPlanActivity(t('Menunggu persetujuan perubahan'));
  const accepted = await awaitMutationApproval(kind, items, opts.isCancelled);
  finish(accepted ? 'done' : 'failed', t(accepted ? 'Disetujui' : 'Tidak diterapkan'));
  return accepted;
}

export interface VerifyIssue {
  num: number;
  kind: string;
  detail: string;
}

/**
 * Deterministic sweep over the affected lines: leftover JP punctuation,
 * suspicious shortening, empty translation, flag mismatches. No AI call.
 */
export function verifyMutatedLines(nums: number[]): VerifyIssue[] {
  const issues: VerifyIssue[] = [];
  for (const num of nums) {
    const l = state.lineByNum.get(num);
    if (!l) continue;
    const t = l.trans_message || '';
    if (l.is_translated && !t.trim()) {
      issues.push({ num, kind: 'empty', detail: 'Terjemahan kosong tapi ditandai terjemahan' });
      continue;
    }
    if (!l.is_translated) continue;
    const jp = t.match(/[。、・〜ー]/g);
    if (jp) {
      issues.push({ num, kind: 'jp-punct', detail: `Sisa tanda baca Jepang: ${jp.join(' ')}` });
    }
    // Suspicious shortening vs the source (same heuristic as analyzeQuality).
    if (l.message.length > 10 && t.length < l.message.length * 0.2) {
      issues.push({ num, kind: 'short', detail: `Terjemahan jauh lebih pendek dari asli (${t.length} vs ${l.message.length} karakter)` });
    }
    // Kana residue in a translated line (kanji may be legit, so flag only).
    if (/[\u3040-\u30ff]/.test(t)) {
      issues.push({ num, kind: 'kana', detail: 'Sisa kana di terjemahan' });
    }
  }
  return issues;
}

export function formatVerifyReport(issues: VerifyIssue[]): string {
  if (!issues.length) return '';
  const lines = issues.slice(0, 15).map(i => `- [${i.num}] ${i.kind}: ${i.detail}`);
  const more = issues.length > 15 ? `\n…+${issues.length - 15} lainnya` : '';
  return `\nPeringatan self-verification: ${issues.length} indikasi masalah pada baris yang baru diubah:\n${lines.join('\n')}${more}\nPeriksa baris tersebut (getLines) dan perbaiki bila perlu.`;
}
