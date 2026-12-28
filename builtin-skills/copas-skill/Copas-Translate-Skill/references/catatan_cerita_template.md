# CATATAN_CERITA / STORY_NOTES Template (100% Full-Script Fact & Convention Sheet)

Generated via `cstl_translate.explore merge` (and refined by the coordinator) **before** mass translation or adversarial review. Stores the **complete, unfiltered truth of the entire script** (including plot twists, endings, true identities of `???` speakers, mid-route address shifts, and callbacks) so parallel translation and review subagents never lose context or misread omitted subjects.

Only record facts backed by source evidence (`file` + `#line_num`). Put genuine preference choices under **Open Ambiguities**.

---

# CATATAN CERITA / STORY NOTES — {{projectName}} ({{source_lang}} -> {{target_lang}})

- **Exploration Coverage**: 100% workable lines (`explore validate` passed)
- **Convention Status**: `pending` -> `approved` (via `state approve`)

## 1. Full Story & Scene Arc (Start to Finish — Unfiltered)
| Group | File / Range | POV / Tone | Unfiltered Plot, Twists & Scene Summary |
|---|---|---|---|
| G1 | `scene01.json` (#1–#240) | Protagonist / light | Opening morning walk, transfer student Spica arrives, foreshadowing of the locked old schoolhouse |
| G8 | `route_spica_end.json` (#7100–#7600) | Protagonist / emotional | Finale reveal: `???` voice in prologue was Spica five years ago; childhood promise fulfilled |

## 2. Characters, Voices & True Identities
| Source Name | Target Render | Gender | Role & True Identity | Voice, Quirks & Source Pronouns |
|---|---|---|---|---|
| 速川麦 | **Hayakawa Mugi** | M | Protagonist's best friend | Casual, blunt, teasing (`俺 / お前`, `〜だな`) |
| スピカ | **Spica** | F | Transfer heroine | Polite in class, warm privately (`私 / 〜くん`) |
| ？？？ | **???** *(voice: Spica)* | F | **TRUE IDENTITY**: Young Spica in flashback (`#1–#35`, revealed `#7120`) | Soft, hesitant (`わたし`); translate with feminine/gentle register matching Spica |

## 3. Dynamic Pairwise Pronoun & Address Matrix (Including Mid-Story Shifts)
| Speaker -> Addressee | Source Form | Target Pronouns | Honorific / Address | Range & Shift Notes |
|---|---|---|---|---|
| Mugi -> Protagonist | `お前` / `呼び捨て` | **aku / kamu** (or `aku / kau`) | bare name | `#1–end` (childhood friends) |
| Spica -> Teacher | `私` / `〜先生` | **saya / Sensei** | `Sensei` | `#1–end` (formal classroom) |
| Mugi -> Spica | `あんた / スピカさん` -> `お前 / スピカ` | **aku / kamu** | `Spica-san` -> `Spica` | `#45–#4214` polite distance — **SHIFT at `#4215`**: drops `-san` after confession |

## 4. Discovered Worldbuilding, Places, Organizations & Terms
| Source | Proposed Target | Category | Notes / Evidence |
|---|---|---|---|
| `旧校舎` | `gedung sekolah lama` | place | Key recurring location (`#104`, `#3040`) |

## 5. Cross-Chapter Callbacks, Motifs & Foreshadowing
| Line(s) | Quote | Consistency Note |
|---|---|---|
| `#118`, `#7410` | `「ずっとここで待ってるから」` | Childhood promise echoed verbatim in finale; keep identical Indonesian phrasing |

## 6. Project-Wide Policy Decisions (Require User Sign-Off Before Translation)
Settle with the user before translation and lock via `state approve --policy KEY=VAL` + `STYLE_GUIDE.md`:

| Policy | Options | Decided | Evidence / Date |
|---|---|---|---|
| Honorifics & kinship (`Nii-san`, `Onee-chan`, `Sensei`, `-san/-kun/-chan/-sama/-senpai`) | Keep JP forms (default) / Localize (`Kak/Bang/Pak/Bu`) / Mixed | | |
| Dialogue quotation style | Standard `"..."` / Japanese `「...」` (`kagikakko`) | | |
| Unknown proper nouns / Western names | Keep Hepburn/source / Transliterate | | |
| Narrative tense (`ja-en`) | Past / Present | | |
| Peer pronoun baseline (`ja-id` / `en-id`) | `aku/kamu` / `aku/kau` / drop when natural | | |
| SFX & vocal fillers (`ja-id` / `en-id`) | Native Indonesian (`emm/hiks/deg/cih`) / Italicized SFX | | |
| Cultural/deity register (`ja-id` / `en-id`) | Neutral setting-faithful; prefer `"dewa"` / `"para dewa"` (default) / Monotheistic `"Tuhan"` | | |
| Em dash & diacritics | Minimize `—` & plain ASCII Latin without diacritics (default) / Custom | | |
| Ruby / furigana (`ja-id` / `ja-en`) | Strip phonetic furigana; keep explanatory/ateji ruby in engine syntax (default) / Strip all | | |

## 7. Open Ambiguities & Questions for User Ruling
- `<Example: Prefer 'aku/kamu' or 'aku/kau' for Mugi <-> Protagonist casual banter?>`
