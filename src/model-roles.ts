// @module model-roles.ts: per-role model routing (primary + ordered fallback)
// sourced from existing saved API profiles (cstl_api_profiles) or the active
// default configuration. Pure routing module: type-only imports and zero runtime
// module dependencies, so ai-client and api-request-options can import it without
// circular imports. API keys are resolved at call time and NEVER written to role
// settings; role settings store only profile names (or ACTIVE_ROLE_TARGET).

import type { ApiProfileData } from './auto-translate';
import type { AppState } from './types';
import type { RequestParameters } from './api-request-options';

export type ModelRole = 'agent' | 'translate' | 'subagent' | 'review' | 'compact';

export const MODEL_ROLES: readonly ModelRole[] = ['agent', 'translate', 'subagent', 'review', 'compact'];
export const MODEL_ROLES_STORAGE_KEY = 'cstl_model_roles';
export const PROFILES_STORAGE_KEY = 'cstl_api_profiles';
export const API_SETTINGS_STORAGE_KEY = 'cstl_api_settings';

/** Sentinel chain entry for the active default configuration ("Default aktif"). */
export const ACTIVE_ROLE_TARGET = '__active__';

export type ModelRoleApiType = 'openai' | 'gemini' | 'anthropic';
export type ModelRoleReasoningEffort = AppState['aiReasoningEffort'];
export type ModelRoleThinkingMode = AppState['aiThinkingMode'];

/**
 * Generation settings consumed by api-request-options.ts (all ai-prefixed and
 * named identically to AppState fields). Fully populated on every target.
 */
export interface ModelRoleParams extends Partial<RequestParameters> {
  aiTemperature: number;
  aiTopP: number;
  aiMaxTokens: number;
  aiFrequencyPenalty: number;
  aiPresencePenalty: number;
  aiSeed: number | null;
  aiReasoningEffort: ModelRoleReasoningEffort;
  aiThinkingMode: ModelRoleThinkingMode;
}

export interface ModelRoleTarget {
  /** Resolved API key (from the profile, active config, or a backup-key line). */
  key: string;
  url: string;
  model: string;
  apiType: ModelRoleApiType;
  params: ModelRoleParams;
  /** Source profile name (never a key or secret); undefined for default active. */
  profile?: string;
}

type StateLike = Partial<AppState>;
type StateProvider = () => StateLike | null | undefined;

interface RoleSettingsFile {
  version: 1;
  roles: Partial<Record<ModelRole, string[]>>;
  advisorEnabled?: boolean;
}

const DEFAULT_PARAMS: ModelRoleParams = {
  aiTemperature: 1.0,
  aiTopP: 1.0,
  aiMaxTokens: 8192,
  aiFrequencyPenalty: 0,
  aiPresencePenalty: 0,
  aiSeed: null,
  aiReasoningEffort: 'default',
  aiThinkingMode: 'default',
};

const REASONING_EFFORTS: readonly ModelRoleReasoningEffort[] = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const THINKING_MODES: readonly ModelRoleThinkingMode[] = ['default', 'off', 'on'];
const API_TYPES: readonly ModelRoleApiType[] = ['openai', 'gemini', 'anthropic'];

let stateProvider: StateProvider | null = null;

/**
 * Registers a live state getter (e.g. `setModelRolesStateProvider(() => state)`).
 * Without it, default-active resolution reads persisted `cstl_api_settings`.
 * Callers may also pass state directly to `resolveRoleTargets(role, state)`.
 */
export function setModelRolesStateProvider(provider: StateProvider | null): void {
  stateProvider = typeof provider === 'function' ? provider : null;
}

function isValidRole(role: string): role is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(role);
}

function readJson(key: string): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed JSON or unavailable storage: fall back to defaults.
  }
  return null;
}

function writeJson(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

/** Reads existing saved profiles from cstl_api_profiles (never copies them). */
export function loadModelProfiles(): Record<string, ApiProfileData> {
  const parsed = readJson(PROFILES_STORAGE_KEY);
  return (parsed as Record<string, ApiProfileData> | null) || {};
}

function readSettingsFile(): RoleSettingsFile {
  const raw = readJson(MODEL_ROLES_STORAGE_KEY) || {};
  const rawRoles = (raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles))
    ? raw.roles as Record<string, unknown>
    : {};
  const profiles = loadModelProfiles();
  const roles: Partial<Record<ModelRole, string[]>> = {};
  for (const role of MODEL_ROLES) {
    if (role in rawRoles) {
      const clean = sanitizeChain(rawRoles[role], profiles);
      if (clean.length) roles[role] = clean;
    }
  }
  const file: RoleSettingsFile = { version: 1, roles };
  if (typeof raw.advisorEnabled === 'boolean') file.advisorEnabled = raw.advisorEnabled;
  return file;
}

/**
 * Keeps only ACTIVE_ROLE_TARGET or names of existing saved profiles, in order,
 * without duplicates. Non-string values (objects, numbers, keys) are dropped.
 */
function sanitizeChain(value: unknown, profiles: Record<string, ApiProfileData>): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name) continue;
    if (name !== ACTIVE_ROLE_TARGET && !Object.prototype.hasOwnProperty.call(profiles, name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  if (out.length === 1 && out[0] === ACTIVE_ROLE_TARGET) return [];
  return out;
}

/** Ordered configured profile keys for a role ([] means default active). */
export function getModelRoleTargets(role: ModelRole): string[] {
  if (!isValidRole(role)) return [];
  return [...(readSettingsFile().roles[role] || [])];
}

/** Persists ordered profile keys immediately. Only existing profile names are stored. */
export function setModelRoleTargets(role: ModelRole, chain: readonly string[]): void {
  if (!isValidRole(role)) return;
  const file = readSettingsFile();
  const clean = sanitizeChain(chain, loadModelProfiles());
  if (clean.length) file.roles[role] = clean;
  else delete file.roles[role];
  writeJson(MODEL_ROLES_STORAGE_KEY, file);
}

/** True when review has at least one existing profile assigned explicitly. */
export function isReviewSeparatelyConfigured(): boolean {
  return getModelRoleTargets('review').some(k => k !== ACTIVE_ROLE_TARGET);
}

/**
 * Advisor toggle: explicit user choice if persisted, otherwise on only when the
 * review role is configured with its own profile.
 */
export function isAdvisorEnabled(): boolean {
  const file = readSettingsFile();
  if (typeof file.advisorEnabled === 'boolean') return file.advisorEnabled;
  return isReviewSeparatelyConfigured();
}

/** Pass undefined to clear an explicit choice and restore the review-based default. */
export function setAdvisorEnabled(enabled?: boolean): void {
  const file = readSettingsFile();
  if (typeof enabled === 'boolean') file.advisorEnabled = enabled;
  else delete file.advisorEnabled;
  writeJson(MODEL_ROLES_STORAGE_KEY, file);
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function buildParams(source: StateLike, base: ModelRoleParams): ModelRoleParams {
  const effort = source.aiReasoningEffort as ModelRoleReasoningEffort | undefined;
  const thinking = source.aiThinkingMode as ModelRoleThinkingMode | undefined;
  return {
    aiTemperature: numOr(source.aiTemperature, base.aiTemperature),
    aiTopP: numOr(source.aiTopP, base.aiTopP),
    aiMaxTokens: numOr(source.aiMaxTokens, base.aiMaxTokens),
    aiFrequencyPenalty: numOr(source.aiFrequencyPenalty, base.aiFrequencyPenalty),
    aiPresencePenalty: numOr(source.aiPresencePenalty, base.aiPresencePenalty),
    aiSeed: source.aiSeed === null
      ? null
      : (typeof source.aiSeed === 'number' && Number.isFinite(source.aiSeed) ? source.aiSeed : base.aiSeed),
    aiReasoningEffort: effort && REASONING_EFFORTS.includes(effort) ? effort : base.aiReasoningEffort,
    aiThinkingMode: thinking && THINKING_MODES.includes(thinking) ? thinking : base.aiThinkingMode,
    aiStreaming: source.aiStreaming ?? base.aiStreaming,
    aiFilterThinkingOutput: source.aiFilterThinkingOutput ?? base.aiFilterThinkingOutput,
    aiMergeSystemPrompt: source.aiMergeSystemPrompt ?? base.aiMergeSystemPrompt,
    aiRpm: source.aiRpm ?? base.aiRpm,
    aiRequestTimeoutMs: source.aiRequestTimeoutMs ?? base.aiRequestTimeoutMs,
  };
}

function apiTypeOf(value: unknown, fallback: ModelRoleApiType = 'openai'): ModelRoleApiType {
  return API_TYPES.includes(value as ModelRoleApiType) ? value as ModelRoleApiType : fallback;
}

function activeState(activeOverride?: StateLike): StateLike {
  return activeOverride ?? stateProvider?.() ?? readJson(API_SETTINGS_STORAGE_KEY) as StateLike ?? {};
}

interface BackupLine {
  key: string;
  url?: string;
  model?: string;
}

/** Same line format as ai-client.parseBackupKeys, in configured order. */
function parseBackupLines(raw: unknown, defaultUrl: string, defaultModel: string): BackupLine[] {
  const out: BackupLine[] = [];
  const seen = new Set<string>();
  const lines = String(raw || '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  for (const line of lines) {
    const parts = line.split('|').map(p => p.trim());
    const key = (parts[0] || '').trim();
    if (!key || /\s/.test(key)) continue;
    const url = (parts.length >= 2 ? parts[1] : '') || defaultUrl;
    const model = (parts.length >= 3 ? parts[2] : '') || defaultModel;
    const dedup = JSON.stringify([key, url, model]);
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({ key, url, model });
  }
  return out;
}

function targetFor(
  key: string,
  url: string,
  model: string,
  apiType: ModelRoleApiType,
  params: ModelRoleParams,
  profile?: string,
): ModelRoleTarget {
  const t: ModelRoleTarget = {
    key,
    url,
    model,
    apiType,
    params: { ...params },
  };
  if (profile !== undefined) t.profile = profile;
  return t;
}

function defaultActiveTargets(active: StateLike): ModelRoleTarget[] {
  const url = String(active.aiApiUrl || '');
  const model = String(active.aiModel || 'gpt-4o-mini');
  const key = String(active.aiApiKey || '');
  const apiType = apiTypeOf(active.aiApiType);
  const params = buildParams(active, DEFAULT_PARAMS);
  const list: ModelRoleTarget[] = [targetFor(key, url, model, apiType, params)];
  for (const b of parseBackupLines(active.aiBackupKeys, url, model)) {
    list.push(targetFor(b.key, b.url || url, b.model || model, apiType, params));
  }
  return list;
}

function profileTargets(name: string, p: ApiProfileData, active: StateLike): ModelRoleTarget[] {
  const url = String(p.aiApiUrl ?? '');
  const model = String(p.aiModel || '');
  const key = String(p.aiApiKey ?? '');
  const apiType = apiTypeOf(p.aiApiType, apiTypeOf(active.aiApiType));
  const params = buildParams(p as StateLike, buildParams(active, DEFAULT_PARAMS));
  const list: ModelRoleTarget[] = [targetFor(key, url, model, apiType, params, name)];
  for (const b of parseBackupLines(p.aiBackupKeys, url, model)) {
    list.push(targetFor(b.key, b.url || url, b.model || model, apiType, params, name));
  }
  return list;
}

/**
 * Resolves an ordered, deduplicated fallback chain for a role:
 * - empty role config -> default active target(s) + active backup keys in order;
 * - otherwise each entry (profile name or ACTIVE_ROLE_TARGET) in configured order,
 *   each followed by its own aiBackupKeys entries in order;
 * - missing/deleted profiles are skipped; if nothing resolves, default active is used.
 *
 * Targets carry resolved keys in `.key` for immediate request use, fresh `.params`
 * objects per call, and no API key is ever persisted by this module.
 */
export function resolveRoleTargets(role: ModelRole, activeOverride?: StateLike): ModelRoleTarget[] {
  const active = activeState(activeOverride);
  const chain = isValidRole(role) ? getModelRoleTargets(role) : [];
  const entries = chain.length ? chain : [ACTIVE_ROLE_TARGET];
  const profiles = loadModelProfiles();
  const out: ModelRoleTarget[] = [];
  const seen = new Set<string>();

  const pushAll = (targets: ModelRoleTarget[]) => {
    for (const t of targets) {
      if (!t.key.trim() || /\s/.test(t.key)) continue;
      const dedup = JSON.stringify([t.key, t.url, t.model, t.apiType, t.params]);
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      out.push(t);
    }
  };

  for (const entry of entries) {
    if (entry === ACTIVE_ROLE_TARGET) pushAll(defaultActiveTargets(active));
    else if (Object.prototype.hasOwnProperty.call(profiles, entry)) {
      pushAll(profileTargets(entry, profiles[entry] || {}, active));
    }
  }

  if (!out.length) pushAll(defaultActiveTargets(active));
  return out;
}
