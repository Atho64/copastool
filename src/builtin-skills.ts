// @module builtin-skills.ts: example skill shipped with the app. The canonical
// files live in builtin-skills/honorific-jp-id/ so users can inspect them.

import honorificSkillMd from '../builtin-skills/honorific-jp-id/SKILL.md?raw';
import honorificCheckerPy from '../builtin-skills/honorific-jp-id/scripts/check_honorifics.py?raw';

export const BUILTIN_HONORIFIC_SKILL_ID = 'builtin-honorific-jp-id';

export const BUILTIN_HONORIFIC_FILES: Record<string, string> = {
  'SKILL.md': honorificSkillMd,
  'scripts/check_honorifics.py': honorificCheckerPy,
};

export const BUILTIN_SKILL_IDS = [BUILTIN_HONORIFIC_SKILL_ID] as const;
