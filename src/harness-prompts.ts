// @module harness-prompts.ts: prompts and response parsers for explore,
// translate (including correction), and review stages. Translation output uses
// the existing ai-format parsers so every AI path stays compatible.

import { state } from './state';
import type { Line } from './types';
import type {
  ExploreCharacter,
  ExploreChunkResult,
  ExploreStyle,
  HarnessConventions,
  HarnessQuestion,
  ProposedTerm,
  ReviewCategory,
  ReviewFinding,
  VoicePreviewItem,
} from './harness-types';
import type { HarnessCandidate, ValidationIssue } from './harness-validation';
import { formatValidationIssues } from './harness-validation';
import { buildSkillPromptSection } from './skills';
import {
  AI_TRANSLATION_FORMAT_BLOCK,
  AI_TRANSLATION_FORMAT_JSON_ARRAY,
  AI_TRANSLATION_FORMAT_JSONL,
  AI_TRANSLATION_FORMAT_XML,
} from './constants';
import {
  buildAfterContextBlock,
  buildBeforeContextBlock,
  buildSelectedTranslationExport,
  detectTranslationPasteFormat,
  getTranslationPromptHeader,
  parseTranslationBlocks,
  parseTranslationJsonArray,
  parseTranslationJsonl,
  parseTranslationNumberedPaste,
  parseTranslationXml,
} from './ai-format';
import { salvageJsonObject } from './json-repair';
import { unescapeStoredNewlines } from './string-utils';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value == null ? fallback : String(value);
}

function makeId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
}

function stripMarkdownFence(raw: string): string {
  const s = String(raw || '').trim();
  const m = s.match(/^```(?:json|javascript|js)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  return m ? m[1].trim() : s;
}

function findFirstBalancedObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function parseModelJson(raw: string): unknown | null {
  const clean = stripMarkdownFence(raw);
  try {
    return JSON.parse(clean) as unknown;
  } catch { /* try balanced object */ }
  const obj = findFirstBalancedObject(clean);
  if (obj) {
    try {
      return JSON.parse(obj) as unknown;
    } catch {
      const salvaged: unknown = salvageJsonObject(obj);
      if (salvaged) return salvaged;
    }
  }
  const salvaged: unknown = salvageJsonObject(clean);
  return salvaged || null;
}

function normalizeProposedTerm(raw: unknown): ProposedTerm | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const source = asString(rec.source ?? rec.src ?? rec.jp).trim();
  const target = asString(rec.target ?? rec.dst ?? rec.translation).trim();
  if (!source) return null;
  return {
    source,
    target,
    type: asString(rec.type, 'term').trim() || 'term',
    ...(asString(rec.desc ?? rec.note).trim() ? { desc: asString(rec.desc ?? rec.note).trim() } : {}),
  };
}

function normalizeQuestion(raw: unknown): HarnessQuestion | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const question = asString(rec.question ?? rec.q).trim();
  if (!question) return null;
  const lineNum = Number(rec.line_num ?? rec.lineNum);
  const options = asArray(rec.options).map(o => asString(o).trim()).filter(Boolean).slice(0, 8);
  return {
    id: makeId('q'),
    ...(Number.isFinite(lineNum) && lineNum > 0 ? { line_num: Math.trunc(lineNum) } : {}),
    ...(asString(rec.speaker).trim() ? { speaker: asString(rec.speaker).trim() } : {}),
    kind: asString(rec.kind, 'other').trim() || 'other',
    question,
    ...(options.length ? { options } : {}),
    ...(asString(rec.sample).trim() ? { sample: asString(rec.sample).trim() } : {}),
    status: 'pending',
    createdAt: Date.now(),
  };
}

function normalizeVoicePreview(raw: unknown): VoicePreviewItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const source = asString(rec.source ?? rec.src).trim();
  const proposed = asString(rec.proposed ?? rec.translation ?? rec.target).trim();
  if (!source && !proposed) return null;
  const lineNum = Number(rec.line_num ?? rec.lineNum);
  return {
    ...(Number.isFinite(lineNum) && lineNum > 0 ? { line_num: Math.trunc(lineNum) } : {}),
    ...(asString(rec.speaker).trim() ? { speaker: asString(rec.speaker).trim() } : {}),
    source,
    proposed,
    ...(asString(rec.note).trim() ? { note: asString(rec.note).trim() } : {}),
  };
}

function formatProjectLines(lines: Line[]): string {
  const out: string[] = [];
  let lastFile: string | null = null;
  for (const l of lines) {
    const file = String(l.file || '').trim();
    if (file && file !== lastFile) {
      out.push(`[File: ${file}]`);
      lastFile = file;
    }
    const name = String(l.name || '').trim();
    const msg = unescapeStoredNewlines(String(l.message || ''));
    out.push(`[${l.line_num}] ${name ? `${name}: ` : ''}${msg}`);
  }
  return out.join('\n');
}

function conventionsBlock(conventions: HarnessConventions | null): string {
  if (!conventions) return '';
  const parts: string[] = [];
  if (conventions.storySummary) parts.push(`Story summary:\n${conventions.storySummary}`);
  if (conventions.styleGuide) parts.push(`Style guide:\n${conventions.styleGuide}`);
  if (conventions.honorificPolicy) parts.push(`Honorific policy:\n${conventions.honorificPolicy}`);
  if (conventions.pronounPolicy) parts.push(`Pronoun/address policy:\n${conventions.pronounPolicy}`);
  if (conventions.sfxPolicy) parts.push(`SFX policy:\n${conventions.sfxPolicy}`);
  return parts.length ? `=== HARNESS CONVENTIONS ===\n${parts.join('\n\n')}\n=== END HARNESS CONVENTIONS ===` : '';
}

function fullGlossaryBlock(maxChars = 20000): string {
  const text = String(state.glossaryText || '').trim();
  if (!text) return '';
  const clipped = text.length > maxChars ? text.slice(0, maxChars) + '\n…(glosarium dipotong)' : text;
  return `=== FULL GLOSSARY ===\n${clipped}\n=== END FULL GLOSSARY ===`;
}

export interface HarnessMeta {
  new_terms: ProposedTerm[];
  questions: HarnessQuestion[];
  uncertain: Array<{ line_num?: number | null; reason: string }>;
}

export const EMPTY_HARNESS_META: HarnessMeta = { new_terms: [], questions: [], uncertain: [] };

export function extractHarnessMeta(raw: string): { cleanText: string; meta: HarnessMeta } {
  const text = String(raw || '');
  const marker = /(?:^|\n)[ \t]*(?:===+[ \t]*HARNESS[ _]?META[ \t]*===+|<[ \t]*harness_meta[ \t]*>)[ \t]*(?:\n|$)/i;
  const m = marker.exec(text);
  let cleanText = text;
  let metaJsonText = '';
  if (m) {
    const start = m.index + (m[0].startsWith('\n') ? 1 : 0);
    const headerEnd = m.index + m[0].length;
    cleanText = text.slice(0, m.index).trimEnd();
    const rest = text.slice(headerEnd);
    const close = rest.search(/(?:^|\n)[ \t]*(?:===+[ \t]*END[ _]?HARNESS[ _]?META[ \t]*===+|<\/[ \t]*harness_meta[ \t]*>)/i);
    metaJsonText = close >= 0 ? rest.slice(0, close) : rest;
    if (!metaJsonText.trim()) metaJsonText = '';
    if (cleanText === text) cleanText = text.slice(0, start).trimEnd();
  } else {
    const narrow = /<harness_meta>([\s\S]*?)<\/harness_meta>/i.exec(text);
    if (narrow) {
      metaJsonText = narrow[1];
      cleanText = (text.slice(0, narrow.index) + text.slice(narrow.index + narrow[0].length)).trim();
    }
  }
  const parsed = metaJsonText.trim() ? parseModelJson(metaJsonText) : null;
  const rec = asRecord(parsed);
  const meta: HarnessMeta = {
    new_terms: asArray(rec?.new_terms ?? rec?.terms).map(normalizeProposedTerm).filter((t): t is ProposedTerm => !!t),
    questions: asArray(rec?.questions).map(normalizeQuestion).filter((q): q is HarnessQuestion => !!q),
    uncertain: asArray(rec?.uncertain)
      .map(it => {
        const r = asRecord(it);
        if (!r) return null;
        const reason = asString(r.reason ?? r.note ?? r.issue).trim();
        if (!reason) return null;
        const lineNum = Number(r.line_num ?? r.lineNum);
        return {
          line_num: Number.isFinite(lineNum) && lineNum > 0 ? Math.trunc(lineNum) : null,
          reason,
        };
      })
      .filter((x): x is { line_num: number | null; reason: string } => !!x),
  };
  return { cleanText: cleanText.trim(), meta };
}

export function buildExplorePrompt(
  lines: Line[],
  opts: {
    chunkIndex: number;
    totalChunks: number;
    contextBefore?: Line[];
    contextAfter?: Line[];
    storySoFar?: string;
    conventions?: HarnessConventions | null;
  },
): { system: string; user: string; prompt: string } {
  const skillSection = buildSkillPromptSection('explore');
  const system = `You are the story-exploration stage of CopasTool's translation harness.
Source language: ${state.sourceLang || 'Japanese'} -> Target language: ${state.targetLang || 'Indonesian'}.
Read 100% of the assigned lines without skipping. Do not write translations into the project yet.
Return ONLY a valid JSON object (no markdown fences, no prose) with this schema:
{
  "summary": "Ringkasan isi chunk ini dalam Bahasa Indonesia, termasuk twist/identitas rahasia bila ada.",
  "characters": [{"source":"nama asli","romaji":"","aliases":[],"gender":"","voice":"ciri bicara","true_identity":""}],
  "terms": [{"source":"istilah asli","target":"usulan terjemahan","type":"character|place|organization|item|ability|term|title|concept","desc":"catatan"}],
  "style": {"tone":"","register":"","honorifics":"kebijakan honorifik","sfx":"kebijakan SFX","pronouns":[{"from":"sumber","to":"target","form":"bentuk sapaan"}]},
  "voice_preview": [{"line_num":1,"speaker":"","source":"teks asli","proposed":"usulan terjemahan","note":""}],
  "questions": [{"line_num":1,"kind":"pun|lyric|term|voice|other","question":"pertanyaan untuk manusia","options":["A","B"],"sample":"opsional"}],
  "uncertain": [{"line_num":1,"reason":"kenapa ragu"}],
  "callbacks": [{"from_line":1,"to_line":2,"note":"callback"}]
}
Be concrete and faithful to the source. If uncertain, put it in questions/uncertain instead of guessing.`;
  const parts: string[] = [];
  if (skillSection) parts.push(skillSection);
  if (opts.storySoFar) parts.push(`=== STORY SO FAR (chunks sebelumnya) ===\n${opts.storySoFar}`);
  const gl = fullGlossaryBlock(12000);
  if (gl) parts.push(gl);
  if (opts.contextBefore?.length) {
    parts.push(`=== CONTEXT BEFORE (jangan dianalisis ulang sebagai chunk) ===\n${formatProjectLines(opts.contextBefore)}`);
  }
  parts.push(`=== CHUNK ${opts.chunkIndex + 1}/${opts.totalChunks} — LINES TO EXPLORE (100%) ===\n${formatProjectLines(lines)}`);
  if (opts.contextAfter?.length) {
    parts.push(`=== CONTEXT AFTER (petunjuk lanjutan, jangan dianalisis ulang) ===\n${formatProjectLines(opts.contextAfter)}`);
  }
  const user = parts.join('\n\n');
  return { system, user, prompt: `${system}\n\n${user}` };
}

export function buildExploreRepairPrompt(previousResponse: string, parseError: string): { system: string; user: string; prompt: string } {
  const system = 'You fix invalid JSON output for CopasTool story exploration.';
  const user = `Respons sebelumnya tidak bisa diparse sebagai JSON valid: ${parseError}.
Perbaiki menjadi SATU objek JSON valid sesuai skema explore (summary, characters, terms, style, voice_preview, questions, uncertain, callbacks). Balas HANYA JSON, tanpa teks lain.

Respons sebelumnya:
${previousResponse.slice(0, 6000)}`;
  return { system, user, prompt: `${system}\n\n${user}` };
}

export function buildTranslatePrompt(
  batchLines: Line[],
  orderedLines: Line[],
  opts: { correction?: boolean; correctionIssues?: ValidationIssue[]; previousCandidates?: HarnessCandidate[] } = {},
): { system: string; user: string; prompt: string } {
  const lineNums = new Set(batchLines.map(l => l.line_num));
  state._lastExportedLineCount = batchLines.length;
  const header = getTranslationPromptHeader();
  const skillSection = buildSkillPromptSection('translate');
  const convBlock = conventionsBlock(state.harness.conventions);
  const glBlock = fullGlossaryBlock();
  const before = buildBeforeContextBlock(orderedLines, batchLines);
  const after = buildAfterContextBlock(orderedLines, batchLines);
  const payload = buildSelectedTranslationExport(true, lineNums);
  const correctionBlock = opts.correction && opts.previousCandidates?.length
    ? [
        '=== PREVIOUS ATTEMPT (perbaiki, jangan ulang mentah-mentah) ===',
        opts.previousCandidates
          .filter(c => lineNums.has(c.line_num))
          .map(c => `[${c.line_num}] ${c.trans_name ? `${c.trans_name}: ` : ''}${unescapeStoredNewlines(c.trans_message)}`)
          .join('\n'),
        '=== VALIDATION FINDINGS TO FIX ===',
        formatValidationIssues(opts.correctionIssues || [], 40),
      ].join('\n')
    : '';
  const system = `You are the translation stage of CopasTool's translation harness.
Translate ONLY the assigned lines from ${state.sourceLang || 'Japanese'} into ${state.targetLang || 'Indonesian'}.
Follow the project prompt header, harness conventions, full glossary, and any SKILL INSTRUCTIONS section.
Hard rules:
- Keep the exact line numbers, line count, dialogue/narration type, and speaker names.
- Preserve ruby/control tags and placeholders exactly as in the source.
- Do not leave kana/kanji in the translation unless an exception/glossary explicitly says so.
- Use the project's configured translation output format (same as the header below).
- After the translation payload, append a section with the exact marker "=== HARNESS_META ===" followed by a JSON object:
{"new_terms":[{"source":"","target":"","type":"term","desc":""}],"questions":[{"line_num":1,"kind":"pun|lyric|term|voice|other","question":"","options":["A","B"],"sample":""}],"uncertain":[{"line_num":1,"reason":""}]}
Empty arrays are fine. Never put the metadata inside a translation line.`;
  const parts: string[] = [];
  if (header) parts.push(header);
  if (skillSection) parts.push(skillSection);
  if (convBlock) parts.push(convBlock);
  if (glBlock) parts.push(glBlock);
  if (before) parts.push(before);
  if (after) parts.push(after);
  if (correctionBlock) parts.push(correctionBlock);
  parts.push(payload);
  parts.push('=== HARNESS OUTPUT RULES ===\nBalas dengan terjemahan untuk SEMUA baris di atas memakai format header proyek, lalu bagian === HARNESS_META === berisi JSON. Jangan menerjemahkan baris konteks.');
  const user = parts.filter(Boolean).join('\n\n');
  return { system, user, prompt: `${system}\n\n${user}` };
}

export function buildReviewPrompt(
  lines: Line[],
  waveIndex: number,
  opts: { contextLines?: number } = {},
): { system: string; user: string; prompt: string } {
  const skillSection = buildSkillPromptSection('review');
  const convBlock = conventionsBlock(state.harness.conventions);
  const glBlock = fullGlossaryBlock(12000);
  const block = lines.map(l => {
    const src = unescapeStoredNewlines(String(l.message || ''));
    const dst = unescapeStoredNewlines(String(l.trans_message || ''));
    const name = String(l.name || '').trim();
    return `[line ${l.line_num}]${name ? ` (${name}${l.trans_name ? ` -> ${l.trans_name}` : ''})` : ' (Narasi)'}\nSOURCE: ${src}\nTRANSLATION: ${dst}`;
  }).join('\n\n');
  const system = `You are the review stage of CopasTool's translation harness (${state.sourceLang || 'Japanese'} -> ${state.targetLang || 'Indonesian'}).
Review ONLY the provided translated lines. Return ONLY a valid JSON object (no markdown fences, no prose):
{"findings":[{"line_num":12,"category":"A|B|C|D","severity":1|2|3,"issue":"masalah konkret","source_evidence":"bukti dari sumber (untuk A)","old_translation":"terjemahan lama","suggestion":"terjemahan pengganti lengkap untuk baris ini, atau kosong bila perlu keputusan manusia"}]}
Category definitions:
- A: mistranslation / factual error (wrong subject/object, flipped negation/modality, omitted clause, knowledge leak).
- B: target-language defect (ungrammatical, broken morphology, wrong collocation, register clash, leaked kana/kanji/JP punctuation, broken ruby/control tags).
- C: translationese / cultural register / AI slop (source calques, stiff translated syntax, excessive pronouns/connectors, unnatural localization).
- D: cross-line inconsistency (same name/term/catchphrase translated differently across lines).
Only report actionable issues. Keep suggestion as a complete replacement line text without speaker prefix and preserving tags. If the best action needs a human decision, set suggestion to "" and explain in issue. Do not invent line numbers outside this chunk. If nothing is wrong, return {"findings":[]}.`;
  const parts: string[] = [];
  if (skillSection) parts.push(skillSection);
  if (convBlock) parts.push(convBlock);
  if (glBlock) parts.push(glBlock);
  parts.push(`=== LINES TO REVIEW — WAVE ${waveIndex} ===\n${block}`);
  const user = parts.filter(Boolean).join('\n\n');
  return { system, user, prompt: `${system}\n\n${user}` };
}

export function parseHarnessTranslation(
  raw: string,
  batchLines: Line[],
): { items: HarnessCandidate[]; errors: string[] } {
  const { cleanText } = extractHarnessMeta(raw);
  if (!cleanText.trim()) return { items: [], errors: ['Teks terjemahan kosong.'] };
  const fmt = detectTranslationPasteFormat(cleanText);
  let items: HarnessCandidate[] = [];
  let errors: string[] = [];
  try {
    if (fmt === AI_TRANSLATION_FORMAT_BLOCK) {
      const parsed = parseTranslationBlocks(cleanText);
      items = parsed.map(p => ({
        line_num: p.num,
        trans_message: p.msg,
        trans_name: p.name ?? null,
        tag: p.tag ?? null,
      }));
    } else if (fmt === AI_TRANSLATION_FORMAT_XML) {
      const parsed = parseTranslationXml(cleanText);
      items = parsed.map(p => ({
        line_num: p.num,
        trans_message: p.msg,
        trans_name: p.name ?? null,
        tag: null,
      }));
    } else if (fmt === AI_TRANSLATION_FORMAT_JSON_ARRAY) {
      const res = parseTranslationJsonArray(cleanText);
      errors = res.errors;
      items = res.parsed.map(p => ({
        line_num: p.num,
        trans_message: p.msg,
        trans_name: p.name ?? null,
        tag: null,
      }));
    } else if (fmt === AI_TRANSLATION_FORMAT_JSONL) {
      const res = parseTranslationJsonl(cleanText);
      errors = res.errors;
      items = res.parsed.map(p => ({
        line_num: p.num,
        trans_message: p.msg,
        trans_name: p.name ?? null,
        tag: null,
      }));
    } else {
      const res = parseTranslationNumberedPaste(cleanText, { ignoreNames: !!state.ignorePasteNames });
      errors = res.errors;
      items = res.parsed.map(p => ({
        line_num: p.num,
        trans_message: p.msg,
        trans_name: p.name ?? null,
        tag: p.tag ?? null,
      }));
    }
  } catch (err) {
    errors = [err instanceof Error ? err.message : String(err)];
  }
  if (!items.length && !errors.length) errors = ['Tidak ada terjemahan yang bisa diparse.'];
  // Validate line numbers are finite numbers; keep duplicates so mechanical
  // validation can report duplicate_line instead of silently dropping them.
  items = items.filter(it => Number.isFinite(Number(it.line_num)));
  void batchLines;
  return { items, errors };
}

export function parseExploreResponse(
  raw: string,
  chunk: { index: number; fromLine: number; toLine: number; lineCount: number },
): ExploreChunkResult {
  const parsed = parseModelJson(raw);
  const rec = asRecord(parsed);
  if (!rec) throw new Error('Respons explore bukan JSON objek yang valid.');
  const styleRaw = asRecord(rec.style) || {};
  const style: ExploreStyle = {
    tone: asString(styleRaw.tone),
    register: asString(styleRaw.register),
    honorifics: asString(styleRaw.honorifics),
    sfx: asString(styleRaw.sfx),
    pronouns: asArray(styleRaw.pronouns).map(p => {
      const r = asRecord(p);
      if (!r) return null;
      return { from: asString(r.from), to: asString(r.to), form: asString(r.form) };
    }).filter((x): x is { from: string; to: string; form: string } => !!x),
  };
  const characters: ExploreCharacter[] = [];
  for (const rawChar of asArray(rec.characters)) {
    const r = asRecord(rawChar);
    if (!r) continue;
    const source = asString(r.source ?? r.name).trim();
    if (!source) continue;
    characters.push({
      source,
      romaji: asString(r.romaji),
      aliases: asArray(r.aliases).map(a => asString(a)).filter(Boolean),
      gender: asString(r.gender),
      voice: asString(r.voice),
      true_identity: asString(r.true_identity ?? r.trueIdentity),
    });
  }
  return {
    index: chunk.index,
    fromLine: chunk.fromLine,
    toLine: chunk.toLine,
    lineCount: chunk.lineCount,
    summary: asString(rec.summary),
    characters,
    terms: asArray(rec.terms).map(normalizeProposedTerm).filter((t): t is ProposedTerm => !!t),
    style,
    voicePreview: asArray(rec.voice_preview ?? rec.voicePreview).map(normalizeVoicePreview).filter((v): v is VoicePreviewItem => !!v),
    questions: asArray(rec.questions).map(normalizeQuestion).filter((q): q is HarnessQuestion => !!q),
    uncertain: asArray(rec.uncertain).map(it => {
      const r = asRecord(it);
      if (!r) return null;
      const reason = asString(r.reason ?? r.note).trim();
      if (!reason) return null;
      const lineNum = Number(r.line_num ?? r.lineNum);
      return {
        line_num: Number.isFinite(lineNum) && lineNum > 0 ? Math.trunc(lineNum) : null,
        reason,
      };
    }).filter((x): x is { line_num: number | null; reason: string } => !!x),
    callbacks: asArray(rec.callbacks).map(cb => {
      const r = asRecord(cb);
      if (!r) return null;
      return {
        ...(Number.isFinite(Number(r.from_line)) ? { from_line: Number(r.from_line) } : {}),
        ...(Number.isFinite(Number(r.to_line)) ? { to_line: Number(r.to_line) } : {}),
        ...(asString(r.note) ? { note: asString(r.note) } : {}),
      };
    }).filter((x): x is { from_line?: number; to_line?: number; note?: string } => !!x),
  };
}

export function parseReviewResponse(raw: string, wave: number): ReviewFinding[] {
  const parsed = parseModelJson(raw);
  const root = asRecord(parsed);
  const list = Array.isArray(parsed) ? parsed : asArray(root?.findings ?? root?.issues);
  const findings: ReviewFinding[] = [];
  const validCats: ReviewCategory[] = ['A', 'B', 'C', 'D'];
  for (const item of list) {
    const r = asRecord(item);
    if (!r) continue;
    const lineNum = Number(r.line_num ?? r.lineNum ?? r.num);
    if (!Number.isFinite(lineNum) || lineNum <= 0) continue;
    const catRaw = asString(r.category, 'C').trim().toUpperCase().charAt(0);
    const category = (validCats.includes(catRaw as ReviewCategory) ? catRaw : 'C') as ReviewCategory;
    const issue = asString(r.issue ?? r.problem ?? r.message).trim();
    if (!issue) continue;
    const severity = Number(r.severity);
    findings.push({
      id: makeId('r'),
      line_num: Math.trunc(lineNum),
      category,
      ...(Number.isFinite(severity) ? { severity: Math.max(1, Math.min(3, Math.trunc(severity))) } : {}),
      issue,
      ...(asString(r.source ?? r.source_evidence).trim() ? { source: asString(r.source ?? r.source_evidence).trim() } : {}),
      ...(asString(r.old_translation).trim() ? { old_translation: asString(r.old_translation).trim() } : {}),
      ...(asString(r.suggestion).trim() ? { suggestion: asString(r.suggestion).trim() } : {}),
      ...(asString(r.source_evidence).trim() ? { source_evidence: asString(r.source_evidence).trim() } : {}),
      status: 'pending',
      wave,
      createdAt: Date.now(),
    });
  }
  return findings;
}
