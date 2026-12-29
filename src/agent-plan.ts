import { t } from './i18n';

let agentRunning = false;

/** True while sendAgentMessage is executing (steering messages get queued). */
export function isAgentRunning(): boolean {
  return agentRunning;
}

export function setAgentRunning(running: boolean): void {
  agentRunning = running;
  if (typeof document === 'undefined') return;
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    '#btnAgentCompact, #btnAgentNewSession, #btnAgentClear, #btnBackToDashboard, #agentSessionsList button, .agent-branch-action',
  )) {
    button.disabled = running;
  }
  const hint = document.getElementById('agentSessionLock');
  if (hint) hint.hidden = !running;
}

export interface PlanStep {
  text: string;
  status: 'pending' | 'active' | 'done' | 'failed';
  detail?: string;
}

const labels = { pending: 'Menunggu', active: 'Berjalan', done: 'Selesai', failed: 'Gagal' };
let steps: PlanStep[] = [];
let hidden = false;
try { hidden = localStorage.getItem('cstl_chat_todo_hidden') === '1'; } catch { /* Session only. */ }
const activities = new Set<PlanStep>();
let latest: PlanStep | undefined;

export function isPlanHidden(): boolean { return hidden; }

export function setPlanHidden(value: boolean): void {
  hidden = value;
  try { localStorage.setItem('cstl_chat_todo_hidden', value ? '1' : '0'); } catch { /* Session only. */ }
  renderAgentPlan();
}

export function getPlanSnapshot(): PlanStep[] {
  return steps.map(s => ({ ...s }));
}

export function restorePlan(snapshot?: unknown): void {
  steps = Array.isArray(snapshot) ? snapshot.slice(0, 12).flatMap(item =>
    typeof item?.text === 'string' && Object.hasOwn(labels, item.status)
      ? [{ text: item.text.slice(0, 500), status: item.status, ...(typeof item.detail === 'string' ? { detail: item.detail.slice(0, 500) } : {}) }]
      : [],
  ) : [];
  latest = undefined;
  activities.clear();
  renderAgentPlan();
}

export function renderAgentPlan(): void {
  if (typeof document === 'undefined') return;
  const bar = document.getElementById('agentTodoBar');
  const list = document.getElementById('agentTodoSteps');
  const toggle = document.getElementById('btnAgentTodo');
  if (!bar || !list || !toggle) return;
  const work = activities.size ? [...activities].at(-1) : latest;
  const empty = !steps.length && !work;
  toggle.hidden = empty;
  toggle.setAttribute('aria-expanded', String(!hidden && !empty));
  bar.hidden = empty || hidden;
  const summary = document.getElementById('agentTodoSummary');
  if (summary) summary.textContent = steps.length ? `${steps.filter(s => s.status === 'done').length}/${steps.length} ${t('selesai')}` : '';
  list.replaceChildren();
  if (bar.hidden) return;
  for (const step of work ? [...steps, work] : steps) {
    const row = document.createElement('li');
    row.className = `agent-todo-step is-${step.status}`;
    const status = document.createElement('strong');
    status.textContent = t(labels[step.status]);
    const text = document.createElement('span');
    text.textContent = step.detail ? `${step.text}: ${step.detail}` : step.text;
    row.append(status, text);
    list.appendChild(row);
  }
}

export function beginPlanActivity(text: string): (status: 'done' | 'failed', detail?: string) => void {
  const item: PlanStep = { text, status: 'active' };
  activities.add(item);
  renderAgentPlan();
  return (status, detail) => {
    if (!activities.delete(item)) return;
    latest = { text, status, detail };
    renderAgentPlan();
  };
}

export function failActivePlanStep(detail: string): void {
  const step = steps.find(s => s.status === 'active');
  if (!step) return;
  step.status = 'failed';
  step.detail = detail;
  renderAgentPlan();
}

export function toolSetPlan(input: unknown): string {
  if (!Array.isArray(input)) return 'Error: steps harus array of strings.';
  const texts = input.filter((s): s is string => typeof s === 'string').map(s => s.trim().slice(0, 500)).filter(Boolean).slice(0, 12);
  if (!texts.length) return 'Error: steps tidak boleh kosong.';
  steps = texts.map((text, index) => ({ text, status: index === 0 ? 'active' : 'pending' }));
  renderAgentPlan();
  return `Rencana ${texts.length} langkah ditampilkan. Panggil updatePlanStep untuk melaporkan progres.`;
}

export function toolUpdatePlanStep(index: number, status: string): string {
  if (!steps.length) return 'Error: belum ada rencana, panggil setPlan dulu.';
  const i = Number(index);
  if (!Number.isInteger(i) || i < 1 || i > steps.length) return `Error: index harus 1–${steps.length}.`;
  const next = String(status || '').toLowerCase() as PlanStep['status'];
  if (!Object.hasOwn(labels, next)) return 'Error: status harus pending | active | done | failed.';
  const step = steps[i - 1];
  if (next === 'active') for (const other of steps) if (other !== step && other.status === 'active') other.status = 'pending';
  step.status = next;
  delete step.detail;
  if (next === 'done' && !steps.some(s => s.status === 'active')) {
    const pending = steps.find(s => s.status === 'pending');
    if (pending) pending.status = 'active';
  }
  renderAgentPlan();
  return `Langkah ${i}: ${labels[next]}.`;
}

export function toolCompletePlan(): string {
  if (!steps.length) return 'Error: belum ada rencana.';
  for (const step of steps) { step.status = 'done'; delete step.detail; }
  renderAgentPlan();
  return 'Semua langkah ditandai selesai.';
}

export function getPlanPromptSection(): string {
  if (!steps.some(step => step.status !== 'done')) return '';
  return '## RENCANA AKTIF\n' + steps.map((s, i) => `${i + 1}. [${s.status}] ${s.text}`).join('\n');
}

interface SteeringEntry {
  text: string;
  at: number;
}

let steerQueue: SteeringEntry[] = [];

/** Queue a user message typed while the agent is running; false when empty. */
export function queueSteerMessage(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  steerQueue.push({ text: t, at: Date.now() });
  return true;
}

export function hasQueuedSteerMessages(): boolean {
  return steerQueue.length > 0;
}

/**
 * Drain queued steering messages. Called by the agent loop after the current tool
 * round; the returned text is injected as a user message so the model adjusts.
 */
export function drainSteerMessages(): string | null {
  if (!steerQueue.length) return null;
  const msgs = steerQueue.map(s => s.text);
  steerQueue = [];
  const stamp = new Date().toLocaleTimeString();
  return `[Steering dari user @ ${stamp}]\n${msgs.join('\n---\n')}`;
}
