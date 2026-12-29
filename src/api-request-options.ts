import { state as defaults } from './state';
import type { AppState } from './types';

export type RequestParameters = Pick<AppState, 'aiTemperature' | 'aiTopP' | 'aiMaxTokens' | 'aiFrequencyPenalty'
  | 'aiPresencePenalty' | 'aiSeed' | 'aiReasoningEffort' | 'aiThinkingMode' | 'aiStreaming'
  | 'aiFilterThinkingOutput' | 'aiMergeSystemPrompt' | 'aiRpm' | 'aiRequestTimeoutMs'>;

export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

const OPENAI_REASONING_MODEL = /(^|[\/:_-])(o1|o3|o4|gpt-5(?:\.|-|$)|gpt-oss(?:-|$))/i;

export function isOpenAIReasoningModel(model: string): boolean {
  return OPENAI_REASONING_MODEL.test(model || '');
}

function selectedEffort(state: RequestParameters): ReasoningEffort {
  if (state.aiReasoningEffort !== 'default') return state.aiReasoningEffort;
  return 'high';
}

export function applyOpenAIOptions(
  body: Record<string, any>,
  model: string,
  apiUrl: string,
  disableThinking = false,
  state: RequestParameters = defaults,
): void {
  const reasoningModel = isOpenAIReasoningModel(model);
  // Several reasoning endpoints reject sampling controls. Preserve them for regular chat models.
  if (!reasoningModel) {
    body.temperature = state.aiTemperature;
    body.top_p = state.aiTopP;
  }
  if (state.aiMaxTokens > 0) {
    body[reasoningModel ? 'max_completion_tokens' : 'max_tokens'] = state.aiMaxTokens;
  }
  if (state.aiFrequencyPenalty !== 0) body.frequency_penalty = state.aiFrequencyPenalty;
  if (state.aiPresencePenalty !== 0) body.presence_penalty = state.aiPresencePenalty;
  if (state.aiSeed !== null) body.seed = state.aiSeed;

  const thinkingMode = disableThinking ? 'off' : state.aiThinkingMode;
  if (thinkingMode === 'default' && state.aiReasoningEffort === 'default') return;
  const enabled = thinkingMode !== 'off';
  if (/localhost|127\.0\.0\.1|11434/i.test(apiUrl)) {
    body.think = enabled;
  } else if (/openrouter\.ai/i.test(apiUrl)) {
    body.reasoning = enabled ? { effort: selectedEffort(state) } : { effort: 'none' };
  } else if (reasoningModel || state.aiReasoningEffort !== 'default') {
    // `low` is the broadest compatible way to minimize native reasoning models;
    // some o-series endpoints do not accept `none` or sampling controls.
    body.reasoning_effort = enabled ? selectedEffort(state) : 'low';
  }
}

export function applyAnthropicOptions(body: Record<string, any>, disableThinking = false, state: RequestParameters = defaults): void {
  body.max_tokens = Math.max(1, state.aiMaxTokens);
  body.temperature = state.aiTemperature;
  if (state.aiTopP < 1) body.top_p = state.aiTopP;
  const thinkingMode = disableThinking ? 'off' : state.aiThinkingMode;
  if (thinkingMode !== 'off' && (thinkingMode === 'on' || state.aiReasoningEffort !== 'default')) {
    const effort = selectedEffort(state);
    const budgets: Record<ReasoningEffort, number> = { minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384 };
    const answerReserve = Math.min(2048, Math.max(1, Math.floor(body.max_tokens / 2)));
    const thinkingCap = body.max_tokens - answerReserve;
    if (thinkingCap >= 1024) {
      const budget = Math.min(budgets[effort], thinkingCap);
      body.thinking = { type: 'enabled', budget_tokens: budget };
      // Extended thinking is incompatible with non-default temperature on native Anthropic.
      delete body.temperature;
      delete body.top_p;
    }
  }
}

/**
 * Applies generation settings for Gemini.
 *
 * `includeThinking` lets the caller retry once without `thinkingConfig`: models
 * without thinking support reject the field with a bare 400 INVALID_ARGUMENT that
 * never names it. Omitting it on retry beats keeping a list of supported models.
 */
export function applyGeminiOptions(
  generationConfig: Record<string, any>,
  model = defaults.aiModel,
  includeThinking = true,
  disableThinking = false,
  state: RequestParameters = defaults,
): void {
  generationConfig.temperature = state.aiTemperature;
  generationConfig.topP = state.aiTopP;
  generationConfig.maxOutputTokens = Math.max(1, state.aiMaxTokens);
  if (state.aiFrequencyPenalty !== 0) generationConfig.frequencyPenalty = state.aiFrequencyPenalty;
  if (state.aiPresencePenalty !== 0) generationConfig.presencePenalty = state.aiPresencePenalty;
  if (state.aiSeed !== null) generationConfig.seed = state.aiSeed;
  if (!includeThinking || disableThinking) {
    delete generationConfig.thinkingConfig;
    return;
  }
  const thinkingMode = state.aiThinkingMode;
  const isGemma4 = /^gemma-4(?:-|$)/i.test(model || '');
  if (isGemma4) {
    // Gemma 4 uses thinkingLevel, not Gemini 2.x's thinkingBudget.
    if (thinkingMode !== 'default' || state.aiReasoningEffort !== 'default') {
      generationConfig.thinkingConfig = {
        thinkingLevel: thinkingMode === 'off' ? 'minimal' : selectedEffort(state) === 'minimal' ? 'minimal' : 'high',
      };
    }
    return;
  }
  if (thinkingMode !== 'default' || state.aiReasoningEffort !== 'default') {
    const effort = selectedEffort(state);
    const budgets: Record<ReasoningEffort, number> = { minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384 };
    const answerReserve = Math.min(1024, Math.max(1, Math.floor(state.aiMaxTokens / 2)));
    generationConfig.thinkingConfig = {
      thinkingBudget: thinkingMode === 'off' ? 0 : Math.min(budgets[effort], Math.max(0, state.aiMaxTokens - answerReserve)),
    };
  }
}
