"""Verify CopasTool project translations against structural tokens and the locked glossary."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

from . import langpair, state
from .cstl_io import ensure_cstl, load_cstl
from .helpers import has_cjk, latin_boundary_search, normalize_apostrophes
from .integrity import message_issues

TITLES = {
    "lieutenant", "lt", "commander", "cmdr", "captain", "capt", "ensign", "doctor", "dr", "mr", "mrs", "ms",
    "miss", "admiral", "counselor", "counsellor", "chief", "elder", "hunter", "sir", "lady", "lord",
    "professor", "prof", "sergeant", "major", "colonel", "general", "cadet", "nurse", "ambassador",
    "president", "senator", "father", "mother", "brother", "sister", "master", "mistress", "minister",
    "chancellor", "governor", "director", "agent", "specialist",
}
_TAGS = re.compile(r"</?[ib]>")
_AUX_NEXT = re.compile(
    r"\s+(?:you|we|i|they|he|she|it|your|our|this|that|there|the|a|an|not|anyone|someone|everyone)\b",
    re.I,
)


def load_locked(path: str) -> dict:
    if not path:
        return {"characters": [], "terms": []}
    with open(path, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def normalize_apo(s: str) -> str:
    return normalize_apostrophes(s)


def _title_words(locked: dict) -> set[str]:
    extra = {
        normalize_apostrophes(str(t.get("src") or "")).lower().rstrip(".")
        for t in locked.get("terms", [])
        if t.get("src") and str(t.get("category", "")).lower() in ("rank", "title", "role")
    }
    return TITLES | {w for w in extra if " " not in w}


def _core_name(name: str, titles: set[str]) -> str:
    toks = name.split()
    while len(toks) > 1 and toks[0].lower().rstrip(".") in titles:
        toks = toks[1:]
    core = " ".join(toks)
    if " of " in core:
        core = core.split(" of ", 1)[0]
    return core


def _name_in_source(name: str, src: str) -> bool:
    if has_cjk(name):
        return name in src
    h = normalize_apostrophes(src)
    t = normalize_apostrophes(name)
    for m in re.finditer(rf"(?<![A-Za-z]){re.escape(t)}(?![A-Za-z])", h):
        if " " not in t and _AUX_NEXT.match(h, m.end()) and (m.start() == 0 or h[:m.start()].rstrip()[-1:] in ".!?\"“‘—("):
            continue
        return True
    return False


def _match_token(token: str, text: str) -> bool:
    if not token or not text:
        return False
    if has_cjk(token):
        return token in text
    return latin_boundary_search(token, text, ignore_case=True) is not None


def _split_speaker_parts(name: str) -> list[str]:
    return [p.strip() for p in re.split(r"\s*(?:[&＆]|,(?!\s*(?:Jr|Sr|II|III)\b))\s*", name) if p.strip()]


def _build_speaker_maps(chars: list[dict]) -> tuple[dict[str, str], dict[str, tuple[str, list[str]]]]:
    """Return (exact_canonical_map, alias_only_map) keyed by normalized lowercase speaker name."""
    exact: dict[str, str] = {}
    alias_map: dict[str, tuple[str, list[str]]] = {}
    for ch in chars:
        src = str(ch.get("canonical") or ch.get("src") or "").strip()
        render = src if ch.get("keep_source") else str(ch.get("render") or ch.get("dst") or "").strip()
        if not src or not render:
            continue
        exact[normalize_apo(src).lower()] = render
    for ch in chars:
        src = str(ch.get("canonical") or ch.get("src") or "").strip()
        render = src if ch.get("keep_source") else str(ch.get("render") or ch.get("dst") or "").strip()
        if not src or not render:
            continue
        tokens = [tok for tok in render.split() if len(tok) >= 2]
        for al in ch.get("aliases") or []:
            al_s = str(al).strip()
            key = normalize_apo(al_s).lower()
            if al_s and key not in exact:
                alias_map.setdefault(key, (render, tokens))
    return exact, alias_map


def verify(cstl_path: str, locked_path: str = "") -> list[dict]:
    data = ensure_cstl(load_cstl(cstl_path))
    locked = load_locked(locked_path)
    dec = state.load(cstl_path)
    exc = state.token_exceptions(dec)
    tc = langpair.lang_code(data.get("target_lang") or "Indonesian")
    latin_target = tc in langpair.LATIN_TARGETS
    titles = _title_words(locked)

    issues: list[dict] = []
    chars = locked.get("characters", [])
    terms = locked.get("terms", [])
    spk_exact, spk_alias = _build_speaker_maps(chars)

    for ln in data.get("lines", []):
        if ln.get("_hidden"):
            continue
        msg = ln.get("message") or ""
        tmsg = ln.get("trans_message") or ""
        sname = (ln.get("name") or "").strip()
        tname = (ln.get("trans_name") or "").strip()
        is_t = bool(ln.get("is_translated"))
        num = ln.get("line_num")

        if is_t and not tmsg.strip() and msg.strip():
            issues.append({"line_num": num, "kind": "empty_translation", "detail": "is_translated but trans_message empty"})
        if is_t and latin_target and tmsg and langpair.KANA.search(tmsg):
            issues.append({"line_num": num, "kind": "kana_residue", "detail": "kana left in translation"})
        if not is_t or not tmsg.strip():
            continue

        allow_exc = num is not None and int(num) in exc
        for issue in message_issues(msg, tmsg, allow_tag_mismatch=allow_exc):
            issues.append({"line_num": num, **issue})

        msg_plain = _TAGS.sub("", msg)
        tmsg_plain = _TAGS.sub("", tmsg)

        # Exact-form speaker check for single and grouped '&' speakers.
        if sname and tname:
            s_parts = _split_speaker_parts(sname)
            t_parts = _split_speaker_parts(tname)
            pairs = list(zip(s_parts, t_parts)) if len(s_parts) == len(t_parts) else [(sname, tname)]
            for sp_src, sp_tgt in pairs:
                s_key = normalize_apo(sp_src).lower()
                t_norm = normalize_apo(sp_tgt).lower()
                if s_key in spk_exact:
                    exp_render = spk_exact[s_key]
                    if t_norm != normalize_apo(exp_render).lower():
                        issues.append({
                            "line_num": num,
                            "kind": "speaker_not_preserved",
                            "name": sp_src,
                            "render": exp_render,
                            "detail": f"speaker '{sp_src}' translated as '{sp_tgt}', expected exact form '{exp_render}'",
                        })
                elif s_key in spk_alias:
                    exp_render, parts_ok = spk_alias[s_key]
                    allowed = {normalize_apo(exp_render).lower()} | {normalize_apo(p).lower() for p in parts_ok}
                    if t_norm not in allowed:
                        issues.append({
                            "line_num": num,
                            "kind": "speaker_not_preserved",
                            "name": sp_src,
                            "render": exp_render,
                            "detail": f"speaker '{sp_src}' translated as '{sp_tgt}', expected '{exp_render}' (or matching name part)",
                        })

        for ch in chars:
            src = str(ch.get("canonical") or ch.get("src") or "").strip()
            render = src if ch.get("keep_source") else str(ch.get("render") or ch.get("dst") or "").strip()
            aliases = [str(a).strip() for a in (ch.get("aliases") or []) if str(a).strip()]
            candidates = [c for c in [src] + aliases if c]
            if not src or not render:
                continue
            if normalize_apo(render) == normalize_apo(src) and has_cjk(src):
                continue
            hit = any(_match_token(c, msg_plain) and _name_in_source(c, msg_plain) for c in candidates)
            if hit:
                core = _core_name(render, titles)
                if not _match_token(render, tmsg_plain) and (core == render or not _match_token(core, tmsg_plain)):
                    issues.append({
                        "line_num": num,
                        "kind": "name_not_preserved",
                        "name": src,
                        "render": render,
                        "detail": f"source has '{src}' but translation missing '{render}'",
                    })

        # Catch wrong term translations on CJK->Latin as well as leaked raw source terms.
        for t in terms:
            if t.get("optional"):
                continue
            src = str(t.get("src") or "").strip()
            dst = str(t.get("dst") or "").strip()
            if not src or t.get("keep_source") or not dst or normalize_apo(dst).lower() == normalize_apo(src).lower():
                continue
            dst_alts = [dst] + [str(a).strip() for a in (t.get("aliases") or []) if str(a).strip()]
            if _match_token(src, msg_plain) and not any(_match_token(d, tmsg_plain) for d in dst_alts):
                issues.append({
                    "line_num": num,
                    "kind": "term_not_preserved",
                    "src": src,
                    "dst": dst,
                    "leaked_source": _match_token(src, tmsg_plain),
                    "detail": f"source has term '{src}' but translation missing locked target '{dst}'",
                })

    return issues


def _key(issue: dict) -> tuple:
    return (issue.get("kind"), int(issue.get("line_num") or 0), issue.get("detail") or issue.get("name") or issue.get("src") or "")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Verify CopasTool project against the locked glossary")
    ap.add_argument("cstl_path")
    ap.add_argument("locked_path", nargs="?", default="")
    ap.add_argument("--json", action="store_true", help="Print pure JSON to stdout")
    ap.add_argument("--json-out", "--out", dest="out", default=None, help="Write issues JSON to file")
    ap.add_argument("--baseline", help="Hide reviewed false positives saved in this JSON file")
    ap.add_argument("--write-baseline", metavar="FILE", help="Save current issues as baseline JSON")
    a = ap.parse_args(argv)

    issues = verify(a.cstl_path, a.locked_path)
    if a.write_baseline:
        with open(a.write_baseline, "w", encoding="utf-8") as f:
            json.dump(issues, f, ensure_ascii=False, indent=2)
    hidden = 0
    if a.baseline and os.path.exists(a.baseline):
        with open(a.baseline, "r", encoding="utf-8-sig") as f:
            known = {_key(i) for i in json.load(f)}
        shown = [i for i in issues if _key(i) not in known]
        hidden = len(issues) - len(shown)
        issues = shown
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(issues, f, ensure_ascii=False, indent=2)
    print(json.dumps(issues, ensure_ascii=False, indent=2))
    if not a.json:
        print(f"\n{len(issues)} issue(s)" + (f" ({hidden} known in baseline hidden)" if hidden else ""))
    sys.stderr.write(f"{len(issues)} issue(s)\n")


if __name__ == "__main__":
    main()
