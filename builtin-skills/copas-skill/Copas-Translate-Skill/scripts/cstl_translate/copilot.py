"""Human Co-Pilot workflows: uncertain/wordplay triage, Markdown worksheets, and wave checkpoints.

Subcommands:
  copilot questions     Compile worker uncertain_*.jsonl escalations into HUMAN_QUESTIONS.md
                        with context and candidate target options (A / B / C).
  copilot resolve       Apply human choices/custom rewrites from HUMAN_QUESTIONS.md to .copas
                        with source='user' provenance and permanent human_locked shield.
  copilot export-sheet  Export lines (by --range, --file, --lines, or --uncertain) to a clean,
                        zero-JSON-escaping Markdown worksheet for comfortable human editing.
  copilot import-sheet  Import edited Markdown worksheet back into .copas, validating tags
                        and permanently locking human-edited lines against AI overwrite.
  copilot checkpoint    Build a Mode H Wave/Chapter Co-Pilot digest (progress, QA warnings,
                        newterms conflicts, uncertain questions, and voice spot-check samples).
"""
from __future__ import annotations

import argparse
import collections
import glob
import hashlib
import json
import os
import re
from pathlib import Path

from . import audit, batch, cache as cache_mod, cstl_io, glossary as glossary_mod, state


def _discover_uncertain_files(cstl_path: str, explicit: list[str] | None = None) -> list[str]:
    if explicit:
        return [p for p in explicit if os.path.exists(p)]
    cdir = os.path.dirname(os.path.abspath(cstl_path))
    found = sorted(glob.glob(os.path.join(glob.escape(cdir), "par", "uncertain_*.jsonl")))
    found += sorted(glob.glob(os.path.join(glob.escape(cdir), "uncertain_*.jsonl")))
    return list(dict.fromkeys(found))


def load_uncertain_rows(paths: list[str]) -> list[dict]:
    by_line: collections.OrderedDict[int, dict] = collections.OrderedDict()
    for p in paths:
        if not os.path.exists(p):
            continue
        with open(p, encoding="utf-8-sig") as f:
            text = f.read()
        if p.lower().endswith(".jsonl"):
            raw_rows = [json.loads(ln) for ln in text.splitlines() if ln.strip()]
        else:
            parsed = json.load(open(p, encoding="utf-8-sig"))
            raw_rows = parsed if isinstance(parsed, list) else (parsed.get("items") or parsed.get("questions") or [])
        for r in raw_rows:
            if not isinstance(r, dict) or "line_num" not in r:
                continue
            by_line[int(r["line_num"])] = r
    return [by_line[k] for k in sorted(by_line)]


def _inline(value: object) -> str:
    # Worker notes and project dialogue cannot introduce worksheet directives.
    return str(value).replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")


def _revision(line: dict) -> str:
    fields = [line.get(k) for k in ("line_num", "file", "name", "message", "trans_name",
                                    "trans_message", "is_translated")]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()[:20]


def build_questions_md(cstl_path: str, uncertain_paths: list[str], out_md: str, *, rng=None) -> dict:
    data = cstl_io.ensure_cstl(cstl_io.load_cstl(cstl_path))
    ordered = [ln for ln in cstl_io.ordered_lines(data) if not ln.get("_hidden")]
    by_num = {int(ln["line_num"]): ln for ln in ordered}
    pos_by_num = {int(ln["line_num"]): i for i, ln in enumerate(ordered)}
    rows = load_uncertain_rows(uncertain_paths)
    if rng:
        rows = [r for r in rows if rng[0] <= int(r["line_num"]) <= rng[1]]

    md = [
        f"# HUMAN QUESTIONS & NUANCE TRIAGE — {_inline(data.get('projectName') or Path(cstl_path).stem)}",
        "",
        "Review AI-escalated lines below (puns, lyrics, ambiguous tone, cultural idioms).",
        "- Only change **Decision** after human review. Choose a full Translation key (`A`, `B`), "
        "`keep` to approve the current line, or `text: <complete translation>`. "
        "`pending` and `skip` leave the line untouched. Notes and suggestions never count as decisions.",
        f"- Apply rulings with: `python -m cstl_translate.copilot resolve \"{cstl_path}\" \"{out_md}\"` (all resolved lines become `human_locked`).",
        "",
    ]
    if not rows:
        md.append("*(No uncertain lines escalated in this wave.)*\n")
    for idx, r in enumerate(rows, 1):
        num = int(r["line_num"])
        ln = by_num.get(num, {})
        fn = ln.get("file") or r.get("file") or ""
        spk = ln.get("name") or "(narration)"
        tspk = ln.get("trans_name") or ""
        spk_disp = f"{spk} -> {tspk}" if (ln.get("name") and tspk) else spk
        kind = r.get("kind") or "nuance"
        chosen = _inline(r.get("chosen") or "").strip()

        pos = pos_by_num.get(num)
        ctx_bits = []
        if pos is not None:
            for dlt in (-1, 1):
                j = pos + dlt
                if 0 <= j < len(ordered) and ordered[j].get("file") == ln.get("file"):
                    nb = ordered[j]
                    nb_spk = f"{nb['name']}: " if nb.get("name") else ""
                    ctx_bits.append(f"`#{nb['line_num']}` {nb_spk}{(nb.get('message') or '').strip()[:90]}")

        opts = r.get("options") or {}
        if isinstance(opts, list):
            opts = {chr(ord("A") + i): v for i, v in enumerate(opts)}

        md.append(_inline(f"### Q{idx} — Line #{num} (`{fn}` · Speaker: {spk_disp}) [{kind}]"))
        md.append(f"<!-- revision: {_revision(ln)} -->")
        if ctx_bits:
            md.append("- **Context**: " + _inline(" | ".join(ctx_bits)))
        md.append(f"- **Source (`#{num}`)**: `{_inline(ln.get('message') or r.get('message') or '')}`")
        if ln.get("trans_message"):
            md.append(f"- **Current in Project**: `{_inline(ln['trans_message'])}`")
        md.append("- **Why AI Asked**: " + _inline(r.get('question') or r.get('note') or 'Multiple valid localization choices'))
        if chosen:
            md.append(f"- **Worker suggestion**: `{chosen}`")
        if isinstance(opts, dict):
            for k, val in opts.items():
                # Old workers put fragments and instructions in option strings.
                # Only an explicit translation field can supply a replacement.
                target = val.get("translation") if isinstance(val, dict) else None
                note = val.get("note") if isinstance(val, dict) else val
                if isinstance(target, str) and target.strip() and re.fullmatch("[A-Z]", str(k)):
                    md.append(f"- **Translation {k}**: `{_inline(target)}`")
                if note:
                    md.append(f"- **Note {_inline(k)}**: {_inline(note)}")
        md.append("- **Decision**: `pending`")
        md.append("")

    os.makedirs(os.path.dirname(os.path.abspath(out_md)) or ".", exist_ok=True)
    with open(out_md, "w", encoding="utf-8") as f:
        f.write("\n".join(md))
    return {"questions": len(rows), "out": out_md}


_Q_HEADER_RE = re.compile(r"^###\s+Q\d+\s+[—\-]+\s+Line\s+#(\d+)\b", re.M)
_OPT_LINE_RE = re.compile(r"^- \*\*Translation ([A-Z])\*\*: `(.*)`$")
_DECISION_RE = re.compile(r"^\s*-\s*\*\*Decision\*\*:\s*(.*?)\s*$")


def _unwrap_backticks(raw: str) -> str:
    s = re.sub(r"<!--.*?-->", "", raw).strip()
    if len(s) >= 4 and s.startswith("``") and s.endswith("``"):
        s = s[2:-2]
    elif len(s) >= 2 and s.startswith("`") and s.endswith("`"):
        s = s[1:-1]
    return s.replace("\\n", "\n")


def resolve_questions_md(cstl_path: str, questions_md: str, *, dry_run: bool = False,
                         expected_preview: str | None = None) -> dict:
    with open(questions_md, encoding="utf-8-sig") as f:
        text = f.read()
    data = cstl_io.ensure_cstl(cstl_io.load_cstl(cstl_path))
    by_num = {int(ln["line_num"]): ln for ln in data.get("lines", [])}

    headers = list(_Q_HEADER_RE.finditer(text))
    updates: list[dict] = []
    protected = state.human_locked(state.load(cstl_path), data)
    rejected: list[dict] = []
    seen: set[int] = set()
    skipped = 0

    for i, m in enumerate(headers):
        num = int(m.group(1))
        chunk = text[m.end(): headers[i + 1].start() if i + 1 < len(headers) else len(text)]
        opts: dict[str, str] = {}
        decisions = []
        duplicate_option = False
        for line in chunk.splitlines():
            om = _OPT_LINE_RE.match(line)
            if om:
                key, val_s = om.group(1), om.group(2)
                duplicate_option |= key in opts
                opts[key] = batch.normalize_message(val_s)
                continue
            dm = _DECISION_RE.match(line)
            if dm:
                decisions.append(dm.group(1))

        if not decisions:
            skipped += 1
            continue
        if len(decisions) != 1 or duplicate_option or num in seen:
            rejected.append({"line_num": num, "reason": "duplicate question, option or decision"})
            continue
        seen.add(num)
        cleaned = _unwrap_backticks(decisions[0]).strip()
        if not cleaned or cleaned.lower() in ("skip", "later", "pending"):
            skipped += 1
            continue

        cur_ln = by_num.get(num)
        if not cur_ln or cur_ln.get("_hidden"):
            rejected.append({"line_num": num, "reason": "line unavailable"})
            continue
        if num in protected:
            skipped += 1
            continue
        if f"<!-- revision: {_revision(cur_ln)} -->" not in chunk.splitlines():
            rejected.append({"line_num": num, "reason": "legacy or stale worksheet; regenerate questions and review"})
            continue
        if cleaned.upper() in opts:
            chosen_text = opts[cleaned.upper()]
            reason = f"selected option {cleaned.upper()}"
        elif cleaned.lower() == "keep":
            chosen_text = cur_ln.get("trans_message") or ""
            reason = "confirmed current translation"
        elif cleaned.lower().startswith("text:"):
            chosen_text = batch.normalize_message(cleaned[5:].strip())
            reason = "custom wording"
        else:
            rejected.append({"line_num": num, "reason": "choose a Translation key, keep, or text: <complete line>; notes cannot be applied"})
            continue
        if not chosen_text.strip():
            rejected.append({"line_num": num, "reason": "empty translation"})
            continue
        updates.append({"line_num": num, "trans_message": chosen_text,
                        "reason": f"human {reason} in {os.path.basename(questions_md)}"})

    preview = [{"line_num": row["line_num"], "before": by_num[row["line_num"]].get("trans_message") or "",
                "after": row["trans_message"]} for row in updates]
    preview_id = hashlib.sha256(json.dumps(preview).encode()).hexdigest()
    if expected_preview is not None and preview_id != expected_preview:
        rejected.append({"line_num": None, "reason": "preview changed; review again"})
    applied = locked_count = 0
    if updates and not rejected:
        res = batch.apply_rows(cstl_path, updates, source="user", reason="copilot resolve",
                               atomic=True, dry_run=dry_run)
        rejected = res["rejected"]
        if not dry_run and not rejected:
            applied = len(res["changes"])
            locked_count = state.lock_human_lines(cstl_path, [u["line_num"] for u in updates],
                                                  note="confirmed in HUMAN_QUESTIONS.md")
    return {
        "questions_found": len(headers),
        "updates_queued": len(updates),
        "applied": applied,
        "locked": locked_count,
        "preview": preview,
        "preview_id": preview_id,
        "rejected": rejected,
        "skipped": skipped,
    }


def export_worksheet(
    cstl_path: str,
    out_md: str,
    *,
    rng: tuple[int, int] | None = None,
    files: list[str] | None = None,
    only: set[int] | None = None,
    status: str = "all",
) -> dict:
    data = cstl_io.ensure_cstl(cstl_io.load_cstl(cstl_path))
    dec = state.load(cstl_path)
    hlocked = state.human_locked(dec, data)
    selected = list(cache_mod._select_lines(data, rng=rng, files=files, status=status, only=only))

    md = [
        f"# Human Co-Pilot Worksheet — {data.get('projectName') or Path(cstl_path).stem} ({data.get('source_lang')} -> {data.get('target_lang')})",
        "",
        "- Edit `Target Speaker` (for dialogue lines) and the text inside each ```` ```text ```` block freely (no JSON escaping needed).",
        f"- Save and import back with: `python -m cstl_translate.copilot import-sheet \"{cstl_path}\" \"{out_md}\"`",
        "- Every line you edit or translate here is logged as `source=user` and permanently `human_locked` so AI passes cannot overwrite it.",
        "",
    ]
    for ln in selected:
        num = int(ln["line_num"])
        fn = ln.get("file") or ""
        st_tags = ["translated" if ln.get("is_translated") else "untranslated"]
        if num in hlocked:
            st_tags.append("HUMAN-LOCKED")
        sname = ln.get("name")
        tname = ln.get("trans_name") or ""
        src_msg = (ln.get("message") or "").replace("\n", "\\n")
        tgt_msg = ln.get("trans_message") or ""
        fence = "````" if "```" in tgt_msg else "```"

        md.append("---")
        md.append(f"## #{num} · `{fn}` [{' · '.join(st_tags)}]")
        md.append(f"- **Source Speaker**: `{sname}`" if sname else "- **Source Speaker**: *(narration)*")
        md.append(f"- **Source Text**: `{src_msg}`")
        if sname:
            md.append(f"- **Target Speaker**: {tname}")
        md.append("- **Target Text**:")
        md.append(f"{fence}text")
        md.append(tgt_msg)
        md.append(fence)
        md.append("")

    os.makedirs(os.path.dirname(os.path.abspath(out_md)) or ".", exist_ok=True)
    with open(out_md, "w", encoding="utf-8") as f:
        f.write("\n".join(md))
    return {"exported": len(selected), "out": out_md}


_WS_SEC_RE = re.compile(r"^##\s+#(\d+)\b.*$", re.M)
_WS_TSPK_RE = re.compile(r"^\s*-\s*\*\*Target Speaker\*\*:\s*(.*?)\s*$", re.M)
_WS_FENCE_RE = re.compile(r"(`{3,4})text\r?\n(.*?)\r?\n\1", re.S)


def import_worksheet(
    cstl_path: str,
    sheet_md: str,
    *,
    dry_run: bool = False,
    allow_tag_mismatch: bool = False,
) -> dict:
    with open(sheet_md, encoding="utf-8-sig") as f:
        text = f.read()
    data = cstl_io.ensure_cstl(cstl_io.load_cstl(cstl_path))
    by_num = {int(ln["line_num"]): ln for ln in data.get("lines", [])}

    secs = list(_WS_SEC_RE.finditer(text))
    updates: list[dict] = []
    for i, m in enumerate(secs):
        num = int(m.group(1))
        chunk = text[m.end(): secs[i + 1].start() if i + 1 < len(secs) else len(text)]
        cur = by_num.get(num)
        if cur is None:
            continue
        fm = _WS_FENCE_RE.search(chunk)
        if not fm:
            continue
        new_msg = fm.group(2)
        sm = _WS_TSPK_RE.search(chunk)
        new_spk = sm.group(1).strip() if sm else None

        old_msg = cur.get("trans_message") or ""
        old_spk = cur.get("trans_name") or ""
        has_src_spk = bool((cur.get("name") or "").strip())

        # Skip untouched untranslated blank blocks
        if not new_msg.strip() and not cur.get("is_translated"):
            continue
        spk_changed = has_src_spk and (new_spk is not None) and (new_spk != old_spk) and bool(new_spk)
        msg_changed = new_msg != old_msg
        if msg_changed or spk_changed or (new_msg.strip() and not cur.get("is_translated")):
            row: dict = {"line_num": num, "trans_message": new_msg}
            if has_src_spk:
                row["trans_name"] = (new_spk if (new_spk and new_spk.strip()) else (old_spk or cur["name"]))
            updates.append(row)

    if dry_run or not updates:
        return {"parsed": len(secs), "changed": len(updates), "applied": 0, "rejected": []}

    res = batch.apply_rows(
        cstl_path,
        updates,
        source="user",
        reason=f"human worksheet ({os.path.basename(sheet_md)})",
        allow_tag_mismatch=allow_tag_mismatch,
    )
    return {
        "parsed": len(secs),
        "changed": len(updates),
        "applied": res["applied"],
        "rejected": res["rejected"],
    }


def build_checkpoint(
    cstl_path: str,
    out_md: str,
    *,
    par_dir: str | None = None,
    rng: tuple[int, int] | None = None,
    sample_count: int = 10,
) -> dict:
    data = cstl_io.ensure_cstl(cstl_io.load_cstl(cstl_path))
    dec = state.load(cstl_path)
    st = cache_mod.stats(data)
    hlocked = state.human_locked(dec, data)
    cdir = os.path.dirname(os.path.abspath(cstl_path))
    par_dir = par_dir or os.path.join(cdir, "par")

    audit_rep = audit.audit_project(cstl_path)
    uncertain_files = sorted(glob.glob(os.path.join(glob.escape(par_dir), "uncertain_*.jsonl")))
    uncertain_rows = load_uncertain_rows(uncertain_files)
    if rng:
        uncertain_rows = [r for r in uncertain_rows if rng[0] <= int(r["line_num"]) <= rng[1]]

    # Collect pending newterms and check cross-worker conflicts.
    nt_files = sorted(glob.glob(os.path.join(glob.escape(par_dir), "newterms_*.txt")))
    per_nt_file: dict[str, list[tuple[str, str, str, str]]] = {}
    nt_entries: list[dict] = []
    for nf in nt_files:
        parsed_rows = []
        for raw_ln in Path(nf).read_text(encoding="utf-8-sig").splitlines():
            pt = glossary_mod.parse_newterm(raw_ln)
            if pt:
                parsed_rows.append(pt)
                nt_entries.append({"src": pt[0], "dst": pt[1], "category": pt[2], "desc": pt[3]})
        if parsed_rows:
            per_nt_file[os.path.basename(nf)] = parsed_rows
    nt_conflicts = glossary_mod.newterm_conflicts(per_nt_file) if per_nt_file else {}

    # Representative translated lines for quick human voice check
    trans_lines = list(cache_mod._select_lines(data, rng=rng, status="translated"))
    step = max(1, len(trans_lines) // max(1, sample_count))
    samples = trans_lines[::step][:sample_count]

    questions_path = None
    if uncertain_rows:
        questions_path = os.path.join(os.path.dirname(os.path.abspath(out_md)) or cdir, "HUMAN_QUESTIONS.md")
        build_questions_md(cstl_path, uncertain_files, questions_path, rng=rng)

    pct = round(100.0 * st["translated"] / max(1, st["workable"]), 1)
    md = [
        f"# Mode H Wave Checkpoint — {st['projectName'] or Path(cstl_path).stem}",
        "",
        f"- **Progress**: {st['translated']}/{st['workable']} lines ({pct}%) · **Human-Locked**: {len(hlocked)} line(s)",
        f"- **Audit Summary**: " + (", ".join(f"`{k}`={v['count']}" for k, v in list(audit_rep.items())[:8]) or "clean (0 issues)"),
        f"- **Escalated Human Questions**: {len(uncertain_rows)}" + (f" -> see `{questions_path}`" if questions_path else ""),
        f"- **Candidate New Terms**: {len(nt_entries)}" + (f" (**{len(nt_conflicts)} CONFLICT(s)**)" if nt_conflicts else ""),
        "",
    ]

    if nt_entries:
        md += [
            "## 1. New Terms Discovered in This Wave (Confirm or Adjust Before Next Wave)",
            "| Category | Source | Proposed Target | Note |",
            "|---|---|---|---|",
        ]
        seen_nt = set()
        for e in nt_entries:
            k = (e.get("src"), e.get("dst"))
            if k in seen_nt:
                continue
            seen_nt.add(k)
            c_flag = " **[CONFLICT]**" if str(e.get("src", "")).lower() in nt_conflicts else ""
            md.append(f"| {e.get('category', 'term')} | `{e.get('src', '')}`{c_flag} | `{e.get('dst', '')}` | {e.get('desc', '')} |")
        md.append("")

    if uncertain_rows:
        md += [
            "## 2. Escalated Uncertain / Wordplay Lines (Preview)",
            "| Line | Kind | Question | Worker suggestion (pending) |",
            "|---|---|---|---|",
        ]
        for r in uncertain_rows[:20]:
            opts = r.get("options") or {}
            ch = str(r.get("chosen") or "")
            ch_txt = opts.get(ch, ch) if isinstance(opts, dict) else ch
            if isinstance(ch_txt, dict):
                ch_txt = ch_txt.get("translation") or ch_txt.get("note") or ch
            md.append(f"| #{r['line_num']} | {r.get('kind', 'nuance')} | {str(r.get('question') or '')[:70]} | `{str(ch_txt)[:70]}` |")
        md.append("")

    if samples:
        md += [
            "## 3. Voice & Register Spot-Check Samples",
            "| Line | File | Speaker | Source | Current Translation |",
            "|---|---|---|---|---|",
        ]
        for ln in samples:
            spk = f"{ln.get('name')} -> **{ln.get('trans_name')}**" if ln.get("name") else "*(narration)*"
            s_txt = (ln.get("message") or "").replace("|", "\\|").replace("\n", " ")[:75]
            t_txt = (ln.get("trans_message") or "").replace("|", "\\|").replace("\n", " ")[:85]
            md.append(f"| #{ln['line_num']} | `{ln.get('file', '')}` | {spk} | {s_txt} | {t_txt} |")
        md.append("")

    os.makedirs(os.path.dirname(os.path.abspath(out_md)) or ".", exist_ok=True)
    with open(out_md, "w", encoding="utf-8") as f:
        f.write("\n".join(md))
    return {
        "out": out_md,
        "questions": len(uncertain_rows),
        "questions_file": questions_path,
        "newterms": len(nt_entries),
        "samples": len(samples),
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="Human Co-Pilot workflows (questions, worksheets, wave checkpoints)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    q = sub.add_parser("questions", help="Compile uncertain_*.jsonl escalations into HUMAN_QUESTIONS.md")
    q.add_argument("cstl_path")
    q.add_argument("files", nargs="*", help="uncertain_*.jsonl paths (auto-discovered in work/par if omitted)")
    q.add_argument("--out", required=True, help="Output HUMAN_QUESTIONS.md path")

    rs = sub.add_parser("resolve", help="Apply human choices/edits from HUMAN_QUESTIONS.md and lock lines")
    rs.add_argument("cstl_path")
    rs.add_argument("questions_md")
    rs.add_argument("--dry-run", action="store_true")
    rs.add_argument("--preview-json", action="store_true", help="Validate and print proposed lines without saving")
    rs.add_argument("--expected-preview", help="Only commit the reviewed preview ID")

    ex = sub.add_parser("export-sheet", help="Export lines into a clean Markdown worksheet for human editing")
    ex.add_argument("cstl_path")
    ex.add_argument("--range", metavar="A-B")
    ex.add_argument("--file", action="append", dest="files")
    ex.add_argument("--lines", nargs="*", type=int, default=[])
    ex.add_argument("--uncertain", nargs="*", help="Export only lines escalated in uncertain_*.jsonl")
    ex.add_argument("--status", choices=["all", "translated", "untranslated", "polished"], default="all")
    ex.add_argument("--out", required=True)

    im = sub.add_parser("import-sheet", help="Import human-edited Markdown worksheet back into .copas with user lock")
    im.add_argument("cstl_path")
    im.add_argument("sheet_md")
    im.add_argument("--dry-run", action="store_true")
    im.add_argument("--allow-tag-mismatch", action="store_true")

    cp = sub.add_parser("checkpoint", help="Generate Mode H Wave/Chapter Co-Pilot summary")
    cp.add_argument("cstl_path")
    cp.add_argument("--par-dir", help="Parallel work dir (default <project_dir>/par)")
    cp.add_argument("--range", metavar="A-B")
    cp.add_argument("--samples", type=int, default=10)
    cp.add_argument("--out", required=True)

    a = ap.parse_args(argv)
    if a.cmd == "questions":
        u_files = _discover_uncertain_files(a.cstl_path, a.files or None)
        res = build_questions_md(a.cstl_path, u_files, a.out)
        print(f"compiled {res['questions']} question(s) -> {res['out']}")
        return 0

    if a.cmd == "resolve":
        res = resolve_questions_md(a.cstl_path, a.questions_md, dry_run=a.dry_run or a.preview_json,
                                   expected_preview=a.expected_preview)
        if a.preview_json and not res["rejected"]:
            print(json.dumps(res))
            return 0
        print(
            f"questions={res['questions_found']}, queued={res['updates_queued']}, applied={res['applied']}, "
            f"locked={res['locked']}, rejected={len(res['rejected'])}, skipped={res['skipped']}"
        )
        for issue in res["rejected"][:20]:
            print(f"rejected #{issue['line_num']}: {issue['reason']}")
        return 1 if res["rejected"] else 0

    if a.cmd == "export-sheet":
        try:
            rng = cache_mod.parse_range(a.range)
        except ValueError as e:
            ap.error(str(e))
        only_set: set[int] | None = None
        if a.lines or a.uncertain is not None:
            only_set = set(a.lines or [])
            if a.uncertain is not None:
                u_files = _discover_uncertain_files(a.cstl_path, a.uncertain or None)
                only_set.update(int(r["line_num"]) for r in load_uncertain_rows(u_files))
        res = export_worksheet(a.cstl_path, a.out, rng=rng, files=a.files, only=only_set, status=a.status)
        print(f"exported {res['exported']} line(s) -> {res['out']}")
        return 0

    if a.cmd == "import-sheet":
        res = import_worksheet(a.cstl_path, a.sheet_md, dry_run=a.dry_run, allow_tag_mismatch=a.allow_tag_mismatch)
        print(
            f"worksheet parsed={res['parsed']}, changed={res['changed']}, "
            f"applied={res['applied']}, rejected={len(res['rejected'])}"
        )
        return 1 if res["rejected"] else 0

    if a.cmd == "checkpoint":
        try:
            rng = cache_mod.parse_range(a.range)
        except ValueError as e:
            ap.error(str(e))
        res = build_checkpoint(a.cstl_path, a.out, par_dir=a.par_dir, rng=rng, sample_count=a.samples)
        print(
            f"checkpoint -> {res['out']} (questions={res['questions']}, "
            f"newterms={res['newterms']}, samples={res['samples']})"
        )
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
