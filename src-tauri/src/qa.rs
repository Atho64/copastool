//! Native Quality Control (QA) validation engine.
//!
//! Offloads all 9 QA checks (kana residue, untranslated names, Dice bigram
//! similarity, glossary compliance, linebreak mismatch, length ratio, language
//! detection, JP punctuation residue, uncertain markers) off the WebView UI
//! thread into Tokio's blocking thread pool.

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::sync::LazyLock;

use crate::ensure_main_window;

const EPUB_ILUSTRASI_MARKER: &str = "[Ilustrasi]";

#[derive(Debug, Deserialize)]
pub struct QaLineInput {
    pub line_num: u64,
    pub file: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub trans_name: Option<String>,
    #[serde(default)]
    pub trans_message: Option<String>,
    #[serde(default)]
    pub is_translated: bool,
    #[serde(default)]
    pub epub_img_src: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct QaGlossaryEntry {
    pub source: String,
    pub target: String,
}

#[derive(Debug, Deserialize)]
pub struct QaOptions {
    pub check_kana: bool,
    pub check_sim: bool,
    pub check_gloss: bool,
    pub check_linebreak: bool,
    pub check_length: bool,
    pub check_language: bool,
    pub check_punct: bool,
    pub check_uncertain: bool,
    pub check_untrans_name: bool,
    pub disable_empty_line_validation: bool,
    pub sim_threshold: f64,
    pub length_threshold: f64,
}

#[derive(Debug, Serialize)]
pub struct QaMatchResult {
    pub num: u64,
    pub file: String,
    #[serde(rename = "origName")]
    pub orig_name: Option<String>,
    #[serde(rename = "origMsg")]
    pub orig_msg: String,
    #[serde(rename = "transName")]
    pub trans_name: Option<String>,
    #[serde(rename = "transMsg")]
    pub trans_msg: Option<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize, Default)]
pub struct QaCounts {
    pub kana: usize,
    pub sim: usize,
    pub gloss: usize,
    pub linebreak: usize,
    pub length: usize,
    pub lang: usize,
    pub punct: usize,
    pub uncertain: usize,
    pub untrans_name: usize,
}

#[derive(Debug, Serialize)]
pub struct QaRunResult {
    pub matches: Vec<QaMatchResult>,
    pub counts: QaCounts,
}

#[inline]
fn has_kana_or_kanji(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(
            c,
            '\u{3041}'..='\u{3096}'
                | '\u{309D}'..='\u{309F}'
                | '\u{30A1}'..='\u{30FA}'
                | '\u{30FC}'..='\u{30FF}'
                | '\u{4E00}'..='\u{9FFF}'
                | '\u{3005}'..='\u{3007}'
        )
    })
}

#[inline]
fn unescape_stored_newlines(text: &str) -> Cow<'_, str> {
    if !text.contains("\\n") {
        return Cow::Borrowed(text);
    }
    Cow::Owned(text.replace("\\n", "\n"))
}

/// Exact one-decimal rounding matching JS `Number.prototype.toFixed(1)` on
/// the binary double value (ties toward +Infinity, no decimal pre-rounding).
fn js_to_fixed_1(x: f64) -> String {
    if !x.is_finite() {
        return if x.is_nan() { "NaN".to_string() } else if x > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() };
    }
    if x < 0.0 {
        return format!("-{}", js_to_fixed_1(-x));
    }
    let bits = x.to_bits();
    let exp_bits = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (mut mantissa, mut exp) = if exp_bits == 0 {
        (frac, -1074i32)
    } else {
        (frac | (1u64 << 52), exp_bits - 1075)
    };
    while mantissa != 0 && mantissa & 1 == 0 {
        mantissa >>= 1;
        exp += 1;
    }
    let num = mantissa as u128 * 10u128;
    let scaled: u128 = if exp >= 0 {
        if exp >= 100 {
            return format!("{:.1}", x);
        }
        num << exp
    } else {
        let shift = (-exp) as u32;
        if shift >= 128 {
            0
        } else {
            let denom = 1u128 << shift;
            let mut q = num / denom;
            let r = num % denom;
            if r.saturating_mul(2) >= denom {
                q += 1;
            }
            q
        }
    };
    format!("{}.{}", scaled / 10, scaled % 10)
}

fn count_linebreaks(text: &str) -> usize {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < len {
        if bytes[i] == b'\\' && i + 1 < len && bytes[i + 1] == b'n' {
            count += 1;
            i += 2;
            continue;
        }
        if bytes[i] == b'<'
            && i + 3 < len
            && bytes[i + 1].eq_ignore_ascii_case(&b'b')
            && bytes[i + 2].eq_ignore_ascii_case(&b'r')
            && bytes[i + 3] == b'>'
        {
            count += 1;
            i += 4;
            continue;
        }
        i += 1;
    }
    count
}

/// Dice coefficient on UTF-16 code-unit bigrams (exact parity with JS
/// `stringSimilarity` in `src/string-utils.ts`), using sorted packed `u32`
/// buffers instead of per-call HashMaps.
pub fn string_similarity(a: &str, b: &str, buf_a: &mut Vec<u32>, buf_b: &mut Vec<u32>) -> f64 {
    if a == b {
        return 1.0;
    }
    buf_a.clear();
    let mut prev: Option<u16> = None;
    let mut len_a = 0usize;
    for unit in a.encode_utf16() {
        len_a += 1;
        if let Some(p) = prev {
            buf_a.push(((p as u32) << 16) | (unit as u32));
        }
        prev = Some(unit);
    }
    if len_a < 2 {
        return 0.0;
    }

    buf_b.clear();
    prev = None;
    let mut len_b = 0usize;
    for unit in b.encode_utf16() {
        len_b += 1;
        if let Some(p) = prev {
            buf_b.push(((p as u32) << 16) | (unit as u32));
        }
        prev = Some(unit);
    }
    if len_b < 2 {
        return 0.0;
    }

    buf_a.sort_unstable();
    buf_b.sort_unstable();

    let mut i = 0usize;
    let mut j = 0usize;
    let mut intersection = 0usize;
    while i < buf_a.len() && j < buf_b.len() {
        match buf_a[i].cmp(&buf_b[j]) {
            std::cmp::Ordering::Equal => {
                intersection += 1;
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
        }
    }

    let total = buf_a.len() + buf_b.len();
    if total > 0 {
        (2.0 * intersection as f64) / (total as f64)
    } else {
        0.0
    }
}

const ID_MARKERS: &[&str] = &[
    "adalah", "akan", "aku", "apa", "atau", "bagaimana", "belum", "besok", "bisa", "boleh",
    "bukan", "dan", "dari", "dengan", "di", "dia", "dimana", "dong", "engkau", "hanya", "harus",
    "ingin", "ini", "itu", "iya", "jangan", "juga", "kalau", "kami", "kamu", "kapan", "karena",
    "kau", "ke", "kemarin", "kita", "lagi", "lah", "lebih", "mana", "masih", "mengapa", "mereka",
    "mungkin", "nanti", "nya", "oleh", "pada", "pasti", "pun", "saat", "sangat", "saya",
    "sekarang", "semua", "seperti", "siapa", "sudah", "tadi", "tapi", "telah", "terus", "tidak",
    "untuk", "ya", "yang",
];

const EN_MARKERS: &[&str] = &[
    "about", "all", "am", "an", "and", "any", "are", "as", "at", "be", "been", "being", "but",
    "by", "came", "can", "come", "could", "did", "do", "does", "each", "feel", "felt", "for",
    "from", "get", "getting", "go", "going", "gone", "got", "had", "has", "have", "having", "he",
    "her", "here", "him", "his", "how", "if", "in", "is", "it", "its", "just", "knew", "know",
    "known", "let", "look", "looked", "made", "make", "making", "me", "more", "most", "my", "need",
    "needed", "not", "now", "of", "on", "only", "or", "our", "really", "said", "same", "saw",
    "say", "saying", "see", "seen", "she", "should", "so", "some", "take", "taken", "than", "that",
    "the", "their", "them", "then", "they", "think", "this", "thought", "to", "too", "took", "us",
    "very", "want", "wanted", "was", "we", "went", "were", "what", "when", "where", "who", "why",
    "will", "with", "would", "you", "your",
];

const EN_CONTRACTIONS: &[&str] = &[
    "don't", "can't", "won't", "isn't", "aren't", "wasn't", "weren't", "didn't", "doesn't",
    "wouldn't", "couldn't", "shouldn't", "i'm", "you're", "he's", "she's", "it's", "we're",
    "they're",
];

const ID_PREFIXES: &[&str] = &[
    "ber", "men", "meng", "mem", "meny", "di", "ter", "ke", "se", "pe", "peng", "peny",
];

const ID_SUFFIXES: &[&str] = &["nya", "kan", "lah", "kah", "an", "i"];

const EN_SUFFIXES: &[&str] = &[
    "ing", "ed", "tion", "ment", "ness", "ful", "less", "able", "ible",
];

static WORD_SPLIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"[\t\n\x0B\f\r \u{00A0}\u{FEFF}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\p{P}]+",
    )
    .expect("valid word split regex")
});

pub fn detect_english_fallback(text: &str) -> bool {
    let lower = text.to_lowercase();
    let mut word_count = 0usize;
    let mut id_score = 0usize;
    let mut en_score = 0usize;

    for word in WORD_SPLIT_RE.split(&lower).filter(|w| !w.is_empty()) {
        word_count += 1;
        if ID_MARKERS.binary_search(&word).is_ok() {
            id_score += 1;
        }
        if EN_MARKERS.binary_search(&word).is_ok() {
            en_score += 1;
        }
        let char_len = word.encode_utf16().count();
        if char_len >= 4 {
            if ID_PREFIXES.iter().any(|p| word.starts_with(p)) {
                id_score += 1;
            }
            if ID_SUFFIXES.iter().any(|s| word.ends_with(s)) {
                id_score += 1;
            }
        }
        if char_len >= 5 && EN_SUFFIXES.iter().any(|s| word.ends_with(s)) {
            en_score += 1;
        }
        if EN_CONTRACTIONS.iter().any(|c| word.contains(c)) {
            en_score += 1;
        }
    }

    if word_count < 3 {
        return false;
    }
    en_score > 0 && id_score == 0
}

fn find_jp_punctuation(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if matches!(
            ch,
            '。' | '、' | '「' | '」' | '『' | '』' | '・' | '〜' | 'ー'
        ) && !out.contains(ch)
        {
            out.push(ch);
        }
    }
    out
}

struct CompiledGlossaryItem {
    source: String,
    target_re: Regex,
}

pub fn run_qa_sync(
    lines: &[QaLineInput],
    glossary: &[QaGlossaryEntry],
    opts: &QaOptions,
) -> QaRunResult {
    let compiled_glossary: Vec<CompiledGlossaryItem> = if opts.check_gloss {
        glossary
            .iter()
            .filter(|g| !g.source.is_empty() && !g.target.is_empty())
            .filter_map(|g| {
                let pat = format!(
                    r"(?-u:\b){}(?-u:\b)",
                    regex::escape(&g.target)
                );
                RegexBuilder::new(&pat)
                    .case_insensitive(true)
                    .build()
                    .ok()
                    .map(|target_re| CompiledGlossaryItem {
                        source: g.source.clone(),
                        target_re,
                    })
            })
            .collect()
    } else {
        Vec::new()
    };

    let sim_threshold = if opts.sim_threshold > 0.0 {
        opts.sim_threshold
    } else {
        0.7
    };
    let length_threshold = if opts.length_threshold > 0.0 {
        opts.length_threshold
    } else {
        2.5
    };

    let mut counts = QaCounts::default();
    let mut matches = Vec::new();
    let mut buf_a = Vec::with_capacity(128);
    let mut buf_b = Vec::with_capacity(128);

    for l in lines {
        let is_ilustrasi = l.message == EPUB_ILUSTRASI_MARKER
            && l.epub_img_src
                .as_deref()
                .map(|s| !s.is_empty())
                .unwrap_or(false);
        let trans_msg_opt = l.trans_message.as_deref().filter(|s| !s.is_empty());
        let Some(trans_msg_raw_stored) = trans_msg_opt else {
            continue;
        };
        let is_translated = is_ilustrasi
            || (l.is_translated
                && (opts.disable_empty_line_validation || !trans_msg_raw_stored.trim().is_empty()));
        if !is_translated {
            continue;
        }

        let orig_raw_msg = unescape_stored_newlines(&l.message);
        let trans_raw_msg = unescape_stored_newlines(trans_msg_raw_stored);
        let orig_raw_name = unescape_stored_newlines(l.name.as_deref().unwrap_or(""));
        let trans_raw_name = unescape_stored_newlines(l.trans_name.as_deref().unwrap_or(""));

        let mut errors: Vec<String> = Vec::new();

        if opts.check_kana
            && (has_kana_or_kanji(&trans_raw_msg)
                || (!trans_raw_name.is_empty() && has_kana_or_kanji(&trans_raw_name)))
        {
            errors.push("Kana/Kanji Residue".to_string());
            counts.kana += 1;
        }

        if opts.check_untrans_name {
            let orig_name = l.name.as_deref().unwrap_or("").trim();
            if !orig_name.is_empty() && has_kana_or_kanji(orig_name) {
                let trans_name = l.trans_name.as_deref().unwrap_or("").trim();
                if trans_name.is_empty() {
                    errors.push("Name Not Translated".to_string());
                    counts.untrans_name += 1;
                } else if trans_name == orig_name {
                    errors.push("Name Copied (JP)".to_string());
                    counts.untrans_name += 1;
                } else if has_kana_or_kanji(trans_name) {
                    errors.push("Name JP Residue".to_string());
                    counts.untrans_name += 1;
                }
            }
        }

        if opts.check_sim {
            let mut flagged = false;
            if orig_raw_msg.encode_utf16().count() >= 2 || trans_raw_msg.encode_utf16().count() >= 2
            {
                let sim_msg = string_similarity(&orig_raw_msg, &trans_raw_msg, &mut buf_a, &mut buf_b);
                if sim_msg >= sim_threshold {
                    errors.push(format!("Sim: Teks ({}%)", (sim_msg * 100.0).round() as i64));
                    flagged = true;
                }
            }
            if !orig_raw_name.is_empty()
                && !trans_raw_name.is_empty()
                && (orig_raw_name.encode_utf16().count() >= 2
                    || trans_raw_name.encode_utf16().count() >= 2)
            {
                let sim_name =
                    string_similarity(&orig_raw_name, &trans_raw_name, &mut buf_a, &mut buf_b);
                if sim_name >= sim_threshold {
                    errors.push(format!("Sim: Nama ({}%)", (sim_name * 100.0).round() as i64));
                    flagged = true;
                }
            }
            if flagged {
                counts.sim += 1;
            }
        }

        if opts.check_gloss && !compiled_glossary.is_empty() {
            let combined_orig: Cow<'_, str> = if !orig_raw_name.is_empty() {
                Cow::Owned(format!("{}\n{}", orig_raw_name, orig_raw_msg))
            } else {
                orig_raw_msg.clone()
            };
            let combined_trans: Cow<'_, str> = if !trans_raw_name.is_empty() {
                Cow::Owned(format!("{}\n{}", trans_raw_name, trans_raw_msg))
            } else {
                trans_raw_msg.clone()
            };

            let mut missing_terms: Vec<&str> = Vec::new();
            for item in &compiled_glossary {
                if combined_orig.contains(&item.source) && !item.target_re.is_match(&combined_trans)
                {
                    missing_terms.push(&item.source);
                }
            }
            if !missing_terms.is_empty() {
                errors.push(format!("Glossary ({})", missing_terms.join(", ")));
                counts.gloss += 1;
            }
        }

        if opts.check_linebreak {
            let orig_brk = count_linebreaks(&l.message);
            let trans_brk = count_linebreaks(trans_msg_raw_stored);
            if orig_brk != trans_brk {
                errors.push(format!("Linebreak ({}/{})", trans_brk, orig_brk));
                counts.linebreak += 1;
            }
        }

        if opts.check_length {
            let orig_len = orig_raw_msg.chars().count();
            let trans_len = trans_raw_msg.chars().count();
            if orig_len > 0 && trans_len > 0 {
                let ratio = trans_len as f64 / orig_len as f64;
                if ratio > length_threshold {
                    errors.push(format!(
                        "Length {}x ({}/{})",
                        js_to_fixed_1(ratio),
                        trans_len,
                        orig_len
                    ));
                    counts.length += 1;
                }
            }
        }

        if opts.check_language {
            let combined: Cow<'_, str> = if !trans_raw_name.is_empty() {
                Cow::Owned(format!("{} {}", trans_raw_name, trans_raw_msg))
            } else {
                trans_raw_msg.clone()
            };
            if detect_english_fallback(&combined) {
                errors.push("Wrong Language (EN?)".to_string());
                counts.lang += 1;
            }
        }

        if opts.check_punct {
            let combined: Cow<'_, str> = if !trans_raw_name.is_empty() {
                Cow::Owned(format!("{}{}", trans_raw_name, trans_raw_msg))
            } else {
                trans_raw_msg.clone()
            };
            let jp_puncts = find_jp_punctuation(&combined);
            if !jp_puncts.is_empty() {
                errors.push(format!("JP Punct ({})", jp_puncts));
                counts.punct += 1;
            }
        }

        if opts.check_uncertain
            && (trans_raw_name.contains("[?]") || trans_raw_msg.contains("[?]"))
        {
            errors.push("Uncertain [?]".to_string());
            counts.uncertain += 1;
        }

        if !errors.is_empty() {
            matches.push(QaMatchResult {
                num: l.line_num,
                file: l.file.clone(),
                orig_name: l.name.clone(),
                orig_msg: l.message.clone(),
                trans_name: l.trans_name.clone(),
                trans_msg: l.trans_message.clone(),
                errors,
            });
        }
    }

    QaRunResult { matches, counts }
}

#[tauri::command]
pub async fn native_run_qa(
    window: tauri::WebviewWindow,
    lines: Vec<QaLineInput>,
    glossary: Vec<QaGlossaryEntry>,
    options: QaOptions,
) -> Result<QaRunResult, String> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || run_qa_sync(&lines, &glossary, &options))
        .await
        .map_err(|e| format!("Task QA gagal: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_slices_are_sorted_for_binary_search() {
        for w in ID_MARKERS.windows(2) {
            assert!(w[0] < w[1], "ID_MARKERS unsorted: {} >= {}", w[0], w[1]);
        }
        for w in EN_MARKERS.windows(2) {
            assert!(w[0] < w[1], "EN_MARKERS unsorted: {} >= {}", w[0], w[1]);
        }
    }

    #[test]
    fn to_fixed_matches_js_rounding() {
        assert_eq!(js_to_fixed_1(61.0 / 20.0), "3.0");
        assert_eq!(js_to_fixed_1(13.0 / 4.0), "3.3");
        assert_eq!(js_to_fixed_1(2.55), "2.5");
    }

    #[test]
    fn similarity_matches_dice_bigram_formula() {
        let mut a = Vec::new();
        let mut b = Vec::new();
        assert_eq!(string_similarity("hello", "hello", &mut a, &mut b), 1.0);
        assert_eq!(string_similarity("a", "b", &mut a, &mut b), 0.0);
        let sim = string_similarity("night", "nacht", &mut a, &mut b);
        assert!((sim - 0.25).abs() < 1e-9);
    }

    #[test]
    fn qa_detects_all_issue_types() {
        let lines = vec![
            QaLineInput {
                line_num: 1,
                file: "ch1.json".into(),
                name: Some("詩桜".into()),
                message: "鳥白島へようこそ\\n今日はいい天気だ".into(),
                trans_name: Some("詩桜".into()),
                trans_message: Some("Selamat datang di pulau。 [?] こんにちは".into()),
                is_translated: true,
                epub_img_src: None,
            },
            QaLineInput {
                line_num: 2,
                file: "ch1.json".into(),
                name: None,
                message: "おはよう".into(),
                trans_name: None,
                trans_message: Some("The morning sun is very bright today".into()),
                is_translated: true,
                epub_img_src: None,
            },
        ];
        let glossary = vec![QaGlossaryEntry {
            source: "鳥白島".into(),
            target: "Torishirojima".into(),
        }];
        let opts = QaOptions {
            check_kana: true,
            check_sim: true,
            check_gloss: true,
            check_linebreak: true,
            check_length: true,
            check_language: true,
            check_punct: true,
            check_uncertain: true,
            check_untrans_name: true,
            disable_empty_line_validation: false,
            sim_threshold: 0.7,
            length_threshold: 2.5,
        };
        let res = run_qa_sync(&lines, &glossary, &opts);
        assert_eq!(res.matches.len(), 2);
        assert_eq!(res.counts.kana, 1);
        assert_eq!(res.counts.untrans_name, 1);
        assert_eq!(res.counts.gloss, 1);
        assert_eq!(res.counts.linebreak, 1);
        assert_eq!(res.counts.punct, 1);
        assert_eq!(res.counts.uncertain, 1);
        assert_eq!(res.counts.lang, 1);
        assert_eq!(res.counts.length, 1);
    }
}
