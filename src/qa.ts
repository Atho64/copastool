// @module qa.ts: quality control validation (kana residue, similarity, glossary, linebreak, length, language, punctuation).

import * as RenderModule from './render';
import { state, ui, getQaScroller } from './state';
import { parseGlossaryToMap } from './glossary';
import { runQaJs, type QaEngineOptions, type QaCounts } from './qa-engine';
import { openLineEditor } from './render';
import { openModal, closeModal } from './project';
import { isTauri } from './native-storage';
import { nativeRunQa } from './native-backend';
import type { QaMatch } from './types';

let qaRunSeq = 0;

export function onOpenQa(): void {
  openModal(ui.qaModal);
  if (state.qaMatches.length === 0) {
    ui.qaStats.textContent = 'Status: Siap dijalankan.';
  }
  const btn = document.getElementById('btnRetranslateFlagged');
  if (btn) btn.style.display = state.qaMatches.length > 0 ? '' : 'none';
}

export function onResetQa(): void {
  (ui.qaCheckGlossary as HTMLInputElement).checked = true;
  (ui.qaCheckKana as HTMLInputElement).checked = true;
  (ui.qaCheckSimilarity as HTMLInputElement).checked = true;
  const lb = document.getElementById('qaCheckLinebreak') as HTMLInputElement;
  if (lb) lb.checked = true;
  const lr = document.getElementById('qaCheckLength') as HTMLInputElement;
  if (lr) lr.checked = true;
  const wl = document.getElementById('qaCheckLanguage') as HTMLInputElement;
  if (wl) wl.checked = true;
  const jp = document.getElementById('qaCheckPunctuation') as HTMLInputElement;
  if (jp) jp.checked = true;
  const un = document.getElementById('qaCheckUncertain') as HTMLInputElement;
  if (un) un.checked = true;
  const un2 = document.getElementById('qaCheckUntransName') as HTMLInputElement;
  if (un2) un2.checked = true;
  state.qaMatches = [];
  getQaScroller().setItems([]);
  ui.qaStats.textContent = 'Status: Siap dijalankan.';
  const btn = document.getElementById('btnRetranslateFlagged');
  if (btn) btn.style.display = 'none';
}

export async function runQaCheck(): Promise<void> {
  const runId = ++qaRunSeq;
  ui.qaStats.textContent = 'Status: Sedang memeriksa...';
  state.qaMatches = [];

  const checkKana = (ui.qaCheckKana as HTMLInputElement).checked;
  const checkSim = (ui.qaCheckSimilarity as HTMLInputElement).checked;
  const checkGloss = (ui.qaCheckGlossary as HTMLInputElement).checked;
  const checkLinebreak = (document.getElementById('qaCheckLinebreak') as HTMLInputElement)?.checked ?? false;
  const checkLength = (document.getElementById('qaCheckLength') as HTMLInputElement)?.checked ?? false;
  const checkLanguage = (document.getElementById('qaCheckLanguage') as HTMLInputElement)?.checked ?? false;
  const checkPunct = (document.getElementById('qaCheckPunctuation') as HTMLInputElement)?.checked ?? false;
  const checkUncertain = (document.getElementById('qaCheckUncertain') as HTMLInputElement)?.checked ?? false;
  const checkUntransName = (document.getElementById('qaCheckUntransName') as HTMLInputElement)?.checked ?? false;

  const glossaryMap = checkGloss ? parseGlossaryToMap(state.glossaryText) : new Map();
  const simThreshold = state.similarityThreshold || 0.7;
  const lengthThreshold = state.lengthRatioThreshold || 2.5;

  const options: QaEngineOptions = {
    check_kana: checkKana,
    check_sim: checkSim,
    check_gloss: checkGloss,
    check_linebreak: checkLinebreak,
    check_length: checkLength,
    check_language: checkLanguage,
    check_punct: checkPunct,
    check_uncertain: checkUncertain,
    check_untrans_name: checkUntransName,
    disable_empty_line_validation: Boolean(state.disableEmptyLineValidation),
    sim_threshold: simThreshold,
    length_threshold: lengthThreshold,
  };

  const glossaryEntries: Array<{ source: string; target: string }> = [];
  for (const [source, entry] of glossaryMap) {
    if (source && entry?.target) {
      glossaryEntries.push({ source, target: entry.target });
    }
  }

  let counts: QaCounts = {
    kana: 0,
    sim: 0,
    gloss: 0,
    linebreak: 0,
    length: 0,
    lang: 0,
    punct: 0,
    uncertain: 0,
    untrans_name: 0,
  };
  let ranNatively = false;

  if (isTauri()) {
    try {
      const res = await nativeRunQa(state.lines, glossaryEntries, options);
      if (runId !== qaRunSeq) return;
      if (res) {
        ranNatively = true;
        state.qaMatches = res.matches;
        counts = res.counts;
      }
    } catch (err) {
      console.warn('[QA] Native Rust QA failed, falling back to JS:', err);
    }
  }

  if (!ranNatively) {
    const res = runQaJs(state.lines, glossaryEntries, options);
    state.qaMatches = res.matches;
    counts = res.counts;
  }

  const parts: string[] = [];
  if (counts.kana) parts.push(`Kana: ${counts.kana}`);
  if (counts.sim) parts.push(`Sim: ${counts.sim}`);
  if (counts.gloss) parts.push(`Gloss: ${counts.gloss}`);
  if (counts.linebreak) parts.push(`Brk: ${counts.linebreak}`);
  if (counts.length) parts.push(`Len: ${counts.length}`);
  if (counts.lang) parts.push(`Lang: ${counts.lang}`);
  if (counts.punct) parts.push(`Punct: ${counts.punct}`);
  if (counts.uncertain) parts.push(`Uncertain: ${counts.uncertain}`);
  if (counts.untrans_name) parts.push(`Name: ${counts.untrans_name}`);
  const total = counts.kana + counts.sim + counts.gloss + counts.linebreak + counts.length + counts.lang + counts.punct + counts.uncertain + counts.untrans_name;
  ui.qaStats.textContent = `Selesai. ${total} pelanggaran pada ${state.qaMatches.length} baris (${parts.join(', ') || 'bersih'}).`;
  getQaScroller().setItems(state.qaMatches);

  const btn = document.getElementById('btnRetranslateFlagged');
  if (btn) btn.style.display = state.qaMatches.length > 0 ? '' : 'none';
}

export async function onRetranslateFlagged(): Promise<void> {
  if (state.qaMatches.length === 0) return;
  const nums = state.qaMatches.map(m => m.num);

  for (const num of nums) {
    const l = state.lineByNum.get(num);
    if (l) {
      l.is_translated = false;
      l.trans_message = null;
      l.trans_name = null;
    }
  }


  closeModal(ui.qaModal as HTMLElement);
  state.selectedLines.clear();
  for (const num of nums) state.selectedLines.add(num);
  Promise.resolve(RenderModule).then(m => m.syncCheckboxUI());
  import('./auto-translate').then(m => m.onAutoTranslate());
}

export function renderQaRow(r: QaMatch): HTMLElement {
  const row = document.createElement('div');
  row.className = 'preview-row';
  const contentWrap = document.createElement('div');
  contentWrap.className = 'text-content';

  const titleEl = document.createElement('div');
  titleEl.className = 'hint m-0 label-bold mb-1 flex-center gap-10';
  titleEl.textContent = r.file + ` (Baris ${r.num})`;

  for (const err of r.errors) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    if (err.startsWith('Kana')) badge.style.background = 'var(--danger)';
    else if (err.startsWith('Sim')) badge.style.background = '#f59e0b';
    else if (err.startsWith('Linebreak')) badge.style.background = '#8b5cf6';
    else if (err.startsWith('Length')) badge.style.background = '#ec4899';
    else if (err.startsWith('Wrong')) badge.style.background = '#ef4444';
    else if (err.startsWith('JP')) badge.style.background = '#f97316';
    else if (err.startsWith('Uncertain')) badge.style.background = '#b9975b';
    else if (err.startsWith('Name')) badge.style.background = '#2d7d5f';
    else badge.style.background = 'var(--primary)';
    badge.textContent = err;
    titleEl.appendChild(badge);
  }

  const buildNodes = (name: string | null, msg: string | null) => {
    const wrap = document.createDocumentFragment();
    if (name) {
      wrap.appendChild(document.createTextNode(name + ': '));
    }
    const mSpan = document.createElement('span');
    mSpan.className = 'text-muted';
    mSpan.textContent = msg || '';
    wrap.appendChild(mSpan);
    const div = document.createElement('div');
    div.appendChild(wrap);
    return div;
  };

  contentWrap.appendChild(titleEl);
  contentWrap.appendChild(buildNodes(r.origName, r.origMsg));
  // Prefer the live line over the match snapshot.
  const l = state.lineByNum.get(r.num);
  const tName = l ? l.trans_name : r.transName;
  const tMsg = l ? l.trans_message : r.transMsg;
  contentWrap.appendChild(buildNodes(tName, tMsg));

  row.appendChild(contentWrap);
  row.style.cursor = 'pointer';
  row.addEventListener('click', () => {
    closeModal(ui.qaModal as HTMLElement);
    openLineEditor(r.num);
  });
  return row;
}