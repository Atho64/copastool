"""Manage per-project user prompts (user_prompt.md / polish_prompt.md) and language-pair profiles."""
from __future__ import annotations

import argparse
import os
from pathlib import Path

from . import langpair
from .cstl_io import ensure_cstl, load_cstl

LOCALIZATION_RULES = """Translate visual novel text from {{sourceLang}} to {{targetLang}}.
- Preserve exact meaning, nuance, speaker register, and scene knowledge boundaries. Make dialogue sound spoken and narration flow naturally.
- Use clear, everyday language easy for general readers to grasp; avoid obscure, archaic, or stiff dictionary words unless a character's voice demands it.
- Write human prose without AI slop: minimize em dashes (`—` / ` -- `, restructure with `.`, `,`, `...`, `:`, or natural phrasing instead of shifting into `:` / `;` spam; reserve `—` only for abrupt mid-speech cut-offs from source), normally use straight quotes `""` / `''` (avoid curly `“ ”`/`‘ ’` unless the VN explicitly uses them or `「」`), reduce diacritics (`é/è/ü/ā/ō/ū` -> plain ASCII Latin unless locked in glossary), avoid `not just X, but Y` formulas, unprompted trailing melodrama, artificial staccato, synonym cycling, and scare-quote/all-caps/exclamation stacking. Never invent details not in the source, and do not over-sterilize genuine character voice.
- Infer omitted subjects/pronouns from context without inventing uncertain facts, speakers, or relationships.
- Obey the locked glossary. Keep `trans_name` in the exact same form as source `name` (given name -> given name, surname -> surname; never swap). Use plain Hepburn without macrons for unlisted Japanese names.
- Preserve all non-ruby tags, placeholders, `<br>`, `\\n`, bare `[r]` (KAG line break), and trailing spaces verbatim. For ruby text / furigana (universal `<ruby>Teks<rt>Ruby</rt></ruby>`, or raw engine syntax if un-normalized): use phonetic kanji readings as reference only and omit ruby markup in the final output; keep explanatory/semantic/ateji ruby in `<ruby>Teks<rt>Ruby</rt></ruby>` (or exact source engine syntax if un-normalized) with both base and gloss translated.
- Strictly 1:1 lines: keep exact `line_num`, order, and dialogue/narration status. Never merge, split, add, or drop lines. Context/reference fields are read-only.
"""

JP_ID_RULES = """Japanese to Indonesian localization:
- Pronouns & address: match speaker × addressee and scene (never force one global aku/kamu or saya/Anda; use saya/Anda when formal distance calls for it; drop pronouns when natural in Indonesian). Strictly forbid `gue/gua/gw/lo/lu/elo/elu`—use `aku/kamu` or `aku/kau` instead, unless the user explicitly specifies otherwise. Japanese 私/僕/俺 shows persona, not fixed Indonesian pronouns.
- Honorifics & kinship: keep Japanese forms matching the source by default (Nii-san, Nee-chan, Onii-san, Onee-chan, Sensei, Senpai, -san, -kun, -chan, -sama) instead of Bang/Kak/Bu/Pak, unless instructed otherwise. Do not guess ambiguous kanji name readings.
- Cultural restraint & deity terms: keep natural, setting-faithful Indonesian without forced local wisdom ("kearifan lokal") or local religious idioms (`Astaghfirullah`, `Alhamdulillah`, `Masya Allah`, `Ya Allah`, `Gusti`). For `神`/`神様`/`女神`, prefer `"dewa"` / `"para dewa"` / `"dewi"` over `"Tuhan"` or real-world God names unless the story explicitly depicts a monotheistic religion; render casual exclamations neutrally (`Astaga`, `Ya ampun`, `Syukurlah`).
- Grammar, particles & anti-slop prose: track directionality (-てあげる/-てもらう/-てくれる), passives/causatives, negation, and modality. Translate aizuchi/particles (なるほど, そう, ね/よ) by function, not fixed glosses. Avoid spamming telah, adalah, oleh karena itu, bureaucratic connectors (`kendati demikian`, `sehubungan dengan itu`, `dalam rangka`), formal inflation (`memanfaatkan`->`pakai/gunakan`, `melaksanakan`->`lakukan`, `memperoleh`->`dapat`), `yang mana`/`di mana` relative calques (`rumah tempat` not `rumah di mana`), stacked "yang", contrast/dichotomy formulas (`bukan sekadar X melainkan Y`, `ini bukan soal X`), trailing melodramatic tack-ons, em-dash (`—`) padding, curly quotes (`“ ”`/`‘ ’` when using normal `""`/`''`), and diacritics (`kafe`, `klise`, `Tokyo`).
- SFX & vocal cues: localize into natural Indonesian by context (emm/hmm/anu/ehm, akh/aduh/hup/mmm, *hiks*/sesenggukan, srot..., hah..., deg, glek, cih/ck, uhuk, deg-degan) — NEVER output English comic SFX (uh/uhhh, uhm, erm, hng/mmph, snif/sniff, sob, sigh, gasp, gulp, groan, hmph, tch, cough, pant, smirk).
"""

JP_ID_REVIEW_RULES = """Japanese to Indonesian review:
- Verify meaning first: who-to-whom, negation, modality, dropped clauses, explanatory/ateji ruby subtext, register, and scene knowledge boundaries.
- Fix unnatural Indonesian: stiff calques (telah/adalah/yang bloat, `yang mana`/`di mana` relative clauses, bureaucratic connectors & formal inflation), pronoun/honorific drift, hard-to-read archaic words, em-dash (`—`) overuse, stray curly quotes (`“ ”`/`‘ ’` when project uses `""`/`''`), unnecessary diacritics (`é/è/ā/ō/ū`), excessive local wisdom / religious God names (`Alhamdulillah`, `Astaghfirullah`, `Ya Allah`, or `"Tuhan"` where `"dewa"` / neutral wording fits), AI-slop clusters (`bukan sekadar X melainkan Y`, `ini bukan soal X`, trailing melodrama, fake staccato, synonym cycling), and leftover English SFX (uh/uhhh, snif/sniff, sigh, gasp, gulp, hmph, tch -> emm/ehm/hmm, *hiks*/sesenggukan, hah, deg, glek, cih/ck). Do not rewrite valid lines or over-sterilize genuine character voice.
- Preserve glossary, confirmed decisions, and accepted fixes; cite brief source evidence for each edit.
"""

EN_ID_RULES = """English to Indonesian localization:
- Pronouns & address: match speaker × addressee from context (kakak/adik/abang/mbak/pak/bu; use saya/Anda when formal, aku/kamu or aku/kau when close — never one global default, and strictly forbid gue/gua/gw/lo/lu/elo/elu unless the user explicitly specifies otherwise).
- Cultural restraint & deity terms: avoid forced local wisdom ("kearifan lokal") or local religious idioms (`Astaghfirullah`, `Alhamdulillah`, `Masya Allah`, `Ya Allah`, `Gusti`). Prefer `"dewa"` / `"para dewa"` / `"dewi"` over `"Tuhan"` or real-world God names in fantasy/polytheistic/general contexts (reserve `"Tuhan"` for explicit monotheistic scenes), and localize `Oh my God!` / `Thank God!` neutrally (`Astaga!`, `Ya ampun!`, `Syukurlah!`).
- Natural syntax & anti-slop prose: avoid tense spam (telah/sudah/sedang/akan), stiff di-... oleh passives, nominalization chains, stacked "yang", `yang mana`/`di mana` relative calques, bureaucratic inflation (`memanfaatkan`/`melaksanakan`/`kendati demikian`), `bukan sekadar X melainkan Y`, trailing melodramatic tack-ons, em-dash (`—`) overuse (restructure with `.`, `,`, `...`, `:`, without `:`/`;` spam), stray curly quotes (normally use `""`/`''`), and diacritics (`kafe`, `klise`, `naif`). Translate idioms and phrasal verbs by intent in clear, everyday Indonesian without over-sterilizing voice.
- SFX & vocal cues: localize into Indonesian by context (emm/ehm/hmm/anu, *hiks*/sesenggukan, hah..., deg, glek, uhuk, cih/ck, terengah-engah) — NEVER leave English SFX (uh/uhhh, uhm, erm, snif/sniff, sob, sigh, gasp, gulp, groan, hmph, tch, cough, pant, smirk).
"""

EN_ID_REVIEW_RULES = """English to Indonesian review:
- Verify meaning first: idioms/phrasal verbs, negation, pronoun reference, and dropped modifiers/clauses.
- Fix translationese (telah/adalah/passive bloat, yang-stacking, `yang mana`/`di mana` calques, bureaucratic/bookish inflation), em-dash (`—`) overuse, stray curly quotes (when using `""`/`''`), unnecessary diacritics, forced local religious idioms / `"Tuhan"` where `"dewa"` or neutral wording fits, AI-slop prose clusters, and leftover English SFX (uh/uhhh, snif/sniff, sigh, gasp, gulp, hmph, tch -> emm/ehm/hmm, *hiks*/sesenggukan, hah, deg, glek, cih/ck) without altering valid voice.
- Preserve glossary, redlines, and accepted fixes; cite source evidence for meaning/style fixes.
"""

JP_EN_RULES = """Japanese to English localization:
- Restore omitted subjects/objects cleanly from context without repeating names awkwardly.
- Match each speaker's register with natural English diction and contractions; keep narrative tense consistent (past tense unless specified).
- Follow project honorific policy (-san/-kun/-chan/-sama/-senpai/-sensei) and plain Hepburn spellings without macrons unless locked in glossary. Minimize em dashes (`—` / ` -- `) in favor of `.`, `,`, `...`, `:`, or rephrasing (reserve `—` only for abrupt mid-speech cut-offs), and avoid AI-slop tells (`It's not just X, it's Y`, trailing `-ing` verdicts, fake staccato, synonym cycling) without over-sterilizing character voice. Render aizuchi, particles, and onomatopoeia idiomatically.
"""

JP_EN_REVIEW_RULES = """Japanese to English review:
- Verify meaning first: omitted subjects/objects, te-ageru/morau/kureru directionality, negation, modality, and knowledge boundaries.
- Fix stiff Japanese calques, em-dash (`—`) overuse, unnecessary macrons/diacritics, AI-slop prose clusters, awkward repetitions, and tense slips while preserving valid voice, glossary, and honorific policy.
"""


def is_jp_id(source_lang, target_lang) -> bool:
    return langpair.pair_code(source_lang, target_lang) == ("ja", "id")


def is_en_id(source_lang, target_lang) -> bool:
    return langpair.pair_code(source_lang, target_lang) == ("en", "id")


def is_jp_en(source_lang, target_lang) -> bool:
    return langpair.pair_code(source_lang, target_lang) == ("ja", "en")


FORMAT_RULES = {
    "batch": """Return a JSON array of objects with line_num, trans_message, and trans_name.
Set trans_name from glossary when source name is non-empty; set trans_name to null for narration. Keep group speakers (&, ＆, commas) as one name. Translate only `lines` (ignore context/metadata).
Example: [{"line_num":12,"trans_name":"Spica","trans_message":"[translated dialogue]"},{"line_num":13,"trans_name":null,"trans_message":"[translated narration]"}]
""",
    "numbered": """Return exactly {{lineCount}} numbered lines in one ```plaintext block.
Dialogue: 12. [D] Spica: "[translated dialogue]"
Narration: 13. [N] [translated narration]
Echo exact [D]/[N] tags; never add a speaker to [N]; omit [File: ...] labels.
""",
    "block": """Return exactly {{lineCount}} [line N] blocks in one ```plaintext block. Keep headers, field order, and type: choice; never add a speaker to narration.
[line 12]
speaker: Spica
text: "[translated dialogue]"

[line 13]
text: [translated narration]
""",
    "xml": """Return exactly {{lineCount}} <line> elements inside <lines> in one ```xml block. Translate speaker attributes and <text> only; escape XML characters (<br> as &lt;br&gt;).
<lines><line num="12" speaker="Spica"><text>"[translated dialogue]"</text></line><line num="13"><text>[translated narration]</text></line></lines>
""",
    "jsonl": """Return exactly {{lineCount}} JSON objects (one per line) in one ```jsonl block. Keep num/metadata unchanged; translate speaker and text only.
{"num":12,"speaker":"Spica","text":"[translated dialogue]"}
{"num":13,"text":"[translated narration]"}
""",
    "jsonarray": """Return exactly {{lineCount}} JSON arrays (one per line, no outer array, no spaces after commas) in one ```jsonl block: [number,"speaker","text"] or [number,"text"].
[12,"Spica","[translated dialogue]"]
[13,"[translated narration]"]
""",
}

PROMPT_HEADERS = {fmt: LOCALIZATION_RULES + "\n" + rules for fmt, rules in FORMAT_RULES.items()}

NUMBERED_UNTAGGED_RULES = """Return exactly {{lineCount}} numbered lines in one ```plaintext block.
Dialogue: 12. Spica: "[translated dialogue]"
Narration: 13. [translated narration]
Add Name: only when source has a speaker (keep group names with commas/& intact); do not add dialogue/narration type tags; omit [File: ...] labels.
"""


def _pair_rules(source_lang, target_lang, task: str = "translate") -> str:
    if task == "ai-check":
        if is_jp_id(source_lang, target_lang):
            return JP_ID_REVIEW_RULES
        if is_en_id(source_lang, target_lang):
            return EN_ID_REVIEW_RULES
        if is_jp_en(source_lang, target_lang):
            return JP_EN_REVIEW_RULES
        return ""
    if task in ("translate", "agent"):
        if is_jp_id(source_lang, target_lang):
            return JP_ID_RULES
        if is_en_id(source_lang, target_lang):
            return EN_ID_RULES
        if is_jp_en(source_lang, target_lang):
            return JP_EN_RULES
    return ""


def build_prompt(fmt: str, source_lang=None, target_lang=None, line_count=None, kagikakko=False, dialogue_tags=True) -> str:
    prompt = PROMPT_HEADERS[fmt]
    if fmt == "numbered" and not dialogue_tags:
        prompt = LOCALIZATION_RULES + "\n" + NUMBERED_UNTAGGED_RULES
    extra = _pair_rules(source_lang, target_lang, "translate")
    if extra:
        prompt += "\n" + extra
    for key, value in (("sourceLang", source_lang), ("targetLang", target_lang), ("lineCount", line_count)):
        if value is not None:
            prompt = prompt.replace("{{" + key + "}}", str(value))
    if kagikakko:
        if fmt in ("numbered", "block", "xml"):
            prompt = prompt.replace('"[translated dialogue]"', '「[translated dialogue]」')
        prompt += '\nEnclose spoken dialogue in Japanese quotation marks 「」, without double-wrapping existing quotes. Keep narration unquoted.\n'
    return prompt


TASK_FIELDS = {
    "translate": "prompt_header",
    "glossary": "glossary_prompt",
    "ai-check": "ai_check_prompt",
    "agent": "agent_prompt",
    "summary": "summary_prompt",
    "ai-check-summary": "ai_check_summary_prompt",
    "dictionary": "dictionary_prompt",
}

FALLBACK_PROMPTS = {
    "translate": LOCALIZATION_RULES,
    "glossary": "Extract recurring proper nouns, character names, and story-specific terminology from {{sourceLang}} into {{targetLang}}. Follow existing glossary spellings. Include independently used names; exclude common everyday vocabulary. Do not translate the script lines.",
    "ai-check": "Review the existing {{targetLang}} translation against {{sourceLang}}. Correct real errors with minimal edits, preserving valid wording, character voice, and quotation style. Return only lines requiring a correction.",
    "agent": LOCALIZATION_RULES,
    "summary": "Summarize the supplied story context and lines briefly, preserving established events, characters, and relationships.",
    "ai-check-summary": "Summarize confirmed localization decisions and accepted corrections for consistency in subsequent review batches.",
    "dictionary": "Explain the supplied {{sourceLang}} word or expression in {{targetLang}} using its context.",
}

OUTPUT_CONTRACTS = {
    "translate": FORMAT_RULES["batch"],
    "glossary": "Return one typed entry per line: [type] source = target {note} (types: character, place, organization, item, ability, title, concept, term). Omit entries already in glossary_text; return empty text if none.",
    "ai-check": "Return a JSON array of corrections only: {line_num, polished_text, polished_name?, reason?, confidence?}. Omit speaker prefix from polished_text; return [] if no fixes are needed.",
    "agent": FORMAT_RULES["batch"] + "Ignore the app's internal tool protocol; return only the JSON array.",
}


def saved_prompts(data: dict) -> dict[str, str]:
    prompts = {field: str(data.get(field) or "") for field in TASK_FIELDS.values()}
    if not prompts["summary_prompt"]:
        prompts["summary_prompt"] = str(data.get("summaryPrompt") or "")
    return prompts


def render_variables(text: str, data: dict, line_count=None) -> str:
    values = {"sourceLang": data.get("source_lang") or "Japanese",
              "targetLang": data.get("target_lang") or "Indonesian"}
    if line_count is not None:
        values["lineCount"] = line_count
    for key, value in values.items():
        text = text.replace("{{" + key + "}}", str(value))
    return text


def project_prompt_info(data: dict, task: str = "translate", line_count=None, include_contract: bool = True) -> dict:
    field = TASK_FIELDS[task]
    prompts = saved_prompts(data)
    saved = prompts[field]
    selected = saved if saved.strip() else FALLBACK_PROMPTS[task]
    sl = data.get("source_lang")
    tl = data.get("target_lang")
    if not saved.strip():
        extra = _pair_rules(sl, tl, task)
        if extra:
            selected += "\n" + extra
    instruction = render_variables(selected, data, line_count)
    if include_contract and task in OUTPUT_CONTRACTS:
        instruction += "\n\nOutput contract:\n" + OUTPUT_CONTRACTS[task]
        instruction += "\nPacket fields: `lines.message` = source, `lines.trans_message` = current translation, `name`/`trans_name` = speaker; `context_*` is read-only. `project_brief` supplements facts/voice (explicit user directions > saved prompt & glossary > brief)."
    if saved.strip() and task in ("translate", "agent", "ai-check"):
        instruction += "\nKeep `trans_name` in the exact same form as source `name` (given name -> given name, surname -> surname; never swap)."
        if langpair.lang_code(tl or "Indonesian") == "id":
            if langpair.lang_code(sl or "Japanese") == "ja":
                instruction += " Unless the saved prompt or user specifies otherwise, keep Japanese honorifics/kinship forms matching the source (Nii-san, Nee-chan, Onii-san, Onee-chan, Sensei, Senpai, -san/-kun/-chan/-sama) rather than Bang/Kak/Bu/Pak."
            instruction += " Use clear, everyday Indonesian easy for general readers to grasp (using saya/Anda when formal distance calls for it; strictly forbid gue/gua/gw/lo/lu/elo/elu unless the user specifies otherwise), minimize em dashes (`—`) and diacritics (`é/è/ā/ō/ū`), avoid forced local wisdom/religious idioms and prefer `dewa`/`para dewa` over `Tuhan` or real-world God names unless monotheistic, avoid AI-slop tells without over-sterilizing voice, and localize all SFX/fillers into natural Indonesian (emm/ehm/hmm, akh/aduh, *hiks*, srot..., hah..., deg, glek, uhuk, cih/ck) — never leave English SFX (uh/uhhh, snif/sniff, sigh, gasp, gulp, hmph, tch)."
    return {
        "task": task,
        "prompt_field": field,
        "prompt_source": "project" if saved.strip() else "fallback",
        "language_pair": langpair.pair_key(sl or "Japanese", tl or "Indonesian"),
        "language_guide": langpair.guide_ref(sl or "Japanese", tl or "Indonesian"),
        "prompts": prompts,
        "instruction": instruction,
    }


def extract_project_prompts(project_path: str, out_dir: str, overwrite: bool = False) -> list[str]:
    data = ensure_cstl(load_cstl(project_path))
    root = Path(out_dir)
    snapshots = {root / (field + ".md"): text for field, text in saved_prompts(data).items()}
    snapshots[root / "glossary_text.txt"] = str(data.get("glossary_text") or "")
    conflicts = [path for path, text in snapshots.items()
                 if path.exists() and path.read_bytes().decode("utf-8-sig") != text]
    if conflicts and not overwrite:
        raise FileExistsError("prompt snapshots already contain different text; use a new directory or --overwrite: " + ", ".join(map(str, conflicts)))
    root.mkdir(parents=True, exist_ok=True)
    for path, text in snapshots.items():
        if not path.exists() or path in conflicts:
            with path.open("w", encoding="utf-8", newline="") as output:
                output.write(text)
    return [str(path) for path in snapshots]


def main(argv=None):
    ap = argparse.ArgumentParser(description="CSTL prompt helpers")
    sub = ap.add_subparsers(dest="cmd", required=True)
    ini = sub.add_parser("init", help="Create a starter user_prompt.md")
    ini.add_argument("--format", choices=list(PROMPT_HEADERS))
    ini.add_argument("--out", required=True)
    ini.add_argument("--project", help="Use the saved task prompt from a .copas/.copas.zip backup")
    ini.add_argument("--task", choices=list(TASK_FIELDS), default="translate")
    ini.add_argument("--source-lang")
    ini.add_argument("--target-lang")
    ini.add_argument("--line-count", type=int)
    ini.add_argument("--kagikakko", action="store_true")
    ini.add_argument("--no-dialogue-tags", action="store_true", help="Generate numbered output without [D]/[N]; other formats are unchanged")
    extract = sub.add_parser("extract", help="Save the project's prompts and glossary verbatim for inspection")
    extract.add_argument("project")
    extract.add_argument("--out-dir", required=True)
    extract.add_argument("--overwrite", action="store_true")
    a = ap.parse_args(argv)
    if a.cmd == "extract":
        try:
            paths = extract_project_prompts(a.project, a.out_dir, a.overwrite)
        except (OSError, ValueError) as exc:
            ap.error(str(exc))
        print(f"extracted {len(paths)} prompt/glossary snapshots -> {a.out_dir}")
        return
    if a.cmd == "init":
        if a.line_count is not None and a.line_count < 1:
            ap.error("--line-count must be positive")
        if a.project:
            if a.format is not None or a.kagikakko or a.no_dialogue_tags:
                ap.error("--project uses saved style and the task's helper output contract; template format/quote/tag options apply only without --project")
            data = ensure_cstl(load_cstl(a.project))
            if a.source_lang is not None:
                data["source_lang"] = a.source_lang
            if a.target_lang is not None:
                data["target_lang"] = a.target_lang
            info = project_prompt_info(data, a.task, a.line_count)
            hdr = info["instruction"]
            source = f"{info['prompt_source']}:{info['prompt_field']}"
        else:
            if a.task != "translate":
                ap.error("--task requires --project")
            fmt = a.format or "numbered"
            hdr = build_prompt(fmt, a.source_lang, a.target_lang, a.line_count, a.kagikakko, not a.no_dialogue_tags)
            source = f"template:{fmt}"
        os.makedirs(os.path.dirname(os.path.abspath(a.out)) or ".", exist_ok=True)
        with open(a.out, "w", encoding="utf-8", newline="") as f:
            f.write(hdr + "\n")
        print(f"user_prompt -> {a.out} [{source}]")


if __name__ == "__main__":
    main()
