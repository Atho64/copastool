#!/usr/bin/env python3
"""Pemeriksa honorifik Jepang -> Indonesia untuk skill honorific-jp-id.

Menerima JSON lewat stdin: {"lines": [{"line_num": 1, "source": "...", "translation": "..."}]}
atau {"text": "..."} dan mengeluarkan JSON ke stdout:
{"ok": true, "checked": N, "findings": [{"line_num": ..., "kind": ..., "message": ...}]}
"""
import json
import re
import sys

# Kanji/kana honorific -> romanisasi yang diharapkan (pilihan pertama = rekomendasi).
HONORIFICS = [
    ("先輩", "senpai"),
    ("先生", "sensei"),
    ("様", "sama"),
    ("ちゃん", "chan"),
    ("くん", "kun"),
    ("君", "kun"),
    ("さん", "san"),
    ("殿", "dono"),
    ("氏", "shi"),
]
KINSHIP = ["tuan", "nyonya", "nona", "kak", "mas", "mbak", "om", "tante", "bapak", "ibu"]


def to_entries(payload):
    if isinstance(payload, dict) and isinstance(payload.get("lines"), list):
        out = []
        for idx, item in enumerate(payload["lines"]):
            if isinstance(item, dict):
                out.append({
                    "line_num": item.get("line_num", idx + 1),
                    "source": str(item.get("source", "")),
                    "translation": str(item.get("translation", "")),
                })
        return out
    if isinstance(payload, dict) and isinstance(payload.get("text"), str):
        return [{"line_num": 1, "source": payload["text"], "translation": str(payload.get("translation", ""))}]
    if isinstance(payload, list):
        return [{
            "line_num": (i + 1) if not isinstance(x, dict) else x.get("line_num", i + 1),
            "source": str(x.get("source", "")) if isinstance(x, dict) else str(x),
            "translation": str(x.get("translation", "")) if isinstance(x, dict) else "",
        } for i, x in enumerate(payload)]
    raise ValueError("Payload harus berupa object dengan field 'lines' (array) atau 'text'.")


def check_entry(entry):
    src = entry["source"]
    tr = entry["translation"]
    low = tr.lower()
    findings = []
    for jp, romaji in HONORIFICS:
        if jp not in src:
            continue
        preserved = re.search(r"(?<![a-z])" + re.escape(romaji), low) is not None or (romaji + "-") in low
        if not preserved:
            findings.append({
                "line_num": entry["line_num"],
                "kind": "honorific_dropped",
                "message": "Honorifik '%s' di sumber hilang; pertahankan sebagai '-%s' atau sesuai glosarium." % (jp, romaji),
                "source": src,
                "translation": tr,
            })
            break
    # Mendeteksi honorifik romanisasi yang ditambahkan tanpa dasar di sumber.
    if not any(jp in src for jp, _ in HONORIFICS):
        for jp, romaji in HONORIFICS:
            # 'sama' adalah kata umum Bahasa Indonesia; jangan anggap honorifik.
            if romaji == 'sama':
                continue
            if re.search(r"(?<![a-z])" + re.escape(romaji) + r"(?![a-z])", low):
                # Nama bermakna "Sama" (mis. kata biasa) bisa jadi false positive; tetap laporkan sebagai warning.
                findings.append({
                    "line_num": entry["line_num"],
                    "kind": "honorific_added",
                    "message": "Terjemahan memakai '%s' padahal sumber tidak memiliki honorifik '%s'." % (romaji, jp),
                    "source": src,
                    "translation": tr,
                })
                break
    if any(jp in src for jp, _ in HONORIFICS):
        for word in KINSHIP:
            if re.search(r"\b" + re.escape(word) + r"\b", low):
                findings.append({
                    "line_num": entry["line_num"],
                    "kind": "honorific_localized",
                    "message": "Honorifik Jepang dicarikan padanan kekerabatan Indonesia ('%s'); pakai romanisasi bila bukan keputusan glosarium." % word,
                    "source": src,
                    "translation": tr,
                })
                break
    return findings


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        entries = to_entries(payload)
    except Exception as exc:  # noqa: BLE001 - tampilkan error sebagai JSON
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 2
    findings = []
    for entry in entries:
        findings.extend(check_entry(entry))
    print(json.dumps({"ok": True, "checked": len(entries), "findings": findings}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
