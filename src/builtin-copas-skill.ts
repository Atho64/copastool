// @module builtin-copas-skill.ts: vendored Copas-Translate-Skill bundle loaded on
// demand so the chat agent uses the real runtime files instead of a reimplementation.

export const COPAS_TRANSLATE_SKILL_ID = 'builtin-copas-translate';
export const COPAS_SKILL_VERSION = 'dcf092a.5';

export interface CopasBuiltinBundle {
  id: string;
  name: string;
  version: string;
  files: Record<string, string>;
}

const TRANSLATE_ROOT = 'Copas-Translate-Skill/';

let cached: Record<string, CopasBuiltinBundle> | null = null;

export async function loadCopasBuiltinSkills(): Promise<Record<string, CopasBuiltinBundle>> {
  if (cached) return cached;
  const rawModules = import.meta.glob('../builtin-skills/copas-skill/**/*', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;

  const translateFiles: Record<string, string> = {};
  const marker = '/builtin-skills/copas-skill/';
  for (const [rawPath, text] of Object.entries(rawModules)) {
    const normalized = rawPath.replace(/\\/g, '/');
    const markerIdx = normalized.indexOf(marker);
    const rel = markerIdx >= 0 ? normalized.slice(markerIdx + marker.length) : normalized;
    if (!rel.startsWith(TRANSLATE_ROOT)) continue;
    const inner = rel.slice(TRANSLATE_ROOT.length);
    if (!inner || inner === 'NOTICE.md' || inner === '.gitignore' || inner.includes('__pycache__') || inner.endsWith('.pyc')) continue;
    translateFiles[inner] = String(text);
  }
  if (!translateFiles['SKILL.md']) {
    throw new Error('Bundle Copas-Skill bawaan tidak lengkap (SKILL.md tidak ditemukan).');
  }
  cached = {
    [COPAS_TRANSLATE_SKILL_ID]: {
      id: COPAS_TRANSLATE_SKILL_ID,
      name: 'Copas-Translate-Skill',
      version: COPAS_SKILL_VERSION,
      files: translateFiles,
    },
  };
  return cached;
}

/** Files for a bundled Copas skill from the in-memory cache (empty before load). */
export function getCachedCopasBuiltinFiles(skillId: string): Record<string, string> | null {
  return cached?.[skillId]?.files || null;
}
