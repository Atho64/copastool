//! Native Proofread Search & Bulk Replace engine.
//!
//! Keeps a lightweight synced snapshot of project lines inside Tauri state so
//! every search keystroke and filter toggle runs completely off the UI thread
//! with zero IPC re-serialization of the full project.

use regex::{Captures, NoExpand, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Arc, RwLock};

use crate::ensure_main_window;

const EPUB_ILUSTRASI_MARKER: &str = "[Ilustrasi]";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ProofreadLineInput {
    pub line_num: u64,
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
    pub hidden: bool,
    #[serde(default)]
    pub human_locked: bool,
    #[serde(default)]
    pub epub_img_src: Option<String>,
}

impl ProofreadLineInput {
    #[inline]
    fn is_ilustrasi(&self) -> bool {
        self.message == EPUB_ILUSTRASI_MARKER
            && self
                .epub_img_src
                .as_deref()
                .map(|s| !s.is_empty())
                .unwrap_or(false)
    }

    #[inline]
    fn effective_translated(&self, disable_empty_validation: bool) -> bool {
        if self.is_ilustrasi() {
            return true;
        }
        self.is_translated
            && (disable_empty_validation
                || self
                    .trans_message
                    .as_deref()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false))
    }
}

#[derive(Default)]
struct ProofreadStoreInner {
    disable_empty_validation: bool,
    lines: Vec<ProofreadLineInput>,
}

#[derive(Default)]
pub struct ProofreadState {
    inner: Arc<RwLock<ProofreadStoreInner>>,
}

#[derive(Debug, Deserialize)]
pub struct ProofreadSearchQuery {
    pub query: String,
    pub is_regex: bool,
    pub is_case: bool,
    pub is_exact: bool,
    pub only_trans: bool,
    pub is_jump: bool,
    pub scope: String,
}

#[derive(Debug, Deserialize)]
pub struct ProofreadReplaceQuery {
    pub query: String,
    pub replacement: String,
    pub is_regex: bool,
    pub is_case: bool,
    pub is_exact: bool,
    pub preserve_case: bool,
    pub only_trans: bool,
    pub scope: String,
    pub excluded_line_nums: Vec<u64>,
}

#[derive(Debug, Serialize)]
pub struct ProofreadLinePatch {
    pub line_num: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trans_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trans_message: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ProofreadReplaceResult {
    pub patches: Vec<ProofreadLinePatch>,
    #[serde(rename = "lockedSkipped")]
    pub locked_skipped: usize,
}

const JS_WS_CLASS: &str = r"\t\n\x0B\f\r \u{00A0}\u{FEFF}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}";

/// Rejects constructs whose Rust regex semantics differ from JS, so the
/// frontend falls back to the JS engine instead of returning a wrong result.
fn validate_js_regex_pattern(pattern: &str) -> Result<(), String> {
    let bytes = pattern.as_bytes();
    let mut i = 0usize;
    let mut in_class = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            let Some(&next) = bytes.get(i + 1) else { break };
            if matches!(next, b'p' | b'P') {
                return Err("REGEX_COMPILE_ERROR: Unicode property escapes use JS fallback".into());
            }
            if matches!(next, b'A' | b'z' | b'Z' | b'G' | b'K') {
                return Err("REGEX_COMPILE_ERROR: Rust escape uses JS fallback".into());
            }
            if in_class && matches!(next, b'W' | b'D' | b'S' | b'B') {
                return Err("REGEX_COMPILE_ERROR: negated class escape uses JS fallback".into());
            }
            i += 2;
            continue;
        }
        if in_class {
            if b == b']' {
                in_class = false;
                i += 1;
                continue;
            }
            if (b == b'&' && bytes.get(i + 1) == Some(&b'&'))
                || (b == b'~' && bytes.get(i + 1) == Some(&b'~'))
                || (b == b'-' && bytes.get(i + 1) == Some(&b'-'))
            {
                return Err("REGEX_COMPILE_ERROR: class set syntax uses JS fallback".into());
            }
            i += 1;
            continue;
        }
        if b == b'[' {
            in_class = true;
            i += 1;
            continue;
        }
        if b == b'(' && bytes.get(i + 1) == Some(&b'?') {
            if !matches!(bytes.get(i + 2), Some(b':') | Some(b'=') | Some(b'!') | Some(b'<')) {
                return Err("REGEX_COMPILE_ERROR: Rust group syntax uses JS fallback".into());
            }
        }
        i += 1;
    }
    Ok(())
}

/// Translates the JS regex subset (ASu flags) into Rust regex syntax so common
/// classes/boundaries match the browser fallback.
pub(crate) fn translate_js_regex_pattern(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() + 16);
    let mut chars = pattern.chars();
    let mut in_class = false;
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(next) = chars.next() {
                match next {
                    'b' => {
                        if in_class {
                            out.push_str(r"\x08");
                        } else {
                            out.push_str(r"(?-u:\b)");
                        }
                    }
                    'B' => {
                        if in_class {
                            out.push_str(r"\B");
                        } else {
                            out.push_str(r"(?-u:\B)");
                        }
                    }
                    'w' => {
                        if in_class {
                            out.push_str("A-Za-z0-9_");
                        } else {
                            out.push_str("[A-Za-z0-9_]");
                        }
                    }
                    'W' => {
                        if in_class {
                            out.push_str(r"\W");
                        } else {
                            out.push_str("[^A-Za-z0-9_]");
                        }
                    }
                    'd' => {
                        if in_class {
                            out.push_str("0-9");
                        } else {
                            out.push_str("[0-9]");
                        }
                    }
                    'D' => {
                        if in_class {
                            out.push_str(r"\D");
                        } else {
                            out.push_str("[^0-9]");
                        }
                    }
                    's' => {
                        if in_class {
                            out.push_str(JS_WS_CLASS);
                        } else {
                            out.push('[');
                            out.push_str(JS_WS_CLASS);
                            out.push(']');
                        }
                    }
                    'S' => {
                        if in_class {
                            out.push_str(r"\S");
                        } else {
                            out.push_str("[^");
                            out.push_str(JS_WS_CLASS);
                            out.push(']');
                        }
                    }
                    other => {
                        out.push('\\');
                        out.push(other);
                    }
                }
            } else {
                out.push('\\');
            }
            continue;
        }
        if in_class {
            if ch == ']' {
                in_class = false;
            }
            out.push(ch);
            continue;
        }
        match ch {
            '[' => {
                in_class = true;
                out.push(ch);
            }
            '.' => out.push_str(r"[^\n\r\u{2028}\u{2029}]"),
            _ => out.push(ch),
        }
    }
    out
}

fn pattern_has_word_boundary(query: &str, is_regex: bool, is_exact: bool) -> bool {
    if is_exact {
        return true;
    }
    if !is_regex {
        return false;
    }
    let bytes = query.as_bytes();
    let mut i = 0usize;
    let mut in_class = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            if let Some(&next) = bytes.get(i + 1) {
                if !in_class && matches!(next, b'b' | b'B') {
                    return true;
                }
                i += 2;
                continue;
            }
            break;
        }
        if b == b'[' {
            in_class = true;
        } else if b == b']' {
            in_class = false;
        }
        i += 1;
    }
    false
}

fn lines_have_js_word_fold_chars(lines: &[ProofreadLineInput]) -> bool {
    let has = |s: Option<&str>| {
        s.map(|v| v.contains('\u{017F}') || v.contains('\u{212A}'))
            .unwrap_or(false)
    };
    lines.iter().any(|l| {
        has(Some(l.message.as_str()))
            || has(l.name.as_deref())
            || has(l.trans_message.as_deref())
            || has(l.trans_name.as_deref())
    })
}

fn compile_search_regex(
    query: &str,
    is_regex: bool,
    is_case: bool,
    is_exact: bool,
) -> Result<Regex, String> {
    if is_regex {
        validate_js_regex_pattern(query)?;
    }
    let mut pattern = if is_regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    if is_exact {
        pattern = format!(r"\b(?:{})\b", pattern);
    }
    let translated = translate_js_regex_pattern(&pattern);
    RegexBuilder::new(&translated)
        .case_insensitive(!is_case)
        .build()
        .map_err(|e| format!("REGEX_COMPILE_ERROR: {}", e))
}

/// Expands JS `String.prototype.replace` replacement syntax against `prefix`
/// and `suffix` slices local to the replaced haystack.
fn expand_js_replacement(
    caps: &Captures<'_>,
    rep: &str,
    prefix: &str,
    suffix: &str,
    has_named: bool,
) -> String {
    if !rep.contains('$') {
        return rep.to_string();
    }
    let mut out = String::with_capacity(rep.len());
    let bytes = rep.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'$' => {
                    out.push('$');
                    i += 2;
                    continue;
                }
                b'&' => {
                    out.push_str(caps.get(0).map(|m| m.as_str()).unwrap_or(""));
                    i += 2;
                    continue;
                }
                b'`' => {
                    out.push_str(prefix);
                    i += 2;
                    continue;
                }
                b'\'' => {
                    out.push_str(suffix);
                    i += 2;
                    continue;
                }
                b'<' if has_named => {
                    if let Some(close_rel) = rep[i + 2..].find('>') {
                        let name = &rep[i + 2..i + 2 + close_rel];
                        if let Some(m) = caps.name(name) {
                            out.push_str(m.as_str());
                        }
                        i = i + 2 + close_rel + 1;
                        continue;
                    }
                }
                b'0'..=b'9' => {
                    let d1 = bytes[i + 1];
                    let d2 = bytes.get(i + 2).copied().filter(|b| b.is_ascii_digit());
                    let mut handled = false;
                    if let Some(d2) = d2 {
                        let two = (d1 - b'0') as usize * 10 + (d2 - b'0') as usize;
                        if two >= 1 && two < caps.len() {
                            if let Some(m) = caps.get(two) {
                                out.push_str(m.as_str());
                            }
                            i += 3;
                            handled = true;
                        } else if (b'1'..=b'9').contains(&d1) {
                            let first = (d1 - b'0') as usize;
                            if first < caps.len() {
                                if let Some(m) = caps.get(first) {
                                    out.push_str(m.as_str());
                                }
                                out.push(d2 as char);
                                i += 3;
                                handled = true;
                            }
                        }
                    } else if (b'1'..=b'9').contains(&d1) {
                        let first = (d1 - b'0') as usize;
                        if first < caps.len() {
                            if let Some(m) = caps.get(first) {
                                out.push_str(m.as_str());
                            }
                            i += 2;
                            handled = true;
                        }
                    }
                    if handled {
                        continue;
                    }
                }
                _ => {}
            }
        }
        let ch = rep[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn apply_preserve_case(matched: &str, replaced: &str) -> String {
    let upper = matched.to_uppercase();
    let lower = matched.to_lowercase();
    if matched == upper && matched != lower {
        return replaced.to_uppercase();
    }
    if let Some(first) = matched.chars().next() {
        let f_upper: String = first.to_uppercase().collect();
        let f_lower: String = first.to_lowercase().collect();
        let f_str = first.to_string();
        if f_str == f_upper && f_str != f_lower {
            let mut chars = replaced.chars();
            return match chars.next() {
                Some(c) => {
                    let head: String = c.to_uppercase().collect();
                    let tail = chars.as_str().to_lowercase();
                    format!("{}{}", head, tail)
                }
                None => String::new(),
            };
        }
    }
    replaced.to_lowercase()
}

/// JS global replace semantics: an empty match is also emitted after a
/// non-empty match ending at the haystack boundary, which regex::replace_all
/// skips.
fn js_replace_all<F>(original: &str, regex: &Regex, mut repl: F) -> String
where
    F: FnMut(&Captures<'_>) -> String,
{
    if !regex.is_match("") {
        return regex.replace_all(original, |caps: &Captures<'_>| repl(&caps)).into_owned();
    }
    let mut out = String::with_capacity(original.len());
    let mut search_from = 0usize;
    let mut last_end = 0usize;
    loop {
        let Some(caps) = regex.captures_at(original, search_from) else { break; };
        let Some(m) = caps.get(0) else { break; };
        out.push_str(&original[last_end..m.start()]);
        out.push_str(&repl(&caps));
        last_end = m.end();
        if m.start() == m.end() {
            if m.end() >= original.len() {
                break;
            }
            let mut next = m.end() + 1;
            while next < original.len() && !original.is_char_boundary(next) {
                next += 1;
            }
            search_from = next;
        } else {
            search_from = m.end();
        }
    }
    out.push_str(&original[last_end..]);
    out
}

fn replace_text(original: &str, regex: &Regex, rep: &str, is_regex: bool, preserve_case: bool) -> String {
    let has_named = regex.capture_names().skip(1).any(|n| n.is_some());
    if !preserve_case {
        if !is_regex && !rep.contains('$') && !regex.is_match("") {
            return regex.replace_all(original, NoExpand(rep)).into_owned();
        }
        return js_replace_all(original, regex, |caps| {
            let Some(m) = caps.get(0) else { return String::new(); };
            let prefix = &original[..m.start()];
            let suffix = &original[m.end()..];
            expand_js_replacement(caps, rep, prefix, suffix, has_named)
        });
    }

    js_replace_all(original, regex, |caps| {
        let matched = caps.get(0).map(|m| m.as_str()).unwrap_or("");
        let replaced_text = if !is_regex {
            expand_js_replacement(caps, rep, "", "", has_named)
        } else if let Some(inner) = regex.captures(matched) {
            let Some(im) = inner.get(0) else { return matched.to_string(); };
            let prefix = &matched[..im.start()];
            let suffix = &matched[im.end()..];
            let expanded = expand_js_replacement(&inner, rep, prefix, suffix, has_named);
            let mut out = String::with_capacity(prefix.len() + expanded.len() + suffix.len());
            out.push_str(prefix);
            out.push_str(&expanded);
            out.push_str(suffix);
            out
        } else {
            matched.to_string()
        };
        let mut replaced = replaced_text;
        if replaced == matched && rep != matched {
            replaced = rep.to_string();
        }
        apply_preserve_case(matched, &replaced)
    })
}

/// Pure proofread search over a line slice.
pub fn search_lines(
    lines: &[ProofreadLineInput],
    disable_empty_validation: bool,
    q: &ProofreadSearchQuery,
) -> Result<Vec<u64>, String> {
    let compiled = if !q.query.is_empty() {
        if !q.is_case
            && pattern_has_word_boundary(&q.query, q.is_regex, q.is_exact)
            && lines_have_js_word_fold_chars(lines)
        {
            return Err("REGEX_COMPILE_ERROR: JS Unicode word boundary uses JS fallback".into());
        }
        Some(compile_search_regex(&q.query, q.is_regex, q.is_case, q.is_exact)?)
    } else {
        None
    };

    let search_orig_msg = !q.only_trans && (q.scope == "all" || q.scope == "message");
    let search_trans_msg = q.only_trans && (q.scope == "all" || q.scope == "message");
    let search_orig_name = !q.only_trans && (q.scope == "all" || q.scope == "name");
    let search_trans_name = q.only_trans && (q.scope == "all" || q.scope == "name");

    let mut matched_nums = Vec::new();
    for line in lines {
        if line.hidden || line.is_ilustrasi() {
            continue;
        }
        let is_trans = line.effective_translated(disable_empty_validation);
        if q.only_trans && !is_trans {
            continue;
        }

        if let Some(ref re) = compiled {
            let d_name = line.name.as_deref().unwrap_or("");
            let f_name = if is_trans {
                let trimmed = line.trans_name.as_deref().unwrap_or("").trim();
                if !trimmed.is_empty() {
                    Some(trimmed)
                } else {
                    line.name.as_deref()
                }
            } else {
                None
            };

            let mut hit = false;
            if !hit && search_orig_msg && !line.message.is_empty() && re.is_match(&line.message) {
                hit = true;
            }
            if !hit && search_trans_msg {
                if let Some(ref tm) = line.trans_message {
                    if !tm.is_empty() && re.is_match(tm) {
                        hit = true;
                    }
                }
            }
            if !hit && search_orig_name {
                if q.is_jump {
                    let s = format!("{}. {}", line.line_num, d_name);
                    if re.is_match(&s) {
                        hit = true;
                    }
                } else if !d_name.is_empty() && re.is_match(d_name) {
                    hit = true;
                }
            }
            if !hit && search_trans_name {
                if q.is_jump {
                    let s = format!("{}. {}", line.line_num, f_name.unwrap_or(d_name));
                    if re.is_match(&s) {
                        hit = true;
                    }
                } else if let Some(fn_str) = f_name {
                    if !fn_str.is_empty() && re.is_match(fn_str) {
                        hit = true;
                    }
                }
            }

            if !hit {
                continue;
            }
        }

        matched_nums.push(line.line_num);
    }

    Ok(matched_nums)
}

fn replace_query_matches(
    line: &ProofreadLineInput,
    re: &Regex,
    disable_empty_validation: bool,
    q: &ProofreadReplaceQuery,
) -> bool {
    let scope_msg = q.scope == "all" || q.scope == "message";
    let scope_name = q.scope == "all" || q.scope == "name";

    if q.only_trans {
        if !line.effective_translated(disable_empty_validation) {
            return false;
        }
        if scope_msg {
            if let Some(tm) = line.trans_message.as_deref() {
                if !tm.is_empty() && re.is_match(tm) {
                    return true;
                }
            }
        }
        if scope_name {
            if let Some(tn) = line.trans_name.as_deref() {
                if !tn.is_empty() && re.is_match(tn) {
                    return true;
                }
            }
        }
        return false;
    }

    if scope_msg && !line.message.is_empty() && re.is_match(&line.message) {
        return true;
    }
    if scope_name {
        if let Some(nm) = line.name.as_deref() {
            if !nm.is_empty() && re.is_match(nm) {
                return true;
            }
        }
    }
    false
}

/// Pure proofread replace-all over a mutable line slice.
pub fn replace_lines(
    lines: &mut [ProofreadLineInput],
    disable_empty_validation: bool,
    q: &ProofreadReplaceQuery,
) -> Result<ProofreadReplaceResult, String> {
    if !q.is_case
        && pattern_has_word_boundary(&q.query, q.is_regex, q.is_exact)
        && lines_have_js_word_fold_chars(lines)
    {
        return Err("REGEX_COMPILE_ERROR: JS Unicode word boundary uses JS fallback".into());
    }
    let re = compile_search_regex(&q.query, q.is_regex, q.is_case, q.is_exact)?;
    let excluded: HashSet<u64> = q.excluded_line_nums.iter().copied().collect();

    let mut patches = Vec::new();
    let mut locked_skipped = 0usize;
    for line in lines.iter_mut() {
        if line.is_ilustrasi() || excluded.contains(&line.line_num) {
            continue;
        }
        if line.human_locked {
            if replace_query_matches(line, &re, disable_empty_validation, q) {
                locked_skipped += 1;
            }
            continue;
        }
        if q.only_trans {
            if !line.effective_translated(disable_empty_validation) {
                continue;
            }
            let mut patch = ProofreadLinePatch {
                line_num: line.line_num,
                name: None,
                message: None,
                trans_name: None,
                trans_message: None,
            };
            let mut changed = false;
            if q.scope == "all" || q.scope == "message" {
                if let Some(ref tm) = line.trans_message {
                    if !tm.is_empty() && re.is_match(tm) {
                        let next = replace_text(tm, &re, &q.replacement, q.is_regex, q.preserve_case);
                        line.trans_message = Some(next.clone());
                        patch.trans_message = Some(next);
                        changed = true;
                    }
                }
            }
            if q.scope == "all" || q.scope == "name" {
                if let Some(ref tn) = line.trans_name {
                    if !tn.is_empty() && re.is_match(tn) {
                        let next = replace_text(tn, &re, &q.replacement, q.is_regex, q.preserve_case);
                        line.trans_name = Some(next.clone());
                        patch.trans_name = Some(next);
                        changed = true;
                    }
                }
            }
            if changed {
                patches.push(patch);
            }
        } else {
            let mut patch = ProofreadLinePatch {
                line_num: line.line_num,
                name: None,
                message: None,
                trans_name: None,
                trans_message: None,
            };
            let mut changed = false;
            if (q.scope == "all" || q.scope == "message") && !line.message.is_empty() && re.is_match(&line.message) {
                let next = replace_text(&line.message, &re, &q.replacement, q.is_regex, q.preserve_case);
                line.message = next.clone();
                patch.message = Some(next);
                changed = true;
            }
            if q.scope == "all" || q.scope == "name" {
                if let Some(ref nm) = line.name {
                    if !nm.is_empty() && re.is_match(nm) {
                        let next = replace_text(nm, &re, &q.replacement, q.is_regex, q.preserve_case);
                        line.name = Some(next.clone());
                        patch.name = Some(next);
                        changed = true;
                    }
                }
            }
            if changed {
                patches.push(patch);
            }
        }
    }

    Ok(ProofreadReplaceResult {
        patches,
        locked_skipped,
    })
}

impl ProofreadStoreInner {
    fn search(&self, q: &ProofreadSearchQuery) -> Result<Vec<u64>, String> {
        search_lines(&self.lines, self.disable_empty_validation, q)
    }

    fn replace_all(&mut self, q: &ProofreadReplaceQuery) -> Result<ProofreadReplaceResult, String> {
        replace_lines(&mut self.lines, self.disable_empty_validation, q)
    }
}

#[tauri::command]
pub async fn native_proofread_sync(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ProofreadState>,
    lines: Vec<ProofreadLineInput>,
    disable_empty_validation: bool,
) -> Result<usize, String> {
    ensure_main_window(&window)?;
    let inner = state.inner.clone();
    tokio::task::spawn_blocking(move || {
        let mut guard = inner.write().map_err(|e| e.to_string())?;
        guard.disable_empty_validation = disable_empty_validation;
        guard.lines = lines;
        Ok(guard.lines.len())
    })
    .await
    .map_err(|e| format!("Task sinkronisasi proofread gagal: {}", e))?
}

#[tauri::command]
pub async fn native_proofread_search(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ProofreadState>,
    query: ProofreadSearchQuery,
) -> Result<Vec<u64>, String> {
    ensure_main_window(&window)?;
    let inner = state.inner.clone();
    tokio::task::spawn_blocking(move || {
        let guard = inner.read().map_err(|e| e.to_string())?;
        guard.search(&query)
    })
    .await
    .map_err(|e| format!("Task pencarian proofread gagal: {}", e))?
}

#[tauri::command]
pub async fn native_proofread_replace_all(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ProofreadState>,
    query: ProofreadReplaceQuery,
) -> Result<ProofreadReplaceResult, String> {
    ensure_main_window(&window)?;
    let inner = state.inner.clone();
    tokio::task::spawn_blocking(move || {
        let mut guard = inner.write().map_err(|e| e.to_string())?;
        guard.replace_all(&query)
    })
    .await
    .map_err(|e| format!("Task replace all proofread gagal: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_and_replace_with_preserve_case() {
        let mut store = ProofreadStoreInner {
            disable_empty_validation: false,
            lines: vec![
                ProofreadLineInput {
                    line_num: 1,
                    name: Some("Shio".into()),
                    message: "おはよう".into(),
                    trans_name: Some("Shio".into()),
                    trans_message: Some("Halo dunia! HALO lagi, halo.".into()),
                    is_translated: true,
                    hidden: false,
                    human_locked: false,
                    epub_img_src: None,
                },
                ProofreadLineInput {
                    line_num: 2,
                    name: None,
                    message: "テスト".into(),
                    trans_name: None,
                    trans_message: Some("Halo tersembunyi".into()),
                    is_translated: true,
                    hidden: true,
                    human_locked: false,
                    epub_img_src: None,
                },
            ],
        };

        let found = store
            .search(&ProofreadSearchQuery {
                query: "halo".into(),
                is_regex: false,
                is_case: false,
                is_exact: true,
                only_trans: true,
                is_jump: false,
                scope: "message".into(),
            })
            .unwrap();
        assert_eq!(found, vec![1]);

        let patches = store
            .replace_all(&ProofreadReplaceQuery {
                query: "halo".into(),
                replacement: "hai".into(),
                is_regex: false,
                is_case: false,
                is_exact: true,
                preserve_case: true,
                only_trans: true,
                scope: "message".into(),
                excluded_line_nums: vec![2],
            })
            .unwrap();
        assert_eq!(patches.patches.len(), 1);
        assert_eq!(
            patches.patches[0].trans_message.as_deref(),
            Some("Hai dunia! HAI lagi, hai.")
        );
    }

    #[test]
    fn replace_all_skips_human_locked_lines() {
        let mut lines = vec![
            ProofreadLineInput {
                line_num: 1,
                name: None,
                message: "テスト".into(),
                trans_name: None,
                trans_message: Some("Halo terkunci".into()),
                is_translated: true,
                hidden: false,
                human_locked: true,
                epub_img_src: None,
            },
            ProofreadLineInput {
                line_num: 2,
                name: None,
                message: "テスト".into(),
                trans_name: None,
                trans_message: Some("Halo normal".into()),
                is_translated: true,
                hidden: false,
                human_locked: false,
                epub_img_src: None,
            },
            ProofreadLineInput {
                line_num: 3,
                name: None,
                message: "テスト".into(),
                trans_name: None,
                trans_message: Some("Tidak cocok".into()),
                is_translated: true,
                hidden: false,
                human_locked: true,
                epub_img_src: None,
            },
        ];

        let result = replace_lines(
            &mut lines,
            false,
            &ProofreadReplaceQuery {
                query: "halo".into(),
                replacement: "hai".into(),
                is_regex: false,
                is_case: false,
                is_exact: false,
                preserve_case: false,
                only_trans: true,
                scope: "message".into(),
                excluded_line_nums: vec![],
            },
        )
        .unwrap();

        assert_eq!(result.locked_skipped, 1);
        assert_eq!(result.patches.len(), 1);
        assert_eq!(result.patches[0].line_num, 2);
        assert_eq!(lines[0].trans_message.as_deref(), Some("Halo terkunci"));
        assert_eq!(lines[1].trans_message.as_deref(), Some("hai normal"));
        assert_eq!(lines[2].trans_message.as_deref(), Some("Tidak cocok"));
    }

    #[test]
    fn replace_preserve_case_prefix_suffix_and_zero_length() {
        let mut lines = vec![ProofreadLineInput {
            line_num: 1,
            name: None,
            message: String::new(),
            trans_name: None,
            trans_message: Some("xfoo".into()),
            is_translated: true,
            hidden: false,
            human_locked: false,
            epub_img_src: None,
        }];
        let res = replace_lines(
            &mut lines,
            false,
            &ProofreadReplaceQuery {
                query: "foo".into(),
                replacement: "$'".into(),
                is_regex: false,
                is_case: false,
                is_exact: false,
                preserve_case: true,
                only_trans: true,
                scope: "message".into(),
                excluded_line_nums: vec![],
            },
        )
        .unwrap();
        assert_eq!(res.patches.len(), 1);
        assert_eq!(lines[0].trans_message.as_deref(), Some("x"));

        let mut lines2 = vec![ProofreadLineInput {
            line_num: 2,
            name: None,
            message: String::new(),
            trans_name: None,
            trans_message: Some("ab".into()),
            is_translated: true,
            hidden: false,
            human_locked: false,
            epub_img_src: None,
        }];
        replace_lines(
            &mut lines2,
            false,
            &ProofreadReplaceQuery {
                query: "x*".into(),
                replacement: "-".into(),
                is_regex: true,
                is_case: false,
                is_exact: false,
                preserve_case: false,
                only_trans: true,
                scope: "message".into(),
                excluded_line_nums: vec![],
            },
        )
        .unwrap();
        assert_eq!(lines2[0].trans_message.as_deref(), Some("-a-b-"));
    }
}
