// @module qa-engine.ts: pure JS QA engine shared for parity/benchmarking with the native backend.

import { stringSimilarity, escapeRegex, unescapeStoredNewlines } from './string-utils';
import type { Line, QaMatch } from './types';

export interface QaEngineOptions {
  check_kana: boolean;
  check_sim: boolean;
  check_gloss: boolean;
  check_linebreak: boolean;
  check_length: boolean;
  check_language: boolean;
  check_punct: boolean;
  check_uncertain: boolean;
  check_untrans_name: boolean;
  disable_empty_line_validation: boolean;
  sim_threshold: number;
  length_threshold: number;
}

export interface QaCounts {
  kana: number;
  sim: number;
  gloss: number;
  linebreak: number;
  length: number;
  lang: number;
  punct: number;
  uncertain: number;
  untrans_name: number;
}

export interface QaEngineResult {
  matches: QaMatch[];
  counts: QaCounts;
}

const EPUB_ILUSTRASI_MARKER = '[Ilustrasi]';
const KANA_REGEX = /[\u3041-\u3096\u309D-\u309F\u30A1-\u30FA\u30FC-\u30FF\u4E00-\u9FFF\u3005-\u3007]/;

function countLinebreaks(text: string): number {
  const stored = (text.match(/\\n/g) || []).length;
  const br = (text.match(/<br>/gi) || []).length;
  return stored + br;
}

function countGraphemes(text: string): number {
  return Array.from(text).length;
}

const ID_MARKERS = new Set([
  'yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'dengan', 'ini', 'itu',
  'saya', 'dia', 'adalah', 'tidak', 'akan', 'bisa', 'pada', 'atau',
  'juga', 'telah', 'sudah', 'belum', 'kalau', 'karena', 'tapi',
  'seperti', 'oleh', 'saat', 'hanya', 'masih', 'lebih', 'sangat',
  'semua', 'siapa', 'apa', 'mana', 'bagaimana', 'mengapa', 'dimana',
  'kapan', 'iya', 'ya', 'bukan', 'jangan', 'kita', 'kami', 'kamu',
  'kau', 'aku', 'engkau', 'mereka', 'nya', 'lah', 'pun', 'dong',
  'nanti', 'besok', 'kemarin', 'sekarang', 'tadi', 'lagi', 'terus',
  'sudah', 'belum', 'pasti', 'mungkin', 'harus', 'boleh', 'ingin',
]);

const EN_MARKERS = new Set([
  'the', 'is', 'was', 'are', 'to', 'of', 'in', 'that', 'he', 'she',
  'it', 'with', 'for', 'on', 'be', 'have', 'has', 'had', 'you', 'we',
  'they', 'not', 'but', 'this', 'from', 'by', 'at', 'or', 'as', 'an',
  'so', 'if', 'do', 'does', 'did', 'will', 'would', 'can', 'could',
  'should', 'about', 'what', 'who', 'where', 'when', 'why', 'how',
  'all', 'each', 'some', 'any', 'more', 'most', 'only', 'same', 'than',
  'too', 'very', 'his', 'her', 'its', 'their', 'our', 'your', 'my',
  'me', 'him', 'them', 'us', 'am', 'were', 'been', 'being', 'having',
  'and', 'get', 'got', 'getting', 'go', 'going', 'gone', 'went', 'come',
  'came', 'look', 'looked', 'said', 'say', 'saying', 'see', 'saw', 'seen',
  'know', 'knew', 'known', 'think', 'thought', 'feel', 'felt', 'want',
  'wanted', 'need', 'needed', 'make', 'made', 'making', 'take', 'took',
  'taken', 'let', 'going', 'really', 'just', 'now', 'then', 'here',
]);

const ID_PREFIX_RE = /^(ber|men|meng|mem|meny|di|ter|ke|se|pe|peng|peny)/;
const ID_SUFFIX_RE = /(nya|kan|lah|kah|an|i)$/;
const EN_SUFFIX_RE = /(ing|ed|tion|ment|ness|ful|less|able|ible)$/;
const EN_CONTRACTION_RE = /(don't|can't|won't|isn't|aren't|wasn't|weren't|didn't|doesn't|wouldn't|couldn't|shouldn't|i'm|you're|he's|she's|it's|we're|they're)/;

// Heuristic Indonesian vs English detection: true when the text looks English.
function detectEnglishFallback(text: string): boolean {
  const words = text.toLowerCase().split(/[\s\p{P}]+/u).filter(w => w.length > 0);
  if (words.length < 3) return false;

  let idScore = 0;
  let enScore = 0;

  for (const word of words) {
    if (ID_MARKERS.has(word)) idScore++;
    if (EN_MARKERS.has(word)) enScore++;
    if (word.length >= 4) {
      if (ID_PREFIX_RE.test(word)) idScore++;
      if (ID_SUFFIX_RE.test(word)) idScore++;
    }
    if (word.length >= 5 && EN_SUFFIX_RE.test(word)) enScore++;
    if (EN_CONTRACTION_RE.test(word)) enScore++;
  }

  // Conservative: flag only when English markers appear and no Indonesian ones.
  return enScore > 0 && idScore === 0;
}

const JP_PUNCTUATION_REGEX = /[。、「」『』・〜ー]/;

function findJpPunctuation(text: string): string[] {
  const found: string[] = [];
  const set = new Set<string>();
  for (const ch of Array.from(text)) {
    if (JP_PUNCTUATION_REGEX.test(ch) && !set.has(ch)) {
      set.add(ch);
      found.push(ch);
    }
  }
  return found;
}

export function runQaJs(
  lines: Line[],
  glossaryEntries: Array<{ source: string; target: string }>,
  options: QaEngineOptions,
): QaEngineResult {
  const matches: QaMatch[] = [];
  const counts: QaCounts = {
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
  const simThreshold = options.sim_threshold > 0 ? options.sim_threshold : 0.7;
  const lengthThreshold = options.length_threshold > 0 ? options.length_threshold : 2.5;
  const glossaryRegexCache = new Map<string, RegExp>();

  for (const l of lines) {
    const isIlustrasi = l.message === EPUB_ILUSTRASI_MARKER && !!l.epub_img_src;
    const translated = isIlustrasi || (!!l.is_translated && (options.disable_empty_line_validation || !!String(l.trans_message).trim()));
    if (!translated || !l.trans_message) continue;

    const origRawMsg = unescapeStoredNewlines(l.message || '');
    const transRawMsg = unescapeStoredNewlines(l.trans_message);
    const origRawName = unescapeStoredNewlines(l.name || '');
    const transRawName = unescapeStoredNewlines(l.trans_name || '');

    const errors: string[] = [];

    if (options.check_kana) {
      if (KANA_REGEX.test(transRawMsg) || (transRawName && KANA_REGEX.test(transRawName))) {
        errors.push('Kana/Kanji Residue');
        counts.kana++;
      }
    }

    if (options.check_untrans_name) {
      const origName = (l.name || '').trim();
      if (origName && KANA_REGEX.test(origName)) {
        const transName = (l.trans_name || '').trim();
        if (!transName) {
          errors.push('Name Not Translated');
          counts.untrans_name++;
        } else if (transName === origName) {
          errors.push('Name Copied (JP)');
          counts.untrans_name++;
        } else if (KANA_REGEX.test(transName)) {
          errors.push('Name JP Residue');
          counts.untrans_name++;
        }
      }
    }

    if (options.check_sim) {
      let flagged = false;
      if (origRawMsg.length >= 2 || transRawMsg.length >= 2) {
        const simMsg = stringSimilarity(origRawMsg, transRawMsg);
        if (simMsg >= simThreshold) {
          errors.push(`Sim: Teks (${Math.round(simMsg * 100)}%)`);
          flagged = true;
        }
      }
      if (origRawName && transRawName && (origRawName.length >= 2 || transRawName.length >= 2)) {
        const simName = stringSimilarity(origRawName, transRawName);
        if (simName >= simThreshold) {
          errors.push(`Sim: Nama (${Math.round(simName * 100)}%)`);
          flagged = true;
        }
      }
      if (flagged) counts.sim++;
    }

    if (options.check_gloss) {
      const missingTerms: string[] = [];
      const combinedOrig = (origRawName ? origRawName + '\n' : '') + origRawMsg;
      const combinedTrans = (transRawName ? transRawName + '\n' : '') + transRawMsg;

      for (const { source: src, target } of glossaryEntries) {
        if (!src || !target) continue;
        if (combinedOrig.includes(src)) {
          let re = glossaryRegexCache.get(target);
          if (!re) {
            re = new RegExp('\\b' + escapeRegex(target) + '\\b', 'iu');
            glossaryRegexCache.set(target, re);
          }
          if (!re.test(combinedTrans)) {
            missingTerms.push(src);
          }
        }
      }
      if (missingTerms.length > 0) {
        errors.push(`Glossary (${missingTerms.join(', ')})`);
        counts.gloss++;
      }
    }

    if (options.check_linebreak) {
      const origBrk = countLinebreaks(l.message || '');
      const transBrk = countLinebreaks(l.trans_message || '');
      if (origBrk !== transBrk) {
        errors.push(`Linebreak (${transBrk}/${origBrk})`);
        counts.linebreak++;
      }
    }

    if (options.check_length) {
      const origLen = countGraphemes(origRawMsg);
      const transLen = countGraphemes(transRawMsg);
      if (origLen > 0 && transLen > 0) {
        const ratio = transLen / origLen;
        if (ratio > lengthThreshold) {
          errors.push(`Length ${ratio.toFixed(1)}x (${transLen}/${origLen})`);
          counts.length++;
        }
      }
    }

    if (options.check_language) {
      const combined = (transRawName ? transRawName + ' ' : '') + transRawMsg;
      if (detectEnglishFallback(combined)) {
        errors.push('Wrong Language (EN?)');
        counts.lang++;
      }
    }

    if (options.check_punct) {
      const combined = (transRawName || '') + transRawMsg;
      const jpPuncts = findJpPunctuation(combined);
      if (jpPuncts.length > 0) {
        errors.push(`JP Punct (${jpPuncts.join('')})`);
        counts.punct++;
      }
    }

    if (options.check_uncertain) {
      const combined = (transRawName || '') + ' ' + transRawMsg;
      if (combined.includes('[?]')) {
        errors.push('Uncertain [?]');
        counts.uncertain++;
      }
    }

    if (errors.length > 0) {
      matches.push({
        num: l.line_num,
        file: l.file,
        origName: l.name,
        origMsg: l.message,
        transName: l.trans_name,
        transMsg: l.trans_message,
        errors,
      });
    }
  }

  return { matches, counts };
}
