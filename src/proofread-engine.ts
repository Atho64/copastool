// @module proofread-engine.ts: pure JS proofread search & replace engine.

import { escapeRegex, containsJapanese } from './string-utils';

export interface ProofreadSearchQuery {
  query: string;
  is_regex: boolean;
  is_case: boolean;
  is_exact: boolean;
  only_trans: boolean;
  is_jump: boolean;
  scope: string;
}

export interface ProofreadReplaceQuery {
  query: string;
  replacement: string;
  is_regex: boolean;
  is_case: boolean;
  is_exact: boolean;
  preserve_case: boolean;
  only_trans: boolean;
  scope: string;
  excluded_line_nums: number[];
}

export interface ProofreadLinePatch {
  line_num: number;
  name?: string;
  message?: string;
  trans_name?: string;
  trans_message?: string;
}

export interface ProofreadReplaceResult {
  patches: ProofreadLinePatch[];
  lockedSkipped: number;
}

export interface ProofreadEngineLine {
  line_num: number;
  name?: string | null;
  message?: string | null;
  trans_name?: string | null;
  trans_message?: string | null;
  is_translated?: boolean;
  _hidden?: boolean;
  human_locked?: boolean;
  epub_img_src?: string | null;
}

export function buildSearchRegex(query: string, isRegex: boolean, isCase: boolean, isExact: boolean, capture = false): RegExp {
  let regexStr = isRegex ? query : escapeRegex(query);
  if (isExact && !containsJapanese(query)) regexStr = `\\b(?:${regexStr})\\b`;
  if (capture) regexStr = `(${regexStr})`;
  return new RegExp(regexStr, isCase ? 'gu' : 'giu');
}

function isEngineIlustrasi(line: ProofreadEngineLine): boolean {
  return line.message === '[Ilustrasi]' && !!line.epub_img_src;
}

function isEngineTranslated(line: ProofreadEngineLine, disableEmptyValidation: boolean): boolean {
  if (isEngineIlustrasi(line)) return true;
  return !!line.is_translated && (disableEmptyValidation || !!String(line.trans_message ?? '').trim());
}

export function searchLineNumsJs(
  lines: ProofreadEngineLine[],
  query: ProofreadSearchQuery,
  disableEmptyValidation: boolean,
): number[] {
  const regex = query.query
    ? buildSearchRegex(query.query, query.is_regex, query.is_case, query.is_exact)
    : null;
  const onlyTrans = query.only_trans;
  const searchOrigMsg = !onlyTrans && (query.scope === 'all' || query.scope === 'message');
  const searchTransMsg = onlyTrans && (query.scope === 'all' || query.scope === 'message');
  const searchOrigName = !onlyTrans && (query.scope === 'all' || query.scope === 'name');
  const searchTransName = onlyTrans && (query.scope === 'all' || query.scope === 'name');

  const matchedNums: number[] = [];
  for (const line of lines) {
    if (line._hidden) continue;
    if (isEngineIlustrasi(line)) continue;
    if (onlyTrans && !isEngineTranslated(line, disableEmptyValidation)) continue;

    const dName = line.name || '';
    const isTrans = isEngineTranslated(line, disableEmptyValidation);
    const fName = isTrans ? ((line.trans_name || '').trim() || line.name) : null;

    if (regex) {
      let isMatch = false;
      const origNameForSearch = query.is_jump ? `${line.line_num}. ${dName}` : dName;
      const transNameForSearch = query.is_jump ? `${line.line_num}. ${fName || dName}` : fName;

      if (!isMatch && searchOrigMsg && line.message) {
        regex.lastIndex = 0;
        if (regex.test(line.message)) isMatch = true;
      }
      if (!isMatch && searchTransMsg && line.trans_message) {
        regex.lastIndex = 0;
        if (regex.test(line.trans_message)) isMatch = true;
      }
      if (!isMatch && searchOrigName && origNameForSearch) {
        regex.lastIndex = 0;
        if (regex.test(origNameForSearch)) isMatch = true;
      }
      if (!isMatch && searchTransName && transNameForSearch) {
        regex.lastIndex = 0;
        if (regex.test(transNameForSearch)) isMatch = true;
      }
      if (!isMatch) continue;
    }

    matchedNums.push(line.line_num);
  }
  return matchedNums;
}

function replaceWithPreserveCase(original: string, regex: RegExp, rep: string, preserveCase: boolean): string {
  if (!preserveCase) return original.replace(regex, rep);
  const singleRegex = new RegExp(regex.source, regex.flags.replace('g', ''));
  return original.replace(regex, (match) => {
    let replacedText = match.replace(singleRegex, rep);
    if (replacedText === match && rep !== match) replacedText = rep;
    if (match === match.toUpperCase() && match !== match.toLowerCase()) {
      return replacedText.toUpperCase();
    }
    if (match.charAt(0) === match.charAt(0).toUpperCase() && match.charAt(0) !== match.charAt(0).toLowerCase()) {
      return replacedText.charAt(0).toUpperCase() + replacedText.slice(1).toLowerCase();
    }
    return replacedText.toLowerCase();
  });
}

function replaceQueryMatches(
  line: ProofreadEngineLine,
  regex: RegExp,
  query: ProofreadReplaceQuery,
  disableEmptyValidation: boolean,
): boolean {
  const scopeMsg = query.scope === 'all' || query.scope === 'message';
  const scopeName = query.scope === 'all' || query.scope === 'name';

  if (query.only_trans) {
    if (!isEngineTranslated(line, disableEmptyValidation)) return false;
    if (scopeMsg && line.trans_message) {
      regex.lastIndex = 0;
      if (regex.test(line.trans_message)) return true;
    }
    if (scopeName && line.trans_name) {
      regex.lastIndex = 0;
      if (regex.test(line.trans_name)) return true;
    }
    return false;
  }

  if (scopeMsg && line.message) {
    regex.lastIndex = 0;
    if (regex.test(line.message)) return true;
  }
  if (scopeName && line.name) {
    regex.lastIndex = 0;
    if (regex.test(line.name)) return true;
  }
  return false;
}

export function replaceAllLinesJs(
  lines: ProofreadEngineLine[],
  query: ProofreadReplaceQuery,
  disableEmptyValidation: boolean,
): ProofreadReplaceResult {
  const regex = buildSearchRegex(query.query, query.is_regex, query.is_case, query.is_exact);
  const excluded = new Set<number>(query.excluded_line_nums);
  const patches: ProofreadLinePatch[] = [];
  let lockedSkipped = 0;

  for (const line of lines) {
    if (isEngineIlustrasi(line)) continue;
    if (excluded.has(line.line_num)) continue;
    if (line.human_locked) {
      if (replaceQueryMatches(line, regex, query, disableEmptyValidation)) lockedSkipped++;
      continue;
    }

    const scopeMsg = query.scope === 'all' || query.scope === 'message';
    const scopeName = query.scope === 'all' || query.scope === 'name';
    const patch: ProofreadLinePatch = { line_num: line.line_num };
    let replaced = false;

    if (query.only_trans) {
      if (!isEngineTranslated(line, disableEmptyValidation)) continue;
      if (scopeMsg && line.trans_message) {
        regex.lastIndex = 0;
        if (regex.test(line.trans_message)) {
          const next = replaceWithPreserveCase(line.trans_message, regex, query.replacement, query.preserve_case);
          line.trans_message = next;
          patch.trans_message = next;
          replaced = true;
        }
      }
      if (scopeName && line.trans_name) {
        regex.lastIndex = 0;
        if (regex.test(line.trans_name)) {
          const next = replaceWithPreserveCase(line.trans_name, regex, query.replacement, query.preserve_case);
          line.trans_name = next;
          patch.trans_name = next;
          replaced = true;
        }
      }
    } else {
      if (scopeMsg && line.message) {
        regex.lastIndex = 0;
        if (regex.test(line.message)) {
          const next = replaceWithPreserveCase(line.message, regex, query.replacement, query.preserve_case);
          line.message = next;
          patch.message = next;
          replaced = true;
        }
      }
      if (scopeName && line.name) {
        regex.lastIndex = 0;
        if (regex.test(line.name)) {
          const next = replaceWithPreserveCase(line.name, regex, query.replacement, query.preserve_case);
          line.name = next;
          patch.name = next;
          replaced = true;
        }
      }
    }

    if (replaced) patches.push(patch);
  }

  return { patches, lockedSkipped };
}
