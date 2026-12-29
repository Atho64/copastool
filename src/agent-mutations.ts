import { state } from './state';
import type { Line } from './types';
import { applyReplaceRules, escapeStoredNewlines } from './string-utils';

export interface TranslationUpdate {
  num: number;
  trans_message?: string;
  trans_name?: string;
}

// Preview and commit use the same normalization and project replacement rules.
export function translationFields(update: TranslationUpdate): Partial<Line> {
  const speaker = update.trans_name ? { trans_name: applyReplaceRules(update.trans_name, state.postReplaceRules, 'name') } : {};
  if (update.trans_message === undefined && update.trans_name) return speaker;
  if (typeof update.trans_message !== 'string') throw new Error('trans_message harus berupa teks.');
  const msg = applyReplaceRules(update.trans_message.replace(/<br>/gi, '\\n'), state.postReplaceRules, 'msg');
  const trans_message = escapeStoredNewlines(msg);
  return {
    trans_message,
    is_translated: !!trans_message || state.disableEmptyLineValidation,
    ...speaker,
  };
}

// Capture before any await. Only commit to the same project and unchanged rows.
export function prepareMutation<T>(updates: T[], numberOf: (u: T) => number, fields: (u: T) => Partial<Line>) {
  const project = state.currentProjectId;
  const lines = state.lineByNum;
  const projectChanged = () => project !== state.currentProjectId || lines !== state.lineByNum;
  const locked: number[] = [];
  const conflicts: number[] = [];
  const missing: number[] = [];
  const byNum = new Map(updates.map(u => [numberOf(u), u]));
  const rows = [];
  for (const [num, update] of byNum) {
    const line = lines.get(num);
    if (!line) { missing.push(num); continue; }
    if (line.human_locked) { locked.push(num); continue; }
    const next = fields(update);
    const keys = Object.keys(next) as (keyof Line)[];
    const changed = keys.filter(k => line[k] !== next[k]);
    const watch = new Set<keyof Line>(['message', 'name', 'trans_message', 'trans_name', 'is_translated', ...keys]);
    const before = [...watch].map(k => [k, line[k]] as const);
    const display = (obj: Partial<Line>) => changed.map(k => String(k) + ': ' + JSON.stringify(obj[k] ?? null)).join('\n');
    const preview = { num, oldText: display(line), newText: display(next) };
    rows.push({ num, update, before, next, keys, preview });
  }
  return {
    locked, conflicts, missing, projectChanged,
    items: rows.map(r => r.preview).filter(p => p.oldText !== p.newText),
    ready() {
      const result: T[] = [];
      for (const { num, update, before, next, keys } of rows) {
        const line = state.lineByNum.get(num);
        if (projectChanged() || !line) {
          conflicts.push(num);
        } else if (line.human_locked) {
          locked.push(num);
        } else {
          const current = fields(update);
          if (before.some(([k, value]) => line[k] !== value) || keys.some(k => current[k] !== next[k])) {
            conflicts.push(num);
          } else result.push(update);
        }
      }
      return result;
    },
  };
}
