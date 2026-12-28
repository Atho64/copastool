// @module harness-sheet.ts: Markdown scene worksheet export/import for Mode H.
// Only lines whose translation changed in the sheet become human_locked.

import type { Line } from './types';
import { escapeStoredNewlines, unescapeStoredNewlines } from './string-utils';

export interface SheetApplyResult {
  changed: number[];
  unchanged: number[];
  unknown: number[];
}

function quoteSourceLines(message: string): string {
  const display = unescapeStoredNewlines(String(message || ''));
  const lines = display.split('\n');
  return lines.map(l => `> ${l}`).join('\n');
}

export function serializeWaveSheet(waveIndex: number, lines: Line[]): string {
  const heading = `# CopasTool Wave Sheet — Wave ${waveIndex}`;
  const notes = [
    heading,
    `<!-- copas-sheet:v1 wave=${waveIndex} -->`,
    '<!-- Edit hanya isi blok ```text lalu impor kembali. Baris yang berubah otomatis human_locked. -->',
    '',
  ];
  for (const line of lines) {
    const speaker = String(line.name || '').trim() || 'Narasi';
    notes.push(`## Line ${line.line_num} — ${speaker}`);
    notes.push('**Source:**');
    notes.push(quoteSourceLines(line.message || ''));
    notes.push('');
    notes.push('**Translation:**');
    notes.push('```text');
    notes.push(unescapeStoredNewlines(String(line.trans_message || '')));
    notes.push('```');
    notes.push('');
  }
  return notes.join('\n');
}

/** Parse every `## Line N` section and the first fenced text block after it. */
export function parseWaveSheet(markdown: string): Map<number, string> {
  const edits = new Map<number, string>();
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  let currentLine: number | null = null;
  let inFence = false;
  let fenceLines: string[] = [];
  for (const raw of lines) {
    const heading = raw.match(/^\s*#{2,3}\s*(?:Line|Baris|\[line)\s*[#:]?\s*(\d+)\b/i);
    if (!inFence && heading) {
      currentLine = Number(heading[1]);
      fenceLines = [];
      continue;
    }
    if (currentLine === null) continue;
    if (!inFence) {
      const open = raw.match(/^\s*```(?:text|txt|plaintext)?\s*$/i);
      if (open) {
        inFence = true;
        fenceLines = [];
      }
      continue;
    }
    if (/^\s*```\s*$/.test(raw)) {
      inFence = false;
      edits.set(currentLine, fenceLines.join('\n'));
      currentLine = null;
      fenceLines = [];
      continue;
    }
    fenceLines.push(raw);
  }
  // Unterminated fence is ignored rather than corrupting a line.
  return edits;
}

export function applyWaveSheetEdits(
  lineByNum: Map<number, Line>,
  edits: Map<number, string>,
  opts: { disableEmptyLineValidation?: boolean } = {},
): SheetApplyResult {
  const result: SheetApplyResult = { changed: [], unchanged: [], unknown: [] };
  const nums = [...edits.keys()].sort((a, b) => a - b);
  for (const num of nums) {
    const raw = String(edits.get(num) ?? '').replace(/\r\n/g, '\n');
    const line = lineByNum.get(num);
    if (!line) {
      result.unknown.push(num);
      continue;
    }
    const current = unescapeStoredNewlines(String(line.trans_message || ''));
    if (raw === current) {
      result.unchanged.push(num);
      continue;
    }
    line.trans_message = raw.trim() ? escapeStoredNewlines(raw, { preserveTrailingSpace: true }) : '';
    line.is_translated = !!line.trans_message || !!opts.disableEmptyLineValidation;
    line.human_locked = true;
    if (line.needs_review) {
      line.needs_review = false;
      delete line.needs_review_reason;
    }
    result.changed.push(num);
  }
  return result;
}
