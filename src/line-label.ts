// @module line-label.ts: display helpers for line labels shared by UI modules.

import { isTranslated } from './state';
import type { Line } from './types';

export function getLineDisplayName(line: Line, translated = false): string | null {
  if (!line?.name) return null;
  if (translated) {
    const translatedName = String(line.trans_name || '').trim();
    if (translatedName) return translatedName;
  }
  return line.name;
}

export function formatLineLabel(line: Line, { translated = false } = {}): string {
  const name = getLineDisplayName(line, translated);
  const msg = translated && isTranslated(line) ? line.trans_message : line.message;
  const prefix = line.line_num != null ? `${line.line_num}. ` : '';
  return name ? `${prefix}${name}: ${msg}` : `${prefix}${msg}`;
}
