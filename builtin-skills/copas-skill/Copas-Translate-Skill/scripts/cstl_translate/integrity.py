"""Check structural tokens before committing translated or reviewed messages."""
from __future__ import annotations

import re
from collections import Counter


TAG = re.compile(r"</?[A-Za-z][^<>\r\n]*>")
TOKEN = re.compile(
    r"</?[A-Za-z][^<>\r\n]*>"
    r"|\{[^{}\r\n]+\}"
    r"|%(?:\d+\$)?[-+#0]*\d*(?:\.\d+)?[sdifuxXocgeEG](?![A-Za-z])|%%"
    r"|\\[A-Za-z]+\[[^\]\r\n]*\]"
    r"|\\[nrt]|\\[!.$|^<>]"
)

# Ruby / furigana patterns across Japanese VN engines, EPUB, and Aozora/Narou text.
# Carefully excludes bare [r] (Kirikiri/KAG line break) and format specs like {0:d}.
RUBY_TAG = re.compile(
    r"</?(?:ruby|rt|rb|rp)(?:\s[^<>\r\n]*)?>"
    r"|<r(?:\s+[^<>\r\n]*(?:text|rt|ruby|rb)\s*=|\s*=)[^<>\r\n]*>"
    r"|<R[^\s<>/][^<>\r\n]*>"
    r"|</[rR]>",
    re.I,
)
RUBY_BRACE = re.compile(
    r"\{(?:/?(?:rb|rt|rp|ruby)(?:=[^}\r\n]*)?"
    r"|[^{}\r\n]+[/|;][^{}\r\n]+"
    r"|[^{}\r\n]*[^\x00-\x7f][^{}\r\n]*:[^{}\r\n]+"
    r"|[^{}\r\n]+:[^{}\r\n]*(?:[^\x00-\x7f]|[A-Za-z]{2,})[^{}\r\n]*)\}",
    re.I,
)
RUBY_BSLASH = re.compile(
    r"\\(?:ruby|rb|r)\[[^\]\r\n]*[,/|;:][^\]\r\n]*\]"
    r"|\\r<[^<>\r\n]*[,/|;:][^<>\r\n]*>",
    re.I,
)
RUBY_BRACKET = re.compile(
    r"\[(?:/?(?:ruby|rb|rt|rp)(?:[\s=][^\]\r\n]*)?"
    r"|r\s+(?:text|rt|ruby|rb)\s*=[^\]\r\n]*"
    r"|[^\[\],\r\n]+,\s*\d+"
    r"|[^\[\]'\r\n]+'[^\[\]'\r\n]+"
    r"|[^\[\]\r\n]*[^\x00-\x7f][^\[\]\r\n]*/[^\[\]\r\n]+"
    r"|[^\[\]\r\n]+/[^\[\]\r\n]*[^\x00-\x7f][^\[\]\r\n]*)\]",
    re.I,
)
RUBY_CIRCUS = re.compile(r"｛[^｛｝／\r\n]+／[^｛｝／\r\n]+｝")
RUBY_NEXAS = re.compile(r"@r[^@\r\n]+@[^@\r\n]+@")
RUBY_SIGLUS_SSU = re.compile(r'ruby\((?:"[^"\r\n]+"|\'[^\'\r\n]+\')\)[^\r\n]+?ruby(?!\()')
RUBY_LUCA = re.compile(r"\$\[[^\]\r\n]+\$/[^\]\r\n]+\$\]")
RUBY_ANGLE = re.compile(
    r"[｜|]?[^《》\r\n]{1,30}《[^《》\r\n]+》"
    r"|〈[^〈〉\r\n]+[｜|/][^〈〉\r\n]+〉"
    r"|≪[^≪≫\r\n]+≫"
    r"|＜[^＜＞\r\n]+/[^＜＞\r\n]+＞"
)
RUBY_CALL = re.compile(r"[@$#]r\([^)\r\n]+,[^)\r\n]+\)", re.I)

RUBY_PATTERNS: dict[str, re.Pattern] = {
    "html_ruby": RUBY_TAG,
    "bracket_ruby": RUBY_BRACKET,
    "brace_ruby": RUBY_BRACE,
    "backslash_ruby": RUBY_BSLASH,
    "circus_ruby": RUBY_CIRCUS,
    "nexas_ruby": RUBY_NEXAS,
    "siglus_ssu_ruby": RUBY_SIGLUS_SSU,
    "luca_ruby": RUBY_LUCA,
    "aozora_angle_ruby": RUBY_ANGLE,
    "call_ruby": RUBY_CALL,
}


def detect_ruby_formats(text: str) -> list[str]:
    """Return ruby format family names detected in text (empty if none)."""
    if not text:
        return []
    return [name for name, rx in RUBY_PATTERNS.items() if rx.search(text)]


def has_ruby_markup(text: str) -> bool:
    return bool(detect_ruby_formats(text))


def is_ruby_token(tok: str) -> bool:
    return bool(RUBY_TAG.fullmatch(tok) or RUBY_BRACE.fullmatch(tok) or RUBY_BSLASH.fullmatch(tok))


def _unbalanced_ruby_tags(text: str) -> list[str]:
    counts: Counter[str] = Counter()
    for raw in RUBY_TAG.findall(text):
        closing = raw.startswith("</")
        if re.match(r"^<R[^\s<>/]", raw):
            name = "r"
        else:
            name = re.match(r"</?([A-Za-z]+)", raw).group(1).lower()
        counts[name] += -1 if closing else 1
    return sorted(k for k, v in counts.items() if v != 0)


def normalize_message(text: str) -> str:
    return text.replace("\r\n", "\\n").replace("\n", "\\n").replace("<br>", "\\n")


def message_issues(source: str, translated: str, allow_tag_mismatch: bool = False) -> list[dict]:
    source = normalize_message(source)
    translated = normalize_message(translated)
    issues = []
    src_has_ruby = has_ruby_markup(source)
    if allow_tag_mismatch:
        src_toks = [t for t in TOKEN.findall(source) if not TAG.fullmatch(t)]
        dst_toks = [t for t in TOKEN.findall(translated) if not TAG.fullmatch(t)]
    else:
        src_toks = TOKEN.findall(source)
        dst_toks = TOKEN.findall(translated)
    if src_has_ruby:
        src_toks = [t for t in src_toks if not is_ruby_token(t)]
        dst_toks = [t for t in dst_toks if not is_ruby_token(t)]
    src_tokens = Counter(src_toks)
    dst_tokens = Counter(dst_toks)
    if src_tokens != dst_tokens:
        issues.append({"kind": "structural_tokens", "missing": list((src_tokens - dst_tokens).elements()),
                       "added": list((dst_tokens - src_tokens).elements())})
    if not allow_tag_mismatch:
        src_tags = TAG.findall(source)
        dst_tags = TAG.findall(translated)
        if src_has_ruby:
            src_tags = [t for t in src_tags if not RUBY_TAG.fullmatch(t)]
            dst_tags = [t for t in dst_tags if not RUBY_TAG.fullmatch(t)]
        if src_tags != dst_tags:
            issues.append({"kind": "markup_order", "detail": "markup tag order changed"})
        if src_has_ruby:
            bad_ruby = _unbalanced_ruby_tags(translated)
            if bad_ruby:
                issues.append({"kind": "ruby_unbalanced", "detail": f"unbalanced ruby tag(s): {', '.join(bad_ruby)}"})
    trailing = re.search(r"[ \t]+$", source)
    dst_trailing = re.search(r"[ \t]+$", translated)
    if trailing and (dst_trailing.group() if dst_trailing else "") != trailing.group():
        issues.append({"kind": "trailing_space", "detail": "source trailing whitespace was not preserved"})
    return issues


def check_message(
    source: str,
    translated,
    line_num,
    allow_empty: bool = False,
    allow_tag_mismatch: bool = False,
) -> None:
    if not isinstance(translated, str):
        raise ValueError(f"message on line {line_num} must be a string")
    if source.strip() and not translated.strip() and not allow_empty:
        raise ValueError(f"empty translation on line {line_num}")
    issues = message_issues(source, translated, allow_tag_mismatch=allow_tag_mismatch)
    if issues:
        raise ValueError(f"message integrity failed on line {line_num}: {issues}")


def expected_lines(expected_batch) -> list[dict]:
    lines = expected_batch.get("lines") if isinstance(expected_batch, dict) else expected_batch
    if not isinstance(lines, list) or any(not isinstance(line, dict) for line in lines):
        raise ValueError("expected batch must contain a lines array")
    nums = [line.get("line_num") for line in lines]
    if any(type(num) is not int for num in nums) or len(set(nums)) != len(nums):
        raise ValueError("expected batch must contain unique integer line numbers")
    return lines


def check_snapshot(current: dict | None, source: dict, translation: bool = False) -> None:
    keys = ["file", "name", "message"]
    if translation:
        keys += [key for key in ("trans_message", "trans_name", "is_translated") if key in source]
    if current is None or any(current.get(key) != source.get(key) for key in keys):
        raise ValueError(f"line {source['line_num']} changed since the batch was read; read a fresh batch")
