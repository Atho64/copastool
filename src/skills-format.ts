// @module skills-format.ts: SKILL.md frontmatter parser (YAML subset) and
// validation for user-installed skills. Pure module (no DOM/state imports).

export type SkillStage = 'explore' | 'translate' | 'review';

export interface SkillToolDecl {
  name: string;
  command: string;
  description: string;
  schema: Record<string, unknown>;
  timeoutMs: number;
  maxOutputBytes: number;
  /** 'json' (default) expects JSON stdout; 'text' returns stdout/stderr raw. */
  outputMode: 'json' | 'text';
}

export interface ParsedSkillDoc {
  name: string;
  description: string;
  stages: SkillStage[];
  tools: SkillToolDecl[];
  instructions: string;
}

const ALL_STAGES: SkillStage[] = ['explore', 'translate', 'review'];
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,60}$/;

interface YamlLine {
  indent: number;
  text: string;
}

function splitKeyValue(text: string): { key: string; rest: string } | null {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (ch === ':' && depth === 0) {
      const key = text.slice(0, i).trim();
      if (!key) return null;
      return { key, rest: text.slice(i + 1).trim() };
    }
  }
  return null;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { cur += text[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) as string; } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (!s) return '';
  if (s.startsWith('"') || s.startsWith("'")) return unquoteScalar(s);
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner).map(p => parseScalar(p));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    try { return JSON.parse(s) as unknown; } catch { /* fall through to key map */ }
    const inner = s.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    for (const part of splitTopLevel(inner)) {
      const kv = splitKeyValue(part);
      if (kv) obj[unquoteScalar(kv.key)] = parseScalar(kv.rest);
    }
    return obj;
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseMap(lines: YamlLine[], start: number, indent: number): { value: Record<string, unknown>; next: number } {
  const obj: Record<string, unknown> = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent < indent) break;
    if (line.indent > indent) { i++; continue; }
    if (line.text === '-' || line.text.startsWith('- ')) break;
    const kv = splitKeyValue(line.text);
    i++;
    if (!kv) continue;
    const key = unquoteScalar(kv.key);
    if (kv.rest === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const child = parseBlock(lines, i, lines[i].indent);
        obj[key] = child.value;
        i = child.next;
      } else {
        obj[key] = null;
      }
    } else {
      obj[key] = parseScalar(kv.rest);
    }
  }
  return { value: obj, next: i };
}

function parseSequence(lines: YamlLine[], start: number, indent: number): { value: unknown[]; next: number } {
  const arr: unknown[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== indent) break;
    if (!(line.text === '-' || line.text.startsWith('- '))) break;
    const rest = line.text === '-' ? '' : line.text.slice(2).trim();
    i++;
    if (!rest) {
      if (i < lines.length && lines[i].indent > indent) {
        const child = parseBlock(lines, i, lines[i].indent);
        arr.push(child.value);
        i = child.next;
      } else {
        arr.push(null);
      }
      continue;
    }
    const kv = !rest.startsWith('"') && !rest.startsWith("'") && !rest.startsWith('[') && !rest.startsWith('{')
      ? splitKeyValue(rest)
      : null;
    if (kv) {
      const map: Record<string, unknown> = {};
      if (kv.rest === '') {
        if (i < lines.length && lines[i].indent > indent) {
          const child = parseBlock(lines, i, lines[i].indent);
          map[kv.key] = child.value;
          i = child.next;
        } else {
          map[kv.key] = null;
        }
      } else {
        map[kv.key] = parseScalar(kv.rest);
      }
      if (i < lines.length && lines[i].indent > indent) {
        const child = parseMap(lines, i, lines[i].indent);
        Object.assign(map, child.value);
        i = child.next;
      }
      arr.push(map);
    } else {
      arr.push(parseScalar(rest));
    }
  }
  return { value: arr, next: i };
}

function parseBlock(lines: YamlLine[], start: number, indent: number): { value: unknown; next: number } {
  const line = lines[start];
  if (!line) return { value: null, next: start };
  if (line.text === '-' || line.text.startsWith('- ')) return parseSequence(lines, start, indent);
  const map = parseMap(lines, start, indent);
  return { value: map.value, next: map.next };
}

/** Parse the small YAML subset used by SKILL.md frontmatter. */
export function parseYamlSubset(text: string): Record<string, unknown> {
  const lines: YamlLine[] = [];
  for (const raw of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const expanded = raw.replace(/\t/g, '  ');
    const indent = expanded.match(/^ */)?.[0].length || 0;
    lines.push({ indent, text: expanded.slice(indent).trimEnd() });
  }
  if (!lines.length) return {};
  const baseIndent = lines[0].indent;
  const parsed = parseBlock(lines, 0, baseIndent);
  return parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)
    ? parsed.value as Record<string, unknown>
    : {};
}

function parseStages(value: unknown): SkillStage[] {
  if (!Array.isArray(value)) return [...ALL_STAGES];
  const picked = value
    .filter((v): v is string => typeof v === 'string')
    .map(v => v.trim().toLowerCase())
    .filter((v): v is SkillStage => ALL_STAGES.includes(v as SkillStage));
  return picked.length ? [...new Set(picked)] : [...ALL_STAGES];
}

function parseTools(value: unknown): SkillToolDecl[] {
  if (!Array.isArray(value)) return [];
  const tools: SkillToolDecl[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const command = typeof rec.command === 'string' ? rec.command.trim() : '';
    if (!TOOL_NAME_RE.test(name)) {
      throw new Error(`Frontmatter tools: nama tool tidak valid "${name}" (pakai huruf/angka/_/-, maks 60).`);
    }
    if (!command) {
      throw new Error(`Frontmatter tools: command untuk tool "${name}" wajib diisi.`);
    }
    const schemaRaw = rec.schema ?? rec.input_schema ?? rec.parameters;
    const schema = schemaRaw && typeof schemaRaw === 'object' && !Array.isArray(schemaRaw)
      ? schemaRaw as Record<string, unknown>
      : { type: 'object', properties: {}, additionalProperties: true };
    const timeout = Number(rec.timeout_ms ?? rec.timeoutMs);
    const maxOut = Number(rec.max_output_bytes ?? rec.maxOutputBytes);
    const outRaw = String(rec.output ?? rec.output_mode ?? rec.outputMode ?? '').toLowerCase();
    tools.push({
      name,
      command,
      description: typeof rec.description === 'string' ? rec.description.trim() : '',
      schema,
      timeoutMs: Number.isFinite(timeout) ? Math.max(100, Math.min(300000, Math.trunc(timeout))) : 15000,
      maxOutputBytes: Number.isFinite(maxOut) ? Math.max(1024, Math.min(1024 * 1024, Math.trunc(maxOut))) : 65536,
      outputMode: outRaw === 'text' || outRaw === 'raw' ? 'text' : 'json',
    });
  }
  return tools;
}

export interface SkillParseOptions {
  /** Nama fallback (nama folder) bila frontmatter name kosong. */
  fallbackName?: string;
}

export function parseSkillMarkdown(markdown: string, opts: SkillParseOptions = {}): ParsedSkillDoc {
  const text = String(markdown || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = text.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!match) throw new Error('SKILL.md tidak memiliki frontmatter --- di awal file.');
  const meta = parseYamlSubset(match[1]);
  const name = typeof meta.name === 'string' && meta.name.trim()
    ? meta.name.trim()
    : String(opts.fallbackName || '').trim();
  if (!name) throw new Error('Frontmatter SKILL.md wajib memiliki "name".');
  const description = typeof meta.description === 'string' ? meta.description.trim() : '';
  if (!description) throw new Error('Frontmatter SKILL.md wajib memiliki "description".');
  const instructions = text.slice(match[0].length).trim();
  if (!instructions) throw new Error('SKILL.md tidak memiliki isi instruksi setelah frontmatter.');
  return {
    name,
    description,
    stages: parseStages(meta.stages),
    tools: parseTools(meta.tools),
    instructions,
  };
}

export function skillSlug(name: string): string {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || `skill-${Date.now().toString(36)}`;
}
