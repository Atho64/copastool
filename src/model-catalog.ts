import { httpFetch } from './http-fetch';

export interface ModelInfo {
  id: string;
  name: string;
  description: string | null;
  provider: string;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputModalities: string[];
  outputModalities: string[];
  reasoning: boolean | null;
  supportedMethods: string[];
  ownedBy: string | null;
  created: number | null;
  pricing: {
    inputPerMillion: number | null;
    outputPerMillion: number | null;
    currency: string;
  } | null;
}

export interface FetchModelCatalogOptions {
  apiType: 'openai' | 'gemini' | 'anthropic';
  apiKey: string;
  apiUrl: string;
}

const MODEL_CATALOG_STORAGE_KEY = 'cstl_model_catalog';
const modelCache = new Map<string, ModelInfo>();

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function integerValue(value: unknown): number | null {
  const parsed = numberValue(value);
  return parsed === null ? null : Math.trunc(parsed);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(stringValue).filter((v): v is string => !!v) : [];
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function createdValue(value: unknown): number | null {
  const numeric = integerValue(value);
  if (numeric !== null) return numeric;
  const text = stringValue(value);
  if (!text) return null;
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? Math.floor(timestamp / 1000) : null;
}

export function normalizeModelId(model: string): string {
  return String(model || '').trim().toLowerCase().replace(/^models\//, '');
}

function cacheModels(models: ModelInfo[]): void {
  for (const model of models) modelCache.set(normalizeModelId(model.id), model);
  try {
    localStorage.setItem(MODEL_CATALOG_STORAGE_KEY, JSON.stringify(Array.from(modelCache.values())));
  } catch {
    // Storage can be unavailable in private or embedded browsing contexts.
  }
}

try {
  const saved = JSON.parse(localStorage.getItem(MODEL_CATALOG_STORAGE_KEY) || '[]');
  if (Array.isArray(saved)) {
    for (const model of saved) {
      if (model && stringValue(model.id)) modelCache.set(normalizeModelId(model.id), model);
    }
  }
} catch {
  // Ignore missing, blocked, or malformed cached metadata.
}

export function getCachedModelInfo(model: string): ModelInfo | null {
  return modelCache.get(normalizeModelId(model)) || null;
}

function appendQueryParams(rawUrl: string, values: Record<string, string>): string {
  const hashIndex = rawUrl.indexOf('#');
  const hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : '';
  const withoutHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
  const queryIndex = withoutHash.indexOf('?');
  const base = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const params = new URLSearchParams(queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '');
  for (const [key, value] of Object.entries(values)) params.set(key, value);
  const query = params.toString();
  return base + (query ? `?${query}` : '') + hash;
}

function modelsUrl(options: FetchModelCatalogOptions): string {
  if (options.apiType === 'gemini') {
    return appendQueryParams(options.apiUrl || 'https://generativelanguage.googleapis.com/v1beta/models', { key: options.apiKey });
  }
  const fallback = options.apiType === 'anthropic'
    ? 'https://api.anthropic.com/v1/models'
    : 'https://api.openai.com/v1/models';
  let url = (options.apiUrl || fallback).replace(/\/+$/, '');
  url = url.replace(/\/(chat\/completions|messages|models)$/, '');
  return url + '/models';
}

async function fetchJson(url: string, options: FetchModelCatalogOptions): Promise<unknown> {
  const headers: Record<string, string> = options.apiType === 'gemini'
    ? {}
    : options.apiType === 'anthropic'
      ? { 'x-api-key': options.apiKey, 'anthropic-version': '2023-06-01' }
      : { 'Authorization': 'Bearer ' + options.apiKey };
  const response = await httpFetch(url, { headers });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const provider = options.apiType === 'gemini' ? 'Gemini API' : options.apiType === 'anthropic' ? 'Anthropic API' : 'API';
    throw new Error(provider + ' error ' + response.status + (detail ? ': ' + detail.slice(0, 200) : ''));
  }
  return response.json();
}

function parsePricing(value: unknown): ModelInfo['pricing'] {
  if (!value || typeof value !== 'object') return null;
  const raw = asRecord(value);
  const hasTokenPricing = raw.prompt !== undefined || raw.completion !== undefined;
  const input = numberValue(hasTokenPricing ? raw.prompt : raw.inputPerMillion ?? raw.input);
  const output = numberValue(hasTokenPricing ? raw.completion : raw.outputPerMillion ?? raw.output);
  if (input === null && output === null) return null;
  return {
    inputPerMillion: input === null ? null : input * (hasTokenPricing ? 1_000_000 : 1),
    outputPerMillion: output === null ? null : output * (hasTokenPricing ? 1_000_000 : 1),
    currency: stringValue(raw.currency) || 'USD',
  };
}

function parseOpenAiModel(value: unknown): ModelInfo | null {
  const raw = asRecord(value);
  const id = stringValue(raw.id) || stringValue(raw.name);
  if (!id) return null;
  const architecture = asRecord(raw.architecture);
  const topProvider = asRecord(raw.top_provider);
  const supportedMethods = stringList(raw.supportedGenerationMethods ?? raw.supported_methods ?? raw.supportedMethods);
  const supportedParameters = stringList(raw.supported_parameters ?? raw.supportedParameters);
  const reasoning = booleanValue(raw.reasoning ?? raw.supports_reasoning ?? raw.supportsReasoning)
    ?? (supportedParameters.includes('reasoning') || supportedParameters.includes('include_reasoning') ? true : null);
  const inputModalities = stringList(raw.input_modalities ?? raw.inputModalities ?? architecture.input_modalities);
  const outputModalities = stringList(raw.output_modalities ?? raw.outputModalities ?? architecture.output_modalities);
  const architectureModality = stringValue(architecture.modality);
  if (architectureModality && !inputModalities.length && !outputModalities.length) {
    const [input, output] = architectureModality.split('->');
    inputModalities.push(...stringList(input?.split('+')));
    outputModalities.push(...stringList(output?.split('+')));
  }
  return {
    id,
    name: stringValue(raw.display_name) || stringValue(raw.displayName) || stringValue(raw.name) || id,
    description: stringValue(raw.description),
    provider: 'openai',
    contextWindow: integerValue(raw.context_window ?? raw.contextWindow ?? raw.context_length ?? raw.contextLength ?? topProvider.context_length),
    maxOutputTokens: integerValue(raw.max_output_tokens ?? raw.maxOutputTokens ?? raw.max_completion_tokens ?? raw.maxCompletionTokens ?? topProvider.max_completion_tokens),
    inputModalities,
    outputModalities,
    reasoning,
    supportedMethods: supportedMethods.length ? supportedMethods : supportedParameters,
    ownedBy: stringValue(raw.owned_by ?? raw.ownedBy),
    created: createdValue(raw.created ?? raw.created_at),
    pricing: parsePricing(raw.pricing),
  };
}

function parseGeminiModel(value: unknown): ModelInfo | null {
  const raw = asRecord(value);
  const rawName = stringValue(raw.name);
  const id = normalizeModelId(rawName || stringValue(raw?.baseModelId) || '');
  if (!id) return null;
  return {
    id,
    name: stringValue(raw.displayName) || id,
    description: stringValue(raw.description),
    provider: 'gemini',
    contextWindow: integerValue(raw.inputTokenLimit),
    maxOutputTokens: integerValue(raw.outputTokenLimit),
    inputModalities: stringList(raw.inputModalities ?? raw.input_modalities),
    outputModalities: stringList(raw.outputModalities ?? raw.output_modalities),
    reasoning: booleanValue(raw.reasoning ?? raw.supportsReasoning),
    supportedMethods: stringList(raw.supportedGenerationMethods),
    ownedBy: null,
    created: null,
    pricing: null,
  };
}

function parseAnthropicModel(value: unknown): ModelInfo | null {
  const raw = asRecord(value);
  const model = parseOpenAiModel(raw);
  if (!model) return null;
  return {
    ...model,
    name: stringValue(raw.display_name) || stringValue(raw.displayName) || model.id,
    provider: 'anthropic',
    ownedBy: stringValue(raw.owned_by ?? raw.ownedBy),
  };
}

export async function fetchModelCatalog(options: FetchModelCatalogOptions): Promise<ModelInfo[]> {
  const data = await fetchJson(modelsUrl(options), options);
  const record = asRecord(data);
  const rawModels: unknown[] = Array.isArray(data)
    ? data
    : options.apiType === 'gemini'
      ? Array.isArray(record.models) ? record.models : []
      : Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  const parser = options.apiType === 'gemini'
    ? parseGeminiModel
    : options.apiType === 'anthropic'
      ? parseAnthropicModel
      : parseOpenAiModel;
  const models = rawModels
    .filter((raw: unknown) => options.apiType !== 'gemini' || stringList(asRecord(raw).supportedGenerationMethods).includes('generateContent'))
    .map(parser)
    .filter((model: ModelInfo | null): model is ModelInfo => !!model)
    .sort((a: ModelInfo, b: ModelInfo) => a.id.localeCompare(b.id));
  cacheModels(models);
  return models;
}
