// @module settings.ts: tabbed settings modal for project configuration.

import { normalizeAgentMaxTurns } from './agent-max-turns';
import { state, ui } from './state';
import {
  DEFAULT_PROMPT_HEADER_NUMBERED, DEFAULT_PROMPT_HEADER_BLOCK,
  DEFAULT_PROMPT_HEADER_XML, DEFAULT_PROMPT_HEADER_JSONL, DEFAULT_PROMPT_HEADER_JSON_ARRAY,
  DEFAULT_AI_TRANSLATION_FORMAT,
  DEFAULT_GLOSSARY_PROMPT, DEFAULT_AI_CHECK_PROMPT,
  DEFAULT_SELECTION_BATCH_SIZE, DEFAULT_GLOSSARY_BATCH_SIZE, DEFAULT_AI_CHECK_BATCH_SIZE,
  DEFAULT_AGENT_PROMPT,
  DEFAULT_SUMMARY_PROMPT,
  getDefaultAiCheckSummaryPrompt,
} from './constants';
import { getDefaultPromptHeaderForFormat, normalizeAiTranslationFormat } from './ai-format';
import { normalizeSelectionBatchSize } from './selection';
import { refreshAll, compileRegexFilter, flashHint } from './render';
import { renderGlossaryPreview } from './glossary';
import { queueAutoSave, openModal, closeModal } from './project';
import { prefillIncrement } from './increment';
import { clearFuriganaCache, initFurigana } from './furigana';
import { Shortcuts } from './shortcuts';
import { renderSkillsSettings } from './skills-ui';
import { isPlanHidden, setPlanHidden } from './agent-plan';
import {
  getAiCacheSettings,
  loadAiCache,
  setAiCacheSettings,
  clearAiCache,
  describeAiCacheStats,
} from './ai-cache';

export type SettingsTabName = 'general' | 'prompts' | 'glossary' | 'shortcuts' | 'plugins' | 'skills';

let initializedSettingsTabs = new Set<SettingsTabName>();

function initializeSettingsTab(tabName: SettingsTabName): void {
  if (initializedSettingsTabs.has(tabName)) return;
  if (tabName === 'prompts') {
    if (ui.settingsEnableBackgroundChaining) {
      (ui.settingsEnableBackgroundChaining as HTMLInputElement).checked = !!state.enableBackgroundChaining;
    }
    if (ui.settingsBackgroundInput) {
      (ui.settingsBackgroundInput as HTMLTextAreaElement).value = state.currentBackground || '';
    }
    if (ui.settingsSummaryPromptInput) {
      (ui.settingsSummaryPromptInput as HTMLTextAreaElement).value = state.summaryPrompt !== undefined && state.summaryPrompt !== ''
        ? state.summaryPrompt
        : DEFAULT_SUMMARY_PROMPT;
    }

    if (state.projectName) {
      if (ui.settingsPromptInput) (ui.settingsPromptInput as HTMLTextAreaElement).value = state.aiInstructionHeader;
      if (ui.settingsGlossaryPromptInput) (ui.settingsGlossaryPromptInput as HTMLTextAreaElement).value = state.glossaryPrompt;
      if (ui.settingsAiCheckPromptInput) (ui.settingsAiCheckPromptInput as HTMLTextAreaElement).value = state.aiCheckPrompt;
      if (ui.settingsAgentPromptInput) (ui.settingsAgentPromptInput as HTMLTextAreaElement).value = state.agentPrompt;
    } else {
      const format = (ui.settingsAiTranslationFormatSelect as HTMLSelectElement)?.value || DEFAULT_AI_TRANSLATION_FORMAT;
      if (ui.settingsPromptInput) (ui.settingsPromptInput as HTMLTextAreaElement).value = getDefaultPromptHeaderForFormat(format);
      if (ui.settingsGlossaryPromptInput) (ui.settingsGlossaryPromptInput as HTMLTextAreaElement).value = DEFAULT_GLOSSARY_PROMPT;
      if (ui.settingsAiCheckPromptInput) (ui.settingsAiCheckPromptInput as HTMLTextAreaElement).value = DEFAULT_AI_CHECK_PROMPT;
      if (ui.settingsAgentPromptInput) (ui.settingsAgentPromptInput as HTMLTextAreaElement).value = DEFAULT_AGENT_PROMPT;
    }

    const aiChkChainEl = document.getElementById('settingsEnableAiCheckChaining') as HTMLInputElement | null;
    if (aiChkChainEl) aiChkChainEl.checked = state.enableAiCheckChaining !== false;
    const aiChkStoryEl = document.getElementById('settingsEnableAiCheckStoryContext') as HTMLInputElement | null;
    if (aiChkStoryEl) aiChkStoryEl.checked = state.enableAiCheckStoryContext !== false;
    const aiChkMemEl = document.getElementById('settingsEnableAiCheckAgentMemory') as HTMLInputElement | null;
    if (aiChkMemEl) aiChkMemEl.checked = state.enableAiCheckAgentMemory !== false;
    const aiChkReviewEl = document.getElementById('settingsAiCheckReviewMode') as HTMLInputElement | null;
    if (aiChkReviewEl) aiChkReviewEl.checked = state.aiCheckReviewMode === true;
    const aiChkAutoApplyEl = document.getElementById('settingsAiCheckAutoApplyHigh') as HTMLInputElement | null;
    if (aiChkAutoApplyEl) aiChkAutoApplyEl.checked = state.aiCheckAutoApplyHigh !== false;
    const aiChkDeepEl = document.getElementById('settingsAiCheckDeepMode') as HTMLInputElement | null;
    if (aiChkDeepEl) aiChkDeepEl.checked = state.aiCheckDeepMode === true;
    const aiChkFmtEl = document.getElementById('settingsAiCheckOutputFormat') as HTMLSelectElement | null;
    if (aiChkFmtEl) aiChkFmtEl.value = state.aiCheckOutputFormat === 'json' ? 'json' : 'text';
    const aiChkLocEl = document.getElementById('settingsAiCheckLocalizationNotes') as HTMLTextAreaElement | null;
    if (aiChkLocEl) aiChkLocEl.value = state.aiCheckLocalizationNotes || '';
    const aiChkStoryCtxEl = document.getElementById('settingsAiCheckStoryContextInput') as HTMLTextAreaElement | null;
    if (aiChkStoryCtxEl) aiChkStoryCtxEl.value = state.aiCheckStoryContext || '';
    const aiChkRevEl = document.getElementById('settingsAiCheckRevisionsInput') as HTMLTextAreaElement | null;
    if (aiChkRevEl) aiChkRevEl.value = state.aiCheckRevisionsSummary || '';
    const aiChkSumPromptEl = document.getElementById('settingsAiCheckSummaryPromptInput') as HTMLTextAreaElement | null;
    if (aiChkSumPromptEl) {
      aiChkSumPromptEl.value = state.aiCheckSummaryPrompt !== undefined && state.aiCheckSummaryPrompt !== ''
        ? state.aiCheckSummaryPrompt
        : getDefaultAiCheckSummaryPrompt(state.targetLang);
    }
  } else if (tabName === 'glossary' && ui.settingsGlossaryInput) {
    (ui.settingsGlossaryInput as HTMLTextAreaElement).value = state.glossaryText || '';
  }
  initializedSettingsTabs.add(tabName);
}

export function switchSettingsTab(tabName: SettingsTabName): void {
  initializeSettingsTab(tabName);
  const tabs: Record<SettingsTabName, { btnId: string; paneId: string }> = {
    general: { btnId: 'btnTabSettingsGeneral', paneId: 'settingsTabGeneral' },
    prompts: { btnId: 'btnTabSettingsPrompts', paneId: 'settingsTabPrompts' },
    glossary: { btnId: 'btnTabSettingsGlossary', paneId: 'settingsTabGlossary' },
    shortcuts: { btnId: 'btnTabSettingsShortcuts', paneId: 'settingsTabShortcuts' },
    plugins: { btnId: 'btnTabSettingsPlugins', paneId: 'settingsTabPlugins' },
    skills: { btnId: 'btnTabSettingsSkills', paneId: 'settingsTabSkills' }
  };

  for (const [k, v] of Object.entries(tabs)) {
    const isTarget = k === tabName;
    const btn = document.getElementById(v.btnId);
    const pane = document.getElementById(v.paneId);
    if (btn) {
      btn.className = isTarget ? 'btn btn-primary btn-sm is-active' : 'btn btn-outline btn-sm';
      btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
      if (isTarget) {
        if (tabName === 'general') {
          const wrap = document.getElementById('settingsTabsWrap');
          if (wrap) wrap.scrollLeft = 0;
        } else {
          setTimeout(() => {
            btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
          }, 30);
        }
      }
    }
    if (pane) {
      pane.style.display = isTarget ? 'block' : 'none';
    }
  }

  if (tabName === 'shortcuts') {
    Shortcuts.renderList();
  }
  if (tabName === 'skills') {
    void renderSkillsSettings();
  }
}

export function initSettingsTabs(): void {
  document.getElementById('btnTabSettingsGeneral')?.addEventListener('click', () => switchSettingsTab('general'));
  document.getElementById('btnTabSettingsPrompts')?.addEventListener('click', () => switchSettingsTab('prompts'));
  document.getElementById('btnTabSettingsGlossary')?.addEventListener('click', () => switchSettingsTab('glossary'));
  document.getElementById('btnTabSettingsShortcuts')?.addEventListener('click', () => switchSettingsTab('shortcuts'));
  document.getElementById('btnTabSettingsPlugins')?.addEventListener('click', () => switchSettingsTab('plugins'));
  document.getElementById('btnTabSettingsSkills')?.addEventListener('click', () => switchSettingsTab('skills'));
  document.getElementById('btnClearAiCache')?.addEventListener('click', async () => {
    const el = document.getElementById('settingsAiCacheStats');
    try {
      await clearAiCache();
      if (el) el.textContent = describeAiCacheStats();
      flashHint('Cache AI dibersihkan.');
    } catch {
      if (el) el.textContent = 'Cache di memori sudah kosong. Gagal menghapus berkas cache. Periksa izin penyimpanan lalu coba lagi.';
    }
  });

  document.getElementById('btnOpenPluginManagerFromSettings')?.addEventListener('click', () => {
    closeModal(ui.settingsModal as HTMLElement);
    (window as any).CSTL?.plugins?.openPluginManager?.();
  });
  document.getElementById('btnOpenShortcutsFromSettings')?.addEventListener('click', () => {
    closeModal(ui.settingsModal as HTMLElement);
    Shortcuts.openModal();
  });
  document.getElementById('btnOpenPluginManagerFromDashboardSettings')?.addEventListener('click', () => {
    const dModal = document.getElementById('dashboardSettingsModal');
    if (dModal) closeModal(dModal);
    (window as any).CSTL?.plugins?.openPluginManager?.();
  });

}

export function onOpenSettings(tabName: SettingsTabName = 'general'): void {
  initializedSettingsTabs = new Set();
  if (ui.settingsSourceLangSelect) (ui.settingsSourceLangSelect as HTMLSelectElement).value = state.sourceLang || 'Japanese';
  if (ui.settingsTargetLangSelect) (ui.settingsTargetLangSelect as HTMLSelectElement).value = state.targetLang || 'Indonesian';
  if (ui.settingsRegexFilterInput) (ui.settingsRegexFilterInput as HTMLInputElement).value = state.regexFilter || '';
  if (ui.settingsRegexFilterCaseCheck) {
    (ui.settingsRegexFilterCaseCheck as HTMLInputElement).checked = !!state.regexFilterCase;
  }
  if (ui.settingsDisableEmptyLineValidation) (ui.settingsDisableEmptyLineValidation as HTMLInputElement).checked = !!state.disableEmptyLineValidation;
  if (ui.settingsShowFurigana) (ui.settingsShowFurigana as HTMLInputElement).checked = !!state.showFurigana;
  if (ui.settingsFuriganaType) (ui.settingsFuriganaType as HTMLSelectElement).value = state.furiganaType || 'hiragana';
  const hideTodo = document.getElementById('settingsHideChatTodo') as HTMLInputElement | null;
  if (hideTodo) hideTodo.checked = isPlanHidden();
  const hideInspector = document.getElementById('settingsHideChatInspector') as HTMLInputElement | null;
  if (hideInspector) {
    try {
      hideInspector.checked = localStorage.getItem('cstl_chat_inspector_hidden') === '1';
    } catch {
      hideInspector.checked = false;
    }
  }
  const hideEditorTools = document.getElementById('settingsHideEditorTools') as HTMLInputElement | null;
  if (hideEditorTools) {
    try {
      hideEditorTools.checked = localStorage.getItem('cstl_editor_tools_hidden') === '1';
    } catch {
      hideEditorTools.checked = false;
    }
  }
  const mobileEditorView = document.getElementById('settingsMobileEditorView') as HTMLSelectElement | null;
  if (mobileEditorView) {
    try {
      const savedView = localStorage.getItem('cstl_mobile_view_mode');
      mobileEditorView.value = savedView === 'text' || savedView === 'tools' ? savedView : 'split';
    } catch {
      mobileEditorView.value = 'split';
    }
  }
  if (ui.settingsFontSize) (ui.settingsFontSize as HTMLInputElement).value = String(state.fontSize || 14);
  if (ui.settingsCheckKanaResidue) (ui.settingsCheckKanaResidue as HTMLInputElement).checked = !!state.checkKanaResidue;
  if (ui.settingsCheckSimilarity) {
    (ui.settingsCheckSimilarity as HTMLInputElement).checked = !!state.checkSimilarity;
    if (ui.settingsSimilarityThreshold) (ui.settingsSimilarityThreshold as HTMLInputElement).value = String(Math.round((state.similarityThreshold || 0.7) * 100));
    if (ui.settingsSimilarityThresholdWrap) (ui.settingsSimilarityThresholdWrap as HTMLElement).style.display = state.checkSimilarity ? 'flex' : 'none';
  }
  if (ui.settingsCheckLengthRatio) (ui.settingsCheckLengthRatio as HTMLInputElement).checked = state.checkLengthRatio !== false;
  if (ui.settingsLengthRatioThreshold) {
    const thresholdInput = ui.settingsLengthRatioThreshold as HTMLInputElement;
    thresholdInput.value = String(state.lengthRatioThreshold || 2.5);
    thresholdInput.disabled = state.checkLengthRatio === false;
  }
  const lengthWrap = document.getElementById('settingsLengthRatioWrap');
  if (lengthWrap) lengthWrap.style.display = 'flex';
  if (ui.settingsCheckUntransName) (ui.settingsCheckUntransName as HTMLInputElement).checked = !!state.checkUntransName;
  if (ui.settingsIgnorePasteNames) (ui.settingsIgnorePasteNames as HTMLInputElement).checked = !!state.ignorePasteNames;
  if (ui.settingsUseDialogueTags) (ui.settingsUseDialogueTags as HTMLInputElement).checked = state.useDialogueTags !== false;
  if (ui.settingsEnableUncertainMarking) (ui.settingsEnableUncertainMarking as HTMLInputElement).checked = !!state.enableUncertainMarking;
  if (ui.settingsSafeTagsForChatgpt) (ui.settingsSafeTagsForChatgpt as HTMLInputElement).checked = !!state.safeTagsForChatgpt;
  if (ui.settingsAgentMaxTurns) (ui.settingsAgentMaxTurns as HTMLInputElement).value = String(Number.isFinite(state.agentMaxTurns) ? state.agentMaxTurns : 0);
  const cacheEnabledEl = document.getElementById('settingsAiCacheEnabled') as HTMLInputElement | null;
  const cacheTtlEl = document.getElementById('settingsAiCacheTtlHours') as HTMLInputElement | null;
  const cacheMaxEl = document.getElementById('settingsAiCacheMaxMb') as HTMLInputElement | null;
  const cacheStatsEl = document.getElementById('settingsAiCacheStats');
  if (cacheEnabledEl || cacheTtlEl || cacheMaxEl) {
    const cfg = getAiCacheSettings();
    if (cacheEnabledEl) cacheEnabledEl.checked = cfg.enabled;
    if (cacheTtlEl) cacheTtlEl.value = String(Math.max(1, Math.round(cfg.ttlHours)));
    if (cacheMaxEl) cacheMaxEl.value = String(Math.max(1, Math.round(cfg.maxBytes / (1024 * 1024))));
    if (cacheStatsEl) void loadAiCache().then(() => { cacheStatsEl.textContent = describeAiCacheStats(); });
  }
  if (ui.settingsAiTranslationFormatSelect) {
    (ui.settingsAiTranslationFormatSelect as HTMLSelectElement).value = normalizeAiTranslationFormat(state.aiTranslationFormat);
  }
  if (ui.settingsContextLinesInput) (ui.settingsContextLinesInput as HTMLInputElement).value = String(state.contextLines);
  const ctxAfterEl = document.getElementById('settingsContextLinesAfterInput') as HTMLInputElement | null;
  if (ctxAfterEl) ctxAfterEl.value = String(state.contextLinesAfter ?? 0);
  if (ui.settingsContextTypeSelect) {
    (ui.settingsContextTypeSelect as HTMLSelectElement).value = state.contextType || 'raw';
  }
  if (ui.settingsSelectionBatchSizeInput) (ui.settingsSelectionBatchSizeInput as HTMLInputElement).value = String(state.selectionBatchSize);
  if (ui.settingsGlossaryBatchSizeInput) (ui.settingsGlossaryBatchSizeInput as HTMLInputElement).value = String(state.glossaryBatchSize);
  if (ui.settingsGlossaryInLoop) (ui.settingsGlossaryInLoop as HTMLInputElement).checked = !!state.glossaryInLoop;
  if (ui.settingsAiCheckBatchSizeInput) (ui.settingsAiCheckBatchSizeInput as HTMLInputElement).value = String(state.aiCheckBatchSize);
  if (ui.settingsParallelBatchSizeInput) (ui.settingsParallelBatchSizeInput as HTMLInputElement).value = String(state.parallelBatchSize ?? 1);
  if (ui.settingsSubagentWorkersInput) (ui.settingsSubagentWorkersInput as HTMLInputElement).value = String(state.subagentWorkers ?? 3);

  const incCheck = document.getElementById('settingsIncrementCheck') as HTMLInputElement | null;
  if (incCheck) incCheck.checked = !!state.incrementEnabled;

  if (ui.settingsEpubTagsInput) (ui.settingsEpubTagsInput as HTMLInputElement).value = state.epubTags || 'p';
  const showEpubCheckbox = (document.getElementById('settingsShowEpubImages') || ui.settingsShowEpubImages) as HTMLInputElement | null;
  if (showEpubCheckbox) showEpubCheckbox.checked = state.showEpubImages !== false;

  switchSettingsTab(tabName);
  openModal(ui.settingsModal as HTMLElement);
}

export function onOpenPromptsSettings(): void {
  onOpenSettings('prompts');
}

export function onOpenGlossarySettings(): void {
  onOpenSettings('glossary');
}

export function onSavePromptSettings(): void {
  // Tabs not visited before Save still need their current state in the form.
  initializeSettingsTab('prompts');
  initializeSettingsTab('glossary');
  const sourceLang = (ui.settingsSourceLangSelect as HTMLSelectElement)?.value || 'Japanese';
  const targetLang = (ui.settingsTargetLangSelect as HTMLSelectElement)?.value || 'Indonesian';
  const regexFilter = (ui.settingsRegexFilterInput as HTMLInputElement)?.value || '';
  const regexFilterCase = !!((ui.settingsRegexFilterCaseCheck as HTMLInputElement)?.checked);
  const disableEmptyLineValidation = !!((ui.settingsDisableEmptyLineValidation as HTMLInputElement)?.checked);
  const showFurigana = !!((ui.settingsShowFurigana as HTMLInputElement)?.checked);
  const fontSize = parseInt((ui.settingsFontSize as HTMLInputElement)?.value) || 14;
  const checkKanaResidue = !!((ui.settingsCheckKanaResidue as HTMLInputElement)?.checked);
  const checkSimilarity = !!((ui.settingsCheckSimilarity as HTMLInputElement)?.checked);
  const simThresholdRaw = parseInt((ui.settingsSimilarityThreshold as HTMLInputElement)?.value);
  const similarityThreshold = (!isNaN(simThresholdRaw) && simThresholdRaw >= 1 && simThresholdRaw <= 99)
    ? simThresholdRaw / 100 : 0.7;

  if (regexFilter) {
    try {
      compileRegexFilter(regexFilter, regexFilterCase);
    } catch (err: any) {
      return alert('Regex Filter tidak valid: ' + err.message);
    }
  }

  const aiTranslationFormat = normalizeAiTranslationFormat((ui.settingsAiTranslationFormatSelect as HTMLSelectElement)?.value);
  const contextLines = parseInt((ui.settingsContextLinesInput as HTMLInputElement)?.value) || 0;
  const contextLinesAfter = Math.max(0, Math.min(50, parseInt((document.getElementById('settingsContextLinesAfterInput') as HTMLInputElement | null)?.value) || 0));
  const contextType = ui.settingsContextTypeSelect ? (ui.settingsContextTypeSelect as HTMLSelectElement).value : 'raw';
  const selectionBatchSize = normalizeSelectionBatchSize((ui.settingsSelectionBatchSizeInput as HTMLInputElement)?.value);
  const glossaryBatchSize = normalizeSelectionBatchSize((ui.settingsGlossaryBatchSizeInput as HTMLInputElement)?.value, DEFAULT_GLOSSARY_BATCH_SIZE);
  const aiCheckBatchSize = normalizeSelectionBatchSize((ui.settingsAiCheckBatchSizeInput as HTMLInputElement)?.value, DEFAULT_AI_CHECK_BATCH_SIZE);
  const parallelBatchSize = Math.max(1, Math.min(10, parseInt((ui.settingsParallelBatchSizeInput as HTMLInputElement)?.value) || 1));

  const oldShowEpubImages = state.showEpubImages;
  const showEpubCheckbox = (document.getElementById('settingsShowEpubImages') || ui.settingsShowEpubImages) as HTMLInputElement | null;
  if (showEpubCheckbox) {
    state.showEpubImages = showEpubCheckbox.checked;
  }

  state.sourceLang = sourceLang;
  state.targetLang = targetLang;
  state.regexFilter = regexFilter;
  state.regexFilterCase = regexFilterCase;
  state.disableEmptyLineValidation = disableEmptyLineValidation;
  const prevShowFurigana = state.showFurigana;
  const prevFuriganaType = state.furiganaType;
  state.showFurigana = showFurigana;
  state.furiganaType = ((ui.settingsFuriganaType as HTMLSelectElement)?.value as any) || 'hiragana';
  if (state.furiganaType !== prevFuriganaType) {
    clearFuriganaCache();
  }
  if (state.showFurigana && !prevShowFurigana) {
    initFurigana().catch((err: any) => {
      console.error('[CSTL] Furigana initialization failed:', err);
      flashHint(`Furigana gagal dimuat: ${err?.message || err}`, false);
    });
  }
  state.fontSize = fontSize;
  document.documentElement.style.setProperty('--content-font-size', state.fontSize + 'px');
  state.checkKanaResidue = checkKanaResidue;
  state.checkSimilarity = checkSimilarity;
  state.similarityThreshold = similarityThreshold;
  state.checkLengthRatio = (ui.settingsCheckLengthRatio as HTMLInputElement)?.checked !== false;
  const lrRaw = parseFloat((ui.settingsLengthRatioThreshold as HTMLInputElement)?.value);
  state.lengthRatioThreshold = (!isNaN(lrRaw) && lrRaw >= 1 && lrRaw <= 10) ? lrRaw : 2.5;
  state.checkUntransName = !!((ui.settingsCheckUntransName as HTMLInputElement)?.checked);
  state.ignorePasteNames = !!((ui.settingsIgnorePasteNames as HTMLInputElement)?.checked);
  state.useDialogueTags = (ui.settingsUseDialogueTags as HTMLInputElement)?.checked !== false;
  state.enableUncertainMarking = !!((ui.settingsEnableUncertainMarking as HTMLInputElement)?.checked);
  state.safeTagsForChatgpt = !!((ui.settingsSafeTagsForChatgpt as HTMLInputElement)?.checked);
  const amtRaw = parseInt((ui.settingsAgentMaxTurns as HTMLInputElement)?.value);
  // 0 = unlimited; otherwise 3–999.
  state.agentMaxTurns = normalizeAgentMaxTurns(amtRaw);
  state.aiTranslationFormat = aiTranslationFormat;
  state.contextLines = contextLines;
  state.contextLinesAfter = contextLinesAfter;
  state.contextType = contextType as any;
  state.selectionBatchSize = selectionBatchSize;
  state.glossaryBatchSize = glossaryBatchSize;
  state.glossaryInLoop = !!((ui.settingsGlossaryInLoop as HTMLInputElement)?.checked);
  state.aiCheckBatchSize = aiCheckBatchSize;
  state.parallelBatchSize = parallelBatchSize;
  state.subagentWorkers = Math.max(1, Math.min(10, parseInt((ui.settingsSubagentWorkersInput as HTMLInputElement)?.value) || 3));

  const prevInc = state.incrementEnabled;
  const incCheck = document.getElementById('settingsIncrementCheck') as HTMLInputElement | null;
  if (incCheck) state.incrementEnabled = incCheck.checked;

  if (ui.settingsSelectionBatchSizeInput) (ui.settingsSelectionBatchSizeInput as HTMLInputElement).value = String(selectionBatchSize);
  if (ui.settingsGlossaryBatchSizeInput) (ui.settingsGlossaryBatchSizeInput as HTMLInputElement).value = String(glossaryBatchSize);
  if (ui.settingsAiCheckBatchSizeInput) (ui.settingsAiCheckBatchSizeInput as HTMLInputElement).value = String(aiCheckBatchSize);

  if (ui.settingsPromptInput) state.aiInstructionHeader = (ui.settingsPromptInput as HTMLTextAreaElement).value.trim();
  if (ui.settingsGlossaryPromptInput) state.glossaryPrompt = (ui.settingsGlossaryPromptInput as HTMLTextAreaElement).value.trim();
  if (ui.settingsAiCheckPromptInput) state.aiCheckPrompt = (ui.settingsAiCheckPromptInput as HTMLTextAreaElement).value.trim();
  if (ui.settingsAgentPromptInput) state.agentPrompt = (ui.settingsAgentPromptInput as HTMLTextAreaElement).value.trim();
  if (ui.settingsEpubTagsInput) state.epubTags = (ui.settingsEpubTagsInput as HTMLInputElement)?.value.trim() || 'p';
  if (ui.settingsEnableBackgroundChaining) state.enableBackgroundChaining = (ui.settingsEnableBackgroundChaining as HTMLInputElement).checked;
  if (ui.settingsBackgroundInput) state.currentBackground = (ui.settingsBackgroundInput as HTMLTextAreaElement).value.trim();
  if (ui.settingsSummaryPromptInput) state.summaryPrompt = (ui.settingsSummaryPromptInput as HTMLTextAreaElement)?.value.trim() || '';

  const aiChkChainEl = document.getElementById('settingsEnableAiCheckChaining') as HTMLInputElement | null;
  if (aiChkChainEl) state.enableAiCheckChaining = aiChkChainEl.checked;
  const aiChkStoryEl = document.getElementById('settingsEnableAiCheckStoryContext') as HTMLInputElement | null;
  if (aiChkStoryEl) state.enableAiCheckStoryContext = aiChkStoryEl.checked;
  const aiChkMemEl = document.getElementById('settingsEnableAiCheckAgentMemory') as HTMLInputElement | null;
  if (aiChkMemEl) state.enableAiCheckAgentMemory = aiChkMemEl.checked;
  const aiChkReviewEl = document.getElementById('settingsAiCheckReviewMode') as HTMLInputElement | null;
  if (aiChkReviewEl) state.aiCheckReviewMode = aiChkReviewEl.checked;
  const aiChkAutoApplyEl = document.getElementById('settingsAiCheckAutoApplyHigh') as HTMLInputElement | null;
  if (aiChkAutoApplyEl) state.aiCheckAutoApplyHigh = aiChkAutoApplyEl.checked;
  const aiChkDeepEl = document.getElementById('settingsAiCheckDeepMode') as HTMLInputElement | null;
  if (aiChkDeepEl) state.aiCheckDeepMode = aiChkDeepEl.checked;
  const aiChkFmtEl = document.getElementById('settingsAiCheckOutputFormat') as HTMLSelectElement | null;
  if (aiChkFmtEl) state.aiCheckOutputFormat = aiChkFmtEl.value === 'json' ? 'json' : 'text';
  const aiChkLocEl = document.getElementById('settingsAiCheckLocalizationNotes') as HTMLTextAreaElement | null;
  if (aiChkLocEl) state.aiCheckLocalizationNotes = aiChkLocEl.value.trim();
  const aiChkStoryCtxEl = document.getElementById('settingsAiCheckStoryContextInput') as HTMLTextAreaElement | null;
  if (aiChkStoryCtxEl) state.aiCheckStoryContext = aiChkStoryCtxEl.value.trim();
  const aiChkRevEl = document.getElementById('settingsAiCheckRevisionsInput') as HTMLTextAreaElement | null;
  if (aiChkRevEl) state.aiCheckRevisionsSummary = aiChkRevEl.value.trim();
  const aiChkSumPromptEl = document.getElementById('settingsAiCheckSummaryPromptInput') as HTMLTextAreaElement | null;
  if (aiChkSumPromptEl) state.aiCheckSummaryPrompt = aiChkSumPromptEl.value.trim();

  if (ui.settingsGlossaryInput) {
    state.glossaryText = (ui.settingsGlossaryInput as HTMLTextAreaElement).value.trim();
  }

  const hideTodo = document.getElementById('settingsHideChatTodo') as HTMLInputElement | null;
  if (hideTodo) setPlanHidden(hideTodo.checked);
  const hideInspector = document.getElementById('settingsHideChatInspector') as HTMLInputElement | null;
  if (hideInspector) {
    try {
      localStorage.setItem('cstl_chat_inspector_hidden', hideInspector.checked ? '1' : '0');
    } catch {
      // The event still applies the choice for this session.
    }
    document.dispatchEvent(new CustomEvent('cstl:inspector-preference', { detail: hideInspector.checked }));
  }

  const hideEditorTools = document.getElementById('settingsHideEditorTools') as HTMLInputElement | null;
  if (hideEditorTools) {
    try {
      localStorage.setItem('cstl_editor_tools_hidden', hideEditorTools.checked ? '1' : '0');
    } catch {
      // The event still applies the choice for this session.
    }
    document.dispatchEvent(new CustomEvent('cstl:editor-tools-preference', { detail: hideEditorTools.checked }));
  }
  const mobileEditorView = document.getElementById('settingsMobileEditorView') as HTMLSelectElement | null;
  if (mobileEditorView) {
    const mode = mobileEditorView.value === 'text' || mobileEditorView.value === 'tools' ? mobileEditorView.value : 'split';
    try {
      localStorage.setItem('cstl_mobile_view_mode', mode);
    } catch {
      // The event still applies the choice for this session.
    }
    document.dispatchEvent(new CustomEvent('cstl:mobile-view-preference', { detail: mode }));
  }

  const cacheEnabledEl = document.getElementById('settingsAiCacheEnabled') as HTMLInputElement | null;
  if (cacheEnabledEl) {
    const ttlHours = Math.min(720, Math.max(1, Math.round(Number((document.getElementById('settingsAiCacheTtlHours') as HTMLInputElement | null)?.value) || 168)));
    const maxMb = Math.min(512, Math.max(1, Math.round(Number((document.getElementById('settingsAiCacheMaxMb') as HTMLInputElement | null)?.value) || 32)));
    setAiCacheSettings({ enabled: cacheEnabledEl.checked, ttlHours, maxBytes: maxMb * 1024 * 1024 });
  }
  import('./ai-check').then(m => m.renderAiCheckSettingsUI()).catch(() => {});

  closeModal(ui.settingsModal as HTMLElement);
  if (!oldShowEpubImages && state.showEpubImages && state.projectType === 'epub' && state.epubSourceId) {
    import('./epub-images').then(m => m.preloadEpubImages()).then(() => refreshAll());
  } else {
    refreshAll();
  }
  if (!prevInc && state.incrementEnabled && state.lines.length) {
    prefillIncrement();
  }
  renderGlossaryPreview();
  queueAutoSave();
}

export function onSavePromptsSettings(): void {
  onSavePromptSettings();
}

export function onSaveGlossarySettings(): void {
  onSavePromptSettings();
}

