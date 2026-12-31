// @module stream-rules.ts: pure incremental stream guard and pre-sync/pre-apply
// validation for Copas translation formats. No global `state` access: callers
// pass active format, exceptions, and batch lines explicitly.

import type { Line, ParsedTranslationItem } from './types';
import type { HarnessExceptions } from './harness-types';
import type { HarnessCandidate, ValidationIssue } from './harness-validation';
import type { CopasSyncResult } from './copas-skill-runtime';
import { validateBatchTranslations } from './harness-validation';
import {
  normalizeAiTranslationFormat,
  parseTranslationBlocks,
  parseTranslationXml,
  parseTranslationJsonl,
  parseTranslationJsonArray,
  parseTranslationNumberedPaste,
} from './ai-format';
import { extractSummaryAndPayload } from './translate';
import { stripPlaintextFences, unescapeStoredNewlines } from './string-utils';
import {
  AI_TRANSLATION_FORMAT_BLOCK,
  AI_TRANSLATION_FORMAT_NUMBERED,
  AI_TRANSLATION_FORMAT_XML,
  AI_TRANSLATION_FORMAT_JSONL,
  AI_TRANSLATION_FORMAT_JSON_ARRAY,
} from './constants';

/** Maksimum retry pelanggaran aturan stream per panggilan (rencana G6). */
export const MAX_STREAM_RULE_RETRIES = 2;

export type StreamRuleMode = 'auto-translate' | 'agent-translate';

export function checkJapaneseResidue(targetLanguage: string): boolean {
  return !/^(?:japanese|jepang|ja(?:[-_].*)?|日本語|chinese.*|mandarin.*|zh(?:[-_].*)?|中文|汉语|漢語|korean|korea|ko(?:[-_].*)?|한국어)$/i.test(targetLanguage.trim());
}

export interface StreamRuleOptions {
  /** Hanya untuk mode keluaran terjemahan. Default 'auto-translate'. */
  mode?: StreamRuleMode;
  /** Format Copas aktif (state.aiTranslationFormat). Default 'numbered'. */
  format?: string;
  /** Pengecualian harness (state.harness.exceptions). */
  exceptions?: HarnessExceptions;
  /** Baris batch yang sedang diterjemahkan (untuk cek tag/tipe dan jumlah baris). */
  batchLines?: Line[];
  glossaryText?: string;
  /** state.useDialogueTags; default true. */
  useDialogueTags?: boolean;
  /** state.ignorePasteNames; default false. */
  ignoreNames?: boolean;
  disableEmptyLineValidation?: boolean;
  checkLengthRatio?: boolean;
  lengthRatioThreshold?: number;
  /** Default true untuk mode terjemahan. */
  checkResidue?: boolean;
  checkRuby?: boolean;
  checkFormat?: boolean;
  /** Izinkan blok <summary>/=== SUMMARY === di luar baris terjemahan. Default true. */
  allowSummary?: boolean;
  /** Izinkan blok <new_terms> / glosarium inline. Default true. */
  allowGlossary?: boolean;
}

export interface PreSyncInput {
  sync: CopasSyncResult;
  appLines: Line[];
  appGlossary?: string;
}

export interface TranslationValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
  errors: string[];
  /** Instruksi perbaikan siap tempel ke pesan retry (kosong bila ok). */
  correctiveInstruction: string;
  candidates: HarnessCandidate[];
  /** Mode agent-translate: 'commit' | 'tool_calls' | action lain. */
  action?: string;
  /** True bila respons adalah permintaan tool, bukan terjemahan. */
  isToolRequest?: boolean;
  /** Diff sinkron yang sudah difilter human_locked pada mode sync. */
  sync?: CopasSyncResult;
}

interface ViolationMeta {
  rule?: string;
  lineNum?: number | null;
  correctiveInstruction?: string;
  issues?: ValidationIssue[];
}

export class StreamRuleViolationError extends Error {
  readonly rule: string;
  readonly lineNum: number | null;
  readonly detail: string;
  readonly correctiveInstruction: string;
  readonly issues: ValidationIssue[];

  constructor(message: string, meta: ViolationMeta = {}) {
    super(message);
    this.name = 'StreamRuleViolationError';
    this.rule = meta.rule || 'stream_rule';
    this.lineNum = meta.lineNum ?? null;
    this.detail = message;
    this.issues = meta.issues || [];
    this.correctiveInstruction = meta.correctiveInstruction || buildInstruction({
      detail: message,
      rule: this.rule,
      format: AI_TRANSLATION_FORMAT_NUMBERED,
      useDialogueTags: true,
      mode: 'auto-translate',
    });
  }
}

interface ResolvedOptions {
  mode: StreamRuleMode;
  format: string;
  exceptions?: HarnessExceptions;
  batchLines?: Line[];
  glossaryText?: string;
  useDialogueTags: boolean;
  ignoreNames: boolean;
  disableEmptyLineValidation: boolean;
  checkLengthRatio: boolean;
  lengthRatioThreshold?: number;
  checkResidue: boolean;
  checkRuby: boolean;
  checkFormat: boolean;
  allowSummary: boolean;
  allowGlossary: boolean;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseJsonUnknown(text: string): unknown {
  return JSON.parse(text);
}


function resolveOptions(opts: StreamRuleOptions = {}): ResolvedOptions {
  const mode = opts.mode === 'agent-translate' ? 'agent-translate' : 'auto-translate';
  return {
    mode,
    format: normalizeAiTranslationFormat(opts.format || AI_TRANSLATION_FORMAT_NUMBERED),
    exceptions: opts.exceptions,
    batchLines: opts.batchLines,
    glossaryText: opts.glossaryText,
    useDialogueTags: opts.useDialogueTags !== false,
    ignoreNames: !!opts.ignoreNames,
    disableEmptyLineValidation: !!opts.disableEmptyLineValidation,
    checkLengthRatio: opts.checkLengthRatio !== false,
    lengthRatioThreshold: opts.lengthRatioThreshold,
    checkResidue: opts.checkResidue !== false,
    checkRuby: opts.checkRuby !== false,
    checkFormat: opts.checkFormat !== false,
    allowSummary: opts.allowSummary !== false,
    allowGlossary: opts.allowGlossary !== false,
  };
}

const KANA_KANJI_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff々〆]/g;

function stripAllowedTerms(text: string, allowTerms: string[] | undefined): string {
  if (!allowTerms || !allowTerms.length) return text;
  let out = text;
  for (const term of allowTerms) {
    if (!term) continue;
    out = out.split(term).join('');
  }
  return out;
}

/** Sama dengan checkKanaKanji di harness-validation.ts (allowKanaKanjiOnLines + allowTerms). */
export function findResidueChars(
  text: string,
  lineNum: number | null,
  exceptions?: HarnessExceptions,
): string[] {
  if (lineNum != null && exceptions?.allowKanaKanjiOnLines?.includes(lineNum)) return [];
  const cleaned = stripAllowedTerms(unescapeStoredNewlines(text || ''), exceptions?.allowTerms);
  KANA_KANJI_RE.lastIndex = 0;
  return Array.from(new Set(cleaned.match(KANA_KANJI_RE) || []));
}

/**
 * Cek keseimbangan `<ruby>`/`<rt>` pada satu unit teks selesai (bukan potongan
 * stream mentah). Mengembalikan pesan error Indonesia atau null bila sehat.
 */
export function findRubyError(text: string): string | null {
  const value = String(text || '');
  if (!/<\/?\s*(?:ruby|rt)\b/i.test(value)) return null;
  const tagRe = /<(\/?)\s*(ruby|rt)\b([^<>]*)>/gi;
  const stack: string[] = [];
  for (const m of value.matchAll(tagRe)) {
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    const attrs = m[3] || '';
    if (!closing && /\/\s*$/.test(attrs)) continue;
    if (!closing) {
      if (name === 'rt' && (stack.length === 0 || stack[stack.length - 1] !== 'ruby')) {
        return 'Tag <rt> tidak berada langsung di dalam <ruby>.';
      }
      stack.push(name);
      continue;
    }
    if (!stack.length || stack[stack.length - 1] !== name) {
      return stack.length
        ? `Tag </${name}> tertutup salah: seharusnya menutup <${stack[stack.length - 1]}>.`
        : `Tag penutup </${name}> tidak memiliki tag pembuka.`;
    }
    stack.pop();
  }
  if (stack.length) {
    return `Tag <${stack[stack.length - 1]}> tidak ditutup (ruby/rt tidak seimbang).`;
  }
  const tailOpen = value.match(/<(\/?)\s*(ruby|rt)\b[^<>]*$/i);
  if (tailOpen) {
    return `Tag <${tailOpen[1] ? '/' : ''}${tailOpen[2].toLowerCase()}...> tidak lengkap (kurang '>').`;
  }
  return null;
}

function decodeXmlEntities(text: string): string {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

const SUMMARY_SAFE_RE = /^\s*={3,}\s*(?:SUMMARY|BACKGROUND|RINGKASAN|STORY(?:_CONTEXT)?)\b/i;
const SUMMARY_MD_RE = /^\s*#+\s*(?:Summary|Background|Ringkasan|Story Context)\b/i;
const NEW_TERMS_SAFE_RE = /^[ \t]*=+[ \t]*NEW[ _]?TERMS[ \t]*=+[ \t]*$/i;
const ANY_SAFE_HEADER_RE = /^[ \t]*=+[ \t]*[A-Za-z][A-Za-z0-9 _]*[ \t]*=+[ \t]*$/;

function isSummaryStart(t: string): 'tag-summary' | 'tag-background' | 'safe' | null {
  if (/^<\s*summary\s*>/i.test(t)) return 'tag-summary';
  if (/^<\s*background\s*>/i.test(t)) return 'tag-background';
  if (SUMMARY_SAFE_RE.test(t) || SUMMARY_MD_RE.test(t)) return 'safe';
  return null;
}

function isGlossaryStart(t: string): boolean {
  return /^<\s*new_terms\s*>/i.test(t)
    || NEW_TERMS_SAFE_RE.test(t)
    || /^##\s*New glossary terms\b/i.test(t)
    || /^`{3,}\s*glossary\s*$/i.test(t);
}

function stripAuxiliarySections(text: string, opts: ResolvedOptions): string {
  let out = String(text || '');
  out = out.replace(/<\s*new_terms\s*>[\s\S]*?<\s*\/\s*new_terms\s*>/gi, '');
  out = out.replace(/^[ \t]*```[ \t]*glossary[ \t]*\r?\n[\s\S]*?^[ \t]*```[ \t]*$/gim, '');
  out = out.replace(/<\s*(?:summary|background)\s*>[\s\S]*?<\s*\/\s*(?:summary|background)\s*>/gi, '');
  out = out.replace(/<\s*\/\s*(?:summary|background)\s*>/gi, '');

  const lines = out.split(/\r?\n/);
  const kept: string[] = [];
  let skipMode: 'summary' | 'glossary' | null = null;
  for (const line of lines) {
    const t = line.trim();
    if (skipMode === 'glossary') {
      if (ANY_SAFE_HEADER_RE.test(t) || /^```\s*$/.test(t)) {
        skipMode = null;
      } else {
        continue;
      }
    }
    if (skipMode === 'summary') {
      if (/^```\s*$/.test(t) || NEW_TERMS_SAFE_RE.test(t) || isSummaryStart(t) === 'tag-summary' || /^<\s*new_terms\s*>/i.test(t)) {
        skipMode = null;
      } else {
        continue;
      }
    }
    if (opts.allowSummary && (SUMMARY_SAFE_RE.test(t) || SUMMARY_MD_RE.test(t))) {
      skipMode = 'summary';
      continue;
    }
    if (opts.allowGlossary && NEW_TERMS_SAFE_RE.test(t)) {
      skipMode = 'glossary';
      continue;
    }
    if (opts.allowGlossary && /^##\s*New glossary terms\b/i.test(t)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function fenceLangsForFormat(format: string): { allowed: string[]; label: string } {
  if (format === AI_TRANSLATION_FORMAT_XML) return { allowed: ['xml', ''], label: '```xml ... ```' };
  if (format === AI_TRANSLATION_FORMAT_JSONL || format === AI_TRANSLATION_FORMAT_JSON_ARRAY) {
    return { allowed: ['jsonl', 'json', 'plaintext', 'text', ''], label: '```jsonl ... ```' };
  }
  return { allowed: ['plaintext', 'text', ''], label: '```plaintext ... ```' };
}

export function describeExpectedFormat(formatInput: string | undefined, useDialogueTags = true): string {
  const format = normalizeAiTranslationFormat(formatInput || AI_TRANSLATION_FORMAT_NUMBERED);
  if (format === AI_TRANSLATION_FORMAT_BLOCK) {
    return 'format block: setiap item diawali "[line N]" lalu field "speaker:" (opsional) dan "text: ...", di dalam fence ```plaintext';
  }
  if (format === AI_TRANSLATION_FORMAT_XML) {
    return 'format xml: "<line num="N" speaker="..."><text>...</text></line>" di dalam <lines>, dibungkus satu fence ```xml';
  }
  if (format === AI_TRANSLATION_FORMAT_JSONL) {
    return 'format jsonl: satu objek JSON valid per baris {"num":N,"speaker":"...","text":"..."} (speaker opsional), di dalam fence ```jsonl atau tanpa fence';
  }
  if (format === AI_TRANSLATION_FORMAT_JSON_ARRAY) {
    return 'format jsonarray: satu array JSON per baris [N,"speaker","teks"] atau [N,"teks"], di dalam fence ```jsonl atau tanpa fence';
  }
  return useDialogueTags
    ? 'format numbered: "N. [D] Nama: teks" untuk dialog dan "N. [N] teks" untuk narasi, di dalam satu fence ```plaintext, tanpa marker [File:] dan tanpa komentar'
    : 'format numbered tanpa penanda tipe: "N. Nama: teks" atau "N. teks" (tanpa [D]/[N]), di dalam satu fence ```plaintext, tanpa marker [File:] dan tanpa komentar';
}

function buildInstruction(args: {
  detail: string;
  rule: string;
  format: string;
  useDialogueTags: boolean;
  mode: StreamRuleMode | 'sync';
}): string {
  const formatRule = args.mode === 'agent-translate'
    ? 'Balas HANYA dengan satu objek JSON sesuai protokol agent-translate: {"action":"commit","translations":[{"id":N,"trans_name":"...","trans_message":"..."}]} untuk commit terjemahan, atau {"action":"tool_calls","tool_calls":[{"name":"...","arguments":{...}}]} untuk meminta konteks.'
    : args.mode === 'sync'
      ? 'Pertahankan struktur project.copas dan format terjemahan proyek; hanya isi terjemahan yang perlu diperbaiki.'
      : `Patuhi ${describeExpectedFormat(args.format, args.useDialogueTags)}.`;
  return `[Perbaikan aturan format Copas — ${args.rule}] ${args.detail} Ulangi dari input batch yang sama. ${formatRule} Nomor/ID baris harus tetap sama, jangan menambah atau menghilangkan baris, dan terjemahkan seluruh teks ke bahasa target tanpa menyisakan kana/kanji Jepang kecuali yang dikecualikan. Jangan tulis penjelasan di luar format keluaran.`;
}

function looksLikeOtherFormat(t: string, currentFormat: string): string | null {
  if (currentFormat !== AI_TRANSLATION_FORMAT_BLOCK && /^\[line\s+\d+\]/i.test(t)) return 'block ([line N])';
  if (currentFormat !== AI_TRANSLATION_FORMAT_XML && /^<line\s+num\s*=/i.test(t)) return 'xml (<line num=...>)';
  if (currentFormat !== AI_TRANSLATION_FORMAT_JSONL && /^\{\s*["']num["']\s*:/i.test(t)) return 'jsonl ({"num":...})';
  if (currentFormat !== AI_TRANSLATION_FORMAT_JSON_ARRAY && /^\[\s*\d+\s*,/.test(t)) return 'jsonarray ([N,...])';
  if (currentFormat !== AI_TRANSLATION_FORMAT_NUMBERED && /^\d+\s*[.)]\s+\S/.test(t)) return 'numbered (N. ...)';
  return null;
}

function stripTypeTagsPrefix(s: string): { content: string; tag: 'D' | 'N' | null } {
  let rest = s;
  let tag: 'D' | 'N' | null = null;
  let uncertain = false;
  for (;;) {
    const tagMatch = rest.match(/^\[(d|n|dialogue|narration)\]\s*/i);
    if (tagMatch) {
      if (!tag) tag = tagMatch[1].toLowerCase().startsWith('d') ? 'D' : 'N';
      rest = rest.slice(tagMatch[0].length);
      continue;
    }
    if (!uncertain && rest.startsWith('[?]')) {
      uncertain = true;
      rest = rest.slice(3).replace(/^\s+/, '');
      continue;
    }
    break;
  }
  return { content: uncertain ? `[?] ${rest}` : rest, tag };
}

function extractAgentJson(text: string): Record<string, unknown> {
  let jsonStr = String(text || '').trim();
  const codeBlockMatch = jsonStr.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  if (codeBlockMatch) jsonStr = codeBlockMatch[1].trim();
  try {
    const direct: Record<string, unknown> | null = JSON.parse(jsonStr);
    if (direct !== null && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch { /* fallback ke blok objek */ }
  const objMatch = jsonStr.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try {
      const extracted: Record<string, unknown> | null = JSON.parse(objMatch[0]);
      if (extracted !== null && typeof extracted === 'object' && !Array.isArray(extracted)) return extracted;
    } catch { /* dianggap invalid JSON di bawah */ }
  }
  throw new Error('Respons agent-translate bukan JSON objek yang valid.');
}

function parseAutoPayload(rawText: string, opts: ResolvedOptions): { parsed: ParsedTranslationItem[]; errors: string[] } {
  try {
    if (opts.format === AI_TRANSLATION_FORMAT_XML) {
      return { parsed: parseTranslationXml(stripAuxiliarySections(rawText, opts)), errors: [] };
    }
    const { cleanText } = extractSummaryAndPayload(rawText);
    const cleaned = stripAuxiliarySections(stripPlaintextFences(cleanText), opts);
    if (opts.format === AI_TRANSLATION_FORMAT_BLOCK) {
      return { parsed: parseTranslationBlocks(cleaned), errors: [] };
    }
    if (opts.format === AI_TRANSLATION_FORMAT_JSON_ARRAY) {
      const r = parseTranslationJsonArray(cleaned);
      return { parsed: r.parsed, errors: r.errors };
    }
    if (opts.format === AI_TRANSLATION_FORMAT_JSONL) {
      const r = parseTranslationJsonl(cleaned);
      return { parsed: r.parsed, errors: r.errors };
    }
    const r = parseTranslationNumberedPaste(cleaned, { ignoreNames: opts.ignoreNames });
    return { parsed: r.parsed, errors: r.errors };
  } catch (err: unknown) {
    return { parsed: [], errors: [errText(err)] };
  }
}

function issueKey(issue: ValidationIssue): string {
  return `${issue.kind}|${issue.line_num ?? ''}|${issue.detail}`;
}

function pushIssue(issues: ValidationIssue[], seen: Set<string>, issue: ValidationIssue): void {
  const key = issueKey(issue);
  if (seen.has(key)) return;
  seen.add(key);
  issues.push(issue);
}

const NAME_ISSUE_KINDS: Record<string, true> = {
  speaker_missing: true,
  speaker_unexpected: true,
  glossary_name_mismatch: true,
  name_inconsistent: true,
};

function validateSyncMode(input: PreSyncInput, opts: StreamRuleOptions): TranslationValidationResult {
  const ro = resolveOptions({ ...opts, mode: 'auto-translate' });
  const { appLines, sync } = input;
  const byNum = new Map<number, Line>();
  for (const l of appLines) byNum.set(l.line_num, l);

  const effectiveUpdates = sync.updates.filter(u => {
    const appLine = byNum.get(u.num);
    return !(appLine && appLine.human_locked);
  });
  const candidates: HarnessCandidate[] = effectiveUpdates.map(u => ({
    line_num: u.num,
    trans_message: u.trans_message,
    trans_name: u.trans_name,
  }));
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();

  const batchSubset = effectiveUpdates.map(u => byNum.get(u.num)).filter((l): l is Line => !!l);
  if (batchSubset.length) {
    const batchIssues = validateBatchTranslations(batchSubset, candidates, {
      glossaryText: ro.glossaryText ?? input.appGlossary,
      exceptions: ro.exceptions,
      disableEmptyLineValidation: true,
      checkLengthRatio: ro.checkLengthRatio,
      lengthRatioThreshold: ro.lengthRatioThreshold,
      useDialogueTags: false,
    });
    for (const issue of batchIssues) {
      if (issue.severity !== 'error') continue;
      if (issue.kind !== 'kana_kanji_residue' && issue.kind !== 'tag_mismatch' && issue.kind !== 'tag_nesting') continue;
      if (issue.kind === 'kana_kanji_residue' && !ro.checkResidue) continue;
      pushIssue(issues, seen, issue);
    }
  } else if (ro.checkResidue) {
    for (const u of effectiveUpdates) {
      const matches = findResidueChars(`${u.trans_message || ''}\n${u.trans_name || ''}`, u.num, ro.exceptions);
      if (matches.length) {
        pushIssue(issues, seen, {
          line_num: u.num,
          kind: 'kana_kanji_residue',
          severity: 'error',
          detail: `Sisa kana/kanji di terjemahan sinkron: ${matches.slice(0, 12).join(' ')}.`,
        });
      }
    }
  }

  if (ro.checkRuby) {
    for (const u of effectiveUpdates) {
      for (const [label, text] of [['trans_message', u.trans_message], ['trans_name', u.trans_name || '']] as const) {
        if (!text) continue;
        const rubyErr = findRubyError(unescapeStoredNewlines(text));
        if (rubyErr) {
          pushIssue(issues, seen, {
            line_num: u.num,
            kind: 'ruby_unbalanced',
            severity: 'error',
            detail: `Ruby rusak pada ${label}: ${rubyErr}`,
          });
        }
      }
    }
  }

  const errors = issues.map(i => i.line_num != null ? `[#${i.line_num}] ${i.detail}` : i.detail);
  const first = issues[0];
  const correctiveInstruction = issues.length
    ? buildInstruction({
      detail: `Validasi pra-sinkron project.copas menolak perubahan: ${errors.slice(0, 5).join(' ')} Perbaiki terjemahan yang ditolak agar tidak menyisakan kana/kanji di luar pengecualian, ruby seimbang, dan tag kontrol utuh; jangan mengubah baris human_locked.`,
      rule: first?.kind || 'format_drift',
      format: ro.format,
      useDialogueTags: ro.useDialogueTags,
      mode: 'sync',
    })
    : '';

  return {
    ok: issues.length === 0,
    issues,
    errors,
    correctiveInstruction,
    candidates,
    sync: { ...sync, updates: effectiveUpdates },
  };
}

function validateAgentText(text: string, opts: ResolvedOptions): TranslationValidationResult {
  let obj: Record<string, unknown>;
  try {
    obj = extractAgentJson(text);
  } catch (err: unknown) {
    const msg = errText(err);
    return {
      ok: false,
      issues: [{ line_num: null, kind: 'format_drift', severity: 'error', detail: msg }],
      errors: [msg],
      correctiveInstruction: buildInstruction({ detail: msg, rule: 'format_drift', format: opts.format, useDialogueTags: opts.useDialogueTags, mode: 'agent-translate' }),
      candidates: [],
      action: 'invalid_json',
      isToolRequest: false,
    };
  }

  const action = typeof obj.action === 'string' ? obj.action : '';
  const failProtocol = (msg: string, isToolRequest: boolean): TranslationValidationResult => ({
    ok: false,
    issues: [{ line_num: null, kind: 'format_drift', severity: 'error', detail: msg }],
    errors: [msg],
    correctiveInstruction: buildInstruction({ detail: msg, rule: 'format_drift', format: opts.format, useDialogueTags: opts.useDialogueTags, mode: 'agent-translate' }),
    candidates: [],
    action,
    isToolRequest,
  });

  if (action === 'tool_calls') {
    const calls = obj.tool_calls;
    const validCalls = Array.isArray(calls) && calls.every(c => {
      if (!c || typeof c !== 'object' || !('name' in c)) return false;
      if (typeof c.name !== 'string' || !c.name.trim()) return false;
      const args = 'arguments' in c ? c.arguments : undefined;
      return args === undefined || args === null || (typeof args === 'object' && !Array.isArray(args));
    });
    if (!validCalls) {
      return failProtocol('Protocol agent-translate: action "tool_calls" wajib membawa array tool_calls berisi {name: string, arguments?: object}.', true);
    }
    // Permintaan tool (mis. query search_text berbahasa Jepang) BUKAN terjemahan.
    return { ok: true, issues: [], errors: [], correctiveInstruction: '', candidates: [], action, isToolRequest: true };
  }

  if (action !== 'commit') {
    return failProtocol(`Protocol agent-translate: action "${action || '(kosong)'}" tidak dikenal. Gunakan "tool_calls" atau "commit".`, false);
  }

  const rawList: unknown[] = Array.isArray(obj.translations) ? obj.translations : [];
  const batchMap = new Map<number, Line>();
  for (const l of opts.batchLines || []) batchMap.set(l.line_num, l);
  const issues: ValidationIssue[] = [];
  const seenIssues = new Set<string>();
  const seenNums = new Set<number>();
  const validItems: { id: number; name: string | null; msg: string }[] = [];

  for (const item of rawList) {
    const isObj = !!item && typeof item === 'object';
    const rawId = isObj && 'id' in item ? item.id : undefined;
    const rawName = isObj && 'trans_name' in item ? item.trans_name : undefined;
    const msgVal = isObj && 'trans_message' in item ? item.trans_message : undefined;
    const id = typeof rawId === 'number'
      ? rawId
      : typeof rawId === 'string' && rawId.trim() !== '' ? Number(rawId) : NaN;
    const validName = rawName === undefined || rawName === null || typeof rawName === 'string';
    if (!Number.isInteger(id) || seenNums.has(id) || !validName || typeof msgVal !== 'string' || !msgVal.trim()) {
      pushIssue(issues, seenIssues, {
        line_num: Number.isFinite(id) ? id : null,
        kind: 'format_drift',
        severity: 'error',
        detail: `Commit agent-translate berisi ID tidak valid/duplikat atau trans_message kosong (id: ${JSON.stringify(rawId ?? null)}).`,
      });
      continue;
    }
    if (batchMap.size && !batchMap.has(id)) {
      pushIssue(issues, seenIssues, {
        line_num: id,
        kind: 'unexpected_line',
        severity: 'error',
        detail: `Commit agent-translate memuat ID #${id} yang tidak ada di batch target.`,
      });
      continue;
    }
    seenNums.add(id);
    validItems.push({ id, name: typeof rawName === 'string' ? rawName : null, msg: msgVal });
  }
  if (!rawList.length) {
    pushIssue(issues, seenIssues, {
      line_num: null,
      kind: 'format_drift',
      severity: 'error',
      detail: 'Commit agent-translate kosong: field "translations" harus array berisi minimal 1 terjemahan.',
    });
  }

  const candidates: HarnessCandidate[] = validItems.map(v => ({
    line_num: v.id, trans_message: v.msg, trans_name: v.name,
  }));

  if (batchMap.size && validItems.length) {
    const subset = validItems.map(v => batchMap.get(v.id)!).filter(Boolean);
    const batchIssues = validateBatchTranslations(subset, candidates, {
      glossaryText: opts.glossaryText,
      exceptions: opts.exceptions,
      disableEmptyLineValidation: true,
      useDialogueTags: false,
      checkLengthRatio: opts.checkLengthRatio,
      lengthRatioThreshold: opts.lengthRatioThreshold,
    });
    for (const issue of batchIssues) {
      if (issue.severity !== 'error') continue;
      if (issue.kind !== 'kana_kanji_residue' && issue.kind !== 'tag_mismatch' && issue.kind !== 'tag_nesting') continue;
      if (issue.kind === 'kana_kanji_residue' && !opts.checkResidue) continue;
      pushIssue(issues, seenIssues, issue);
    }
  } else if (opts.checkResidue) {
    for (const v of validItems) {
      const matches = findResidueChars(`${v.msg}\n${v.name || ''}`, v.id, opts.exceptions);
      if (matches.length) {
        pushIssue(issues, seenIssues, {
          line_num: v.id,
          kind: 'kana_kanji_residue',
          severity: 'error',
          detail: `Sisa kana/kanji pada terjemahan: ${matches.slice(0, 12).join(' ')}.`,
        });
      }
    }
  }

  if (opts.checkRuby) {
    for (const v of validItems) {
      for (const [field, val] of [['trans_message', v.msg], ['trans_name', v.name || '']] as const) {
        if (!val) continue;
        const rubyErr = findRubyError(unescapeStoredNewlines(val));
        if (rubyErr) {
          pushIssue(issues, seenIssues, {
            line_num: v.id,
            kind: 'ruby_unbalanced',
            severity: 'error',
            detail: `Ruby rusak pada ${field}: ${rubyErr}`,
          });
        }
      }
    }
  }

  const errors: string[] = [];
  for (const issue of issues) {
    const formatted = issue.line_num != null ? `[#${issue.line_num}] ${issue.detail}` : issue.detail;
    if (!errors.includes(formatted)) errors.push(formatted);
  }
  const first = issues[0];
  const ok = issues.length === 0;
  return {
    ok,
    issues,
    errors,
    correctiveInstruction: ok ? '' : buildInstruction({
      detail: `Commit agent-translate ditolak: ${errors.slice(0, 5).join(' ')}`,
      rule: first?.kind || 'format_drift',
      format: opts.format,
      useDialogueTags: opts.useDialogueTags,
      mode: 'agent-translate',
    }),
    candidates,
    action,
    isToolRequest: false,
  };
}

export function validateTranslation(input: string, options?: StreamRuleOptions): TranslationValidationResult;
export function validateTranslation(input: PreSyncInput, options?: StreamRuleOptions): TranslationValidationResult;
export function validateTranslation(
  input: string | PreSyncInput,
  options: StreamRuleOptions = {},
): TranslationValidationResult {
  if (input && typeof input === 'object') {
    return validateSyncMode(input, options);
  }

  const opts = resolveOptions(options);
  const text = String(input ?? '');

  if (opts.mode === 'agent-translate') {
    return validateAgentText(text, opts);
  }

  const { parsed, errors: parserErrors } = parseAutoPayload(text, opts);
  const errors = [...parserErrors];
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (const pe of parserErrors) {
    pushIssue(issues, seen, { line_num: null, kind: 'format_drift', severity: 'error', detail: pe });
  }

  const candidates: HarnessCandidate[] = parsed.map(it => ({
    line_num: it.num,
    trans_message: it.msg,
    trans_name: it.name,
    ...(it.tag ? { tag: it.tag } : {}),
  }));

  if (!parsed.length && !parserErrors.length) {
    const msg = `Tidak ada baris terjemahan valid yang dapat diparse sebagai format "${opts.format}".`;
    errors.push(msg);
    pushIssue(issues, seen, { line_num: null, kind: 'format_drift', severity: 'error', detail: msg });
  }

  if (opts.batchLines && opts.batchLines.length) {
    const batchIssues = validateBatchTranslations(opts.batchLines, candidates, {
      glossaryText: opts.glossaryText,
      exceptions: opts.exceptions,
      disableEmptyLineValidation: opts.disableEmptyLineValidation,
      checkLengthRatio: opts.checkLengthRatio,
      lengthRatioThreshold: opts.lengthRatioThreshold,
      useDialogueTags: opts.useDialogueTags,
    });
    for (const issue of batchIssues) {
      if (issue.severity !== 'error') continue;
      if (opts.ignoreNames && NAME_ISSUE_KINDS[issue.kind]) continue;
      if (issue.kind === 'kana_kanji_residue' && !opts.checkResidue) continue;
      pushIssue(issues, seen, issue);
    }
  }

  for (const it of parsed) {
    if (opts.checkResidue && !(opts.batchLines && opts.batchLines.length)) {
      const matches = findResidueChars(`${it.msg}\n${it.name || ''}`, it.num, opts.exceptions);
      if (matches.length) {
        const detail = `Sisa kana/kanji di terjemahan: ${matches.slice(0, 12).join(' ')}${matches.length > 12 ? '…' : ''}.`;
        pushIssue(issues, seen, { line_num: it.num, kind: 'kana_kanji_residue', severity: 'error', detail });
      }
    }
    if (opts.checkRuby) {
      const rubyErr = findRubyError(unescapeStoredNewlines(it.rawMsg || it.msg)) || (it.name ? findRubyError(it.name) : null);
      if (rubyErr) {
        pushIssue(issues, seen, {
          line_num: it.num,
          kind: 'ruby_unbalanced',
          severity: 'error',
          detail: `Ruby rusak pada baris #${it.num}: ${rubyErr}`,
        });
      }
    }
  }

  for (const issue of issues) {
    const formatted = issue.line_num != null ? `[#${issue.line_num}] ${issue.detail}` : issue.detail;
    if (!errors.includes(formatted)) errors.push(formatted);
  }

  const ok = issues.length === 0;
  const first = issues[0];
  return {
    ok,
    issues,
    errors,
    correctiveInstruction: ok ? '' : buildInstruction({
      detail: errors.length ? `Hasil terjemahan ditolak: ${errors.slice(0, 5).join(' ')}` : 'Hasil terjemahan melanggar aturan format Copas.',
      rule: first?.kind || 'format_drift',
      format: opts.format,
      useDialogueTags: opts.useDialogueTags,
      mode: opts.mode,
    }),
    candidates,
  };
}

/**
 * Guard incremental untuk reader stream. `push` melempar `StreamRuleViolationError`
 * segera setelah baris/entri selesai melanggar aturan; `finish` memvalidasi sisa teks
 * dan hasil akhir. Setelah error pertama, push/finish berikutnya tetap melempar
 * error yang sama agar hasil parsial tidak pernah dipakai.
 */
export function createStreamGuard(options: StreamRuleOptions = {}): { push(delta: string): void; finish(finalText?: string): void } {
  const opts = resolveOptions(options);
  const batchByNum = new Map<number, Line>();
  for (const l of opts.batchLines || []) batchByNum.set(l.line_num, l);

  let full = '';
  let linePending = '';
  let finished = false;
  let failure: StreamRuleViolationError | null = null;

  let inFence = false;
  let mainFenceCount = 0;
  let section: 'summary' | 'glossary' | null = null;
  let sectionTag: 'summary' | 'background' | null = null;
  let sawPayload = false;

  let blockLines: string[] = [];
  let blockInText = false;
  let xmlLines: string[] = [];

  let scanPos = 0;
  let lastKey: string | null = null;
  let currentId: number | null = null;
  const idStack: (number | null)[] = [];
  const scopeStack: ('tool_calls' | 'other')[] = [];
  let scopeTop: 'tool_calls' | 'other' = 'other';

  const throwViolation = (rule: string, detail: string, lineNum: number | null = null, issues?: ValidationIssue[]): never => {
    const err = new StreamRuleViolationError(detail, {
      rule,
      lineNum,
      issues,
      correctiveInstruction: buildInstruction({ detail, rule, format: opts.format, useDialogueTags: opts.useDialogueTags, mode: opts.mode }),
    });
    failure = err;
    finished = true;
    throw err;
  };

  const checkTextContent = (text: string, nameText: string, lineNum: number | null): void => {
    if (opts.checkResidue) {
      const matches = findResidueChars(`${text}\n${nameText}`, lineNum, opts.exceptions);
      if (matches.length) {
        const where = lineNum != null ? ` pada baris #${lineNum}` : '';
        throwViolation(
          'kana_kanji_residue',
          `Sisa kana/kanji terdeteksi${where}: ${matches.slice(0, 12).join(' ')}${matches.length > 12 ? '…' : ''}.`,
          lineNum,
        );
      }
    }
    if (opts.checkRuby) {
      const rubyErr = findRubyError(unescapeStoredNewlines(text)) || (nameText ? findRubyError(nameText) : null);
      if (rubyErr) {
        const where = lineNum != null ? ` pada baris #${lineNum}` : '';
        throwViolation('ruby_unbalanced', `Ruby rusak terdeteksi${where}: ${rubyErr}`, lineNum);
      }
    }
  };

  const flushBlock = (): void => {
    if (!blockLines.length) return;
    const chunk = blockLines.join('\n');
    blockLines = [];
    blockInText = false;
    try {
      const items = parseTranslationBlocks(chunk);
      for (const it of items) {
        checkTextContent(unescapeStoredNewlines(it.msg), it.name || '', it.num);
      }
    } catch (err: unknown) {
      if (err instanceof StreamRuleViolationError) throw err;
      throwViolation('format_drift', `Format block rusak: ${errText(err)}`);
    }
  };

  const flushXmlLine = (): void => {
    if (!xmlLines.length) return;
    const chunk = xmlLines.join('\n');
    xmlLines = [];
    const textMatch = chunk.match(/<text\b[^>]*>([\s\S]*?)<\/text>/i);
    if (!textMatch) {
      throwViolation('format_drift', 'Elemen XML <line> tidak memiliki <text>...</text> atau belum tertutup.');
    }
    const numMatch = chunk.match(/\bnum\s*=\s*["'](\d+)["']/i);
    const speakerMatch = chunk.match(/\bspeaker\s*=\s*"([^"]*)"/i) || chunk.match(/\bspeaker\s*=\s*'([^']*)'/i);
    const num = numMatch ? Number(numMatch[1]) : null;
    if (num == null) {
      throwViolation('format_drift', 'Elemen XML <line> tanpa atribut num angka yang valid.');
    }
    const decodedText = decodeXmlEntities(textMatch[1]);
    const decodedSpeaker = speakerMatch ? decodeXmlEntities(speakerMatch[1]).trim() : '';
    sawPayload = true;
    checkTextContent(decodedText, decodedSpeaker, num);
  };

  const processLine = (rawLine: string): void => {
    const t = rawLine.trim();

    if (inFence && /^`{3,}\s*$/.test(t)) {
      inFence = false;
      section = null;
      sectionTag = null;
      flushBlock();
      return;
    }

    if (section === 'summary') {
      if (sectionTag && new RegExp(`^<\\s*/\\s*${sectionTag}\\s*>`, 'i').test(t)) {
        section = null;
        sectionTag = null;
        return;
      }
      if (!sectionTag && (isGlossaryStart(t) || SUMMARY_SAFE_RE.test(t) || isSummaryStart(t) === 'tag-summary')) {
        section = null;
        sectionTag = null;
        processLine(rawLine);
      }
      return;
    }

    if (section === 'glossary') {
      if (/^<\s*\/\s*new_terms\s*>/i.test(t) || (!inFence && (isSummaryStart(t) || SUMMARY_SAFE_RE.test(t)))) {
        section = null;
        if (isSummaryStart(t)) {
          section = 'summary';
          sectionTag = isSummaryStart(t) === 'tag-background' ? 'background' : isSummaryStart(t) === 'tag-summary' ? 'summary' : null;
        }
      }
      return;
    }

    const sumStart = isSummaryStart(t);
    if (sumStart) {
      if (!opts.allowSummary) {
        if (opts.checkFormat) throwViolation('format_drift', 'Bagian summary tidak diizinkan untuk panggilan ini.');
        return;
      }
      flushBlock();
      if (sumStart === 'tag-summary' && !/<\s*\/\s*summary\s*>/i.test(t)) {
        section = 'summary';
        sectionTag = 'summary';
      } else if (sumStart === 'tag-background' && !/<\s*\/\s*background\s*>/i.test(t)) {
        section = 'summary';
        sectionTag = 'background';
      } else if (sumStart === 'safe') {
        section = 'summary';
        sectionTag = null;
      }
      return;
    }
    if (opts.allowGlossary && isGlossaryStart(t)) {
      flushBlock();
      section = 'glossary';
      if (/^`{3,}/.test(t)) inFence = true;
      return;
    }

    if (/^`{3,}/.test(t)) {
      if (!inFence) {
        const lang = t.replace(/^`{3,}/, '').trim().toLowerCase();
        const fenceSpec = fenceLangsForFormat(opts.format);
        if (opts.checkFormat) {
          if (!fenceSpec.allowed.includes(lang)) {
            throwViolation(
              'format_drift',
              `Fence markdown "${lang || '(tanpa bahasa)'}" tidak sesuai format aktif "${opts.format}" (seharusnya ${fenceSpec.label}).`,
            );
          }
          mainFenceCount++;
          if (mainFenceCount > 1 && sawPayload) {
            throwViolation('format_drift', 'Lebih dari satu blok fence utama ditemukan; keluaran harus satu blok fence terpadu.');
          }
        }
        inFence = true;
        return;
      }
      if (opts.checkFormat) {
        throwViolation('format_drift', 'Penutup fence markdown tidak valid (harus ``` tanpa label bahasa).');
      }
      inFence = false;
      return;
    }

    if (!t) return;
    if (/^<\/?lines>$/i.test(t) || /^<\?xml\b[^>]*>$/i.test(t)) return;

    const otherFormat = looksLikeOtherFormat(t, opts.format);

    if (opts.format === AI_TRANSLATION_FORMAT_NUMBERED) {
      const m = t.match(/^(\d+)\s*[.)]\s*(.*)$/);
      if (!m) {
        if (opts.checkFormat && otherFormat) {
          throwViolation('format_drift', `Format drift: baris berpola ${otherFormat} padahal format aktif numbered.`);
        }
        return;
      }
      sawPayload = true;
      const num = Number(m[1]);
      const rest = m[2].trim();
      const stripped = stripTypeTagsPrefix(rest);
      if (opts.checkFormat) {
        if (opts.useDialogueTags && !stripped.tag) {
          throwViolation('format_drift', `Penanda [D]/[N] hilang pada baris #${num} (format numbered dengan dialogue tags aktif).`, num);
        }
        if (!opts.useDialogueTags && stripped.tag) {
          throwViolation('format_drift', `Penanda [${stripped.tag}] muncul padahal format aktif nonaktifkan dialogue tags pada baris #${num}.`, num);
        }
        if (opts.useDialogueTags && stripped.tag && !opts.ignoreNames && batchByNum.size) {
          const src = batchByNum.get(num);
          if (src) {
            const expected = String(src.name || '').trim() ? 'D' : 'N';
            if (stripped.tag !== expected) {
              throwViolation(
                'format_drift',
                `Penanda [${stripped.tag}] pada baris #${num} tidak cocok dengan tipe asli (${expected === 'D' ? 'dialog' : 'narasi'}).`,
                num,
              );
            }
          }
        }
      }
      checkTextContent(unescapeStoredNewlines(stripped.content), '', num);
      return;
    }

    if (opts.format === AI_TRANSLATION_FORMAT_JSONL) {
      sawPayload = true;
      if (!t.startsWith('{') || otherFormat) {
        throwViolation('format_drift', `Format drift JSONL: diharapkan objek {"num":...,"text":"..."} per baris, bukan "${t.slice(0, 40)}".`);
      }
      let obj: unknown;
      try {
        obj = parseJsonUnknown(t);
      } catch (err: unknown) {
        throwViolation('format_drift', `Baris JSONL bukan JSON valid: ${errText(err)}`);
      }
      if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
        throwViolation('format_drift', 'Baris JSONL harus berupa satu objek JSON.');
      }
      const rec: Record<string, unknown> = (obj && typeof obj === 'object' ? obj : {}) as Record<string, unknown>;
      if (typeof rec.num !== 'number' || isNaN(rec.num) || typeof rec.text !== 'string') {
        throwViolation('format_drift', 'Baris JSONL wajib memiliki field "num" (angka) dan "text" (string).');
      }
      checkTextContent(String(rec.text), typeof rec.speaker === 'string' ? rec.speaker : '', Number(rec.num));
      return;
    }

    if (opts.format === AI_TRANSLATION_FORMAT_JSON_ARRAY) {
      sawPayload = true;
      if (!t.startsWith('[') || otherFormat) {
        throwViolation('format_drift', `Format drift jsonarray: diharapkan [N,"teks"] atau [N,"speaker","teks"] per baris, bukan "${t.slice(0, 40)}".`);
      }
      let arr: unknown;
      try {
        arr = parseJsonUnknown(t);
      } catch (err: unknown) {
        throwViolation('format_drift', `Array JSON tidak valid: ${errText(err)}`);
      }
      const items: unknown[] = Array.isArray(arr) ? arr : [];
      if (!Array.isArray(arr) || (items.length !== 2 && items.length !== 3) || isNaN(parseInt(String(items[0]), 10))) {
        throwViolation('format_drift', 'Array JSON harus berbentuk [num, "text"] atau [num, "speaker", "text"] dengan num di posisi pertama.');
      }
      const num = parseInt(String(items[0]), 10);
      const textVal = String(items.length === 3 ? items[2] : items[1] ?? '');
      const speakerVal = items.length === 3 ? String(items[1] ?? '') : '';
      checkTextContent(textVal, speakerVal, num);
      return;
    }

    if (opts.format === AI_TRANSLATION_FORMAT_BLOCK) {
      const header = t.match(/^\[line\s+(\d+)\]$/i);
      if (header) {
        flushBlock();
        blockLines = [rawLine];
        blockInText = false;
        sawPayload = true;
        return;
      }
      if (!blockLines.length) {
        if (opts.checkFormat && otherFormat) {
          throwViolation('format_drift', `Format drift: baris berpola ${otherFormat} padahal format aktif block ([line N]).`);
        }
        return;
      }
      blockLines.push(rawLine);
      if (/^speaker\s*:/i.test(t) || /^type\s*:/i.test(t)) {
        blockInText = false;
      } else if (/^text\s*:/i.test(t)) {
        blockInText = true;
      } else if (opts.checkFormat && !blockInText) {
        throwViolation('format_drift', `Format field block rusak sebelum field "text:": "${t.slice(0, 50)}"`);
      }
      return;
    }

    if (/<line\b/i.test(t) && !xmlLines.length) {
      xmlLines = [rawLine];
      if (/<\/line>/i.test(t)) flushXmlLine();
      return;
    }
    if (xmlLines.length) {
      xmlLines.push(rawLine);
      if (/<\/line>/i.test(t)) flushXmlLine();
      return;
    }
    if (opts.checkFormat && (otherFormat || !/^<\/?[A-Za-z]/.test(t))) {
      throwViolation('format_drift', `Format drift XML: konten di luar elemen <line> ditemukan ("${t.slice(0, 40)}").`);
    }
  };

  const scanAgentJson = (flushEnd: boolean): void => {
    let i = scanPos;
    while (i < full.length) {
      const ch = full[i];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        i++;
        scanPos = i;
        continue;
      }
      if (ch === '"') {
        let j = i + 1;
        let closed = false;
        while (j < full.length) {
          if (full[j] === '\\') { j += 2; continue; }
          if (full[j] === '"') { closed = true; break; }
          j++;
        }
        if (!closed) return;
        let value: unknown = null;
        try {
          value = JSON.parse(full.slice(i, j + 1));
        } catch {
          i = j + 1;
          scanPos = i;
          lastKey = null;
          continue;
        }
        let k = j + 1;
        while (k < full.length && /\s/.test(full[k])) k++;
        if (k >= full.length && !flushEnd) return;
        if (full[k] === ':') {
          lastKey = typeof value === 'string' ? value : null;
          i = k + 1;
          scanPos = i;
          continue;
        }
        if (lastKey === 'trans_message' && scopeTop !== 'tool_calls' && typeof value === 'string') {
          checkTextContent(value, '', currentId);
        }
        lastKey = null;
        i = j + 1;
        scanPos = i;
        continue;
      }
      if (ch === '{') {
        idStack.push(currentId);
        currentId = null;
        scopeStack.push(scopeTop);
        lastKey = null;
        i++;
        scanPos = i;
        continue;
      }
      if (ch === '[') {
        scopeStack.push(scopeTop);
        if (lastKey === 'tool_calls') scopeTop = 'tool_calls';
        lastKey = null;
        i++;
        scanPos = i;
        continue;
      }
      if (ch === '}') {
        currentId = idStack.length ? idStack.pop()! : null;
        scopeTop = scopeStack.length ? scopeStack.pop()! : 'other';
        lastKey = null;
        i++;
        scanPos = i;
        continue;
      }
      if (ch === ']') {
        scopeTop = scopeStack.length ? scopeStack.pop()! : 'other';
        lastKey = null;
        i++;
        scanPos = i;
        continue;
      }
      if (ch === ',') {
        lastKey = null;
        i++;
        scanPos = i;
        continue;
      }
      if (lastKey === 'id' && /[-0-9]/.test(ch)) {
        let j = i;
        while (j < full.length && /[-0-9.eE+]/.test(full[j])) j++;
        if (j >= full.length && !flushEnd) return;
        const numVal = Number(full.slice(i, j));
        if (Number.isFinite(numVal)) currentId = numVal;
        lastKey = null;
        i = j;
        scanPos = i;
        continue;
      }
      lastKey = null;
      i++;
      scanPos = i;
    }
  };

  return {
    push(delta: string): void {
      if (failure) throw failure;
      if (finished) return;
      if (!delta) return;
      full += delta;
      try {
        if (opts.mode === 'agent-translate') {
          scanAgentJson(false);
          return;
        }
        linePending += delta;
        for (;;) {
          const nl = linePending.indexOf('\n');
          if (nl === -1) break;
          const rawLine = linePending.slice(0, nl).replace(/\r$/, '');
          linePending = linePending.slice(nl + 1);
          processLine(rawLine);
        }
      } catch (err: unknown) {
        if (err instanceof StreamRuleViolationError) {
          failure = err;
          finished = true;
          throw err;
        }
        throwViolation('format_drift', `Aturan stream gagal memproses potongan respons: ${errText(err)}`);
      }
    },

    finish(finalText = full): void {
      if (failure) throw failure;
      if (finished) return;
      try {
        if (opts.mode === 'agent-translate') {
          scanAgentJson(true);
          const result = validateTranslation(finalText, options);
          if (!result.ok) {
            const first = result.issues[0];
            const detail = result.errors[0] || first?.detail || 'Respons agent-translate tidak sesuai protokol.';
            throwViolation(first?.kind || 'format_drift', detail, first?.line_num ?? null, result.issues);
          }
          finished = true;
          return;
        }
        if (linePending.trim()) {
          const tail = linePending.replace(/\r$/, '');
          linePending = '';
          processLine(tail);
        }
        flushBlock();
        xmlLines = [];
        if (inFence && opts.checkFormat) {
          throwViolation('format_drift', 'Fence markdown tidak ditutup sampai akhir respons.');
        }
        const result = validateTranslation(finalText, options);
        if (!result.ok) {
          const first = result.issues[0];
          const detail = result.errors[0] || first?.detail || 'Hasil terjemahan tidak lolos validasi aturan format.';
          throwViolation(first?.kind || 'format_drift', detail, first?.line_num ?? null, result.issues);
        }
        finished = true;
      } catch (err: unknown) {
        if (err instanceof StreamRuleViolationError) {
          failure = err;
          finished = true;
          throw err;
        }
        throwViolation('format_drift', `Validasi akhir respons gagal: ${errText(err)}`);
      }
    },
  };
}
