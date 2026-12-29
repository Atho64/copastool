"""Per-project state every stage reads, stored next to the project backup.

  <project>.decisions.json   conventions/approval gate, settled renderings, source errata,
                             per-line token exceptions, project lint rules
  <project>.provenance.jsonl one row per line changed by `batch apply --source ...`
                             (what changed, why, and snippets a later pass must not restore)

  state show <project>
  state propose <project> [--mode A|H|B|C] [--policy K=V ...] [--explored-100pct] [--note ...]
  state approve <project> [--by user|auto] [--mode A|H|B|C] [--policy K=V ...] [--note ...]
  state revoke <project> [--note ...]
  state lock-lines <project> [--range A-B] [--lines N ...] [--unlock] [--note ...]
  state limit <project> [--max-line-chars N] [--max-lines-per-box N] [--max-cp932-bytes N] [--cp932-safe] [--hard] [--clear]
  state settle <project> --dst "Kak Mugi" [--src 麦先輩] [--note ...]
  state errata <project> LINE --note ...
  state token-exception <project> LINE --reason ...
  state lint-rule <project> NAME --re REGEX [--msg ...]
  state card <project> [--range A-B]          compact rule card for an agent prompt
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import time

EMPTY = {"settled": [], "errata": {}, "token_exceptions": {}, "lint": [], "conventions": {}, "limits": {}, "human_locked": {}}
CALIBRATION_MAX_LINES = 30
PROTECTED_SOURCES = ("dual", "external", "codex", "user", "editor")
_WORDISH = re.compile(r"[A-Za-z\u3040-\u30ff\u3400-\u9fff]")


def _base(project: str) -> str:
    return os.path.abspath(project)


def decisions_path(project: str) -> str:
    p = _base(project) + ".decisions.json"
    if not os.path.exists(p):
        alt = os.path.join(os.path.dirname(_base(project)), "decisions.json")
        if os.path.exists(alt):
            return alt
    return p


def provenance_path(project: str) -> str:
    p = _base(project) + ".provenance.jsonl"
    if not os.path.exists(p):
        alt = os.path.join(os.path.dirname(_base(project)), "provenance.jsonl")
        if os.path.exists(alt):
            return alt
    return p


def load(project: str | None) -> dict:
    d = {k: (list(v) if isinstance(v, list) else dict(v)) for k, v in EMPTY.items()}
    if project:
        p = decisions_path(project)
        if os.path.exists(p):
            with open(p, encoding="utf-8-sig") as f:
                d.update(json.load(f))
    return d


def save(project: str, d: dict) -> None:
    p = _base(project) + ".decisions.json"
    tmp = p + f".tmp.{os.getpid()}"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=1)
        os.replace(tmp, p)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def token_exceptions(d: dict) -> set[int]:
    exc = set()
    for key in ("token_exceptions", "tag_exceptions"):
        for k in (d.get(key) or {}):
            exc.add(int(k))
    return exc


def settled_dst(d: dict) -> list[str]:
    return [s["dst"] for s in d.get("settled", []) if (s.get("dst") or "").strip()]


def lint_rules(d: dict) -> list[tuple[str, re.Pattern, str]]:
    return [(r["name"], re.compile(r["re"]), r.get("msg", "")) for r in d.get("lint", [])]


def parse_policies(items: list[str] | None) -> dict[str, str]:
    out: dict[str, str] = {}
    for raw in items or []:
        if "=" not in raw:
            raise ValueError(f"invalid --policy {raw!r}: expected KEY=VALUE")
        k, v = raw.split("=", 1)
        k, v = k.strip(), v.strip()
        if not k or not v:
            raise ValueError(f"invalid --policy {raw!r}: non-empty KEY and VALUE required")
        out[k] = v
    return out


def conventions(d: dict) -> dict:
    c = d.get("conventions")
    return dict(c) if isinstance(c, dict) else {}


def limits(d: dict) -> dict:
    lim = d.get("limits")
    return dict(lim) if isinstance(lim, dict) else {}


def human_locked(d: dict, data: dict | None = None) -> set[int]:
    """Line numbers authored/approved directly by the human and shielded from AI overwrite."""
    out = {int(k) for k in (d.get("human_locked") or {})}
    if data:
        for ln in data.get("lines", []):
            if (ln.get("human_locked") or ln.get("_human_locked")) and "line_num" in ln:
                out.add(int(ln["line_num"]))
    return out


def project_locks(project: str, d: dict) -> set[int]:
    from .cstl_io import load_cstl
    return human_locked(d, load_cstl(project) if os.path.isfile(project) else None)


def lock_human_lines(project: str, line_nums: list[int] | set[int], *, note: str = "human-authored", unlock: bool = False) -> int:
    d = load(project)
    hl = dict(d.get("human_locked") or {})
    changed = 0
    for n in sorted({int(x) for x in line_nums}):
        key = str(n)
        if unlock:
            if key in hl:
                del hl[key]
                changed += 1
        else:
            hl[key] = note or "human-authored"
            changed += 1
    d["human_locked"] = hl
    save(project, d)
    return changed


def set_limits(
    project: str,
    *,
    max_line_chars: int | None = None,
    max_lines_per_box: int | None = None,
    max_cp932_bytes: int | None = None,
    cp932_safe: bool | None = None,
    hard: bool | None = None,
    clear: bool = False,
) -> dict:
    d = load(project)
    cur = {} if clear else limits(d)
    if max_line_chars is not None:
        cur["max_line_chars"] = int(max_line_chars)
    if max_lines_per_box is not None:
        cur["max_lines_per_box"] = int(max_lines_per_box)
    if max_cp932_bytes is not None:
        cur["max_cp932_bytes"] = int(max_cp932_bytes)
    if cp932_safe is not None:
        cur["cp932_safe"] = bool(cp932_safe)
    if hard is not None:
        cur["hard"] = bool(hard)
    d["limits"] = cur
    save(project, d)
    return cur


def propose(
    project: str,
    *,
    mode: str = "A",
    policies: dict[str, str] | None = None,
    explored_100pct: bool | None = None,
    note: str | None = None,
) -> dict:
    d = load(project)
    cur = conventions(d)
    merged_pol = dict(cur.get("policies") or {})
    if policies:
        merged_pol.update(policies)
    cur["status"] = "pending"
    cur["mode"] = (mode or cur.get("mode") or "A").upper()
    if explored_100pct is not None:
        cur["explored_100pct"] = bool(explored_100pct)
    if merged_pol:
        cur["policies"] = merged_pol
    cur["proposed_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    if note is not None and note != "":
        cur["note"] = note
    d["conventions"] = cur
    save(project, d)
    return cur


def approve(
    project: str,
    *,
    by: str = "user",
    mode: str | None = None,
    policies: dict[str, str] | None = None,
    explored_100pct: bool | None = None,
    note: str | None = None,
) -> dict:
    d = load(project)
    cur = conventions(d)
    merged_pol = dict(cur.get("policies") or {})
    if policies:
        merged_pol.update(policies)
    who = (by or "user").strip().lower()
    cur["status"] = "auto" if who == "auto" else "approved"
    cur["approved_by"] = who
    cur["mode"] = (mode or cur.get("mode") or ("C" if who == "auto" else "A")).upper()
    if explored_100pct is not None:
        cur["explored_100pct"] = bool(explored_100pct)
    if merged_pol:
        cur["policies"] = merged_pol
    cur["approved_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    if note is not None and note != "":
        cur["note"] = note
    d["conventions"] = cur
    save(project, d)
    return cur


def revoke(project: str, *, note: str | None = None) -> dict:
    d = load(project)
    cur = conventions(d)
    cur["status"] = "pending"
    cur["revoked_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    if note is not None and note != "":
        cur["note"] = note
    d["conventions"] = cur
    save(project, d)
    return cur


def check_translation_gate(
    project: str | None,
    *,
    require_approval: bool = False,
    line_count: int | None = None,
    calibration: bool = False,
    force: bool = False,
) -> None:
    if force or not project:
        return
    c = conventions(load(project))
    st = str(c.get("status") or "").strip().lower()
    if calibration:
        if line_count is not None and line_count > CALIBRATION_MAX_LINES:
            raise ValueError(
                f"--calibration allows at most {CALIBRATION_MAX_LINES} lines (got {line_count}); "
                f"run 'state approve {project}' before mass translation"
            )
        return
    if st == "pending":
        raise ValueError(
            "project conventions are 'pending' user approval: present the full story breakdown, "
            "convention proposal, and voice preview to the user first, then run "
            f"'state approve {project}' once approved (or pass --calibration for <={CALIBRATION_MAX_LINES} preview lines)"
        )
    if require_approval and st not in ("approved", "auto"):
        raise ValueError(
            "translation requires approved conventions (--require-approval): complete 100% story exploration "
            f"('explore ... --propose') and run 'state approve {project}' after user sign-off"
        )


def removed_snippets(old: str, new: str, min_chars: int = 3, ctx: int = 2) -> list[str]:
    """Chunks a fix removed from `old` (with a little surrounding context)."""
    sm = difflib.SequenceMatcher(None, old, new, autojunk=False)
    out = []
    for op, a1, a2, _, _ in sm.get_opcodes():
        if op in ("replace", "delete") and len(_WORDISH.findall(old[a1:a2])) >= min_chars:
            out.append(old[max(0, a1 - ctx):a2 + ctx].strip())
    return out


def record(project: str, rows: list[dict]) -> None:
    if not rows:
        return
    with open(provenance_path(project), "a", encoding="utf-8") as f:
        for r in rows:
            r = dict(r)
            r.setdefault("ts", time.strftime("%Y-%m-%dT%H:%M:%S"))
            r["removed"] = removed_snippets(r.get("before") or "", r.get("after") or "")
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def history(project: str | None) -> dict[int, list[dict]]:
    out: dict[int, list[dict]] = {}
    p = provenance_path(project) if project else ""
    if p and os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    r = json.loads(line)
                    out.setdefault(int(r["line_num"]), []).append(r)
    return out


def protected_removals(project: str | None) -> dict[int, set[str]]:
    """Snippets a meaning fix removed, per line: a later pass must not reintroduce them."""
    out: dict[int, set[str]] = {}
    for num, rows in history(project).items():
        for r in rows:
            if str(r.get("source", "")).split(":")[0] in PROTECTED_SOURCES:
                out.setdefault(num, set()).update(r.get("removed", []))
    return out


def card(project: str, lo: int | None = None, hi: int | None = None) -> str:
    d = load(project)
    c = conventions(d)
    inr = (lambda i: True) if lo is None else (lambda i: lo <= i <= hi)
    L: list[str] = []
    if c.get("status") or c.get("policies"):
        st = c.get("status", "unset")
        hdr = "## Approved Project Conventions" if st in ("approved", "auto") else "## Project Conventions (pending approval)"
        L.append(hdr)
        meta = [f"status={st}"]
        if c.get("mode"):
            meta.append(f"mode={c['mode']}")
        if c.get("approved_by"):
            meta.append(f"by={c['approved_by']}")
        if c.get("explored_100pct"):
            meta.append("explored=100%")
        L.append("- " + ", ".join(meta))
        for pk, pv in sorted((c.get("policies") or {}).items()):
            L.append(f"- policy `{pk}`: {pv}")
        if c.get("note"):
            L.append(f"- note: {c['note']}")
    lim = limits(d)
    if lim:
        L.append("## Engine Display & Length Limits (" + ("HARD gate" if lim.get("hard") else "warning") + ")")
        for lk in ("max_line_chars", "max_lines_per_box", "max_cp932_bytes", "cp932_safe"):
            if lk in lim and lim[lk] is not None and lim[lk] is not False:
                L.append(f"- `{lk}`: {lim[lk]}")
    hl_in = sorted(n for n in project_locks(project, d) if inr(n))
    if hl_in:
        preview_hl = ", ".join(f"#{n}" for n in hl_in[:25]) + (" ..." if len(hl_in) > 25 else "")
        L.append(f"## Human-Locked Lines (do NOT alter or overwrite: {len(hl_in)} line(s))")
        L.append(f"- {preview_hl}")
    if d["settled"]:
        L.append("## Settled renderings (keep; do not report)")
        L += [f"- {s.get('src') + ' -> ' if s.get('src') else ''}{s['dst']}"
              + (f" ({s['note']})" if s.get("note") else "") for s in d["settled"]]
    err = {int(k): v for k, v in d["errata"].items() if inr(int(k))}
    if err:
        L.append("## Source errata (already handled; do not report)")
        L += [f"- {k}: {v}" for k, v in sorted(err.items())]
    tex = {int(k): v for k, v in {**(d.get("tag_exceptions") or {}), **(d.get("token_exceptions") or {})}.items() if inr(int(k))}
    if tex:
        L.append("## Token-count exceptions (not errors)")
        L += [f"- {k}: {v}" for k, v in sorted(tex.items())]
    if d["lint"]:
        L.append("## Project lint rules (a match is a warning)")
        L += [f"- {r['name']}: /{r['re']}/ {r.get('msg', '')}".rstrip() for r in d["lint"]]
    fixed = [(i, r) for i, rs in sorted(history(project).items()) if inr(i) for r in rs
             if str(r.get("source", "")).split(":")[0] in PROTECTED_SOURCES and r.get("reason")]
    if fixed:
        L.append("## Meaning fixes already made (do not revert)")
        L += [f"- {i}: {r['reason']}" for i, r in fixed]
    return "\n".join(L) + ("\n" if L else "")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Project decisions / errata / token exceptions / provenance")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("show").add_argument("project")
    pr = sub.add_parser("propose", help="Mark project conventions pending user approval")
    pr.add_argument("project")
    pr.add_argument("--mode", choices=["A", "H", "B", "C", "a", "h", "b", "c"], default="H")
    pr.add_argument("--policy", action="append", default=[], metavar="KEY=VAL")
    pr.add_argument("--explored-100pct", action="store_true")
    pr.add_argument("--note", default="")
    av = sub.add_parser("approve", help="Record user (or Mode C auto) convention sign-off")
    av.add_argument("project")
    av.add_argument("--by", choices=["user", "auto"], default="user")
    av.add_argument("--mode", choices=["A", "H", "B", "C", "a", "h", "b", "c"])
    av.add_argument("--policy", action="append", default=[], metavar="KEY=VAL")
    av.add_argument("--explored-100pct", action="store_true")
    av.add_argument("--note", default="")
    rv = sub.add_parser("revoke", aliases=["revoke-approval"], help="Reset conventions back to pending")
    rv.add_argument("project")
    rv.add_argument("--note", default="")
    ll = sub.add_parser("lock-lines", help="Lock (or --unlock) human-edited lines against AI overwrite")
    ll.add_argument("project")
    ll.add_argument("--range", metavar="A-B")
    ll.add_argument("--lines", nargs="*", type=int, default=[])
    ll.add_argument("--unlock", action="store_true")
    ll.add_argument("--note", default="human-locked")
    lm = sub.add_parser("limit", help="Configure engine textbox width, line count, or CP932 encoding limits")
    lm.add_argument("project")
    lm.add_argument("--max-line-chars", type=int, help="Max visible characters per visual line (split on \\n)")
    lm.add_argument("--max-lines-per-box", type=int, help="Max \\n-separated lines per textbox entry")
    lm.add_argument("--max-cp932-bytes", type=int, help="Max total CP932 byte length per entry (for fixed-slot patching)")
    lm.add_argument("--cp932-safe", action="store_true", help="Flag characters unencodable in Shift-JIS / CP932")
    lm.add_argument("--hard", action="store_true", help="Enforce limits as blocking hard errors in audit/validate/write")
    lm.add_argument("--clear", action="store_true", help="Clear existing engine limits")
    s = sub.add_parser("settle"); s.add_argument("project"); s.add_argument("--dst", required=True)
    s.add_argument("--src"); s.add_argument("--note")
    e = sub.add_parser("errata"); e.add_argument("project"); e.add_argument("line", type=int)
    e.add_argument("--note", required=True)
    t = sub.add_parser("token-exception", aliases=["tag-exception"]); t.add_argument("project"); t.add_argument("line", type=int)
    t.add_argument("--reason", required=True)
    lr = sub.add_parser("lint-rule"); lr.add_argument("project"); lr.add_argument("name")
    lr.add_argument("--re", required=True); lr.add_argument("--msg", default="")
    c = sub.add_parser("card"); c.add_argument("project"); c.add_argument("--range", metavar="A-B")
    a = ap.parse_args(argv)
    d = load(a.project)
    if a.cmd == "show":
        cv = conventions(d)
        lim = limits(d)
        c_str = cv.get("status", "unset")
        if cv.get("mode"):
            c_str += f"(mode={cv['mode']}" + (f",by={cv['approved_by']}" if cv.get("approved_by") else "") + (",100%" if cv.get("explored_100pct") else "") + ")"
        lim_str = f", limits {lim}" if lim else ""
        hl_cnt = len(project_locks(a.project, d))
        hl_str = f", human_locked {hl_cnt}" if hl_cnt else ""
        print(f"conventions {c_str}{lim_str}{hl_str}, settled {len(d['settled'])}, errata {len(d['errata'])}, token_exceptions "
              f"{len(token_exceptions(d))}, lint {len(d['lint'])}, provenance lines {len(history(a.project))}")
        return 0
    if a.cmd == "card":
        lo = hi = None
        if a.range:
            lo, hi = (int(x) for x in a.range.split("-", 1))
        print(card(a.project, lo, hi), end="")
        return 0
    if a.cmd == "propose":
        try:
            pol = parse_policies(a.policy)
        except ValueError as err:
            ap.error(str(err))
        cur = propose(
            a.project,
            mode=a.mode,
            policies=pol,
            explored_100pct=True if a.explored_100pct else None,
            note=a.note or None,
        )
        print(f"conventions={cur['status']} (mode {cur['mode']}) -> {decisions_path(a.project)}")
        return 0
    if a.cmd == "approve":
        try:
            pol = parse_policies(a.policy)
        except ValueError as err:
            ap.error(str(err))
        cur = approve(
            a.project,
            by=a.by,
            mode=a.mode,
            policies=pol,
            explored_100pct=True if a.explored_100pct else None,
            note=a.note or None,
        )
        print(f"conventions={cur['status']} (mode {cur['mode']}, by {cur['approved_by']}) -> {decisions_path(a.project)}")
        return 0
    if a.cmd in ("revoke", "revoke-approval"):
        cur = revoke(a.project, note=a.note or None)
        print(f"conventions={cur['status']} -> {decisions_path(a.project)}")
        return 0
    if a.cmd == "limit":
        cur = set_limits(
            a.project,
            max_line_chars=a.max_line_chars,
            max_lines_per_box=a.max_lines_per_box,
            max_cp932_bytes=a.max_cp932_bytes,
            cp932_safe=True if a.cp932_safe else None,
            hard=True if a.hard else None,
            clear=a.clear,
        )
        print(f"limits={cur} -> {decisions_path(a.project)}")
        return 0
    if a.cmd == "lock-lines":
        nums = set(a.lines or [])
        if a.range:
            lo_s, hi_s = a.range.split("-", 1)
            nums.update(range(int(lo_s), int(hi_s) + 1))
        if not nums:
            ap.error("specify --range A-B and/or --lines N ...")
        cnt = lock_human_lines(a.project, nums, note=a.note, unlock=a.unlock)
        verb = "unlocked" if a.unlock else "locked"
        print(f"{verb} {cnt} line(s) -> {decisions_path(a.project)}")
        return 0
    if a.cmd == "settle":
        d["settled"] = [x for x in d["settled"] if x.get("dst") != a.dst]
        d["settled"].append({k: v for k, v in (("dst", a.dst), ("src", a.src), ("note", a.note)) if v})
    elif a.cmd == "errata":
        d["errata"][str(a.line)] = a.note
    elif a.cmd in ("token-exception", "tag-exception"):
        d["token_exceptions"][str(a.line)] = a.reason
    elif a.cmd == "lint-rule":
        re.compile(a.re)
        d["lint"] = [x for x in d["lint"] if x["name"] != a.name] + [{"name": a.name, "re": a.re, "msg": a.msg}]
    save(a.project, d)
    print(f"saved -> {decisions_path(a.project)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
