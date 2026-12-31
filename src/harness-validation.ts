// @module harness-validation.ts: pure deterministic mechanical validation for
// translated batches and existing translations. No DOM/state imports so the
// harness, MCP tools, and tests share one implementation.

import type { Line } from './types';
import type { HarnessExceptions } from './harness-types';
import { unescapeStoredNewlines } from './string-utils';

export interface HarnessCandidate {
  line_num: number;
  trans_message: string;
  trans_name?: string | null;
  tag?: 'D' | 'N' | null;
}

export interface ValidationIssue {
  line_num: number | null;
  kind: string;
  severity: 'error' | 'warning';
  detail: string;
  data?: Record<string, unknown>;
}

export interface ValidationOptions {
  glossaryText?: string;
  /** Additional known name mapping (e.g. from other translated lines). */
  knownNames?: Map<string, string>;
  exceptions?: HarnessExceptions;
  disableEmptyLineValidation?: boolean;
  /** Batas rasio panjang maksimal; default aktif, false = tidak diterapkan. */
  checkLengthRatio?: boolean;
  lengthRatioThreshold?: number;
  useDialogueTags?: boolean;
}

const KANA_KANJI_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff々〆]/g;
const CONTROL_TOKEN_RE = /<\/?[A-Za-z][^<>]*>|\[\[[^\]]+\]\]|\{\{[^{}]+\}\}|\{[^{}]+\}|%[sdif]|\\n|\r?\n/g;

function normalizeNameKey(value: string): string {
  return String(value || '').replace(/^\[\?\]\s*/, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function parseGlossaryNameMap(glossaryText: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of String(glossaryText || '').split(/\r?\n/)) {
    let raw = rawLine.trim();
    if (!raw || raw.startsWith('#')) continue;
    raw = raw.replace(/^\[([^\]]+)\]\s*/, '');
    let idx = raw.indexOf('=');
    if (idx === -1) idx = raw.indexOf(':');
    if (idx <= 0) continue;
    const source = raw.slice(0, idx).trim();
    let target = raw.slice(idx + 1).trim();
    const desc = target.match(/\s*\{([^{}]+)\}\s*$/);
    if (desc) target = target.slice(0, desc.index).trim();
    if (source && target) map.set(source, target);
  }
  return map;
}

export function buildGlossaryNameMap(glossaryText: string): Map<string, string> {
  return parseGlossaryNameMap(glossaryText);
}

/** Names already used elsewhere for the same speaker; first non-empty wins. */
export function buildKnownNameMap(lines: Iterable<Line>): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of lines) {
    const src = String(line.name || '').trim();
    const dst = String(line.trans_name || '').trim();
    if (src && dst && !map.has(src)) map.set(src, dst);
  }
  return map;
}

function stripAllowedTerms(text: string, allowTerms: string[] | undefined): string {
  if (!allowTerms || !allowTerms.length) return text;
  let out = text;
  for (const term of allowTerms) {
    if (!term) continue;
    out = out.split(term).join('');
  }
  return out;
}

function extractControlTokens(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const matches = text.match(CONTROL_TOKEN_RE);
  if (!matches) return counts;
  for (const raw of matches) {
    const token = raw === '\n' || raw === '\r\n' ? '\\n' : raw;
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  return counts;
}

function allowedTokensForLine(exceptions: HarnessExceptions | undefined, lineNum: number): Set<string> {
  const allowed = new Set<string>();
  const map = exceptions?.tagExceptions;
  if (!map) return allowed;
  for (const key of ['*', String(lineNum)]) {
    for (const token of map[key] || []) if (token) allowed.add(token);
  }
  return allowed;
}

function formatTokenList(tokens: Iterable<string>): string {
  return [...tokens].map(t => JSON.stringify(t)).join(', ');
}

// Only enforce pairs the source actually closes. Game control codes such as
// <wait> and standalone placeholders can move independently.
function validNesting(source: string, target: string, allowed: Set<string>): boolean {
  const tag = /<(\/?)([A-Za-z][\w:.-]*)\b[^<>]*>/g;
  const paired = new Set<string>();
  for (const [, close, name] of source.matchAll(tag)) if (close) paired.add(name.toLowerCase());
  if (!paired.size) return true;
  function balanced(text: string): boolean {
    const stack: string[] = [];
    for (const [token, close, rawName] of text.matchAll(tag)) {
      const name = rawName.toLowerCase();
      if (!paired.has(name) || allowed.has(token) || /\/\s*>$/.test(token)) continue;
      if (!close) stack.push(name);
      else if (stack.pop() !== name) return false;
    }
    return !stack.length;
  }
  // A line may contain just one end of a pair spanning adjacent lines.
  return !balanced(source) || balanced(target);
}

function compareControlTokens(
  sourceText: string,
  targetText: string,
  lineNum: number,
  exceptions: HarnessExceptions | undefined,
  issues: ValidationIssue[],
): void {
  const src = extractControlTokens(sourceText);
  const dst = extractControlTokens(targetText);
  const allowed = allowedTokensForLine(exceptions, lineNum);
  const keys = new Set<string>([...src.keys(), ...dst.keys()]);
  const missing: string[] = [];
  const extra: string[] = [];
  for (const token of keys) {
    if (allowed.has(token)) continue;
    const a = src.get(token) || 0;
    const b = dst.get(token) || 0;
    if (a > b) {
      for (let i = 0; i < a - b; i++) missing.push(token);
    } else if (b > a) {
      for (let i = 0; i < b - a; i++) extra.push(token);
    }
  }
  const missingNonNl = missing.filter(t => t !== '\\n');
  const extraNonNl = extra.filter(t => t !== '\\n');
  if (missingNonNl.length || extraNonNl.length) {
    const parts: string[] = [];
    if (missingNonNl.length) parts.push(`hilang: ${formatTokenList(missingNonNl)}`);
    if (extraNonNl.length) parts.push(`tambahan: ${formatTokenList(extraNonNl)}`);
    issues.push({
      line_num: lineNum,
      kind: 'tag_mismatch',
      severity: 'error',
      detail: `Tag/token kontrol tidak utuh (${parts.join('; ')}).`,
      data: { missing: missingNonNl, extra: extraNonNl },
    });
  }
  if (!missingNonNl.length && !extraNonNl.length && !validNesting(sourceText, targetText, allowed)) {
    issues.push({
      line_num: lineNum, kind: 'tag_nesting', severity: 'error',
      detail: 'Urutan tag pembuka dan penutup tidak sesuai.',
    });
  }
  const nlDiff = Math.abs((missing.filter(t => t === '\\n').length) - (extra.filter(t => t === '\\n').length));
  if (nlDiff > 0) {
    issues.push({
      line_num: lineNum,
      kind: 'linebreak_changed',
      severity: 'warning',
      detail: `Jumlah baris baru berubah (${missing.filter(t => t === '\\n').length} hilang, ${extra.filter(t => t === '\\n').length} tambahan).`,
    });
  }
}

function checkKanaKanji(
  line: Line,
  targetText: string,
  targetName: string,
  opts: ValidationOptions,
  issues: ValidationIssue[],
): void {
  const exceptions = opts.exceptions;
  if (exceptions?.allowKanaKanjiOnLines?.includes(line.line_num)) return;
  const allowed = exceptions?.allowTerms || [];
  const haystack = stripAllowedTerms(`${targetText}\n${targetName}`, allowed);
  KANA_KANJI_RE.lastIndex = 0;
  const matches = Array.from(new Set(haystack.match(KANA_KANJI_RE) || []));
  if (!matches.length) return;
  issues.push({
    line_num: line.line_num,
    kind: 'kana_kanji_residue',
    severity: 'error',
    detail: `Sisa kana/kanji di terjemahan: ${matches.slice(0, 12).join(' ')}${matches.length > 12 ? '…' : ''}. Tambahkan ke pengecualian bila memang disengaja.`,
    data: { matches },
  });
}

function checkNameConsistency(
  line: Line,
  transName: string | null | undefined,
  glossary: Map<string, string>,
  opts: ValidationOptions,
  issues: ValidationIssue[],
): void {
  const srcName = String(line.name || '').trim();
  const dstName = String(transName || '').trim();
  const hasSrcName = !!srcName;
  if (hasSrcName && !dstName) {
    issues.push({
      line_num: line.line_num,
      kind: 'speaker_missing',
      severity: 'error',
      detail: `Nama speaker hilang (asli: "${srcName}").`,
    });
    return;
  }
  if (!hasSrcName && dstName) {
    issues.push({
      line_num: line.line_num,
      kind: 'speaker_unexpected',
      severity: 'error',
      detail: `Baris narasi tiba-tiba punya nama speaker: "${dstName}".`,
    });
    return;
  }
  if (!hasSrcName) return;
  const glossaryTarget = glossary.get(srcName);
  if (glossaryTarget && normalizeNameKey(dstName) !== normalizeNameKey(glossaryTarget)) {
    issues.push({
      line_num: line.line_num,
      kind: 'glossary_name_mismatch',
      severity: 'error',
      detail: `Nama "${srcName}" harus "${glossaryTarget}" sesuai glosarium, bukan "${dstName}".`,
      data: { expected: glossaryTarget, actual: dstName },
    });
    return;
  }
  const known = opts.knownNames?.get(srcName);
  if (!glossaryTarget && known && normalizeNameKey(dstName) !== normalizeNameKey(known)) {
    issues.push({
      line_num: line.line_num,
      kind: 'name_inconsistent',
      severity: 'error',
      detail: `Nama "${srcName}" sudah diterjemahkan "${known}" di baris lain, bukan "${dstName}".`,
      data: { expected: known, actual: dstName },
    });
  }
}

function checkLength(
  line: Line,
  sourceDisplay: string,
  targetDisplay: string,
  opts: ValidationOptions,
  issues: ValidationIssue[],
): void {
  const srcLen = sourceDisplay.trim().length;
  const dstLen = targetDisplay.trim().length;
  if (srcLen === 0 || dstLen === 0) return;
  const ratio = dstLen / srcLen;
  if (srcLen >= 8 && ratio < 0.25) {
    issues.push({
      line_num: line.line_num,
      kind: 'suspicious_length_short',
      severity: 'warning',
      detail: `Terjemahan jauh lebih pendek dari asli (${dstLen} vs ${srcLen} karakter, rasio ${ratio.toFixed(2)}).`,
    });
  }
  const maxRatio = Number(opts.lengthRatioThreshold) > 0 ? Number(opts.lengthRatioThreshold) : 3;
  if (opts.checkLengthRatio !== false && dstLen > srcLen * maxRatio + 20) {
    issues.push({
      line_num: line.line_num,
      kind: 'suspicious_length_long',
      severity: 'warning',
      detail: `Terjemahan jauh lebih panjang dari asli (${dstLen} vs ${srcLen} karakter, maks rasio ${maxRatio}x).`,
    });
  }
}

/**
 * Validate a translated batch before writing it. Count/number/type/name/tags/
 * empty are blocking errors; suspicious length and linebreak changes are warnings.
 */
export function validateBatchTranslations(
  batchLines: Line[],
  candidates: HarnessCandidate[],
  opts: ValidationOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const batchByNum = new Map<number, Line>();
  for (const line of batchLines) {
    if (!line || line._hidden || line.epub_img_src) continue;
    batchByNum.set(line.line_num, line);
  }
  const seen = new Map<number, number>();
  for (const cand of candidates) {
    const n = Number(cand?.line_num);
    if (!Number.isFinite(n)) {
      issues.push({
        line_num: null,
        kind: 'invalid_line_number',
        severity: 'error',
        detail: `Nomor baris tidak valid pada hasil terjemahan: ${JSON.stringify(cand?.line_num)}.`,
      });
      continue;
    }
    seen.set(n, (seen.get(n) || 0) + 1);
  }
  for (const [num, count] of seen) {
    if (count > 1) {
      issues.push({
        line_num: num,
        kind: 'duplicate_line',
        severity: 'error',
        detail: `Baris ${num} muncul ${count}x di hasil terjemahan.`,
      });
    }
    if (!batchByNum.has(num)) {
      issues.push({
        line_num: num,
        kind: 'unexpected_line',
        severity: 'error',
        detail: `Baris ${num} tidak ada di batch ini.`,
      });
    }
  }
  for (const num of batchByNum.keys()) {
    if (!seen.has(num)) {
      issues.push({
        line_num: num,
        kind: 'missing_line',
        severity: 'error',
        detail: `Baris ${num} hilang dari hasil terjemahan.`,
      });
    }
  }

  const glossary = buildGlossaryNameMap(opts.glossaryText || '');
  const seenOnce = new Set<number>();
  for (const cand of candidates) {
    const num = Number(cand?.line_num);
    if (!Number.isFinite(num) || seenOnce.has(num)) continue;
    seenOnce.add(num);
    const line = batchByNum.get(num);
    if (!line) continue;

    const sourceDisplay = unescapeStoredNewlines(String(line.message || ''));
    const targetRaw = String(cand.trans_message ?? '');
    const targetDisplay = unescapeStoredNewlines(targetRaw);
    const targetName = cand.trans_name == null ? null : String(cand.trans_name);

    if (!targetDisplay.trim() && !opts.disableEmptyLineValidation) {
      issues.push({
        line_num: num,
        kind: 'empty_translation',
        severity: 'error',
        detail: 'Terjemahan kosong.',
      });
    }

    const hasName = !!String(line.name || '').trim();
    if (opts.useDialogueTags !== false && cand.tag && ((cand.tag === 'D') !== hasName)) {
      issues.push({
        line_num: num,
        kind: 'dialogue_type_changed',
        severity: 'error',
        detail: `Tipe dialog berubah: asli ${hasName ? 'dialog' : 'narasi'} tapi hasil [${cand.tag}].`,
      });
    }
    checkNameConsistency(line, targetName, glossary, opts, issues);

    if (targetDisplay.trim()) {
      compareControlTokens(sourceDisplay, targetDisplay, num, opts.exceptions, issues);
      checkKanaKanji(line, targetDisplay, targetName || '', opts, issues);
      checkLength(line, sourceDisplay, targetDisplay, opts, issues);
    }
  }
  return issues;
}

/** Validate lines already translated in the project (used by MCP validation tool). */
export function validateExistingTranslations(lines: Line[], opts: ValidationOptions = {}): ValidationIssue[] {
  const candidates: HarnessCandidate[] = [];
  for (const line of lines) {
    if (!line || line._hidden || line.epub_img_src) continue;
    if (!line.is_translated && !line.trans_message) continue;
    candidates.push({
      line_num: line.line_num,
      trans_message: line.trans_message || '',
      trans_name: line.trans_name,
    });
  }
  const issues = validateBatchTranslations(lines, candidates, opts);
  // validateBatchTranslations sees the current translation as candidate; re-check
  // empty only for lines that claim translated but have no text.
  return issues;
}

export function hasBlockingIssues(issues: ValidationIssue[]): boolean {
  return issues.some(i => i.severity === 'error');
}

export function formatValidationIssues(issues: ValidationIssue[], limit = 30): string {
  if (!issues.length) return '';
  const shown = issues.slice(0, limit).map(i => {
    const prefix = i.severity === 'error' ? 'ERROR' : 'WARN';
    const where = i.line_num != null ? `[line ${i.line_num}] ` : '';
    return `- ${prefix} ${where}${i.kind}: ${i.detail}`;
  });
  if (issues.length > limit) shown.push(`…dan ${issues.length - limit} temuan lain.`);
  return shown.join('\n');
}
