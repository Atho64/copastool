"""100% Full-Script Story Exploration & Continuity Engine for CopasTool projects.

Subcommands:
  explore scan     Instant 100% mechanical corpus scan (cast, pronouns, honorifics,
                   pairwise address graph, register shifts, cross-scene callbacks).
  explore split    Split 100% of workable project lines into file-aligned Explorer
                   bundles with global anchors + boundary overlap for parallel subagents.
  explore validate Verify 100% chunk/line coverage and schema of Explorer notes_*.json.
  explore merge    Compile notes_*.json + scan into unfiltered CATATAN_CERITA.md,
                   rolling scene_briefs.json (story_so_far + exit_state handoffs + traps),
                   new-term candidates, and optional 'state propose' pre-translation lock.
"""
from __future__ import annotations

import argparse
import collections
import json
import math
import os
import re
from pathlib import Path

from . import integrity, langpair, scan as scan_mod, state
from .cstl_io import ensure_cstl, load_cstl, ordered_lines
from .helpers import has_cjk, latin_boundary_search, normalize_apostrophes

_TAGS = re.compile(r"<[^<>\r\n]*>|\[[^\]\r\n]*\]|\{[^{}\r\n]+\}")
_MYSTERY_RE = re.compile(r"^[?？・…\s]+$|^(?:謎の|見知らぬ|？？？)|^(?:少年|少女|男|女|男子生徒|女子生徒|声|アナウンス|教師|店員)$")

def _table_cell(value: object) -> str:
    return str(value or "").replace("|", "\\|")


# Japanese 1st / 2nd person & register heuristics
_JP_1P_PATTERNS: list[tuple[str, re.Pattern]] = [
    ("俺様", re.compile(r"俺様")),
    ("わたくし", re.compile(r"わたくし")),
    ("わたし", re.compile(r"(?<![ぁ-ん])わたし(?=[はがもをにへとやの、。！？…・」』）\s]|$)")),
    ("あたし", re.compile(r"(?<![ぁ-ん])あたし(?=[はがもをにへとやの、。！？…・」』）\s]|$)")),
    ("アタシ", re.compile(r"(?<![ァ-ヶ])アタシ(?=[はがもをにへとやの、。！？…・」』）\s]|$)")),
    ("ウチ", re.compile(r"(?<![ァ-ヶ])ウチ(?=[はがもをにへとやらの、。！？…・」』）\s]|$)")),
    ("自分", re.compile(r"自分(?=[はがもをにへのこと、。！？…・」』）\s]|$)")),
    ("俺", re.compile(r"俺(?![達たちら様])|俺(?=[達たちら])")),
    ("僕", re.compile(r"(?<![下公家従])僕(?![達たちら])|(?<![下公家従])僕(?=[達たちら])")),
    ("私", re.compile(r"(?<![公無])私(?![立物生用鉄服室語事文書見情権兵学])")),
    ("わし", re.compile(r"(?<![ぁ-ん])わし(?=[はがもをにへの、。！？…・」』）\s]|$)")),
    ("ボク", re.compile(r"(?<![ァ-ヶ])ボク(?=[はがもをにへとやらの、。！？…・」』）\s]|$)")),
    ("オレ", re.compile(r"(?<![ァ-ヶ])オレ(?=[はがもをにへとやらの、。！？…・」』）\s]|$)")),
]

_JP_2P_PATTERNS: list[tuple[str, re.Pattern]] = [
    ("貴様", re.compile(r"貴様")),
    ("てめえ", re.compile(r"てめ[えぇ]")),
    ("あんた", re.compile(r"(?<![ぁ-ん])あんた|(?<![ァ-ヶ])アンタ")),
    ("お前", re.compile(r"お前|(?<![ぁ-ん])おまえ(?=[はがもをにへとやらの、。！？…・」』）\s]|$)")),
    ("あなた", re.compile(r"(?<![ぁ-ん])あなた|貴方|貴女")),
    ("君", re.compile(r"(?<![\u3400-\u9fff\u30a0-\u30ff])君(?=[はがもをにへとやの達たち、。！？…・」』）\s]|$)|(?<![ぁ-ん])きみ(?=[はがもをにへの、。！？…・」』）\s]|$)|(?<![ァ-ヶ])キミ(?=[はがもをにへの、。！？…・」』）\s]|$)")),
]

_JP_POLITE_END = re.compile(
    r"(?:です|ます|でした|ました|ません|でしょう|ございます|くださいませ|いたします|おります)"
    r"[よわねなぞかなの]*[。！？!?…♪♡〜～・\s」』）\"']*$"
)
_JP_QUIRK_END = re.compile(
    r"(だぜ|だな|だぞ|わよ|かしら|っす|なのだ|なのよ|じゃよ|じゃな|でござる|ですわ|ますわ|だわ|にゃ[あぁ]?)"
    r"[。！？!?…♪♡〜～・\s」』）\"']*$"
)
_JP_KINSHIP_CALL = re.compile(r"(お兄ちゃん|お兄さん|兄さん|兄貴|お姉ちゃん|お姉さん|姉さん|姉貴|先輩|先生|ご主人様|お嬢様|マスター)")
_JP_SUFFIXES = ("さん", "くん", "君", "ちゃん", "様", "さま", "先輩", "せんぱい", "先生", "せんせい", "殿", "どの", "氏")

_EN_CONTRACTION = re.compile(
    r"\b(?:I'm|don't|can't|won't|isn't|aren't|wasn't|weren't|didn't|doesn't|"
    r"haven't|hasn't|wouldn't|couldn't|shouldn't|you're|we're|they're|it's|that's|"
    r"gonna|wanna|gotta|ain't|y'all)\b",
    re.I,
)
_EN_TITLES = re.compile(
    r"\b(Mr\.|Mrs\.|Ms\.|Miss|Dr\.|Prof\.|Sir|Madam|Ma'am|Lord|Lady|Captain|Coach|Senpai|Sensei)"
    r"(?:\s+([A-Z][A-Za-z'’-]+))?"
)


def _workable_lines(data: dict) -> list[dict]:
    return [
        ln for ln in ordered_lines(data)
        if not ln.get("_hidden") and (ln.get("message") or "").strip()
    ]


def _clean_msg(text: str) -> str:
    return _TAGS.sub("", text or "").strip()


def _norm_callback_key(text: str) -> str:
    s = _clean_msg(text)
    s = re.sub(r"^[「『\"'（(]+|[」』\"'）)]+$", "", s)
    s = re.sub(r"[\s。、！？!?…・〜～\-—,.]+", "", s)
    return s.casefold()


def _character_lookup(speakers: list[str], locked: dict) -> dict[str, dict]:
    """Map source surface stems -> canonical character entry."""
    stem_map: dict[str, dict] = {}
    by_canon: dict[str, dict] = {}
    for c in locked.get("characters", []):
        canon = str(c.get("canonical") or c.get("src") or "").strip()
        if not canon:
            continue
        render = canon if c.get("keep_source") else str(c.get("render") or c.get("dst") or canon).strip()
        info = {
            "canonical": canon,
            "render": render,
            "desc": str(c.get("desc") or c.get("note") or "").strip(),
            "gender": str(c.get("gender") or "").strip(),
            "aliases": [str(a).strip() for a in (c.get("aliases") or []) if str(a).strip()],
        }
        by_canon[canon] = info
        for surf in [canon] + info["aliases"]:
            if len(surf) >= 2:
                stem_map[surf] = info
            if " " in surf:
                for part in surf.split():
                    if len(part) >= 3:
                        stem_map.setdefault(part, info)
            if "・" in surf:
                for part in surf.split("・"):
                    if len(part) >= 2:
                        stem_map.setdefault(part, info)
    for spk in speakers:
        if "&" in spk or "＆" in spk or _MYSTERY_RE.search(spk):
            continue
        if spk not in stem_map and len(spk) >= 2:
            info = by_canon.get(spk) or {"canonical": spk, "render": spk, "desc": "", "gender": "", "aliases": []}
            stem_map[spk] = info
    return stem_map


def scan_project(cstl_path: str, locked_path: str = "", max_samples: int = 4) -> dict:
    data = ensure_cstl(load_cstl(cstl_path))
    locked = scan_mod._load_locked(locked_path)
    known = scan_mod._glossary_known(locked)
    lines = _workable_lines(data)
    sc, tc = langpair.pair_code(data.get("source_lang", "Japanese"), data.get("target_lang", "Indonesian"))
    pkey = f"{sc}-{tc}"

    # File / scene breakdown + quote/markup profile
    file_buckets: collections.OrderedDict[str, list[dict]] = collections.OrderedDict()
    kagikakko = dbl_quotes = 0
    markup_hits: collections.Counter[str] = collections.Counter()
    ruby_formats: collections.Counter[str] = collections.Counter()
    ruby_lines = 0
    ruby_samples: list[dict] = []
    for ln in lines:
        fn = ln.get("file") or "(default)"
        file_buckets.setdefault(fn, []).append(ln)
        msg = ln.get("message") or ""
        if "「" in msg or "『" in msg:
            kagikakko += 1
        if '"' in msg or "“" in msg:
            dbl_quotes += 1
        for m in re.findall(r"</?[A-Za-z][^<>\r\n]*>|\[[A-Za-z_]+|\{[0-9A-Za-z_]+\}|%[sd]", msg):
            markup_hits[m] += 1
        rfmts = integrity.detect_ruby_formats(msg)
        if rfmts:
            ruby_lines += 1
            for rf in rfmts:
                ruby_formats[rf] += 1
            if len(ruby_samples) < 5:
                ruby_samples.append({
                    "line_num": int(ln["line_num"]),
                    "file": fn,
                    "formats": rfmts,
                    "text": msg.replace("\n", "\\n")[:100],
                })

    files_summary = []
    for fn, items in file_buckets.items():
        spks = collections.Counter((it.get("name") or "").strip() for it in items if (it.get("name") or "").strip())
        dlg = sum(1 for it in items if (it.get("name") or "").strip())
        files_summary.append({
            "file": fn,
            "first_line": int(items[0]["line_num"]),
            "last_line": int(items[-1]["line_num"]),
            "count": len(items),
            "dialogue_count": dlg,
            "narration_count": len(items) - dlg,
            "top_speakers": [k for k, _ in spks.most_common(4)],
            "opening_preview": _clean_msg(items[0].get("message") or "")[:90],
        })

    # Per-speaker dossier & speech heuristics
    spk_lines: dict[str, list[dict]] = collections.defaultdict(list)
    for ln in lines:
        nm = (ln.get("name") or "").strip()
        if nm:
            spk_lines[nm].append(ln)

    stem_lookup = _character_lookup(list(spk_lines.keys()), locked)
    speakers_out = []
    register_shifts = []

    for spk, slines in sorted(spk_lines.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        files_seen = list(dict.fromkeys(it.get("file") or "(default)" for it in slines))
        is_grouped = bool(re.search(r"\s*[&＆]\s*", spk))
        is_mystery = bool(_MYSTERY_RE.search(spk))
        gl_info = stem_lookup.get(spk)
        has_gl = any(
            normalize_apostrophes(spk).lower()
            in {normalize_apostrophes(str(x)).lower() for x in ([c.get("canonical"), c.get("render")] + list(c.get("aliases") or [])) if x}
            for c in locked.get("characters", [])
        )

        profile: dict = {}
        if sc == "ja":
            p1 = collections.Counter()
            p2 = collections.Counter()
            quirks = collections.Counter()
            polite_n = 0
            per_file_pol: dict[str, list[int]] = collections.defaultdict(lambda: [0, 0])
            per_file_1p: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
            for it in slines:
                txt = _clean_msg(it.get("message") or "")
                fn = it.get("file") or "(default)"
                per_file_pol[fn][1] += 1
                if _JP_POLITE_END.search(txt):
                    polite_n += 1
                    per_file_pol[fn][0] += 1
                for qm in _JP_QUIRK_END.finditer(txt):
                    quirks[qm.group(1)] += 1
                for lbl, rx in _JP_1P_PATTERNS:
                    hits = len(rx.findall(txt))
                    if hits:
                        p1[lbl] += hits
                        per_file_1p[fn][lbl] += hits
                for lbl, rx in _JP_2P_PATTERNS:
                    hits = len(rx.findall(txt))
                    if hits:
                        p2[lbl] += hits
            profile = {
                "first_person": dict(p1.most_common(5)),
                "second_person": dict(p2.most_common(5)),
                "polite_ratio": round(polite_n / max(1, len(slines)), 2),
                "quirk_endings": dict(quirks.most_common(5)),
            }
            # Detect cross-file register or 1P shift (minimum 4 lines per file to avoid noise)
            qual_files = [(fn, pf[0] / pf[1], pf[1]) for fn, pf in per_file_pol.items() if pf[1] >= 4]
            if len(qual_files) >= 2:
                hi_f = max(qual_files, key=lambda x: x[1])
                lo_f = min(qual_files, key=lambda x: x[1])
                if hi_f[1] - lo_f[1] >= 0.45:
                    register_shifts.append({
                        "speaker": spk,
                        "kind": "politeness_shift",
                        "polite_file": f"{hi_f[0]} ({round(hi_f[1]*100)}%)",
                        "casual_file": f"{lo_f[0]} ({round(lo_f[1]*100)}%)",
                    })
            dom_1p = [(fn, cnt.most_common(1)[0][0]) for fn, cnt in per_file_1p.items() if sum(cnt.values()) >= 2]
            if len({p for _, p in dom_1p}) >= 2:
                register_shifts.append({
                    "speaker": spk,
                    "kind": "first_person_shift",
                    "by_file": {fn: pr for fn, pr in dom_1p[:6]},
                })
        elif sc == "en":
            contr = 0
            titles = collections.Counter()
            for it in slines:
                txt = _clean_msg(it.get("message") or "")
                if _EN_CONTRACTION.search(txt):
                    contr += 1
                for tm in _EN_TITLES.finditer(txt):
                    titles[tm.group(0).strip()] += 1
            profile = {
                "contraction_ratio": round(contr / max(1, len(slines)), 2),
                "titles_used": dict(titles.most_common(5)),
            }

        # Pick spread samples (first, early-mid, late-mid, last)
        sample_idxs = sorted({0, len(slines) // 3, (2 * len(slines)) // 3, len(slines) - 1})[:max_samples]
        samples = [
            {
                "line_num": int(slines[idx]["line_num"]),
                "file": slines[idx].get("file") or "",
                "message": _clean_msg(slines[idx].get("message") or "")[:140],
            }
            for idx in sample_idxs
        ]

        speakers_out.append({
            "name": spk,
            "count": len(slines),
            "first_line": int(slines[0]["line_num"]),
            "last_line": int(slines[-1]["line_num"]),
            "first_file": slines[0].get("file") or "",
            "file_count": len(files_seen),
            "is_grouped": is_grouped,
            "is_mystery": is_mystery,
            "in_glossary": has_gl,
            "render": gl_info["render"] if (has_gl and gl_info) else None,
            "gender": gl_info["gender"] if (has_gl and gl_info) else "",
            "desc": gl_info["desc"] if (has_gl and gl_info) else "",
            "speech_profile": profile,
            "samples": samples,
        })

    # Pairwise address graph & turn-taking adjacency
    turn_pairs: collections.Counter[tuple[str, str]] = collections.Counter()
    prev_spk = None
    prev_file = None
    for ln in lines:
        nm = (ln.get("name") or "").strip()
        fn = ln.get("file") or ""
        if not nm:
            continue
        if prev_spk and prev_file == fn and prev_spk != nm:
            a, b = sorted((prev_spk, nm))
            turn_pairs[(a, b)] += 1
        prev_spk, prev_file = nm, fn

    # Direct vocative / honorific mentions: Speaker A -> Target B
    stems_sorted = sorted((s for s in stem_lookup if len(s) >= 2), key=len, reverse=True)
    pair_calls: dict[tuple[str, str], dict] = {}
    for idx, ln in enumerate(lines):
        spk = (ln.get("name") or "").strip()
        if not spk or _MYSTERY_RE.search(spk):
            continue
        spk_canon = stem_lookup.get(spk, {}).get("canonical", spk)
        txt = _clean_msg(ln.get("message") or "")
        num = int(ln["line_num"])
        for stem in stems_sorted:
            tgt_canon = stem_lookup[stem]["canonical"]
            if tgt_canon == spk_canon or stem not in txt:
                continue
            if not has_cjk(stem) and not latin_boundary_search(stem, txt, ignore_case=False):
                continue
            form_found = None
            if sc == "ja":
                for suf in _JP_SUFFIXES:
                    if f"{stem}{suf}" in txt:
                        form_found = f"{stem}{suf}"
                        break
                if not form_found:
                    # Bare stem (yobisute) if not followed by kanji/kana word continuation
                    if re.search(re.escape(stem) + r"(?=[、。！？!?…・\s」』）はがもをにへよなねぞか]|$)", txt):
                        form_found = f"{stem} (yobisute)"
            else:
                tm = re.search(r"\b(?:Mr\.|Mrs\.|Ms\.|Miss|Dr\.|Sir|Lady|Coach|Senpai|Sensei)\s+" + re.escape(stem) + r"\b", txt)
                form_found = tm.group(0) if tm else stem
            if form_found:
                rec = pair_calls.setdefault(
                    (spk_canon, tgt_canon),
                    {"forms": collections.Counter(), "first_by_form": {}, "last_by_form": {}, "evidence": []},
                )
                rec["forms"][form_found] += 1
                rec["first_by_form"].setdefault(form_found, num)
                rec["last_by_form"][form_found] = num
                if len(rec["evidence"]) < 3 or form_found not in {e["form"] for e in rec["evidence"]}:
                    rec["evidence"].append({
                        "line_num": num,
                        "file": ln.get("file") or "",
                        "form": form_found,
                        "quote": txt[:110],
                    })

        # Kinship / role calls directed at immediate neighbor speaker
        if sc == "ja":
            km = _JP_KINSHIP_CALL.search(txt)
            if km:
                neighbor = None
                for delta in (-1, 1, -2, 2):
                    j = idx + delta
                    if 0 <= j < len(lines) and lines[j].get("file") == ln.get("file"):
                        nb = (lines[j].get("name") or "").strip()
                        if nb and nb != spk and not _MYSTERY_RE.search(nb):
                            neighbor = stem_lookup.get(nb, {}).get("canonical", nb)
                            break
                if neighbor and neighbor != spk_canon:
                    call = km.group(1)
                    rec = pair_calls.setdefault(
                        (spk_canon, neighbor),
                        {"forms": collections.Counter(), "first_by_form": {}, "last_by_form": {}, "evidence": []},
                    )
                    rec["forms"][call] += 1
                    rec["first_by_form"].setdefault(call, num)
                    rec["last_by_form"][call] = num
                    if len(rec["evidence"]) < 3:
                        rec["evidence"].append({"line_num": num, "file": ln.get("file") or "", "form": call, "quote": txt[:110]})

    pair_graph = []
    shift_candidates = []
    for (spk_c, tgt_c), rec in sorted(pair_calls.items(), key=lambda kv: -sum(kv[1]["forms"].values())):
        forms_dict = dict(rec["forms"].most_common(5))
        entry = {
            "speaker": spk_c,
            "addressee": tgt_c,
            "total_mentions": sum(rec["forms"].values()),
            "forms": forms_dict,
            "evidence": rec["evidence"][:4],
        }
        pair_graph.append(entry)
        if len(forms_dict) >= 2:
            ordered_forms = sorted(forms_dict.keys(), key=lambda f: rec["first_by_form"][f])
            f0, f1 = ordered_forms[0], ordered_forms[-1]
            if rec["first_by_form"][f1] > rec["first_by_form"][f0] + 20:
                shift_candidates.append({
                    "speaker": spk_c,
                    "addressee": tgt_c,
                    "early_form": f"{f0} (from #{rec['first_by_form'][f0]})",
                    "later_form": f"{f1} (from #{rec['first_by_form'][f1]})",
                })

    # Cross-chapter / distant callbacks (exact normalized echoes)
    cb_buckets: dict[str, list[dict]] = collections.defaultdict(list)
    for ln in lines:
        key = _norm_callback_key(ln.get("message") or "")
        min_len = 8 if sc == "ja" else 20
        if len(key) >= min_len:
            cb_buckets[key].append(ln)

    callbacks = []
    for key, hits in cb_buckets.items():
        if len(hits) < 2 or len(hits) > 12:
            continue
        span = int(hits[-1]["line_num"]) - int(hits[0]["line_num"])
        fset = list(dict.fromkeys(h.get("file") or "" for h in hits))
        if span >= 40 or len(fset) >= 2:
            callbacks.append({
                "quote": _clean_msg(hits[0].get("message") or "")[:120],
                "count": len(hits),
                "line_nums": [int(h["line_num"]) for h in hits],
                "files": fset,
                "speakers": list(dict.fromkeys((h.get("name") or "(narration)").strip() for h in hits)),
            })
    callbacks.sort(key=lambda c: (-(len(c["files"]) * 100 + c["count"]), c["line_nums"][0]))

    # Unlisted recurring terms across whole script (treat all lines as pending against locked glossary)
    probe_lines = [{**ln, "is_translated": False} for ln in lines]
    unlisted_terms = scan_mod.discover_pending(probe_lines, known, min_count=2 if len(lines) < 200 else 3)

    # Mystery speaker neighborhoods & missing kanji readings
    mystery_notes = []
    for idx, ln in enumerate(lines):
        nm = (ln.get("name") or "").strip()
        if nm and _MYSTERY_RE.search(nm):
            nearby = []
            for j in range(max(0, idx - 12), min(len(lines), idx + 15)):
                nb = (lines[j].get("name") or "").strip()
                if nb and not _MYSTERY_RE.search(nb) and nb not in nearby:
                    nearby.append(nb)
            mystery_notes.append({
                "speaker": nm,
                "line_num": int(ln["line_num"]),
                "file": ln.get("file") or "",
                "nearby_named_speakers": nearby[:4],
                "quote": _clean_msg(ln.get("message") or "")[:90],
            })
    # Deduplicate mystery notes per (speaker, file)
    dedup_mystery = []
    seen_mf = set()
    for m in mystery_notes:
        k = (m["speaker"], m["file"])
        if k not in seen_mf:
            seen_mf.add(k)
            dedup_mystery.append(m)

    unconfirmed_readings = [
        {"speaker": s["name"], "count": s["count"], "first_line": s["first_line"]}
        for s in speakers_out
        if not s["in_glossary"] and not s["is_mystery"] and has_cjk(s["name"])
    ]

    dialogue_total = sum(f["dialogue_count"] for f in files_summary)
    return {
        "overview": {
            "project_name": data.get("project_name") or Path(cstl_path).stem,
            "source_lang": data.get("source_lang", "Japanese"),
            "target_lang": data.get("target_lang", "Indonesian"),
            "language_pair": pkey,
            "total_workable_lines": len(lines),
            "dialogue_lines": dialogue_total,
            "narration_lines": len(lines) - dialogue_total,
            "file_count": len(files_summary),
            "quote_profile": {
                "kagikakko_lines": kagikakko,
                "double_quote_lines": dbl_quotes,
                "use_dialogue_tags": data.get("use_dialogue_tags") is not False,
            },
            "markup_tokens": dict(markup_hits.most_common(12)),
            "ruby_profile": {
                "ruby_lines": ruby_lines,
                "formats": dict(ruby_formats.most_common(10)),
                "samples": ruby_samples,
            },
        },
        "files": files_summary,
        "speakers": speakers_out,
        "turn_pairs": [
            {"pair": [a, b], "turns": n}
            for (a, b), n in turn_pairs.most_common(25)
        ],
        "pair_graph": pair_graph[:40],
        "callbacks": callbacks[:30],
        "unlisted_terms": unlisted_terms[:40],
        "ambiguities": {
            "unconfirmed_speaker_readings": unconfirmed_readings[:25],
            "mystery_speakers": dedup_mystery[:20],
            "register_shifts": register_shifts[:20],
            "address_shift_candidates": shift_candidates[:20],
        },
    }


def format_scan_markdown(rep: dict) -> str:
    ov = rep["overview"]
    out = [
        f"# Mechanical Full-Script Scan — {ov['project_name']} ({ov['source_lang']} -> {ov['target_lang']})",
        "",
        f"- **Total workable lines**: {ov['total_workable_lines']} ({ov['dialogue_lines']} dialogue, {ov['narration_lines']} narration) across **{ov['file_count']}** file(s)",
        f"- **Quote / tag profile**: kagikakko={ov['quote_profile']['kagikakko_lines']}, double_quotes={ov['quote_profile']['double_quote_lines']}, dialogue_tags={ov['quote_profile']['use_dialogue_tags']}",
        f"- **Ruby / furigana profile**: {ov.get('ruby_profile', {}).get('ruby_lines', 0)} line(s)"
        + (f" ({', '.join(f'{k}={v}' for k, v in ov['ruby_profile']['formats'].items())})" if ov.get("ruby_profile", {}).get("formats") else " (none detected)"),
        "",
        "## 1. Scene / File Map",
        "| File | Lines | Count (Dlg/Nar) | Top Speakers | Opening Preview |",
        "|---|---|---|---|---|",
    ]
    for f in rep["files"]:
        spks = ", ".join(f["top_speakers"]) or "—"
        prev = f["opening_preview"].replace("|", "\\|")
        out.append(f"| `{f['file']}` | {f['first_line']}–{f['last_line']} | {f['count']} ({f['dialogue_count']}/{f['narration_count']}) | {spks} | {prev} |")

    out += [
        "",
        "## 2. Cast & Speech Signals (100% Script)",
        "| Speaker | Render / Glossary | Lines | First–Last | Source Speech Signals | Sample |",
        "|---|---|---|---|---|---|",
    ]
    for s in rep["speakers"][:40]:
        gl = f"**{s['render']}**" + (f" ({s['gender']})" if s.get("gender") else "") if s["in_glossary"] else ("*(mystery)*" if s["is_mystery"] else "**UNLISTED**")
        prof = s.get("speech_profile") or {}
        sig_parts = []
        if prof.get("first_person"):
            sig_parts.append("1P:" + ",".join(f"{k}({v})" for k, v in prof["first_person"].items()))
        if prof.get("second_person"):
            sig_parts.append("2P:" + ",".join(f"{k}({v})" for k, v in prof["second_person"].items()))
        if "polite_ratio" in prof:
            sig_parts.append(f"polite:{int(prof['polite_ratio']*100)}%")
        if prof.get("quirk_endings"):
            sig_parts.append("end:" + ",".join(prof["quirk_endings"].keys()))
        if "contraction_ratio" in prof:
            sig_parts.append(f"contractions:{int(prof['contraction_ratio']*100)}%")
        smp = s["samples"][0]["message"].replace("|", "\\|")[:70] if s["samples"] else ""
        out.append(f"| {s['name']} | {gl} | {s['count']} | #{s['first_line']}–#{s['last_line']} | {'; '.join(sig_parts) or '—'} | {smp} |")

    if rep["pair_graph"]:
        out += [
            "",
            "## 3. Pairwise Address Graph (Detected in Source)",
            "| Speaker -> Addressee | Mentions | Source Address Forms | Evidence |",
            "|---|---|---|---|",
        ]
        for p in rep["pair_graph"][:25]:
            forms = ", ".join(f"`{k}` ({v})" for k, v in p["forms"].items())
            ev = p["evidence"][0]
            ev_txt = f"`{ev['file']} #{ev['line_num']}`: {ev['quote'][:70]}".replace("|", "\\|")
            out.append(f"| {p['speaker']} -> {p['addressee']} | {p['total_mentions']} | {forms} | {ev_txt} |")

    if rep["callbacks"]:
        out += [
            "",
            "## 4. Cross-Scene Callbacks & Repeated Lines",
            "| Line Numbers | Files | Quote |",
            "|---|---|---|",
        ]
        for cb in rep["callbacks"][:15]:
            nums = ", ".join(f"#{n}" for n in cb["line_nums"][:6])
            fs = ", ".join(f"`{f}`" for f in cb["files"][:4])
            out.append(f"| {nums} | {fs} | {_table_cell(cb['quote'])} |")

    amb = rep["ambiguities"]
    if any(amb.values()):
        out += ["", "## 5. Mechanical Flags Requiring Verification During Story Reading"]
        for u in amb["unconfirmed_speaker_readings"][:10]:
            out.append(f"- **Unconfirmed speaker reading**: `{u['speaker']}` ({u['count']} lines, first at #{u['first_line']})")
        for m in amb["mystery_speakers"][:10]:
            nb = ", ".join(m["nearby_named_speakers"]) or "none"
            out.append(f"- **Mystery speaker**: `{m['speaker']}` in `{m['file']} #{m['line_num']}` (nearby: {nb}) — identify true speaker")
        for rs in amb["register_shifts"][:10]:
            out.append(f"- **Register shift**: `{rs['speaker']}` ({rs['kind']}) -> {rs}")
        for sc_item in amb["address_shift_candidates"][:10]:
            out.append(f"- **Address shift candidate**: `{sc_item['speaker']} -> {sc_item['addressee']}`: `{sc_item['early_form']}` => `{sc_item['later_form']}`")
    out.append("")
    return "\n".join(out)


def split_exploration(
    cstl_path: str,
    *,
    out_dir: str,
    target: int = 1000,
    context: int = 25,
    locked_path: str = "",
) -> dict:
    if target < 10:
        raise ValueError("--target must be >= 10")
    data = ensure_cstl(load_cstl(cstl_path))
    lines = _workable_lines(data)
    scan_rep = scan_project(cstl_path, locked_path=locked_path)

    # Group consecutive files around `target` lines
    runs: list[tuple[str, list[dict]]] = []
    for ln in lines:
        fn = ln.get("file") or ""
        if runs and runs[-1][0] == fn:
            runs[-1][1].append(ln)
        else:
            runs.append((fn, [ln]))

    groups: list[dict] = []
    cur = {"files": [], "items": []}

    def flush():
        nonlocal cur
        if cur["items"]:
            groups.append(cur)
        cur = {"files": [], "items": []}

    for fn, items in runs:
        if len(items) > 1.5 * target:
            flush()
            n = math.ceil(len(items) / target)
            sz = math.ceil(len(items) / n)
            for i in range(n):
                groups.append({"files": [fn], "items": items[i * sz:(i + 1) * sz]})
            continue
        if cur["items"] and len(cur["items"]) + len(items) > 1.25 * target:
            flush()
        cur["files"].append(fn)
        cur["items"].extend(items)
        if len(cur["items"]) >= target:
            flush()
    flush()
    if len(groups) >= 2 and len(groups[-1]["items"]) < 0.35 * target:
        tail = groups.pop()
        for f in tail["files"]:
            if f not in groups[-1]["files"]:
                groups[-1]["files"].append(f)
        groups[-1]["items"].extend(tail["items"])

    os.makedirs(out_dir, exist_ok=True)
    scan_path = os.path.join(out_dir, "scan.json")
    with open(scan_path, "w", encoding="utf-8") as f:
        json.dump(scan_rep, f, ensure_ascii=False, indent=1)

    pos_by_num = {int(ln["line_num"]): idx for idx, ln in enumerate(lines)}
    # Global cast anchor so every Explorer subagent shares identical cast & callback awareness
    cast_anchor = []
    for s in scan_rep["speakers"][:35]:
        gl = f" -> {s['render']}" if s.get("render") else ""
        p1 = ",".join((s.get("speech_profile") or {}).get("first_person", {}).keys())
        p1_str = f" [1P: {p1}]" if p1 else ""
        cast_anchor.append(f"- `{s['name']}`{gl} ({s['count']} lines, #{s['first_line']}–#{s['last_line']}){p1_str}")

    manifest_groups = []
    total_groups = len(groups)
    for gid, g in enumerate(groups, 1):
        items = g["items"]
        lo = int(items[0]["line_num"])
        hi = int(items[-1]["line_num"])
        p0 = pos_by_num[lo]
        p1 = pos_by_num[hi]
        ctx_before = lines[max(0, p0 - context):p0] if context > 0 else []
        ctx_after = lines[p1 + 1:p1 + 1 + context] if context > 0 else []

        src_rows = [
            {"line_num": int(it["line_num"]), "file": it.get("file") or "", "name": it.get("name"), "message": it.get("message") or ""}
            for it in items
        ]
        src_path = os.path.join(out_dir, f"exp_{gid}_src.json")
        notes_path = os.path.join(out_dir, f"notes_{gid}.json")
        bundle_path = os.path.join(out_dir, f"exp_{gid}_bundle.md")

        with open(src_path, "w", encoding="utf-8") as f:
            json.dump(src_rows, f, ensure_ascii=False, indent=1)

        # Cross-chapter callbacks touching this group.
        group_cbs = [cb for cb in scan_rep["callbacks"] if any(lo <= n <= hi for n in cb["line_nums"])]

        schema_example = {
            "group": gid,
            "first_line": lo,
            "last_line": hi,
            "entry_state": "Where/how this chunk begins (setting, active conversation)",
            "exit_state": {
                "location": "Exact location at the end of line " + str(hi),
                "present_characters": ["Character A", "Character B"],
                "mood": "Emotional register at end of chunk",
                "open_threads": "Unfinished dialogue, question, or cliffhanger handing off to Group " + str(gid + 1),
            },
            "scenes": [
                {
                    "file": g["files"][0] if g["files"] else "",
                    "line_range": [lo, hi],
                    "pov": "Protagonist / narrator",
                    "tone": "Comedic / tense / intimate",
                    "summary": "Complete, unfiltered story & plot summary (include all twists, reveals, and events)",
                }
            ],
            "characters": [
                {
                    "name": "Source Name",
                    "render": "Proposed Target Name",
                    "gender": "M/F/unknown",
                    "role": "Role & relationships",
                    "voice": "Personality & speech style",
                    "pronouns_src": "俺 / お前",
                    "true_identity": "If mystery speaker (e.g. ???), state who they actually are + line_num proof; else null",
                }
            ],
            "pair_dynamics": [
                {
                    "speaker": "Speaker A",
                    "addressee": "Speaker B",
                    "src_address": "お前 / スピカ",
                    "target_pronouns": "aku / kamu",
                    "honorific": "Spica (or Spica-san)",
                    "line_range": [lo, hi],
                    "shift": "If relationship/address changes inside this chunk, describe exact line_num & reason; else null",
                    "evidence_line": lo,
                }
            ],
            "terms": [
                {"src": "Source Term", "dst": "Proposed Target Term", "category": "place|org|item|term|nickname", "keep_source": False, "note": "Context meaning"}
            ],
            "callbacks": [
                {"line_num": lo, "quote": "Key line", "note": "Foreshadowing, vow, or recurring gag echoing another chapter"}
            ],
            "traps": [
                {"line_num": lo, "quote": "Ambiguous source snippet", "explanation": "Omitted JP subject/object (who does what to whom), wordplay, or irony"}
            ],
            "ambiguities": ["Questions or style choices requiring user ruling"],
        }

        b_parts = [
            f"# Story Exploration Bundle {gid}/{total_groups} (Lines {lo}–{hi}, {len(src_rows)} lines)",
            f"Project: **{scan_rep['overview']['project_name']}** ({scan_rep['overview']['source_lang']} -> {scan_rep['overview']['target_lang']})",
            "",
            "## Mission & Delivery (Read 100% of Assigned Lines, Write Once)",
            f"- Read **every single line** in `Assigned Lines` ({lo}–{hi}) carefully — do not skim or skip.",
            f"- Write ONE valid UTF-8 JSON file to `{notes_path}` following the exact schema below.",
            "- **Full Story Transparency (No Spoiler Filtering)**: record every plot twist, hidden relationship, true identity of `???` speakers, route turn, and ending reveal openly so downstream translators and the user have 100% story truth.",
            "- **Cross-Subagent Continuity**: fill `entry_state` and `exit_state` accurately so the merger links Group "
            + f"{gid} seamlessly with Group {gid - 1} and Group {gid + 1}.",
            "- **Hunt Translation Traps**: log lines where Japanese/source omits the subject or object (`誰が誰に`), uses sarcasm/wordplay, or shifts pronoun/honorific mid-scene.",
            "",
            "## Required Output Schema (`" + os.path.basename(notes_path) + "`)",
            "```json",
            json.dumps(schema_example, ensure_ascii=False, indent=2),
            "```",
            "",
            "## Global Cast Anchor (Across Entire Project — Shared Context)",
            *(cast_anchor or ["- (narration-only project)"]),
            "",
        ]

        if group_cbs:
            b_parts.append("## Cross-Chapter Echoes / Callbacks Touching This Chunk")
            for cb in group_cbs[:15]:
                nums = ", ".join(f"#{n}" for n in cb["line_nums"])
                b_parts.append(f"- Lines {nums} ({', '.join(cb['files'])}): `{cb['quote']}`")
            b_parts.append("")

        if ctx_before:
            b_parts += [f"## Context Before (End of Group {gid - 1} — READ-ONLY Continuity)", "```"]
            for it in ctx_before:
                b_parts.append(json.dumps({"line_num": int(it["line_num"]), "file": it.get("file") or "", "name": it.get("name"), "message": it.get("message") or ""}, ensure_ascii=False))
            b_parts += ["```", ""]

        b_parts += [f"## Assigned Lines ({lo}–{hi}, {len(src_rows)} lines — READ 100%)", "```"]
        for r in src_rows:
            b_parts.append(json.dumps(r, ensure_ascii=False))
        b_parts += ["```", ""]

        if ctx_after:
            b_parts += [f"## Context After (Start of Group {gid + 1} — READ-ONLY Continuity)", "```"]
            for it in ctx_after:
                b_parts.append(json.dumps({"line_num": int(it["line_num"]), "file": it.get("file") or "", "name": it.get("name"), "message": it.get("message") or ""}, ensure_ascii=False))
            b_parts += ["```", ""]

        with open(bundle_path, "w", encoding="utf-8") as f:
            f.write("\n".join(b_parts))

        manifest_groups.append({
            "group": gid,
            "count": len(src_rows),
            "first_line": lo,
            "last_line": hi,
            "files": g["files"],
            "src_file": src_path,
            "bundle_file": bundle_path,
            "notes_file": notes_path,
        })

    manifest = {
        "project": os.path.abspath(cstl_path),
        "total_workable_lines": len(lines),
        "target": target,
        "context": context,
        "groups_count": len(manifest_groups),
        "scan_file": scan_path,
        "groups": manifest_groups,
    }
    manifest_path = os.path.join(out_dir, "_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    return manifest


def validate_exploration(
    cstl_path: str,
    notes_paths: list[str],
    *,
    manifest_path: str | None = None,
) -> dict:
    data = ensure_cstl(load_cstl(cstl_path))
    lines = _workable_lines(data)
    valid_nums = {int(ln["line_num"]) for ln in lines}

    if not manifest_path and notes_paths:
        cand = os.path.join(os.path.dirname(os.path.abspath(notes_paths[0])), "_manifest.json")
        if os.path.exists(cand):
            manifest_path = cand

    manifest = None
    if manifest_path and os.path.exists(manifest_path):
        with open(manifest_path, encoding="utf-8-sig") as f:
            manifest = json.load(f)

    errors: list[str] = []
    warnings: list[str] = []
    by_group: dict[int, dict] = {}

    for np in notes_paths:
        if not os.path.exists(np):
            errors.append(f"missing notes file: {np}")
            continue
        try:
            with open(np, encoding="utf-8-sig") as f:
                obj = json.load(f)
        except json.JSONDecodeError as e:
            errors.append(f"{np}: invalid JSON ({e})")
            continue
        if not isinstance(obj, dict):
            errors.append(f"{np}: root must be a JSON object")
            continue
        gid = obj.get("group")
        if not isinstance(gid, int) or gid < 1:
            errors.append(f"{np}: missing/invalid integer 'group'")
            continue
        if gid in by_group:
            errors.append(f"{np}: duplicate group {gid}")
            continue
        for req in ("first_line", "last_line", "exit_state", "scenes"):
            if req not in obj:
                errors.append(f"{np} (group {gid}): missing required key '{req}'")
        if not isinstance(obj.get("scenes"), list) or not obj.get("scenes"):
            errors.append(f"{np} (group {gid}): 'scenes' must be a non-empty array")
        if not isinstance(obj.get("exit_state"), dict):
            errors.append(f"{np} (group {gid}): 'exit_state' must be an object")
        for trap in obj.get("traps") or []:
            tnum = trap.get("line_num")
            if isinstance(tnum, int) and valid_nums and tnum not in valid_nums:
                warnings.append(f"group {gid}: trap line_num #{tnum} not in workable project lines")
        by_group[gid] = obj

    covered_nums: set[int] = set()
    if manifest:
        expected_groups = {int(g["group"]): g for g in manifest.get("groups", [])}
        missing_groups = sorted(set(expected_groups) - set(by_group))
        if missing_groups:
            errors.append(f"incomplete exploration: missing notes for group(s) {missing_groups}")
        for gid, exp in expected_groups.items():
            got = by_group.get(gid)
            if not got:
                continue
            if int(got.get("first_line", -1)) != int(exp["first_line"]) or int(got.get("last_line", -1)) != int(exp["last_line"]):
                errors.append(
                    f"group {gid} range mismatch: expected {exp['first_line']}..{exp['last_line']}, "
                    f"got {got.get('first_line')}..{got.get('last_line')}"
                )
            else:
                covered_nums.update(n for n in valid_nums if exp["first_line"] <= n <= exp["last_line"])
    else:
        for gid, got in sorted(by_group.items()):
            lo, hi = got.get("first_line"), got.get("last_line")
            if isinstance(lo, int) and isinstance(hi, int) and lo <= hi:
                covered_nums.update(n for n in valid_nums if lo <= n <= hi)
        uncovered = sorted(valid_nums - covered_nums)
        if uncovered:
            errors.append(f"incomplete exploration: {len(uncovered)} workable line(s) uncovered (e.g. {uncovered[:10]})")

    pct = round(100.0 * len(covered_nums) / len(valid_nums), 2) if valid_nums else 100.0
    if valid_nums and len(covered_nums) < len(valid_nums) and not errors:
        errors.append(f"coverage is {pct}% ({len(covered_nums)}/{len(valid_nums)} lines), expected 100%")

    return {
        "ok": not errors,
        "groups_expected": len(manifest["groups"]) if manifest else len(by_group),
        "groups_found": len(by_group),
        "lines_covered": len(covered_nums),
        "total_workable_lines": len(valid_nums),
        "coverage_pct": pct,
        "errors": errors,
        "warnings": warnings,
    }


def merge_exploration(
    cstl_path: str,
    notes_paths: list[str],
    *,
    scan_path: str | None = None,
    locked_path: str = "",
    out_notes: str | None = None,
    out_briefs: str | None = None,
    out_terms: str | None = None,
    allow_partial: bool = False,
    propose_mode: str | None = None,
    policies: dict[str, str] | None = None,
) -> dict:
    val = validate_exploration(cstl_path, notes_paths)
    if not val["ok"] and not allow_partial:
        raise ValueError("exploration validation failed:\n  - " + "\n  - ".join(val["errors"]))

    if not scan_path and notes_paths:
        cand = os.path.join(os.path.dirname(os.path.abspath(notes_paths[0])), "scan.json")
        if os.path.exists(cand):
            scan_path = cand
    scan_rep = (
        json.load(open(scan_path, encoding="utf-8-sig"))
        if (scan_path and os.path.exists(scan_path))
        else scan_project(cstl_path, locked_path=locked_path)
    )

    notes_list = []
    for np in notes_paths:
        with open(np, encoding="utf-8-sig") as f:
            notes_list.append(json.load(f))
    notes_list.sort(key=lambda x: int(x["group"]))

    # Aggregate character truths and pair shifts across all chunks so late reveals propagate globally.
    char_merged: collections.OrderedDict[str, dict] = collections.OrderedDict()
    global_identities: list[dict] = []
    all_dynamics: list[dict] = []
    all_shifts: list[dict] = []
    all_terms: collections.OrderedDict[str, dict] = collections.OrderedDict()
    all_callbacks: list[dict] = []
    all_ambiguities: list[str] = []

    for chunk in notes_list:
        gid = int(chunk["group"])
        for ch in chunk.get("characters") or []:
            nm = str(ch.get("name") or "").strip()
            if not nm:
                continue
            cur = char_merged.setdefault(nm, {
                "name": nm,
                "render": ch.get("render") or nm,
                "gender": ch.get("gender") or "",
                "roles": [],
                "voices": [],
                "pronouns_src": set(),
                "true_identity": None,
                "groups": [],
            })
            if ch.get("render") and (cur["render"] == nm or not cur["render"]):
                cur["render"] = ch["render"]
            if ch.get("gender") and ch["gender"] not in ("unknown", ""):
                cur["gender"] = ch["gender"]
            if ch.get("role") and ch["role"] not in cur["roles"]:
                cur["roles"].append(str(ch["role"]))
            if ch.get("voice") and ch["voice"] not in cur["voices"]:
                cur["voices"].append(str(ch["voice"]))
            if ch.get("pronouns_src"):
                cur["pronouns_src"].add(str(ch["pronouns_src"]))
            if ch.get("true_identity"):
                cur["true_identity"] = str(ch["true_identity"])
                global_identities.append({"speaker": nm, "true_identity": str(ch["true_identity"]), "revealed_in_group": gid})
            cur["groups"].append(gid)

        for pd in chunk.get("pair_dynamics") or []:
            entry = {**pd, "group": gid}
            all_dynamics.append(entry)
            if pd.get("shift"):
                all_shifts.append(entry)

        for tm in chunk.get("terms") or []:
            src = str(tm.get("src") or "").strip()
            if src and src not in all_terms:
                all_terms[src] = tm

        for cb in chunk.get("callbacks") or []:
            all_callbacks.append({**cb, "group": gid})

        for amb in chunk.get("ambiguities") or []:
            s_amb = str(amb).strip()
            if s_amb and s_amb not in all_ambiguities:
                all_ambiguities.append(s_amb)

    # Cross-link mechanical callbacks with agent-annotated callbacks
    callback_index: list[dict] = []
    for m_cb in scan_rep.get("callbacks", [])[:25]:
        callback_index.append({
            "line_nums": m_cb["line_nums"],
            "quote": m_cb["quote"],
            "note": "Repeated cross-scene line (keep wording consistent across occurrences)",
        })
    for a_cb in all_callbacks:
        callback_index.append({
            "line_nums": [int(a_cb["line_num"])] if isinstance(a_cb.get("line_num"), int) else (a_cb.get("line_nums") or []),
            "quote": str(a_cb.get("quote") or ""),
            "note": str(a_cb.get("note") or ""),
        })

    # Build rolling story_so_far and prev_exit_state handoff per chunk.
    brief_chunks = []
    rolling_recap: list[str] = []
    prev_exit = None
    for chunk in notes_list:
        gid = int(chunk["group"])
        lo, hi = int(chunk["first_line"]), int(chunk["last_line"])
        scenes = chunk.get("scenes") or []
        chunk_summary = " ".join(str(sc.get("summary") or "").strip() for sc in scenes if sc.get("summary"))
        # Keep rolling recap bounded yet complete across the arc
        so_far = "\n".join(rolling_recap[-8:]) if rolling_recap else "(Opening of story)"
        brief_chunks.append({
            "group": gid,
            "first_line": lo,
            "last_line": hi,
            "entry_state": chunk.get("entry_state") or "",
            "prev_exit_state": prev_exit,
            "story_so_far": so_far,
            "scenes": scenes,
            "pair_dynamics": chunk.get("pair_dynamics") or [],
            "traps": chunk.get("traps") or [],
            "callbacks": [
                cb for cb in callback_index
                if any(lo <= n <= hi for n in (cb.get("line_nums") or []))
            ],
        })
        if chunk_summary:
            rolling_recap.append(f"[G{gid} #{lo}–#{hi}] {chunk_summary[:280]}")
        prev_exit = chunk.get("exit_state")

    briefs_data = {
        "project": scan_rep["overview"]["project_name"],
        "language_pair": scan_rep["overview"]["language_pair"],
        "explored_100pct": bool(val["ok"]),
        "coverage_pct": val["coverage_pct"],
        "global_identities": global_identities,
        "all_shifts": all_shifts,
        "callbacks": callback_index,
        "chunks": brief_chunks,
    }

    if out_briefs:
        os.makedirs(os.path.dirname(os.path.abspath(out_briefs)) or ".", exist_ok=True)
        with open(out_briefs, "w", encoding="utf-8") as f:
            json.dump(briefs_data, f, ensure_ascii=False, indent=1)

    ov = scan_rep["overview"]
    md = [
        f"# CATATAN CERITA / STORY NOTES — {ov['project_name']} ({ov['source_lang']} -> {ov['target_lang']})",
        "",
        f"- **Exploration Coverage**: {val['coverage_pct']}% ({val['lines_covered']}/{val['total_workable_lines']} workable lines across {len(notes_list)} group(s))",
        "- **Spoiler Policy**: Full unfiltered story truth (all twists, true identities, and route endings included for maximum translation accuracy and user sign-off).",
        "",
        "## 1. Full Story & Scene Arc (Start to Finish)",
        "| Group | File / Range | POV / Tone | Unfiltered Plot & Scene Summary |",
        "|---|---|---|---|",
    ]
    for chunk in notes_list:
        gid = chunk["group"]
        for sc in chunk.get("scenes") or []:
            rng = sc.get("line_range") or [chunk["first_line"], chunk["last_line"]]
            rng_s = f"#{rng[0]}–#{rng[-1]}" if isinstance(rng, list) and len(rng) >= 2 else f"#{chunk['first_line']}–#{chunk['last_line']}"
            pov_tone = " / ".join(x for x in (sc.get("pov"), sc.get("tone")) if x) or "—"
            summ = str(sc.get("summary") or "").replace("|", "\\|")
            md.append(f"| G{gid} | `{sc.get('file', '')}` ({rng_s}) | {pov_tone} | {summ} |")

    md += [
        "",
        "## 2. Characters, Voices & True Identities",
        "| Source Name | Target Render | Gender | Role & True Identity | Voice & Source Pronouns |",
        "|---|---|---|---|---|",
    ]
    for nm, c in char_merged.items():
        role_txt = "; ".join(c["roles"][:2])
        if c["true_identity"]:
            role_txt = (role_txt + f" | **TRUE IDENTITY**: {c['true_identity']}").strip(" |")
        voice_txt = "; ".join(c["voices"][:2])
        if c["pronouns_src"]:
            voice_txt = (voice_txt + f" (`{', '.join(sorted(c['pronouns_src']))}`)").strip()
        md.append(f"| {nm} | **{c['render']}** | {c['gender'] or '—'} | {_table_cell(role_txt) or '—'} | {_table_cell(voice_txt) or '—'} |")

    md += [
        "",
        "## 3. Dynamic Pairwise Pronoun & Address Matrix (Including Mid-Story Shifts)",
        "| Speaker -> Addressee | Source Form | Target Pronouns | Honorific / Address | Range & Shift Notes |",
        "|---|---|---|---|---|",
    ]
    seen_pairs = set()
    for pd in all_dynamics:
        key = (pd.get("speaker"), pd.get("addressee"), pd.get("target_pronouns"), pd.get("honorific"), pd.get("shift"))
        if key in seen_pairs:
            continue
        seen_pairs.add(key)
        rng = pd.get("line_range") or []
        rng_s = f"#{rng[0]}–#{rng[-1]}" if isinstance(rng, list) and len(rng) >= 2 else f"G{pd['group']}"
        sh = f" — **SHIFT**: {pd['shift']}" if pd.get("shift") else ""
        ev = f" (ev #{pd['evidence_line']})" if pd.get("evidence_line") else ""
        md.append(
            f"| {pd.get('speaker')} -> {pd.get('addressee')} | `{pd.get('src_address', '')}` | "
            f"**{pd.get('target_pronouns', '')}** | `{pd.get('honorific', '')}` | {rng_s}{ev}{sh} |".replace("\n", " ")
        )

    if all_terms:
        md += [
            "",
            "## 4. Discovered Worldbuilding, Places & Terms",
            "| Source | Proposed Target | Category | Notes |",
            "|---|---|---|---|",
        ]
        for src, tm in all_terms.items():
            dst = f"`{src}` (keep source)" if tm.get("keep_source") else str(tm.get("dst") or "")
            md.append(f"| `{src}` | {dst} | {tm.get('category', 'term')} | {_table_cell(tm.get('note'))} |")

    if callback_index:
        md += [
            "",
            "## 5. Cross-Chapter Callbacks, Motifs & Foreshadowing",
            "| Line(s) | Quote | Consistency Note |",
            "|---|---|---|",
        ]
        for cb in callback_index[:25]:
            lns = ", ".join(f"#{n}" for n in (cb.get("line_nums") or [])[:8])
            md.append(f"| {lns} | {_table_cell(cb.get('quote'))[:90]} | {_table_cell(cb.get('note'))} |")

    md += [
        "",
        "## 6. Project-Wide Policy Decisions (Require User Sign-Off Before Translation)",
        "| Policy | Options | Proposed / Decided |",
        "|---|---|---|",
        f"| Honorifics & kinship | Keep JP forms (`-san/-kun/Senpai/Nii-san`) / Localize (`Kak/Bang/Pak/Bu`) | `{(policies or {}).get('honorifics', 'keep-jp (confirm with user)')}` |",
        f"| Dialogue quotation style | Standard `\"...\"` / Japanese `「...」` (`kagikakko`) | `{(policies or {}).get('quotes', 'double (confirm with user)')}` |",
        f"| Peer pronoun baseline | `aku/kamu` / `aku/kau` / context-dropped | `{(policies or {}).get('pronoun_default', 'pairwise matrix above')}` |",
        f"| SFX & vocal fillers | Native Indonesian (`emm/hiks/deg/cih`) / Italicized SFX | `{(policies or {}).get('sfx', 'indonesian-natural')}` |",
    ]

    if all_ambiguities:
        md += ["", "## 7. Open Ambiguities & Questions for User Ruling"]
        for a_item in all_ambiguities:
            md.append(f"- {a_item}")
    md.append("")

    if out_notes:
        os.makedirs(os.path.dirname(os.path.abspath(out_notes)) or ".", exist_ok=True)
        with open(out_notes, "w", encoding="utf-8") as f:
            f.write("\n".join(md))

    if out_terms and all_terms:
        os.makedirs(os.path.dirname(os.path.abspath(out_terms)) or ".", exist_ok=True)
        with open(out_terms, "w", encoding="utf-8") as f:
            for src, tm in all_terms.items():
                cat = tm.get("category") or "term"
                dst = src if tm.get("keep_source") else (tm.get("dst") or src)
                note = f" {{{tm['note']}}}" if tm.get("note") else ""
                f.write(f"[{cat}] {src} = {dst}{note}\n")

    conv = None
    if propose_mode:
        conv = state.propose(
            cstl_path,
            mode=propose_mode,
            policies=policies,
            explored_100pct=bool(val["ok"]),
            note=f"100% story exploration merged ({val['lines_covered']} lines); awaiting user approval",
        )

    return {
        "validation": val,
        "notes_written": out_notes,
        "briefs_written": out_briefs,
        "terms_written": out_terms if (out_terms and all_terms) else None,
        "characters_count": len(char_merged),
        "terms_count": len(all_terms),
        "callbacks_count": len(callback_index),
        "conventions": conv,
    }


def find_scene_briefs_path(cstl_path: str, explicit_path: str | None = None) -> str | None:
    if explicit_path:
        return explicit_path if os.path.exists(explicit_path) else None
    cdir = os.path.dirname(os.path.abspath(cstl_path))
    for cand in (
        os.path.join(cdir, "scene_briefs.json"),
        os.path.join(cdir, "explore", "scene_briefs.json"),
    ):
        if os.path.exists(cand):
            return cand
    return None


def slice_scene_brief(briefs_data: dict, lo: int, hi: int) -> str:
    """Render rolling continuity + scene summary + line traps overlapping [lo, hi] for a worker bundle."""
    overlapping = [
        ch for ch in (briefs_data.get("chunks") or [])
        if int(ch.get("first_line", 0)) <= hi and int(ch.get("last_line", 0)) >= lo
    ]
    if not overlapping:
        return ""

    parts = ["## Scene Continuity, Story So Far & Line Traps (from 100% Story Exploration)"]
    first = overlapping[0]
    if first.get("story_so_far"):
        parts.append("### Story So Far (Leading Into This Batch)")
        parts.append(str(first["story_so_far"]).strip())
    if first.get("prev_exit_state") and isinstance(first["prev_exit_state"], dict):
        ex = first["prev_exit_state"]
        ex_bits = [f"{k}: {v}" for k, v in ex.items() if v]
        if ex_bits:
            parts.append("### Handoff State from Previous Subagent")
            parts += [f"- {b}" for b in ex_bits]

    if briefs_data.get("global_identities"):
        parts.append("### Global Identity Truths (Do Not Misgender / Misattribute)")
        for gi in briefs_data["global_identities"][:12]:
            parts.append(f"- `{gi['speaker']}` = {gi['true_identity']}")

    scenes_here = []
    for ch in overlapping:
        for sc in ch.get("scenes") or []:
            rng = sc.get("line_range") or [ch["first_line"], ch["last_line"]]
            if len(rng) >= 2 and (int(rng[0]) > hi or int(rng[-1]) < lo):
                continue
            scenes_here.append((rng, sc))
    if scenes_here:
        parts.append("### Active Scene Summary & Tone")
        for rng, sc in scenes_here:
            r_txt = f"#{rng[0]}–#{rng[-1]}" if len(rng) >= 2 else ""
            tone = f" [{sc['tone']}]" if sc.get("tone") else ""
            parts.append(f"- `{sc.get('file', '')}` {r_txt}{tone}: {sc.get('summary', '')}")

    shifts_here = [
        sh for sh in (briefs_data.get("all_shifts") or [])
        if not sh.get("line_range") or (int(sh["line_range"][0]) <= hi and int(sh["line_range"][-1]) >= lo)
        or (isinstance(sh.get("evidence_line"), int) and sh["evidence_line"] <= hi)
    ]
    if shifts_here:
        parts.append("### Active Relationship / Address Shifts")
        for sh in shifts_here[:10]:
            parts.append(f"- {sh.get('speaker')} -> {sh.get('addressee')}: `{sh.get('honorific', '')}` ({sh.get('target_pronouns', '')}) — {sh.get('shift')}")

    traps_here = []
    for ch in overlapping:
        for tr in ch.get("traps") or []:
            tnum = tr.get("line_num")
            if not isinstance(tnum, int) or (lo <= tnum <= hi):
                traps_here.append(tr)
    if traps_here:
        parts.append("### Line-Specific Translation Traps in This Batch")
        for tr in traps_here[:25]:
            q = f" `{tr['quote']}`" if tr.get("quote") else ""
            parts.append(f"- **#{tr.get('line_num')}**{q}: {tr.get('explanation', '')}")

    cbs_here = [
        cb for cb in (briefs_data.get("callbacks") or [])
        if any(lo <= int(n) <= hi for n in (cb.get("line_nums") or []) if isinstance(n, int))
    ]
    if cbs_here:
        parts.append("### Cross-Chapter Callbacks in This Batch (Keep Wording Consistent)")
        for cb in cbs_here[:15]:
            lns = ", ".join(f"#{n}" for n in (cb.get("line_nums") or []))
            parts.append(f"- Lines {lns} (`{cb.get('quote', '')}`): {cb.get('note', '')}")

    parts.append("")
    return "\n".join(parts)


def main(argv=None):
    ap = argparse.ArgumentParser(description="100%% Full-Script Story Exploration & Continuity Engine")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sc = sub.add_parser("scan", help="Instant 100%% mechanical corpus scan (cast, pronouns, address graph, callbacks)")
    sc.add_argument("cstl_path")
    sc.add_argument("--locked", default="", help="glossary.locked.json path")
    sc.add_argument("--out", help="Write JSON scan report here")
    sc.add_argument("--dossier", help="Write Markdown mechanical scan dossier here")
    sc.add_argument("--samples-per-speaker", type=int, default=4)

    sp = sub.add_parser("split", help="Split 100%% of workable lines into Explorer bundles for subagents")
    sp.add_argument("cstl_path")
    sp.add_argument("--out-dir", required=True, help="Directory for _manifest.json, exp_G_bundle.md, and notes_G.json")
    sp.add_argument("--target", type=int, default=1000, help="Target lines per Explorer chunk (default 1000)")
    sp.add_argument("--context", type=int, default=25, help="Boundary continuity lines before/after each chunk")
    sp.add_argument("--locked", default="", help="glossary.locked.json path")

    va = sub.add_parser("validate", help="Verify 100%% chunk/line coverage of Explorer notes_*.json")
    va.add_argument("cstl_path")
    va.add_argument("notes", nargs="+", metavar="NOTES_JSON")
    va.add_argument("--manifest", help="Explicit _manifest.json path")

    mg = sub.add_parser("merge", help="Merge Explorer notes_*.json into CATATAN_CERITA.md + scene_briefs.json")
    mg.add_argument("cstl_path")
    mg.add_argument("notes", nargs="+", metavar="NOTES_JSON")
    mg.add_argument("--scan", help="Explicit scan.json path")
    mg.add_argument("--locked", default="")
    mg.add_argument("--out-notes", required=True, help="Output path for CATATAN_CERITA.md / STORY_NOTES.md")
    mg.add_argument("--out-briefs", required=True, help="Output path for scene_briefs.json")
    mg.add_argument("--out-terms", help="Optional output path for discovered newterms.txt")
    mg.add_argument("--allow-partial", action="store_true", help="Allow merging incomplete exploration (sets explored_100pct=false)")
    mg.add_argument("--propose", action="store_true", help="Lock project in 'pending' pre-translation approval state")
    mg.add_argument("--mode", choices=["A", "H", "B", "C", "a", "h", "b", "c"], default="H")
    mg.add_argument("--policy", action="append", default=[], metavar="KEY=VAL")

    a = ap.parse_args(argv)
    if a.cmd == "scan":
        rep = scan_project(a.cstl_path, locked_path=a.locked, max_samples=a.samples_per_speaker)
        if a.out:
            os.makedirs(os.path.dirname(os.path.abspath(a.out)) or ".", exist_ok=True)
            with open(a.out, "w", encoding="utf-8") as f:
                json.dump(rep, f, ensure_ascii=False, indent=1)
        if a.dossier:
            os.makedirs(os.path.dirname(os.path.abspath(a.dossier)) or ".", exist_ok=True)
            with open(a.dossier, "w", encoding="utf-8") as f:
                f.write(format_scan_markdown(rep))
        if not a.out and not a.dossier:
            print(format_scan_markdown(rep), end="")
        else:
            ov = rep["overview"]
            print(
                f"scanned 100% ({ov['total_workable_lines']} lines, {len(rep['speakers'])} speakers, "
                f"{len(rep['pair_graph'])} address pairs, {len(rep['callbacks'])} callbacks)"
            )
        return 0

    if a.cmd == "split":
        try:
            mf = split_exploration(
                a.cstl_path,
                out_dir=a.out_dir,
                target=a.target,
                context=a.context,
                locked_path=a.locked,
            )
        except ValueError as e:
            ap.error(str(e))
        print(
            f"split {mf['total_workable_lines']} lines (100%) into {mf['groups_count']} exploration bundle(s) -> {a.out_dir}"
        )
        return 0

    if a.cmd == "validate":
        rep = validate_exploration(a.cstl_path, a.notes, manifest_path=a.manifest)
        print(json.dumps(rep, ensure_ascii=False, indent=1))
        return 0 if rep["ok"] else 1

    if a.cmd == "merge":
        try:
            pol = state.parse_policies(a.policy)
            res = merge_exploration(
                a.cstl_path,
                a.notes,
                scan_path=a.scan,
                locked_path=a.locked,
                out_notes=a.out_notes,
                out_briefs=a.out_briefs,
                out_terms=a.out_terms,
                allow_partial=a.allow_partial,
                propose_mode=a.mode if a.propose else None,
                policies=pol,
            )
        except ValueError as e:
            ap.error(str(e))
        st_msg = f", conventions={res['conventions']['status']}" if res["conventions"] else ""
        print(
            f"merged {res['validation']['coverage_pct']}% ({res['characters_count']} chars, "
            f"{res['terms_count']} terms, {res['callbacks_count']} callbacks){st_msg} -> {a.out_notes}, {a.out_briefs}"
        )
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
