// Automated AI translation pipeline (auto translate, glossary, AI check).

import * as RenderModule from './render';
import * as SelectionModule from './selection';
import * as AiCheckLinterModule from './ai-check-linter';
import { state, ui, isTranslated, isIlustrasiLine } from './state';
import { buildSelectedTranslationExport, applyPromptVariables, getTranslationPromptHeader, buildBeforeContextBlock, buildAfterContextBlock } from './ai-format';
import { getGlossaryPrompt, sanitizeTagsForChatgpt, buildGlossaryExtractionPrompt, buildGlossarySourceLines } from './glossary';
import { INLINE_GLOSSARY_INSTRUCTION, DEFAULT_SUMMARY_PROMPT, DEFAULT_SUMMARY_PROMPT_SAFE_TAGS } from './constants';
import { flashHint } from './render';
import { openModal, closeModal } from './project';
import * as Translate from './translate';
import { TranslationApplyError } from './translate';
import { onSaveGlossary } from './glossary';
import { onApplyAiCheckCorrections } from './ai-check';
import { normalizeForNoopCheck } from './ai-check-linter';
import { escapeStoredNewlines } from './string-utils';
import { appendProjectLog, updateStreamingLog, finishStreamingLog } from './logging';
import { chatCompletionText, abortActiveRequests, backoffDelayMs, getModelTargets, describeModelFallback } from './ai-client';
import { checkJapaneseResidue, StreamRuleViolationError } from './stream-rules';
import { loadAiCache, describeAiCacheStats } from './ai-cache';
import { getDisplayOrderedLines } from './selection';
import { fetchModelCatalog } from './model-catalog';
import type { ModelInfo } from './model-catalog';
import type { Line } from './types';

const API_STORAGE_KEY = 'cstl_api_settings';

function numberFromInput(el: any, fallback: number): number {
  const value = Number((el as HTMLInputElement | undefined)?.value);
  return Number.isFinite(value) ? value : fallback;
}

function optionalIntegerFromInput(el: any): number | null {
  const raw = String((el as HTMLInputElement | undefined)?.value || '').trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isInteger(value) ? value : null;
}

export function loadApiSettings(): void {
  try {
    const saved = localStorage.getItem(API_STORAGE_KEY);
    if (saved) {
      const p = JSON.parse(saved);
      if (p.aiApiType) state.aiApiType = p.aiApiType;
      if (p.aiApiUrl) state.aiApiUrl = p.aiApiUrl;
      if (p.aiApiKey) state.aiApiKey = p.aiApiKey;
      if (p.aiModel) state.aiModel = p.aiModel;
      if (p.aiContextWindow !== undefined) state.aiContextWindow = Math.max(0, Math.trunc(Number(p.aiContextWindow)) || 0);
      if (p.aiTemperature !== undefined) state.aiTemperature = Number(p.aiTemperature);
      if (p.aiTopP !== undefined) state.aiTopP = Number(p.aiTopP);
      if (p.aiMaxTokens !== undefined) state.aiMaxTokens = Number(p.aiMaxTokens);
      if (p.aiFrequencyPenalty !== undefined) state.aiFrequencyPenalty = Number(p.aiFrequencyPenalty);
      if (p.aiPresencePenalty !== undefined) state.aiPresencePenalty = Number(p.aiPresencePenalty);
      if (p.aiSeed !== undefined) state.aiSeed = p.aiSeed === null ? null : Number(p.aiSeed);
      if (p.aiReasoningEffort) state.aiReasoningEffort = p.aiReasoningEffort;
      if (p.aiRpm !== undefined) state.aiRpm = Number(p.aiRpm);
      if (p.aiRequestTimeoutMs !== undefined) state.aiRequestTimeoutMs = Number(p.aiRequestTimeoutMs);
      if (p.aiRetryMaxAttempts !== undefined) {
        const n = Math.trunc(Number(p.aiRetryMaxAttempts));
        if (Number.isFinite(n)) state.aiRetryMaxAttempts = Math.min(10, Math.max(1, n));
      }
      if (p.aiCompactRatio !== undefined) {
        const r = Number(p.aiCompactRatio);
        if (Number.isFinite(r)) state.aiCompactRatio = Math.min(0.95, Math.max(0.35, r));
      }
      if (p.aiThinkingMode) state.aiThinkingMode = p.aiThinkingMode;
      if (p.aiFilterThinkingOutput !== undefined) state.aiFilterThinkingOutput = !!p.aiFilterThinkingOutput;
      if (p.aiMergeSystemPrompt !== undefined) state.aiMergeSystemPrompt = !!p.aiMergeSystemPrompt;
      if (p.aiStreaming !== undefined) state.aiStreaming = !!p.aiStreaming;
      if (p.aiBackupKeys !== undefined) state.aiBackupKeys = p.aiBackupKeys;
      if (p.aiKeyStrategy) state.aiKeyStrategy = p.aiKeyStrategy;
      if (p.aiTranslateMode === 'auto' || p.aiTranslateMode === 'agent') {
        state.aiTranslateMode = p.aiTranslateMode;
      }
      if (p.tavilyApiKey !== undefined) state.tavilyApiKey = p.tavilyApiKey;
      if (p.autoRepeatOnFailure !== undefined) state.autoRepeatOnFailure = !!p.autoRepeatOnFailure;
    }
  } catch (e) {
    console.error('Failed to load API settings', e);
  }
  const modeSelect = document.getElementById('aiTranslateModeSelect') as HTMLSelectElement;
  if (modeSelect) modeSelect.value = state.aiTranslateMode || 'auto';
  const repeatCheck = document.getElementById('checkAutoRepeatOnFailure') as HTMLInputElement | null;
  if (repeatCheck) repeatCheck.checked = !!state.autoRepeatOnFailure;
  const repeatCached = ui.checkAutoRepeatOnFailure as HTMLInputElement | undefined;
  if (repeatCached) repeatCached.checked = !!state.autoRepeatOnFailure;
}

export function saveApiSettings(): void {
  const d = {
    aiApiType: state.aiApiType,
    aiApiUrl: state.aiApiUrl,
    aiApiKey: state.aiApiKey,
    aiModel: state.aiModel,
    aiContextWindow: state.aiContextWindow ?? 0,
    aiTemperature: state.aiTemperature,
    aiTopP: state.aiTopP,
    aiMaxTokens: state.aiMaxTokens,
    aiFrequencyPenalty: state.aiFrequencyPenalty,
    aiPresencePenalty: state.aiPresencePenalty,
    aiSeed: state.aiSeed,
    aiReasoningEffort: state.aiReasoningEffort,
    aiRpm: state.aiRpm,
    aiRequestTimeoutMs: state.aiRequestTimeoutMs,
    aiRetryMaxAttempts: state.aiRetryMaxAttempts,
    aiCompactRatio: state.aiCompactRatio,
    aiThinkingMode: state.aiThinkingMode,
    aiFilterThinkingOutput: state.aiFilterThinkingOutput,
    aiMergeSystemPrompt: state.aiMergeSystemPrompt,
    aiStreaming: state.aiStreaming,
    aiBackupKeys: state.aiBackupKeys,
    aiKeyStrategy: state.aiKeyStrategy,
    aiTranslateMode: state.aiTranslateMode,
    tavilyApiKey: state.tavilyApiKey,
    autoRepeatOnFailure: state.autoRepeatOnFailure,
  };
  localStorage.setItem(API_STORAGE_KEY, JSON.stringify(d));
}

export function onOpenApiSettings(): void {
  if (ui.apiTypeSelect) (ui.apiTypeSelect as HTMLSelectElement).value = state.aiApiType || 'openai';
  if (ui.apiUrlInput) (ui.apiUrlInput as HTMLInputElement).value = state.aiApiUrl || '';
  if (ui.apiKeyInput) (ui.apiKeyInput as HTMLInputElement).value = state.aiApiKey || '';
  if (ui.apiModelInput) (ui.apiModelInput as HTMLInputElement).value = state.aiModel || 'gpt-4o-mini';
  const ctxWinInput = document.getElementById('apiContextWindowInput') as HTMLInputElement | null;
  if (ctxWinInput) ctxWinInput.value = String(state.aiContextWindow ?? 0);
  if (ui.apiModelSelect) (ui.apiModelSelect as HTMLSelectElement).style.display = 'none';
  if (ui.apiModelInput) (ui.apiModelInput as HTMLInputElement).style.display = '';
  if (ui.apiModelFetchStatus) (ui.apiModelFetchStatus as HTMLElement).style.display = 'none';
  const modelSearch = document.getElementById('apiModelSearchInput') as HTMLInputElement | null;
  if (modelSearch) {
    modelSearch.value = '';
    modelSearch.style.display = 'none';
  }
  const modelDetails = document.getElementById('apiModelDetails');
  if (modelDetails) {
    modelDetails.textContent = '';
    modelDetails.style.display = 'none';
  }
  if (ui.apiTemperatureInput) (ui.apiTemperatureInput as HTMLInputElement).value = String(state.aiTemperature ?? 1.0);
  if (ui.apiTopPInput) (ui.apiTopPInput as HTMLInputElement).value = String(state.aiTopP ?? 1.0);
  if (ui.apiMaxTokensInput) (ui.apiMaxTokensInput as HTMLInputElement).value = String(state.aiMaxTokens ?? 8192);
  if (ui.apiFrequencyPenaltyInput) (ui.apiFrequencyPenaltyInput as HTMLInputElement).value = String(state.aiFrequencyPenalty ?? 0);
  if (ui.apiPresencePenaltyInput) (ui.apiPresencePenaltyInput as HTMLInputElement).value = String(state.aiPresencePenalty ?? 0);
  if (ui.apiSeedInput) (ui.apiSeedInput as HTMLInputElement).value = state.aiSeed === null ? '' : String(state.aiSeed);
  if (ui.apiReasoningEffortSelect) (ui.apiReasoningEffortSelect as HTMLSelectElement).value = state.aiReasoningEffort || 'default';
  if (ui.apiRpmInput) (ui.apiRpmInput as HTMLInputElement).value = String(state.aiRpm ?? 10);
  if (ui.apiTimeoutInput) (ui.apiTimeoutInput as HTMLInputElement).value = String(Math.round((state.aiRequestTimeoutMs ?? 120000) / 1000));
  const retryInput = document.getElementById('apiRetryMaxAttemptsInput') as HTMLInputElement | null;
  if (retryInput) retryInput.value = String(state.aiRetryMaxAttempts ?? 3);
  const cacheSummary = document.getElementById('apiCacheSummary');
  if (cacheSummary) void loadAiCache().then(() => { cacheSummary.textContent = `Cache lokal: ${describeAiCacheStats()}`; });
  const compactRatioInput = document.getElementById('apiCompactRatioInput') as HTMLInputElement | null;
  if (compactRatioInput) compactRatioInput.value = String(state.aiCompactRatio ?? 0.75);
  if (ui.apiThinkingSelect) (ui.apiThinkingSelect as HTMLSelectElement).value = state.aiThinkingMode || 'default';
  if (ui.apiFilterThinkingCheck) (ui.apiFilterThinkingCheck as HTMLInputElement).checked = state.aiFilterThinkingOutput !== false;
  if (ui.apiMergeSystemCheck) (ui.apiMergeSystemCheck as HTMLInputElement).checked = !!state.aiMergeSystemPrompt;
  if (ui.apiStreamingCheck) (ui.apiStreamingCheck as HTMLInputElement).checked = !!state.aiStreaming;
  if (ui.apiBackupKeysInput) (ui.apiBackupKeysInput as HTMLTextAreaElement).value = state.aiBackupKeys || '';
  if (ui.apiKeyStrategySelect) (ui.apiKeyStrategySelect as HTMLSelectElement).value = state.aiKeyStrategy || 'fallback';
  if (ui.aiTranslateModeSelect) (ui.aiTranslateModeSelect as HTMLSelectElement).value = state.aiTranslateMode || 'auto';
  if (ui.tavilyKeyInput) (ui.tavilyKeyInput as HTMLInputElement).value = state.tavilyApiKey || '';
  updateDelayPreview();
  renderProfileSelect();
  if (ui.apiSettingsModal) openModal(ui.apiSettingsModal as HTMLElement);
}

const PROFILES_STORAGE_KEY = 'cstl_api_profiles';

export type ApiProfileData = {
  aiApiType?: 'openai' | 'gemini' | 'anthropic';
  aiApiUrl?: string;
  aiApiKey?: string;
  aiModel?: string;
  aiTemperature?: number;
  aiTopP?: number;
  aiMaxTokens?: number;
  aiFrequencyPenalty?: number;
  aiPresencePenalty?: number;
  aiSeed?: number | null;
  aiReasoningEffort?: 'default' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  aiRpm?: number;
  aiRequestTimeoutMs?: number;
  aiThinkingMode?: 'default' | 'off' | 'on';
  aiFilterThinkingOutput?: boolean;
  aiMergeSystemPrompt?: boolean;
  aiStreaming?: boolean;
  aiBackupKeys?: string;
  aiKeyStrategy?: 'fallback' | 'random';
  tavilyApiKey?: string;
};

export function loadProfiles(): Record<string, ApiProfileData> {
  try {
    const raw = localStorage.getItem(PROFILES_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {
    console.error('Failed to load API profiles', e);
  }
  return {};
}

export function saveProfiles(profiles: Record<string, ApiProfileData>): void {
  localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(profiles));
}

export function renderProfileSelect(): void {
  const roles = document.getElementById('apiModelRoles');
  if (roles) void import('./model-roles-ui').then(m => m.renderModelRoles(roles));
  const select = ui.apiProfileSelect as HTMLSelectElement | undefined;
  if (!select) return;
  const profiles = loadProfiles();
  const names = Object.keys(profiles).sort();
  select.innerHTML = '<option value="">-- Pilih profil --</option>';
  for (const name of names) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    select.appendChild(opt);
  }
  updateProfileButtonsState();
}

export function updateProfileButtonsState(): void {
  const select = ui.apiProfileSelect as HTMLSelectElement | undefined;
  const btnLoad = ui.btnLoadProfile as HTMLButtonElement | undefined;
  const btnDelete = ui.btnDeleteProfile as HTMLButtonElement | undefined;
  if (!select) return;
  const hasSelection = !!select.value;
  if (btnLoad) btnLoad.disabled = !hasSelection;
  if (btnDelete) btnDelete.disabled = !hasSelection;
}

export function onLoadProfile(): void {
  const select = ui.apiProfileSelect as HTMLSelectElement | undefined;
  if (!select || !select.value) return;
  const name = select.value;
  const profiles = loadProfiles();
  const p = profiles[name];
  if (!p) {
    flashHint(`Profil "${name}" tidak ditemukan.`);
    return;
  }
  if (p.aiApiType && ui.apiTypeSelect) (ui.apiTypeSelect as HTMLSelectElement).value = p.aiApiType;
  if (p.aiApiUrl !== undefined && ui.apiUrlInput) (ui.apiUrlInput as HTMLInputElement).value = p.aiApiUrl;
  if (p.aiApiKey !== undefined && ui.apiKeyInput) (ui.apiKeyInput as HTMLInputElement).value = p.aiApiKey;
  if (p.aiModel !== undefined && ui.apiModelInput) (ui.apiModelInput as HTMLInputElement).value = p.aiModel;
  if (p.aiTemperature !== undefined && ui.apiTemperatureInput) (ui.apiTemperatureInput as HTMLInputElement).value = String(p.aiTemperature);
  if (p.aiTopP !== undefined && ui.apiTopPInput) (ui.apiTopPInput as HTMLInputElement).value = String(p.aiTopP);
  if (p.aiMaxTokens !== undefined && ui.apiMaxTokensInput) (ui.apiMaxTokensInput as HTMLInputElement).value = String(p.aiMaxTokens);
  if (p.aiFrequencyPenalty !== undefined && ui.apiFrequencyPenaltyInput) (ui.apiFrequencyPenaltyInput as HTMLInputElement).value = String(p.aiFrequencyPenalty);
  if (p.aiPresencePenalty !== undefined && ui.apiPresencePenaltyInput) (ui.apiPresencePenaltyInput as HTMLInputElement).value = String(p.aiPresencePenalty);
  if (p.aiSeed !== undefined && ui.apiSeedInput) (ui.apiSeedInput as HTMLInputElement).value = p.aiSeed === null ? '' : String(p.aiSeed);
  if (p.aiReasoningEffort && ui.apiReasoningEffortSelect) (ui.apiReasoningEffortSelect as HTMLSelectElement).value = p.aiReasoningEffort;
  if (p.aiRpm !== undefined && ui.apiRpmInput) (ui.apiRpmInput as HTMLInputElement).value = String(p.aiRpm);
  if (p.aiRequestTimeoutMs !== undefined && ui.apiTimeoutInput) (ui.apiTimeoutInput as HTMLInputElement).value = String(Math.round(p.aiRequestTimeoutMs / 1000));
  if (p.aiThinkingMode && ui.apiThinkingSelect) (ui.apiThinkingSelect as HTMLSelectElement).value = p.aiThinkingMode;
  if (p.aiFilterThinkingOutput !== undefined && ui.apiFilterThinkingCheck) (ui.apiFilterThinkingCheck as HTMLInputElement).checked = !!p.aiFilterThinkingOutput;
  if (p.aiMergeSystemPrompt !== undefined && ui.apiMergeSystemCheck) (ui.apiMergeSystemCheck as HTMLInputElement).checked = !!p.aiMergeSystemPrompt;
  if (p.aiStreaming !== undefined && ui.apiStreamingCheck) (ui.apiStreamingCheck as HTMLInputElement).checked = !!p.aiStreaming;
  if (p.aiBackupKeys !== undefined && ui.apiBackupKeysInput) (ui.apiBackupKeysInput as HTMLTextAreaElement).value = p.aiBackupKeys;
  if (p.aiKeyStrategy && ui.apiKeyStrategySelect) (ui.apiKeyStrategySelect as HTMLSelectElement).value = p.aiKeyStrategy;
  if (p.tavilyApiKey !== undefined && ui.tavilyKeyInput) (ui.tavilyKeyInput as HTMLInputElement).value = p.tavilyApiKey;
  updateDelayPreview();
  flashHint(`Profil "${name}" dimuat ke formulir.`);
}

export function onSaveProfile(): void {
  const nameInput = ui.apiProfileNameInput as HTMLInputElement | undefined;
  const select = ui.apiProfileSelect as HTMLSelectElement | undefined;
  let name = nameInput?.value?.trim() || '';
  if (!name && select?.value) {
    name = select.value;
  }
  if (!name) {
    flashHint('Masukkan nama profil yang ingin disimpan.');
    return;
  }
  const profiles = loadProfiles();
  profiles[name] = {
    aiApiType: (ui.apiTypeSelect as HTMLSelectElement | undefined)?.value as any || 'openai',
    aiApiUrl: (ui.apiUrlInput as HTMLInputElement | undefined)?.value?.trim() || '',
    aiApiKey: (ui.apiKeyInput as HTMLInputElement | undefined)?.value?.trim() || '',
    aiModel: (ui.apiModelInput as HTMLInputElement | undefined)?.value?.trim() || 'gpt-4o-mini',
    aiTemperature: numberFromInput(ui.apiTemperatureInput, 1),
    aiTopP: numberFromInput(ui.apiTopPInput, 1),
    aiMaxTokens: numberFromInput(ui.apiMaxTokensInput, 8192),
    aiFrequencyPenalty: numberFromInput(ui.apiFrequencyPenaltyInput, 0),
    aiPresencePenalty: numberFromInput(ui.apiPresencePenaltyInput, 0),
    aiSeed: optionalIntegerFromInput(ui.apiSeedInput),
    aiReasoningEffort: (ui.apiReasoningEffortSelect as HTMLSelectElement | undefined)?.value as any || 'default',
    aiRpm: parseInt((ui.apiRpmInput as HTMLInputElement | undefined)?.value || '10') || 10,
    aiRequestTimeoutMs: Math.max(0, numberFromInput(ui.apiTimeoutInput, 120)) * 1000,
    aiThinkingMode: (ui.apiThinkingSelect as HTMLSelectElement | undefined)?.value as any || 'default',
    aiFilterThinkingOutput: (ui.apiFilterThinkingCheck as HTMLInputElement | undefined)?.checked ?? true,
    aiMergeSystemPrompt: (ui.apiMergeSystemCheck as HTMLInputElement | undefined)?.checked ?? false,
    aiStreaming: (ui.apiStreamingCheck as HTMLInputElement | undefined)?.checked ?? false,
    aiBackupKeys: (ui.apiBackupKeysInput as HTMLTextAreaElement | undefined)?.value || '',
    aiKeyStrategy: (ui.apiKeyStrategySelect as HTMLSelectElement | undefined)?.value as any || 'fallback',
    tavilyApiKey: (ui.tavilyKeyInput as HTMLInputElement | undefined)?.value?.trim() || '',
  };
  saveProfiles(profiles);
  if (nameInput) nameInput.value = '';
  renderProfileSelect();
  if (select) select.value = name;
  updateProfileButtonsState();
  flashHint(`Profil "${name}" disimpan.`);
}

export function onDeleteProfile(): void {
  const select = ui.apiProfileSelect as HTMLSelectElement | undefined;
  if (!select || !select.value) return;
  const name = select.value;
  const profiles = loadProfiles();
  delete profiles[name];
  saveProfiles(profiles);
  renderProfileSelect();
  updateProfileButtonsState();
  flashHint(`Profil "${name}" dihapus.`);
}

let fetchedModels: ModelInfo[] = [];

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toLocaleString('id-ID', { maximumFractionDigits: 1 }) + 'M';
  if (value >= 1_000) return (value / 1_000).toLocaleString('id-ID', { maximumFractionDigits: 1 }) + 'K';
  return String(value);
}

function renderModelDetails(model: ModelInfo | null): void {
  const details = document.getElementById('apiModelDetails');
  if (!details) return;
  if (!model) {
    details.textContent = '';
    details.style.display = 'none';
    return;
  }
  const lines = [model.name, 'ID: ' + model.id];
  if (model.description) lines.push(model.description);
  lines.push('Provider: ' + model.provider);
  if (model.ownedBy) lines.push('Pemilik: ' + model.ownedBy);
  if (model.created !== null) lines.push('Dibuat: ' + new Date(model.created * 1000).toISOString().slice(0, 10));
  if (model.contextWindow !== null) lines.push('Konteks: ' + model.contextWindow.toLocaleString('id-ID') + ' token');
  if (model.maxOutputTokens !== null) lines.push('Output maksimum: ' + model.maxOutputTokens.toLocaleString('id-ID') + ' token');
  if (model.inputModalities.length) lines.push('Input: ' + model.inputModalities.join(', '));
  if (model.outputModalities.length) lines.push('Output: ' + model.outputModalities.join(', '));
  lines.push('Reasoning: ' + (model.reasoning === null ? 'tidak diketahui' : model.reasoning ? 'ya' : 'tidak'));
  if (model.supportedMethods.length) lines.push('Metode: ' + model.supportedMethods.join(', '));
  if (model.pricing) {
    const input = model.pricing.inputPerMillion === null ? 'tidak diketahui' : model.pricing.inputPerMillion.toLocaleString('id-ID', { maximumFractionDigits: 4 });
    const output = model.pricing.outputPerMillion === null ? 'tidak diketahui' : model.pricing.outputPerMillion.toLocaleString('id-ID', { maximumFractionDigits: 4 });
    lines.push('Harga per 1M token (' + model.pricing.currency + '): input ' + input + ', output ' + output);
  }
  details.textContent = lines.join('\n');
  details.style.display = 'block';
}

function renderFetchedModels(): void {
  const select = ui.apiModelSelect as HTMLSelectElement;
  const modelInput = ui.apiModelInput as HTMLInputElement;
  const statusEl = ui.apiModelFetchStatus as HTMLElement;
  const search = document.getElementById('apiModelSearchInput') as HTMLInputElement | null;
  const query = search?.value.trim().toLowerCase() || '';
  const models = query
    ? fetchedModels.filter(model => [
      model.id,
      model.name,
      model.description,
      model.provider,
      model.ownedBy,
      model.reasoning === null ? '' : model.reasoning ? 'reasoning thinking' : 'non-reasoning',
      ...model.inputModalities,
      ...model.outputModalities,
      ...model.supportedMethods,
    ].some(value => value?.toLowerCase().includes(query)))
    : fetchedModels;
  const selectedBeforeFilter = select.value || modelInput.value || state.aiModel;
  select.textContent = '';
  const manualOption = document.createElement('option');
  manualOption.value = '';
  manualOption.textContent = '-- Input model manual --';
  select.appendChild(manualOption);
  for (const model of models) {
    const option = document.createElement('option');
    option.value = model.id;
    const facts = [];
    if (model.contextWindow !== null) facts.push(formatTokenCount(model.contextWindow) + ' konteks');
    if (model.maxOutputTokens !== null) facts.push(formatTokenCount(model.maxOutputTokens) + ' output');
    option.textContent = model.name + (facts.length ? ' · ' + facts.join(' · ') : '');
    select.appendChild(option);
  }
  select.value = models.some(model => model.id === selectedBeforeFilter) ? selectedBeforeFilter : '';
  select.style.display = '';
  modelInput.style.display = select.value ? 'none' : '';
  renderModelDetails(fetchedModels.find(model => model.id === select.value) || null);
  statusEl.textContent = query
    ? models.length + ' dari ' + fetchedModels.length + ' model cocok.' + (models.length ? '' : ' Coba kata kunci lain atau input manual.')
    : fetchedModels.length + ' model ditemukan.';
}

export async function onFetchModels(): Promise<void> {
  const apiType = ((ui.apiTypeSelect as HTMLSelectElement)?.value || state.aiApiType || 'openai') as 'openai' | 'gemini' | 'anthropic';
  const apiKey = (ui.apiKeyInput as HTMLInputElement)?.value?.trim() || state.aiApiKey;
  const apiUrl = (ui.apiUrlInput as HTMLInputElement)?.value?.trim() || state.aiApiUrl;
  const btn = ui.btnFetchModels as HTMLButtonElement;
  const select = ui.apiModelSelect as HTMLSelectElement;
  const statusEl = ui.apiModelFetchStatus as HTMLElement;
  const modelInput = ui.apiModelInput as HTMLInputElement;
  const search = document.getElementById('apiModelSearchInput') as HTMLInputElement | null;

  if (!apiKey) {
    statusEl.style.display = 'block';
    statusEl.textContent = 'API Key belum diisi.';
    return;
  }

  btn.disabled = true;
  statusEl.style.display = 'block';
  statusEl.textContent = 'Mengambil daftar model...';
  select.style.display = 'none';
  modelInput.style.display = '';
  if (search) search.style.display = 'none';
  renderModelDetails(null);

  try {
    fetchedModels = await fetchModelCatalog({ apiType, apiKey, apiUrl });
    if (!fetchedModels.length) {
      statusEl.textContent = 'Tidak ada model yang ditemukan. Masukkan ID model secara manual.';
      return;
    }
    if (search) {
      search.style.display = '';
      search.oninput = renderFetchedModels;
    }
    select.onchange = () => {
      const selected = fetchedModels.find(model => model.id === select.value) || null;
      if (selected) modelInput.value = selected.id;
      modelInput.style.display = selected ? 'none' : '';
      renderModelDetails(selected);
    };
    renderFetchedModels();
  } catch (err) {
    statusEl.textContent = 'Gagal mengambil model: ' + (err instanceof Error ? err.message : String(err)) + '. Masukkan ID model secara manual.';
    fetchedModels = [];
  } finally {
    btn.disabled = false;
  }
}

export function updateDelayPreview(): void {
  if (!ui.apiRpmInput || !ui.apiDelayPreview) return;
  let rpm = parseInt((ui.apiRpmInput as HTMLInputElement).value) || 10;
  if (rpm < 1) rpm = 1;
  const delay = Math.round(60000 / rpm);
  (ui.apiDelayPreview as HTMLElement).textContent = String(delay);
}

function readRetryAndCompactInputs(): void {
  const retryEl = document.getElementById('apiRetryMaxAttemptsInput') as HTMLInputElement | null;
  if (retryEl) {
    const n = Math.trunc(numberFromInput(retryEl, state.aiRetryMaxAttempts || 3));
    state.aiRetryMaxAttempts = Math.min(10, Math.max(1, n || 3));
  }
  const ratioEl = document.getElementById('apiCompactRatioInput') as HTMLInputElement | null;
  if (ratioEl) {
    const r = numberFromInput(ratioEl, state.aiCompactRatio || 0.75);
    state.aiCompactRatio = Math.min(0.95, Math.max(0.35, r));
  }
}

export function onSaveApiSettings(): void {
  readRetryAndCompactInputs();
  if (ui.apiTypeSelect) state.aiApiType = (ui.apiTypeSelect as HTMLSelectElement).value as any;
  if (ui.apiUrlInput) state.aiApiUrl = (ui.apiUrlInput as HTMLInputElement).value.trim();
  if (ui.apiKeyInput) state.aiApiKey = (ui.apiKeyInput as HTMLInputElement).value.trim();
  if (ui.apiModelSelect && ui.apiModelInput) {
    const select = ui.apiModelSelect as HTMLSelectElement;
    const input = ui.apiModelInput as HTMLInputElement;
    if (select.style.display !== 'none' && select.value) {
      input.value = select.value;
    }
  }
  if (ui.apiModelInput) state.aiModel = (ui.apiModelInput as HTMLInputElement).value.trim();
  const ctxWinSave = document.getElementById('apiContextWindowInput') as HTMLInputElement | null;
  if (ctxWinSave) state.aiContextWindow = Math.max(0, Math.trunc(numberFromInput(ctxWinSave, 0)));
  state.aiTemperature = numberFromInput(ui.apiTemperatureInput, 1);
  state.aiTopP = numberFromInput(ui.apiTopPInput, 1);
  state.aiMaxTokens = Math.max(1, Math.trunc(numberFromInput(ui.apiMaxTokensInput, 8192)));
  state.aiFrequencyPenalty = numberFromInput(ui.apiFrequencyPenaltyInput, 0);
  state.aiPresencePenalty = numberFromInput(ui.apiPresencePenaltyInput, 0);
  state.aiSeed = optionalIntegerFromInput(ui.apiSeedInput);
  if (ui.apiReasoningEffortSelect) state.aiReasoningEffort = (ui.apiReasoningEffortSelect as HTMLSelectElement).value as any;
  if (ui.apiRpmInput) state.aiRpm = parseInt((ui.apiRpmInput as HTMLInputElement).value) || 10;
  if (ui.apiTimeoutInput) state.aiRequestTimeoutMs = Math.max(0, numberFromInput(ui.apiTimeoutInput, 120)) * 1000;
  if (ui.apiThinkingSelect) state.aiThinkingMode = (ui.apiThinkingSelect as HTMLSelectElement).value as any;
  if (ui.apiFilterThinkingCheck) state.aiFilterThinkingOutput = (ui.apiFilterThinkingCheck as HTMLInputElement).checked;
  if (ui.apiMergeSystemCheck) state.aiMergeSystemPrompt = (ui.apiMergeSystemCheck as HTMLInputElement).checked;
  if (ui.apiStreamingCheck) state.aiStreaming = (ui.apiStreamingCheck as HTMLInputElement).checked;
  if (ui.apiBackupKeysInput) state.aiBackupKeys = (ui.apiBackupKeysInput as HTMLTextAreaElement).value;
  if (ui.apiKeyStrategySelect) state.aiKeyStrategy = (ui.apiKeyStrategySelect as HTMLSelectElement).value as any;
  if (ui.aiTranslateModeSelect) state.aiTranslateMode = (ui.aiTranslateModeSelect as HTMLSelectElement).value as any;
  if (ui.tavilyKeyInput) state.tavilyApiKey = (ui.tavilyKeyInput as HTMLInputElement).value.trim();
  saveApiSettings();
  import('./ai-agent').then(m => m.updateTokenMeter()).catch(() => {});
  if (ui.apiSettingsModal) closeModal(ui.apiSettingsModal as HTMLElement);
  flashHint('Pengaturan API disimpan.');
}

export function delay(ms: number, shouldCancel?: () => boolean): Promise<void> {
  if (!shouldCancel) return new Promise(resolve => setTimeout(resolve, ms));
  return new Promise(resolve => {
    const start = Date.now();
    const check = () => {
      if (shouldCancel() || Date.now() - start >= ms) {
        resolve();
      } else {
        setTimeout(check, 200);
      }
    };
    check();
  });
}

type RetryState = {
  attempt: number;
  maxRetries: number;
  waitMs: number;
  reason: string;
};

type AutoTranslateAttemptError = Error & {
  retryable?: boolean;
};

function formatRetryLabel(retry: RetryState): string {
  return `Retry API ${retry.attempt}/${retry.maxRetries} (${retry.reason})`;
}

function createRetryableAiFormatError(err: TranslationApplyError): AutoTranslateAttemptError {
  const detail = err.details.length ? ` ${err.details.join(' ')}` : '';
  const retryableError = new Error(`Format respons AI tidak sesuai.${detail}`) as AutoTranslateAttemptError;
  retryableError.retryable = true;
  return retryableError;
}

function isAuthFailureMessage(msg: string): boolean {
  const m = msg.toLowerCase();
  return m.includes('401') || m.includes('403') || m.includes('unauthorized') || m.includes('forbidden') || m.includes('invalid api') || m.includes('invalid_api') || m.includes('api key') && m.includes('invalid') || m.includes('authentication');
}

function getRepeatDelayMs(): number {
  const rpm = Number(state.aiRpm);
  if (!Number.isFinite(rpm) || rpm <= 0) return 2000;
  return Math.max(1000, Math.round(60000 / rpm));
}

let isAutoTranslating = false;

export function isAutoTranslateRunning(): boolean {
  return isAutoTranslating;
}

export async function onAutoTranslate(): Promise<void> {
  if (state.aiTranslateMode === 'agent') {
    const { onAgentTranslate } = await import('./agent-translate');
    return onAgentTranslate();
  }
  const btn = ui.btnAutoTranslate as HTMLButtonElement;

  if (isAutoTranslating) {
    isAutoTranslating = false;
    // The flag only stops the *next* request, so abort what is in flight: a hung
    // request would keep running (and burning quota) after Stop. Scoped so a
    // running Chat agent in another scope is never cancelled by this button.
    const aborted = abortActiveRequests('auto-translate');
    flashHint(aborted > 0 ? 'Auto Translate dihentikan (request dibatalkan).' : 'Auto Translate dihentikan.');
    btn.textContent = 'Menghentikan...';
    btn.classList.remove('btn-danger');
    btn.classList.add('btn-success');
    return;
  }

  if (!getModelTargets('translate').length) {
    flashHint('Isi API key atau pilih profil terjemahan di Pengaturan API.');
    onOpenApiSettings();
    return;
  }

  isAutoTranslating = true;
  document.dispatchEvent(new Event('cstl:translation-start'));
  btn.classList.remove('btn-success');
  btn.classList.add('btn-danger');
  btn.textContent = 'Hentikan Terjemahan';

  const orderedLines = getDisplayOrderedLines();
  let targetLines = Array.from(state.selectedLines)
    .map(num => state.lineByNum.get(num))
    .filter(l => l && !isTranslated(l) && !l._hidden && !l.human_locked) as typeof state.lines;

  if (targetLines.length === 0) {
    targetLines = orderedLines.filter(l => !isTranslated(l) && !l._hidden && !l.human_locked);
  } else {
    const rankMap = new Map<number, number>();
    orderedLines.forEach((l, idx) => rankMap.set(l.line_num, idx));
    targetLines.sort((a, b) => (rankMap.get(a.line_num) ?? 0) - (rankMap.get(b.line_num) ?? 0));
  }

  try {
    while (isAutoTranslating) {
      const untranslatedLines = targetLines.filter(l => !isTranslated(l) && !l._hidden && !l.human_locked);
      if (untranslatedLines.length === 0) {
      flashHint('Auto Translate selesai.');
        alert('Semua baris target sudah diterjemahkan.');
        break;
      }

      const batchSize = state.selectionBatchSize || 100;
      const batch = untranslatedLines.slice(0, batchSize);

      state.selectedLines.clear();
      for (const l of batch) {
        state.selectedLines.add(l.line_num);
      }
      Promise.resolve(RenderModule).then(m => m.syncCheckboxUI());
      Promise.resolve(SelectionModule).then(m => m.scrollPreviewToLine(batch[0].line_num));

      const sel = batch;
      
      const parallelSize = Math.max(1, Math.min(10, state.parallelBatchSize || 1));

      if (parallelSize === 1) {
        btn.textContent = `Menerjemahkan ${sel.length} baris... (Klik untuk Stop)`;

        const contextBlock = sanitizeTagsForChatgpt(buildBeforeContextBlock(orderedLines, sel));
        const afterContextBlock = sanitizeTagsForChatgpt(buildAfterContextBlock(orderedLines, sel));

        const joinedText = buildSelectedTranslationExport(false);
        const glossaryBlock = getGlossaryPrompt(joinedText);
        // The header says "return exactly {{lineCount}} lines"; without this it
        // interpolates the last manual Copy for AI count, so the model was told
        // the wrong batch size.
        state._lastExportedLineCount = sel.length;
        const baseHeader = getTranslationPromptHeader();

        const sections: string[] = [baseHeader];
        if (glossaryBlock) sections.push(glossaryBlock.trim());
        if (contextBlock) sections.push(contextBlock.trim());
        if (afterContextBlock) sections.push(afterContextBlock.trim());
        if (state.enableBackgroundChaining) {
          if (state.currentBackground) {
            sections.push(sanitizeTagsForChatgpt(`<summary>\n${state.currentBackground.trim()}\n</summary>`));
          }
          const customPrompt = (state.summaryPrompt || '').trim();
          const promptText = customPrompt || (state.safeTagsForChatgpt ? DEFAULT_SUMMARY_PROMPT_SAFE_TAGS : DEFAULT_SUMMARY_PROMPT);
          sections.push(applyPromptVariables(promptText));
        }
        if (state.enableUncertainMarking) {
          sections.push('If you are uncertain about a translation, prefix it with [?].');
        }
        if (state.glossaryInLoop) sections.push(sanitizeTagsForChatgpt(INLINE_GLOSSARY_INSTRUCTION));
        sections.push(joinedText.trim());
        const prompt = sections.join('\n\n');

        let repeatAttempt = 0;
        while (true) {
          try {
            const rawResult = await fetchWithRetry(async () => {
              const result = await fetchApiResult(prompt, { scope: 'auto-translate', translationBatch: sel, isCancelled: () => !isAutoTranslating });
              if (!isAutoTranslating) throw new Error('Dibatalkan oleh pengguna.');
              // onApplyTranslation strips the trailing glossary block and merges
              // it, so the batch text only goes over the wire once.
              (ui.pasteArea as HTMLTextAreaElement).value = result;
              try {
                Translate.onApplyTranslation({ suppressAlerts: true });
              } catch (err: any) {
                if (err instanceof TranslationApplyError) {
                  throw createRetryableAiFormatError(err);
                }
                throw err;
              }
              if (state.glossaryInLoop) {
                for (const l of sel) l._glossary_extracted = true;
              }
              return result;
            }, (retry) => {
              btn.textContent = `${formatRetryLabel(retry)}... (Klik Stop)`;
            }, () => !isAutoTranslating);

            if (!rawResult || !rawResult.trim()) {
              throw new Error('Respons dari API kosong.');
            }
            break;
          } catch (err: any) {
            const msg = String(err?.message || err);
            if (msg.includes('Dibatalkan') || err instanceof StreamRuleViolationError) throw err;
            if (isAuthFailureMessage(msg)) throw err;
            if (!state.autoRepeatOnFailure) throw err;
            if (!isAutoTranslating) throw new Error('Dibatalkan oleh pengguna.');
            repeatAttempt++;
            const waitMs = getRepeatDelayMs();
            btn.textContent = `Gagal: ${msg.slice(0, 80)}. Coba lagi ke-${repeatAttempt} dalam ${Math.round(waitMs / 1000)}s... (Klik Stop)`;
            await delay(waitMs, () => !isAutoTranslating);
            if (!isAutoTranslating) throw new Error('Dibatalkan oleh pengguna.');
          }
        }

        // RPM pacing comes from the shared limiter in ai-client (request starts are
        // spaced by 60000/RPM). An extra sleep here would double every wait.
      } else {
        const subBatchSize = Math.ceil(sel.length / parallelSize);
        const subBatches: typeof sel[] = [];
        for (let i = 0; i < sel.length; i += subBatchSize) {
          subBatches.push(sel.slice(i, i + subBatchSize));
        }

        btn.textContent = `Menerjemahkan ${sel.length} baris (${subBatches.length}x paralel)... (Klik untuk Stop)`;

        const buildSubPrompt = (subBatch: typeof sel): string => {
          const subText = buildSelectedTranslationExport(false, new Set(subBatch.map(l => l.line_num)));
          // Each sub-batch needs its own matches; asking with an empty string
          // matched nothing, so parallel runs never saw the glossary at all.
          const glossaryBlock = getGlossaryPrompt(subText);
          // Each sub-batch is its own request, so the header describes that
          // sub-batch's line count, not the whole run's.
          state._lastExportedLineCount = subBatch.length;
          const baseHeader = getTranslationPromptHeader();

          const contextBlock = sanitizeTagsForChatgpt(buildBeforeContextBlock(orderedLines, subBatch));
          const afterContextBlock = sanitizeTagsForChatgpt(buildAfterContextBlock(orderedLines, subBatch));

          const sections: string[] = [baseHeader];
          if (glossaryBlock) sections.push(glossaryBlock.trim());
          if (contextBlock) sections.push(contextBlock.trim());
          if (afterContextBlock) sections.push(afterContextBlock.trim());
          if (state.enableUncertainMarking) {
            sections.push('If you are uncertain about a translation, prefix it with [?].');
          }
          if (state.glossaryInLoop) sections.push(sanitizeTagsForChatgpt(INLINE_GLOSSARY_INSTRUCTION));
          sections.push(subText.trim());
          return sections.join('\n\n');
        };

        // Build all prompts without changing the user's selection.
        const subPrompts = subBatches.map(sb => ({ batch: sb, prompt: buildSubPrompt(sb) }));

        let parallelRepeatAttempt = 0;
        let fetchResults: PromiseSettledResult<{ sp: typeof subPrompts[number]; result: string }>[] = [];
        while (true) {
          fetchResults = await Promise.allSettled(subPrompts.map(async (sp, idx) => {
            if (!isAutoTranslating) throw new Error('Dibatalkan oleh pengguna.');
            const result = await fetchWithRetry(async () => {
              const attemptResult = await fetchApiResult(sp.prompt, { scope: 'auto-translate', translationBatch: sp.batch, isCancelled: () => !isAutoTranslating });
              if (!isAutoTranslating) throw new Error('Dibatalkan oleh pengguna.');
              const pasteArea = ui.pasteArea as HTMLTextAreaElement;
              const prevVal = pasteArea.value;
              pasteArea.value = attemptResult;
              try {
                Translate.onApplyTranslation({
                  suppressAlerts: true,
                  selectedLineNums: new Set(sp.batch.map(l => l.line_num)),
                });
              } catch (err: any) {
                if (err instanceof TranslationApplyError) throw createRetryableAiFormatError(err);
                throw err;
              } finally {
                pasteArea.value = prevVal;
              }
              if (state.glossaryInLoop) {
                for (const l of sp.batch) l._glossary_extracted = true;
              }
              return attemptResult;
            }, (retry) => {
              btn.textContent = `Paralel ${idx + 1}/${subPrompts.length}: ${formatRetryLabel(retry)}... (Klik Stop)`;
            }, () => !isAutoTranslating);
            return { sp, result };
          }));

          state.selectedLines.clear();
          for (const l of sel) state.selectedLines.add(l.line_num);

          let successCount = 0;
          let lastErr = '';
          for (let i = 0; i < fetchResults.length; i++) {
            const r = fetchResults[i];
            if (r.status === 'fulfilled') successCount++;
            else {
              if (r.reason instanceof StreamRuleViolationError) throw r.reason;
              lastErr = String(r.reason?.message || r.reason);
            }
          }
          if (successCount > 0) break;
          if (isAuthFailureMessage(lastErr)) throw new Error(lastErr);
          if (!state.autoRepeatOnFailure) throw new Error(`Semua ${subPrompts.length} request paralel gagal. ${lastErr}`);
          if (!isAutoTranslating) throw new Error('Dibatalkan oleh pengguna.');
          parallelRepeatAttempt++;
          const waitMs = getRepeatDelayMs();
          btn.textContent = `Paralel gagal: ${lastErr.slice(0, 60)}. Coba lagi ke-${parallelRepeatAttempt} dalam ${Math.round(waitMs / 1000)}s... (Klik Stop)`;
          await delay(waitMs, () => !isAutoTranslating);
          if (!isAutoTranslating) throw new Error('Dibatalkan oleh pengguna.');
        }

      }
    }
  } catch (err: any) {
    if (isAutoTranslating) {
      flashHint(`Auto Translate berhenti: ${String(err?.message || err)}`);
      alert('Auto Translate berhenti karena error:\n\n' + err.message);
    }
  } finally {
    isAutoTranslating = false;
    btn.classList.remove('btn-danger');
    btn.classList.add('btn-success');
    btn.textContent = 'Jalankan Terjemahan';
  }
}

export type { ApiConfig } from './ai-client';

// Key parsing, retry policy and thinking-tag stripping live in ai-client.ts so this
// pipeline and the agent share one implementation. Re-exported for existing importers.
export { parseBackupKeys, shuffleArray, shouldTryNextKey, stripThinkingTags } from './ai-client';

export async function fetchApiResult(
  prompt: string,
  opts: { rateLimited?: boolean; scope?: string; isCancelled?: () => boolean; translationBatch?: Line[] } = {},
): Promise<string> {
  try {
    return await chatCompletionText(prompt, {
      // Automated pipelines go through the shared RPM limiter so parallel
      // sub-batches respect the request rate. Interactive callers pass false.
      rateLimited: opts.rateLimited !== false,
      scope: opts.scope || 'ops',
      role: opts.scope === 'auto-translate' ? 'translate' : opts.scope === 'ai-check' ? 'review' : 'agent',
      isCancelled: opts.isCancelled,
      onFallback: info => flashHint(describeModelFallback(info)),
      translationRules: opts.translationBatch && {
        format: state.aiTranslationFormat,
        batchLines: opts.translationBatch,
        exceptions: state.harness.exceptions,
        glossaryText: state.glossaryText,
        useDialogueTags: state.useDialogueTags,
        ignoreNames: state.ignorePasteNames,
        disableEmptyLineValidation: state.disableEmptyLineValidation,
        checkLengthRatio: state.checkLengthRatio,
        lengthRatioThreshold: state.lengthRatioThreshold,
        checkResidue: checkJapaneseResidue(state.targetLang),
      },
      onRetry: info => flashHint(info.waitMs
        ? `Percobaan ulang ${info.attempt}/${info.maxRetries}, tunggu ${(info.waitMs / 1000).toFixed(1)} dtk.`
        : `Perbaiki keluaran (${info.attempt}/${info.maxRetries}): ${info.reason}`),
      log: (title, detail) => appendProjectLog(title, detail),
      onDelta: (_delta, fullText) => updateStreamingLog(fullText),
    });
  } finally {
    finishStreamingLog();
  }
}


let isAutoGlossary = false;
export async function onAutoGlossary(): Promise<void> {
  const btn = ui.btnAutoGlossaryAi as HTMLButtonElement;
  if (isAutoGlossary) {
    isAutoGlossary = false;
    const aborted = abortActiveRequests('auto-glossary');
    flashHint(aborted > 0 ? 'Auto Glossary dihentikan (request dibatalkan).' : 'Auto Glossary dihentikan.');
    btn.textContent = 'Menghentikan...';
    btn.classList.remove('btn-danger');
    btn.classList.add('btn-success');
    return;
  }

  if (!getModelTargets('agent').length) {
    flashHint('Isi API key atau pilih profil agent di Pengaturan API.');
    onOpenApiSettings();
    return;
  }

  const targetLines = getDisplayOrderedLines().filter(l => !l._glossary_extracted && !l._hidden && !isIlustrasiLine(l));
  if (targetLines.length === 0) {
    alert('Semua baris sudah diekstrak glossary-nya.');
    return;
  }

  isAutoGlossary = true;
  btn.classList.remove('btn-success');
  btn.classList.add('btn-danger');

  try {
    while (isAutoGlossary) {
      const untranslatedLines = getDisplayOrderedLines().filter(l => !l._glossary_extracted && !l._hidden && !isIlustrasiLine(l));
      if (untranslatedLines.length === 0) {
      flashHint('Auto Glossary selesai.');
        alert('Semua baris sudah diekstrak glossary-nya.');
        break;
      }

      const batchSize = state.glossaryBatchSize || 100;
      const batchLines = untranslatedLines.slice(0, batchSize);

      state.selectedLines.clear();
      for (const l of batchLines) {
        state.selectedLines.add(l.line_num);
      }
      Promise.resolve(RenderModule).then(m => m.syncCheckboxUI());
      Promise.resolve(SelectionModule).then(m => m.scrollPreviewToLine(batchLines[0].line_num));

      btn.textContent = `Ekstrak Batch (${batchLines.length} baris)... (Klik Stop)`;

      const out = buildGlossarySourceLines(batchLines);
      const prompt = buildGlossaryExtractionPrompt(out.join('\n'));

      let rawResult = await fetchWithRetry(
        () => fetchApiResult(prompt, { scope: 'auto-glossary', isCancelled: () => !isAutoGlossary }),
        (retry) => {
          btn.textContent = `${formatRetryLabel(retry)}... (Klik Stop)`;
        },
        () => !isAutoGlossary,
      );

      if (!rawResult || !rawResult.trim()) {
        throw new Error('Respons dari API kosong.');
      }

      (ui.pasteGlossaryArea as HTMLTextAreaElement).value = rawResult;
      onSaveGlossary();

      for (const l of batchLines) l._glossary_extracted = true;

    }
  } catch (err: any) {
    if (isAutoGlossary) {
      flashHint(`Auto Glossary berhenti: ${String(err?.message || err)}`);
      alert('Auto Ekstrak berhenti karena error:\n\n' + err.message);
    }
  } finally {
    isAutoGlossary = false;
    btn.classList.remove('btn-danger');
    btn.classList.add('btn-success');
    btn.textContent = 'Jalankan Ekstraksi';
  }
}

let isAutoAiCheck = false;
let autoAiCheckStats = { totalChecked: 0, totalCorrections: 0, totalApplied: 0, byCategory: new Map<string, number>() };
export async function onAutoAiCheck(): Promise<void> {
  const btn = ui.btnAutoAiCheck as HTMLButtonElement;
  if (isAutoAiCheck) {
    isAutoAiCheck = false;
    abortActiveRequests('ai-check');
    resolveReviewAction('stop');
    flashHint('Auto AI Check dihentikan.');
    btn.textContent = 'Menghentikan...';
    btn.classList.remove('btn-danger');
    btn.classList.add('btn-success');
    return;
  }

  if (!getModelTargets('review').length) {
    flashHint('Isi API key atau pilih profil review di Pengaturan API.');
    onOpenApiSettings();
    return;
  }

  // Skip confirmed lines and QC-flagged lines when QC results exist.
  const targetLines = getDisplayOrderedLines().filter(l => isTranslated(l) && !l._ai_checked && !l._ai_confirmed && !l._hidden && !l.human_locked);
  if (targetLines.length === 0) {
    alert('Semua baris terjemahan sudah dicek AI.');
    return;
  }

  // Per-project setting, see Settings > Prompt AI Check.
  const reviewMode = state.aiCheckReviewMode === true;

  isAutoAiCheck = true;
  btn.classList.remove('btn-success');
  btn.classList.add('btn-danger');
  autoAiCheckStats = { totalChecked: 0, totalCorrections: 0, totalApplied: 0, byCategory: new Map<string, number>() };

  try {
    while (isAutoAiCheck) {
      const uncheckedLines = getDisplayOrderedLines().filter(l => isTranslated(l) && !l._ai_checked && !l._ai_confirmed && !l._hidden && !l.human_locked);
      if (uncheckedLines.length === 0) {
      flashHint('Auto AI Check selesai.');
        const catSummary = Array.from(autoAiCheckStats.byCategory.entries()).map(([k, v]) => `${k}: ${v}`).join(', ');
        alert(`AI Check selesai.\n\nTotal dicek: ${autoAiCheckStats.totalChecked}\nKoreksi ditemukan: ${autoAiCheckStats.totalCorrections}\nKoreksi diterapkan: ${autoAiCheckStats.totalApplied}${catSummary ? `\n\nKategori: ${catSummary}` : ''}`);
        break;
      }

      const batchSize = state.aiCheckBatchSize || 100;
      const batchLines = uncheckedLines.slice(0, batchSize);

      state.selectedLines.clear();
      for (const l of batchLines) {
        state.selectedLines.add(l.line_num);
      }
      Promise.resolve(RenderModule).then(m => m.syncCheckboxUI());
      Promise.resolve(SelectionModule).then(m => m.scrollPreviewToLine(batchLines[0].line_num));

      btn.textContent = `Cek Batch (${batchLines.length} baris)... (Klik Stop)`;

      // One undo must cover every mutation of this batch (lint fixes, both Deep
      // Check passes, corrections, checked flags), so snapshot before any write.
      // Scoped to the batch: O(batch) instead of O(project).
      const { pushUndoSnapshot } = await Promise.resolve(RenderModule);
      pushUndoSnapshot(true, batchLines.map(l => l.line_num));

      // Local lint pass (deterministic, no AI): auto-fixable findings apply
      // directly, the rest become prompt hints for this batch.
      const { lintTranslatedLines, buildLintHintBlock } = await Promise.resolve(AiCheckLinterModule);
      const findings = lintTranslatedLines(batchLines);
      let autoFixed = 0;
      for (const f of findings) {
        if (!f.autoFixable) continue;
        const line = state.lineByNum.get(f.num);
        // human_locked lines are never overwritten by automation, lint included.
        if (!line || line.human_locked) continue;
        let changed = false;
        if (f.fixedText !== undefined && normalizeForNoopCheck(f.fixedText) !== normalizeForNoopCheck(line.trans_message || '')) {
          line.trans_message = escapeStoredNewlines(f.fixedText);
          changed = true;
        }
        if (f.fixedName && (line.trans_name || '').trim() && line.trans_name !== f.fixedName) {
          line.trans_name = f.fixedName;
          changed = true;
        }
        if (changed) autoFixed++;
      }
      if (autoFixed) {
        Promise.resolve(RenderModule).then(m => m.renderPreviewRows()).catch(() => {});
      }
      const lintBlock = buildLintHintBlock(findings);

      // Deep Check mode: two passes, accuracy then naturalness. Pass 1 applies
      // high-confidence corrections; the rest merges with pass 2 results below.
      const { buildAiCheckPrompt } = await import('./ai-check');
      const { DEFAULT_AI_CHECK_ACCURACY_PROMPT, DEFAULT_AI_CHECK_NATURALNESS_PROMPT } = await import('./constants');
      let rawResult = '';
      let deepPass1Queue: typeof state.aiCheckCorrections = [];
      if (state.aiCheckDeepMode) {
        const accPrompt = buildAiCheckPrompt(batchLines, { basePrompt: DEFAULT_AI_CHECK_ACCURACY_PROMPT, deepPassFormat: true, lintBlock });
        const accRaw = await fetchWithRetry(() => fetchApiResult(accPrompt, { scope: 'ai-check', isCancelled: () => !isAutoAiCheck }), (retry) => {
          btn.textContent = `${formatRetryLabel(retry)} (akurasi)... (Klik Stop)`;
        }, () => !isAutoAiCheck);
        if (accRaw && accRaw.trim()) {
          (ui.pasteAiCheckArea as HTMLTextAreaElement).value = accRaw;
          const { onParseAiCheck: parsePass, onApplyAiCheckCorrections: applyPass } = await import('./ai-check');
          if (parsePass(new Set(batchLines.map(l => l.line_num)), { silent: true })) {
            // `applyPass` filters state.aiCheckCorrections down to the applied
            // subset, so the leftover queue must come from this snapshot.
            const pass1All = state.aiCheckCorrections;
            // Review mode is absolute: nothing auto-applies, everything queues
            // for manual review (same contract as the main tiered gate).
            const applyable = (state.aiCheckAutoApplyHigh !== false && !state.aiCheckReviewMode)
              ? pass1All.filter(c => c.checked && c.confidence === 'high' && !c.needsReview)
              : [];
            if (applyable.length) {
              state.aiCheckCorrections = applyable;
              const { applied, categories } = applyPass(false);
              autoAiCheckStats.totalApplied += applied;
              for (const [cat, count] of categories) {
                autoAiCheckStats.byCategory.set(cat, (autoAiCheckStats.byCategory.get(cat) || 0) + count);
              }
            }
            // Non-applied pass-1 corrections merge into the pass-2 review queue,
            // deduped by line number (pass 2 wins, it sees the freshest text).
            deepPass1Queue = pass1All.filter(c => !applyable.includes(c));
            state.aiCheckCorrections = [];
          }
        }
        // Pass 2: naturalness specialist on the possibly corrected text.
        const natPrompt = buildAiCheckPrompt(batchLines, { basePrompt: DEFAULT_AI_CHECK_NATURALNESS_PROMPT, deepPassFormat: true, lintBlock });
        rawResult = await fetchWithRetry(() => fetchApiResult(natPrompt, { scope: 'ai-check', isCancelled: () => !isAutoAiCheck }), (retry) => {
          btn.textContent = `${formatRetryLabel(retry)} (naturalness)... (Klik Stop)`;
        }, () => !isAutoAiCheck);
      } else {
        const prompt = buildAiCheckPrompt(batchLines, { lintBlock });
        rawResult = await fetchWithRetry(() => fetchApiResult(prompt, { scope: 'ai-check', isCancelled: () => !isAutoAiCheck }), (retry) => {
          btn.textContent = `${formatRetryLabel(retry)}... (Klik Stop)`;
        }, () => !isAutoAiCheck);
      }

      if (!rawResult || !rawResult.trim()) {
        throw new Error('Respons dari API kosong.');
      }

      (ui.pasteAiCheckArea as HTMLTextAreaElement).value = rawResult;

      const { onParseAiCheck, onApplyAiCheckCorrections, renderAiCheckCorrections } = await import('./ai-check');
      if (!onParseAiCheck(new Set(batchLines.map(l => l.line_num)))) {
        // A rejected/malformed response must not advance this batch as checked.
        isAutoAiCheck = false;
        break;
      }
      // Merge pass-1 leftovers into the pass-2 results; pass 2 wins on duplicate
      // line numbers since it reviewed the freshest text.
      if (deepPass1Queue.length) {
        const pass2Nums = new Set(state.aiCheckCorrections.map(c => c.num));
        const pass1Leftover = deepPass1Queue.filter(c => !pass2Nums.has(c.num));
        state.aiCheckCorrections = [...state.aiCheckCorrections, ...pass1Leftover];
        deepPass1Queue = [];
      }
      autoAiCheckStats.totalCorrections += state.aiCheckCorrections.length;

      if (!isAutoAiCheck) break;

      // Tiered auto-apply: with aiCheckAutoApplyHigh ON (default) high-confidence
      // corrections without review flags apply immediately; with it OFF nothing
      // auto-applies. reviewMode pauses any batch that still has unapplied
      // corrections; otherwise medium/low stay queued in the AI Check tab.
      const autoApplyHigh = state.aiCheckAutoApplyHigh !== false && !reviewMode;
      const autoApplyable = autoApplyHigh
        ? state.aiCheckCorrections.filter(c => c.checked && c.confidence === 'high' && !c.needsReview)
        : [];
      const restCorrections = state.aiCheckCorrections.filter(c => !autoApplyable.includes(c));

      if (autoApplyable.length) {
        state.aiCheckCorrections = autoApplyable;
        const { applied, categories } = onApplyAiCheckCorrections(false);
        autoAiCheckStats.totalApplied += applied;
        for (const [cat, count] of categories) {
          autoAiCheckStats.byCategory.set(cat, (autoAiCheckStats.byCategory.get(cat) || 0) + count);
        }
      }

      const shouldPauseReview = restCorrections.length > 0 && (reviewMode || !autoApplyHigh);
      if (shouldPauseReview) {
        // Pause for review: show remaining corrections, wait for apply or skip.
        state.aiCheckCorrections = restCorrections;
        renderAiCheckCorrections();
        btn.textContent = `Review ${restCorrections.length} koreksi... (Klik Stop untuk batalkan)`;
        btn.classList.remove('btn-danger');
        btn.classList.add('btn-success');

        const reviewResult = await waitForReviewAction();
        if (reviewResult === 'stop') {
          isAutoAiCheck = false;
          break;
        }
        if (reviewResult === 'apply') {
          const { applied, categories } = onApplyAiCheckCorrections(false);
          autoAiCheckStats.totalApplied += applied;
          for (const [cat, count] of categories) {
            autoAiCheckStats.byCategory.set(cat, (autoAiCheckStats.byCategory.get(cat) || 0) + count);
          }
        } else if (reviewResult === 'skip') {
          // Skipped corrections count as rejections, so remember them.
          const remaining = state.aiCheckCorrections.filter(c => !c.checked);
          if (remaining.length) {
            const { recordAiCheckRejections } = await import('./ai-check');
            recordAiCheckRejections(remaining);
          }
          state.aiCheckCorrections = [];
        }
        btn.classList.remove('btn-success');
        btn.classList.add('btn-danger');
      } else {
        // No review pause: medium/low corrections stay queued in the AI Check tab.
        state.aiCheckCorrections = restCorrections;
        if (restCorrections.length) {
          Promise.resolve(RenderModule).then(m => m.updateButtonStates()).catch(() => {});
        }
      }

      for (const l of batchLines) l._ai_checked = true;
      autoAiCheckStats.totalChecked += batchLines.length;
    }
    if (isAutoAiCheck) {
      flashHint('Auto AI Check selesai.');
      const catSummary = Array.from(autoAiCheckStats.byCategory.entries()).map(([k, v]) => `${k}: ${v}`).join(', ');
      alert(`AI Check selesai.\n\nTotal dicek: ${autoAiCheckStats.totalChecked}\nKoreksi ditemukan: ${autoAiCheckStats.totalCorrections}\nKoreksi diterapkan: ${autoAiCheckStats.totalApplied}${catSummary ? `\n\nKategori: ${catSummary}` : ''}`);
    }
    isAutoAiCheck = false;
    btn.classList.remove('btn-danger');
    btn.classList.add('btn-success');
    btn.textContent = 'Jalankan Pemeriksaan';
  } catch (err: any) {
    if (isAutoAiCheck) {
      flashHint(`Auto AI Check berhenti: ${String(err?.message || err)}`);
      alert('Auto Cek berhenti karena error:\n\n' + err.message);
    }
  } finally {
    isAutoAiCheck = false;
    btn.classList.remove('btn-danger');
    btn.classList.add('btn-success');
    btn.textContent = 'Jalankan Pemeriksaan';
  }
}

let reviewResolve: ((value: string) => void) | null = null;

function waitForReviewAction(): Promise<string> {
  return new Promise((resolve) => {
    reviewResolve = resolve;
    // Auto-resolve after 5 minutes so a forgotten review cannot hang the loop.
    setTimeout(() => {
      if (reviewResolve === resolve) {
        reviewResolve = null;
        resolve('skip');
      }
    }, 300000);
  });
}
export function resolveReviewAction(action: 'apply' | 'skip' | 'stop'): void {
  if (reviewResolve) {
    const r = reviewResolve;
    reviewResolve = null;
    r(action);
  }
}
async function fetchWithRetry(runAttempt: () => Promise<string>, onRetry: (retry: RetryState) => void, shouldCancel?: () => boolean): Promise<string> {
  let attempt = 0;
  const maxRetries = 5;
  while (attempt < maxRetries) {
    if (shouldCancel?.()) throw new Error('Dibatalkan oleh pengguna.');
    try {
      return await runAttempt();
    } catch (err: unknown) {
      if (shouldCancel?.()) throw new Error('Dibatalkan oleh pengguna.');
      const e = (err && typeof err === 'object' ? err : {}) as { retryable?: unknown; emptyResponse?: unknown; message?: unknown };
      // Transport (network/429/5xx/timeout) retries already run inside ai-client
      // with backoff. This outer loop covers format/empty-apply failures with
      // exponential backoff + jitter rather than a fixed 2s sleep.
      const retryable = e.retryable === true || e.emptyResponse === true;
      if (retryable) {
        attempt++;
        if (attempt >= maxRetries) {
          const reason = e.emptyResponse
            ? 'respons AI terus kosong'
            : 'format respons AI terus tidak cocok';
          throw new Error(`Gagal setelah ${maxRetries} percobaan karena ${reason}. ${String(e.message || err || '')}`.trim());
        }
        const reason = e.emptyResponse ? 'respons AI kosong' : 'format respons AI tidak cocok';
        const waitMs = backoffDelayMs(attempt + 1);
        onRetry({ attempt, maxRetries, waitMs, reason });
        await delay(waitMs, shouldCancel);
        continue;
      }

      throw err;
    }
  }
  return '';
}
