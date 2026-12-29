// @module proofread.ts: find & replace / proofread modal.

import { state, ui, getProofreadScroller, getMainScroller } from './state';
import { isTranslated } from './state';
import { containsJapanese } from './string-utils';
import {
  buildSearchRegex,
  searchLineNumsJs,
  replaceAllLinesJs,
} from './proofread-engine';

export { buildSearchRegex };
import { pushUndoSnapshot, openLineEditor, refreshAll, flashHint } from './render';
import { queueAutoSave, openModal, closeModal } from './project';
import { icon } from './icons';
import { isTauri } from './native-storage';
import {
  nativeProofreadSync,
  nativeProofreadSearch,
  nativeProofreadReplaceAll,
} from './native-backend';
import type { Line, ProofreadMatch } from './types';

const excludedLineNums = new Set<number>();
let lastSearchQuery = '';
let proofreadSearchSeq = 0;
let proofreadDirty = true;
let proofreadSyncedLinesRef: Line[] | null = null;
let proofreadSyncedLinesLen = -1;
let proofreadSyncedDisableEmpty: boolean | null = null;

export function invalidateProofreadIndex(): void {
  proofreadDirty = true;
}

async function ensureNativeProofreadIndex(): Promise<boolean> {
  if (!isTauri()) return false;
  const disableEmpty = Boolean(state.disableEmptyLineValidation);
  if (
    !proofreadDirty &&
    proofreadSyncedLinesRef === state.lines &&
    proofreadSyncedLinesLen === state.lines.length &&
    proofreadSyncedDisableEmpty === disableEmpty
  ) {
    return true;
  }
  const synced = await nativeProofreadSync(state.lines, disableEmpty);
  if (synced !== null) {
    proofreadSyncedLinesRef = state.lines;
    proofreadSyncedLinesLen = state.lines.length;
    proofreadSyncedDisableEmpty = disableEmpty;
    proofreadDirty = false;
    return true;
  }
  return false;
}

export function onOpenProofread(): void {
  excludedLineNums.clear();
  lastSearchQuery = ui.proofreadSearchInput?.value || '';
  proofreadDirty = true;
  openModal(ui.proofreadModal);
  void renderProofreadResults();
}

export function onResetProofread(): void {
  excludedLineNums.clear();
  lastSearchQuery = '';
  ui.proofreadSearchInput.value = '';
  ui.proofreadReplaceInput.value = '';
  ui.proofreadScope.value = 'all';
  ui.proofreadRegexCheck.checked = false;
  ui.proofreadCaseCheck.checked = false;
  ui.proofreadExactCheck.checked = false;
  ui.proofreadTranslatedOnlyCheck.checked = true;
  renderProofreadResults();
}

export function createHighlightedNodes(text: string, query: string, isRegex: boolean, isCase: boolean, isExact: boolean): Node {
  if (!query) return document.createTextNode(text);
  let regex: RegExp;
  try {
    regex = buildSearchRegex(query, isRegex, isCase, isExact, false);
  } catch (e) { return document.createTextNode(text); }
  const frag = document.createDocumentFragment();
  let lastIndex = 0;
  for (const match of text.matchAll(regex)) {
    if (match[0].length === 0) continue;
    if (match.index! > lastIndex) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const mark = document.createElement('mark');
    mark.className = 'highlight';
    mark.textContent = match[0];
    frag.appendChild(mark);
    lastIndex = match.index! + match[0].length;
  }
  if (lastIndex < text.length) {
    frag.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
  return frag;
}

export function updateProofreadStatusUI(): void {
  if (!ui.proofreadStatus) return;
  const total = state.proofreadMatches.length;
  const excludedCount = state.proofreadMatches.filter(m => m.excluded).length;
  const activeCount = total - excludedCount;

  if (total === 0) {
    ui.proofreadStatus.textContent = 'Tidak ada hasil pencarian.';
    if (ui.proofreadExclusionActions) ui.proofreadExclusionActions.style.display = 'none';
    return;
  }

  if (ui.proofreadExclusionActions) {
    ui.proofreadExclusionActions.style.display = 'flex';
  }
  if (ui.btnProofreadIncludeAll) {
    ui.btnProofreadIncludeAll.disabled = (excludedCount === 0);
  }
  if (ui.btnProofreadExcludeAll) {
    ui.btnProofreadExcludeAll.disabled = (activeCount === 0);
  }

  if (excludedCount === 0) {
    ui.proofreadStatus.textContent = `Ditemukan ${total} baris.`;
  } else if (activeCount === 0) {
    ui.proofreadStatus.textContent = `Ditemukan ${total} baris (semua ${total} baris dikecualikan dari Replace All).`;
  } else {
    ui.proofreadStatus.textContent = `Ditemukan ${total} baris (${excludedCount} dikecualikan, ${activeCount} akan di-replace).`;
  }
}

export function updateProofreadRowDom(lineNum: number, isExcluded: boolean): void {
  const row = document.querySelector(`.proofread-preview-row[data-line-num="${lineNum}"]`) as HTMLElement;
  if (!row) return;

  row.classList.toggle('row-excluded', isExcluded);

  const fileMeta = row.querySelector('.file-meta');
  if (fileMeta) {
    let badge = fileMeta.querySelector('.badge-excluded');
    if (isExcluded && !badge) {
      badge = document.createElement('span');
      badge.className = 'badge-excluded';
      badge.textContent = 'Dikecualikan';
      fileMeta.appendChild(badge);
    } else if (!isExcluded && badge) {
      badge.remove();
    }
  }

  const excludeBtn = row.querySelector('.proofread-exclude-btn') as HTMLButtonElement;
  if (excludeBtn) {
    excludeBtn.classList.toggle('is-excluded', isExcluded);
    excludeBtn.title = isExcluded ? 'Sertakan kembali ke Replace All (Include)' : 'Kecualikan dari Replace All (Exclude)';
    excludeBtn.setAttribute('aria-label', excludeBtn.title);
    excludeBtn.innerHTML = isExcluded ? icon('restore', 16) : icon('x', 16);
  }
}

export function toggleExcludeMatch(lineNum: number): void {
  const isNowExcluded = !excludedLineNums.has(lineNum);
  if (isNowExcluded) {
    excludedLineNums.add(lineNum);
  } else {
    excludedLineNums.delete(lineNum);
  }

  const match = state.proofreadMatches.find(m => m.num === lineNum);
  if (match) {
    match.excluded = isNowExcluded;
  }

  updateProofreadRowDom(lineNum, isNowExcluded);
  updateProofreadStatusUI();
}

export function onProofreadIncludeAll(): void {
  excludedLineNums.clear();
  for (const m of state.proofreadMatches) {
    m.excluded = false;
  }
  const renderedRows = document.querySelectorAll<HTMLElement>('.proofread-preview-row');
  renderedRows.forEach(row => {
    const lineNum = Number(row.dataset.lineNum);
    if (!isNaN(lineNum)) {
      updateProofreadRowDom(lineNum, false);
    }
  });
  updateProofreadStatusUI();
  flashHint('Semua baris disertakan kembali.');
}

export function onProofreadExcludeAll(): void {
  for (const m of state.proofreadMatches) {
    excludedLineNums.add(m.num);
    m.excluded = true;
  }
  const renderedRows = document.querySelectorAll<HTMLElement>('.proofread-preview-row');
  renderedRows.forEach(row => {
    const lineNum = Number(row.dataset.lineNum);
    if (!isNaN(lineNum)) {
      updateProofreadRowDom(lineNum, true);
    }
  });
  updateProofreadStatusUI();
  flashHint('Semua baris dikecualikan.');
}

export async function renderProofreadResults(preserveScroll = false): Promise<void> {
  if (!ui.proofreadModal.classList.contains('open')) return;
  const seq = ++proofreadSearchSeq;
  const query = ui.proofreadSearchInput.value;
  const isRegex = ui.proofreadRegexCheck.checked;
  const isCase = ui.proofreadCaseCheck.checked;
  const isExact = ui.proofreadExactCheck.checked;
  const onlyTrans = ui.proofreadTranslatedOnlyCheck.checked;
  const isJump = (ui.proofreadJumpCheck as HTMLInputElement).checked;
  const scope = ui.proofreadScope.value;

  if (query !== lastSearchQuery) {
    lastSearchQuery = query;
    excludedLineNums.clear();
  }

  // Fast path in Tauri: search the synced Rust snapshot off the UI thread.
  if (isTauri()) {
    try {
      const ready = await ensureNativeProofreadIndex();
      if (seq !== proofreadSearchSeq) return;
      if (ready) {
        const matchedNums = await nativeProofreadSearch({
          query,
          is_regex: isRegex,
          is_case: isCase,
          is_exact: isExact && !containsJapanese(query),
          only_trans: onlyTrans,
          is_jump: isJump,
          scope,
        });
        if (seq !== proofreadSearchSeq) return;
        if (matchedNums !== null) {
          state.proofreadMatches = enrichProofreadMatches(matchedNums);
          updateProofreadStatusUI();
          getProofreadScroller().setItems(state.proofreadMatches, preserveScroll);
          return;
        }
      }
    } catch (err) {
      const msg = String(err || '');
      // Non-regex errors or JS-only regex features (e.g. lookahead) fall through to JS.
      if (!msg.includes('REGEX_COMPILE_ERROR')) {
        console.warn('[Proofread] Native Rust search failed, falling back to JS:', err);
      }
    }
  }

  if (seq !== proofreadSearchSeq) return;

  let matchedNums: number[];
  try {
    matchedNums = searchLineNumsJs(state.lines, {
      query,
      is_regex: isRegex,
      is_case: isCase,
      is_exact: isExact,
      only_trans: onlyTrans,
      is_jump: isJump,
      scope,
    }, Boolean(state.disableEmptyLineValidation));
  } catch (e) {
    state.proofreadMatches = [];
    if (ui.proofreadStatus) ui.proofreadStatus.textContent = 'Pola Regex tidak valid.';
    if (ui.proofreadExclusionActions) ui.proofreadExclusionActions.style.display = 'none';
    getProofreadScroller().setItems([], preserveScroll);
    return;
  }
  state.proofreadMatches = enrichProofreadMatches(matchedNums);

  updateProofreadStatusUI();
  getProofreadScroller().setItems(state.proofreadMatches, preserveScroll);
}

export function renderProofreadRow(r: ProofreadMatch): HTMLElement {
  const row = document.createElement('div');
  row.className = 'preview-row proofread-preview-row' + (r.excluded ? ' row-excluded' : '');
  row.dataset.lineNum = String(r.num);

  const contentWrap = document.createElement('div');
  contentWrap.className = 'text-content';
  const query = ui.proofreadSearchInput.value;
  const isRegex = ui.proofreadRegexCheck.checked;
  const isCase = ui.proofreadCaseCheck.checked;
  const isExact = ui.proofreadExactCheck.checked;
  const onlyTrans = ui.proofreadTranslatedOnlyCheck.checked;
  const isJump = (ui.proofreadJumpCheck as HTMLInputElement).checked;
  const scope = ui.proofreadScope.value;
  const highlightName = scope === 'all' || scope === 'name';
  const highlightMsg = scope === 'all' || scope === 'message';

  const buildNodes = (name: string | null, msg: string | null, shouldHighlightAll: boolean) => {
    const wrap = document.createDocumentFragment();
    if (isJump) {
      const numSpan = document.createElement('span');
      numSpan.className = 'cell-muted';
      numSpan.textContent = `${r.num}. `;
      wrap.appendChild(numSpan);
    }
    if (name) {
      if (shouldHighlightAll && highlightName) wrap.appendChild(createHighlightedNodes(name, query, isRegex, isCase, isExact));
      else wrap.appendChild(document.createTextNode(name));
      wrap.appendChild(document.createTextNode(': '));
    }
    if (shouldHighlightAll && highlightMsg) wrap.appendChild(createHighlightedNodes(msg || '', query, isRegex, isCase, isExact));
    else wrap.appendChild(document.createTextNode(msg || ''));
    return wrap;
  };

  const fileMeta = document.createElement('div');
  fileMeta.className = 'file-meta flex-between flex-center';
  const metaText = document.createElement('span');
  metaText.textContent = `File: ${r.file} | Baris: ${r.num}`;
  fileMeta.appendChild(metaText);

  if (r.excluded) {
    const badge = document.createElement('span');
    badge.className = 'badge-excluded';
    badge.textContent = 'Dikecualikan';
    fileMeta.appendChild(badge);
  }

  const origDiv = document.createElement('div');
  origDiv.className = 'original';
  const transDiv = document.createElement('div');
  transDiv.className = 'translated';
  if (!r.isTrans) transDiv.classList.add('cell-muted');

  // Highlight originals only when the search covered originals.
  if (!onlyTrans) {
    origDiv.appendChild(buildNodes(r.origName, r.origMsg, true));
  } else {
    origDiv.appendChild(buildNodes(r.origName, r.origMsg, false));
  }

  // Highlight translations only when the search covered translations.
  if (r.isTrans) {
    if (onlyTrans) transDiv.appendChild(buildNodes(r.transName, r.transMsg, true));
    else transDiv.appendChild(buildNodes(r.transName, r.transMsg, false));
  } else {
    transDiv.textContent = '-';
  }

  contentWrap.append(fileMeta, origDiv, transDiv);

  contentWrap.addEventListener('click', () => {
    if (isJump) {
      closeModal(ui.proofreadModal);
      const items = getMainScroller().items;
      const idx = items.findIndex((l: any) => l.type === 'line' && l.line?.line_num === r.num);
      if (idx !== -1) {
        getMainScroller().scrollToIndex(idx);
        setTimeout(() => {
          const rowDom = document.querySelector(`.preview-row[data-line-num="${r.num}"]`);
          if (rowDom) {
            rowDom.classList.add('flash-highlight');
            setTimeout(() => rowDom.classList.remove('flash-highlight'), 1500);
          }
        }, 50);
      } else {
        alert('Gagal melompat: Baris mungkin disembunyikan oleh filter di menu utama.');
      }
    } else {
      openLineEditor(r.num);
    }
  });

  const actionWrap = document.createElement('div');
  actionWrap.className = 'proofread-row-actions';

  const excludeBtn = document.createElement('button');
  excludeBtn.className = 'proofread-exclude-btn' + (r.excluded ? ' is-excluded' : '');
  excludeBtn.type = 'button';
  excludeBtn.title = r.excluded ? 'Sertakan kembali ke Replace All (Include)' : 'Kecualikan dari Replace All (Exclude)';
  excludeBtn.setAttribute('aria-label', excludeBtn.title);
  excludeBtn.innerHTML = r.excluded ? icon('restore', 16) : icon('x', 16);

  excludeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    toggleExcludeMatch(r.num);
  });

  actionWrap.appendChild(excludeBtn);
  row.append(contentWrap, actionWrap);
  return row;
}

function enrichProofreadMatches(matchedNums: number[]): ProofreadMatch[] {
  const matches: ProofreadMatch[] = [];
  for (const num of matchedNums) {
    const line = state.lineByNum.get(num);
    if (!line) continue;
    const dName = line.name || '';
    const trans = isTranslated(line);
    const fName = trans ? ((line.trans_name || '').trim() || line.name) : null;
    matches.push({
      num: line.line_num,
      file: line.file,
      origName: dName,
      origMsg: line.message,
      transName: fName,
      transMsg: line.trans_message,
      isTrans: trans,
      excluded: excludedLineNums.has(line.line_num),
    });
  }
  return matches;
}

export async function onProofreadReplaceAll(): Promise<void> {
  const query = ui.proofreadSearchInput.value;
  if (!query) return alert('Pencarian masih kosong.');
  const rep = ui.proofreadReplaceInput.value;
  const isRegex = ui.proofreadRegexCheck.checked;
  const isCase = ui.proofreadCaseCheck.checked;
  const isExact = ui.proofreadExactCheck.checked;
  const preserveCase = (ui.proofreadPreserveCaseCheck as HTMLInputElement).checked;
  const onlyTrans = ui.proofreadTranslatedOnlyCheck.checked;
  const scope = ui.proofreadScope.value;

  const totalMatches = state.proofreadMatches.length;
  const activeMatches = state.proofreadMatches.filter(m => !m.excluded);
  if (totalMatches > 0 && activeMatches.length === 0) {
    return alert('Semua baris yang cocok sedang dikecualikan. Sertakan minimal 1 baris untuk melakukan Replace All.');
  }

  let count = 0;
  let lockedSkipped = 0;
  let ranNatively = false;

  if (isTauri()) {
    try {
      const ready = await ensureNativeProofreadIndex();
      if (ready) {
        const result = await nativeProofreadReplaceAll({
          query,
          replacement: rep,
          is_regex: isRegex,
          is_case: isCase,
          is_exact: isExact && !containsJapanese(query),
          preserve_case: preserveCase,
          only_trans: onlyTrans,
          scope,
          excluded_line_nums: Array.from(excludedLineNums),
        });
        if (result !== null) {
          ranNatively = true;
          lockedSkipped = result.lockedSkipped;
          const patches = result.patches;
          if (patches.length > 0) {
            pushUndoSnapshot();
            for (const p of patches) {
              const line = state.lineByNum.get(p.line_num);
              if (!line) continue;
              if (p.name !== undefined) line.name = p.name;
              if (p.message !== undefined) line.message = p.message;
              if (p.trans_name !== undefined) line.trans_name = p.trans_name;
              if (p.trans_message !== undefined) line.trans_message = p.trans_message;
            }
            count = patches.length;
          }
        }
      }
    } catch (err) {
      const msg = String(err || '');
      if (!msg.includes('REGEX_COMPILE_ERROR')) {
        console.warn('[Proofread] Native Rust replace failed, falling back to JS:', err);
      }
    }
  }

  if (!ranNatively) {
    try {
      buildSearchRegex(query, isRegex, isCase, isExact);
    } catch (e) { return alert('Format Regex tidak valid.'); }

    pushUndoSnapshot();

    const result = replaceAllLinesJs(state.lines, {
      query,
      replacement: rep,
      is_regex: isRegex,
      is_case: isCase,
      is_exact: isExact,
      preserve_case: preserveCase,
      only_trans: onlyTrans,
      scope,
      excluded_line_nums: Array.from(excludedLineNums),
    }, Boolean(state.disableEmptyLineValidation));
    count = result.patches.length;
    lockedSkipped = result.lockedSkipped;
    if (count > 0) proofreadDirty = true;
    else state.undoStack.pop();
  }

  const excludedCount = excludedLineNums.size;
  const skippedNotes: string[] = [];
  if (excludedCount > 0) skippedNotes.push(`${excludedCount} baris dikecualikan/dilewati`);
  if (lockedSkipped > 0) skippedNotes.push(`${lockedSkipped} baris human_locked dilewati`);
  const skippedSuffix = skippedNotes.length > 0 ? ` (${skippedNotes.join(', ')})` : '';

  if (count > 0) {
    refreshAll();
    void renderProofreadResults(true);
    queueAutoSave();
    alert(`Replace All diterapkan pada ${count} baris teks${skippedSuffix}.`);
  } else if (lockedSkipped > 0) {
    alert(`Tidak ada baris yang diubah${skippedSuffix}.`);
  } else {
    alert('Tidak ada kata yang cocok dengan pencarian.');
  }
}
