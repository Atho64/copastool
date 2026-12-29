// @module skill-approval.ts: approval cards rendered inside the Chat page gate
// area (skill tool permissions and MCP mutations).

import { beginPlanActivity } from './agent-plan';

export interface ApprovalCardRequest {
  requireReview?: boolean;
  isCancelled?: () => boolean;
  badge?: string;
  title: string;
  description?: string;
  rows?: Array<[string, string]>;
  confirmLabel?: string;
  denyLabel?: string;
}

export interface SkillApprovalRequest {
  requireReview?: boolean;
  skillId: string;
  skillName: string;
  toolName: string;
  command?: string;
  description?: string;
  detail?: string;
  /** Optional cancellation predicate; Stop/project close resolves the card as rejected. */
  isCancelled?: () => boolean;
}

export interface SkillApprovalDecision {
  approved: boolean;
  cancelled?: boolean;
}

let pendingCount = 0;
const activeCancels = new Set<() => void>();

/** Rejects every visible approval card (project close, global Stop). Returns how many were closed. */
export function cancelPendingApprovals(): number {
  let cancelled = 0;
  for (const finish of [...activeCancels]) {
    finish();
    cancelled++;
  }
  return cancelled;
}

export function getPendingSkillApprovalCount(): number {
  return pendingCount;
}

export function requestApprovalCard(req: ApprovalCardRequest): Promise<SkillApprovalDecision> {
  const area = typeof document === 'undefined' ? null : document.getElementById('agentGateArea');
  if (!area) return Promise.resolve({ approved: !req.requireReview });

  return new Promise(resolve => {
    const finishTodo = beginPlanActivity(req.title);
    pendingCount++;
    const card = document.createElement('section');
    card.className = 'gate-card gate-skill-approval';
    card.setAttribute('aria-label', req.title);

    const head = document.createElement('div');
    head.className = 'gate-head';
    const badge = document.createElement('span');
    badge.className = 'gate-badge';
    badge.textContent = req.badge || 'IZIN';
    const title = document.createElement('span');
    title.className = 'gate-title';
    title.textContent = req.title;
    head.append(badge, title);
    card.appendChild(head);

    if (req.description) {
      const desc = document.createElement('p');
      desc.className = 'gate-desc';
      desc.textContent = req.description;
      card.appendChild(desc);
    }

    const rows = (req.rows || []).filter(([, value]) => !!value);
    if (rows.length) {
      const kv = document.createElement('dl');
      kv.className = 'gate-kv';
      if (req.requireReview) {
        kv.setAttribute('data-i18n-skip', 'true');
        kv.classList.add('gate-review-lines');
      }
      for (const [label, value] of rows) {
        const row = document.createElement('div');
        row.className = 'gate-kv-row';
        const dt = document.createElement('dt');
        dt.className = 'gate-kv-label';
        dt.textContent = label;
        const dd = document.createElement('dd');
        dd.className = 'gate-kv-value';
        dd.textContent = String(value);
        row.append(dt, dd);
        kv.appendChild(row);
      }
      card.appendChild(kv);
    }

    const actions = document.createElement('div');
    actions.className = 'gate-actions';
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.className = 'btn btn-primary btn-sm';
    allow.textContent = req.confirmLabel || 'Izinkan untuk proyek ini';
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'btn btn-outline btn-sm';
    deny.textContent = req.denyLabel || 'Tolak';

    let settled = false;
    const cancel = () => finish(false);
    const poll = setInterval(() => {
      if (req.isCancelled?.()) finish(false);
    }, 250);
    const finish = (approved: boolean) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      activeCancels.delete(cancel);
      pendingCount = Math.max(0, pendingCount - 1);
      card.remove();
      const areaVisible = area.hidden === false;
      if (areaVisible) area.style.display = area.querySelector('.gate-card') ? 'flex' : 'none';
      finishTodo(approved ? 'done' : 'failed', approved ? 'Disetujui' : 'Tidak diterapkan');
      resolve({ approved, cancelled: !approved });
    };
    activeCancels.add(cancel);
    allow.addEventListener('click', () => finish(true));
    deny.addEventListener('click', () => finish(false));
    actions.append(allow, deny);
    card.appendChild(actions);

    area.hidden = false;
    area.style.display = 'flex';
    area.appendChild(card);
    const hook = globalThis as unknown as { __cstlOpenChatForGate?: () => void };
    hook.__cstlOpenChatForGate?.();
    allow.focus();
  });
}

export function requestSkillApproval(req: SkillApprovalRequest): Promise<SkillApprovalDecision> {
  return requestApprovalCard({
    requireReview: req.requireReview,
    isCancelled: req.isCancelled,
    badge: 'IZIN',
    title: `Jalankan tool ${req.skillName} / ${req.toolName}`,
    description: req.description,
    rows: [
      ['Skill', req.skillName],
      ['Tool', req.toolName],
      ['Perintah', req.command || ''],
      ['Input', req.detail || ''],
    ],
    confirmLabel: 'Izinkan untuk proyek ini',
    denyLabel: 'Tolak',
  });
}
