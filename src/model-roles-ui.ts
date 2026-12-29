// @module model-roles-ui.ts: settings panel for per-role model profiles and
// ordered fallback chains. Selections persist immediately to localStorage via
// model-roles.ts; API keys are never rendered or stored by this UI.

import { state } from './state';
import {
  ACTIVE_ROLE_TARGET,
  MODEL_ROLES,
  getModelRoleTargets,
  isAdvisorEnabled,
  loadModelProfiles,
  resolveRoleTargets,
  setAdvisorEnabled,
  setModelRoleTargets,
  type ModelRole,
} from './model-roles';

const ROLE_TITLES: Record<ModelRole, string> = {
  agent: 'Agent (chat utama)',
  translate: 'Terjemahan otomatis',
  subagent: 'Subagent',
  review: 'Review / Advisor',
  compact: 'Compaction ringkasan',
};

function button(label: string, ariaLabel: string, className = 'btn btn-outline btn-xs'): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.setAttribute('aria-label', ariaLabel);
  return btn;
}

export function renderModelRoles(host: HTMLElement): void {
  if (!host) return;
  host.innerHTML = '';

  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = 'Peran Model & Fallback';
  host.appendChild(title);

  const intro = document.createElement('p');
  intro.className = 'hint-sm mb-2';
  intro.textContent = 'Pilih profil utama dan urutan cadangan untuk tiap peran. Pilihan langsung disimpan.';
  host.appendChild(intro);

  const advisorInput = document.createElement('input');
  const advisorHint = document.createElement('p');

  function refreshAdvisor(): void {
    advisorInput.checked = isAdvisorEnabled();
    advisorHint.textContent = 'Secara bawaan, pemeriksaan aktif saat peran Review memakai profil tersendiri.';
  }

  const profiles = loadModelProfiles();
  const names = Object.keys(profiles).sort();
  for (const role of MODEL_ROLES) {
    const block = document.createElement('div');
    block.className = 'model-role-block mb-2';
    block.setAttribute('data-model-role', role);
    block.style.cssText = 'padding-bottom:10px;border-bottom:1px solid var(--line);';

    const primaryId = `modelRolePrimary-${role}`;
    const primaryLabel = document.createElement('label');
    primaryLabel.className = 'form-label';
    primaryLabel.setAttribute('for', primaryId);
    primaryLabel.textContent = `${ROLE_TITLES[role]}: model utama`;

    const primarySelect = document.createElement('select');
    primarySelect.id = primaryId;
    primarySelect.className = 'text-input w-full';
    primarySelect.setAttribute('data-role-primary', role);

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = 'Default aktif (konfigurasi utama)';
    primarySelect.appendChild(defaultOpt);

    for (const name of names) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = `${name} (${profiles[name]?.aiModel || 'tanpa model'})`;
      primarySelect.appendChild(opt);
    }

    block.appendChild(primaryLabel);
    block.appendChild(primarySelect);

    const fallbackId = `modelRoleFallbackAdd-${role}`;
    const fallbackLabel = document.createElement('label');
    fallbackLabel.className = 'form-label mt-1';
    fallbackLabel.setAttribute('for', fallbackId);
    fallbackLabel.textContent = 'Urutan fallback (dipakai berurutan bila target sebelumnya gagal)';
    block.appendChild(fallbackLabel);

    const listEl = document.createElement('ol');
    listEl.className = 'model-role-fallback-list';
    listEl.setAttribute('data-role-fallback-list', role);
    listEl.style.cssText = 'list-style:none;padding:0;margin:4px 0;';
    block.appendChild(listEl);

    const addRow = document.createElement('div');
    addRow.className = 'flex gap-2';
    const fallbackSelect = document.createElement('select');
    fallbackSelect.id = fallbackId;
    fallbackSelect.className = 'text-input grow';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Pilih profil fallback...';
    fallbackSelect.appendChild(placeholder);
    for (const name of names) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = `${name} (${profiles[name]?.aiModel || 'tanpa model'})`;
      fallbackSelect.appendChild(opt);
    }
    const addBtn = button('Tambah', `Tambah fallback untuk ${ROLE_TITLES[role]}`, 'btn btn-outline btn-sm');
    addBtn.disabled = true;
    addRow.appendChild(fallbackSelect);
    addRow.appendChild(addBtn);
    block.appendChild(addRow);

    const preview = document.createElement('p');
    preview.className = 'hint-sm mt-1 model-role-preview';
    preview.setAttribute('data-role-preview', role);
    block.appendChild(preview);

    function chainParts(): { primary: string; fallbacks: string[] } {
      const chain = getModelRoleTargets(role);
      if (!chain.length) return { primary: ACTIVE_ROLE_TARGET, fallbacks: [] };
      return { primary: chain[0], fallbacks: chain.slice(1) };
    }

    function saveParts(primary: string, fallbacks: string[]): void {
      setModelRoleTargets(role, [primary, ...fallbacks]);
    }

    function refreshPreview(): void {
      const targets = resolveRoleTargets(role, state);
      preview.textContent = targets.length ? targets.map(t => `${t.profile || 'Default aktif'} · ${t.apiType}${t.model ? ` / ${t.model}` : ''}`).join(' → ')
        : 'Belum ada profil dengan API key. Simpan profil atau isi konfigurasi aktif.';
    }

    function renderFallbacks(focusAction?: { index: number; action: 'up' | 'down' | 'remove' }): void {
      listEl.innerHTML = '';
      const { fallbacks } = chainParts();
      let focusTarget: HTMLButtonElement | null = null;

      fallbacks.forEach((entry, index) => {
        const item = document.createElement('li');
        item.className = 'flex-between gap-2 mb-1 model-role-fallback-item';
        item.setAttribute('data-fallback-index', String(index));

        const text = document.createElement('span');
        text.className = 'grow';
        const label = entry === ACTIVE_ROLE_TARGET ? 'Default aktif' : entry;
        const model = entry !== ACTIVE_ROLE_TARGET && profiles[entry]?.aiModel ? ` (${profiles[entry].aiModel})` : '';
        text.textContent = `${index + 1}. ${label}${model}`;

        const controls = document.createElement('div');
        controls.className = 'flex gap-2';
        const upBtn = button('↑', `Naikkan prioritas fallback ${label} untuk ${ROLE_TITLES[role]}`);
        const downBtn = button('↓', `Turunkan prioritas fallback ${label} untuk ${ROLE_TITLES[role]}`);
        const removeBtn = button('Hapus', `Hapus fallback ${label} dari ${ROLE_TITLES[role]}`, 'btn btn-outline btn-xs text-danger');
        upBtn.disabled = index === 0;
        downBtn.disabled = index === fallbacks.length - 1;

        upBtn.addEventListener('click', () => {
          const cur = chainParts();
          if (index <= 0 || index >= cur.fallbacks.length) return;
          const next = [...cur.fallbacks];
          [next[index - 1], next[index]] = [next[index], next[index - 1]];
          saveParts(cur.primary, next);
          renderFallbacks({ index: index - 1, action: 'up' });
          refreshPreview();
          refreshAdvisor();
        });
        downBtn.addEventListener('click', () => {
          const cur = chainParts();
          if (index < 0 || index >= cur.fallbacks.length - 1) return;
          const next = [...cur.fallbacks];
          [next[index], next[index + 1]] = [next[index + 1], next[index]];
          saveParts(cur.primary, next);
          renderFallbacks({ index: index + 1, action: 'down' });
          refreshPreview();
          refreshAdvisor();
        });
        removeBtn.addEventListener('click', () => {
          const cur = chainParts();
          if (index < 0 || index >= cur.fallbacks.length) return;
          const next = cur.fallbacks.filter((_, i) => i !== index);
          saveParts(cur.primary, next);
          renderFallbacks({ index: Math.min(index, next.length - 1), action: 'remove' });
          refreshPreview();
          refreshAdvisor();
        });

        controls.appendChild(upBtn);
        controls.appendChild(downBtn);
        controls.appendChild(removeBtn);
        item.appendChild(text);
        item.appendChild(controls);
        listEl.appendChild(item);

        if (focusAction && focusAction.index === index) {
          focusTarget = focusAction.action === 'up' ? upBtn : focusAction.action === 'down' ? downBtn : removeBtn;
        }
      });

      if (focusTarget) (focusTarget as HTMLButtonElement).focus();
    }

    primarySelect.value = chainParts().primary === ACTIVE_ROLE_TARGET ? '' : chainParts().primary;
    primarySelect.addEventListener('change', () => {
      const { fallbacks } = chainParts();
      saveParts(primarySelect.value || ACTIVE_ROLE_TARGET, fallbacks);
      renderFallbacks();
      refreshPreview();
      refreshAdvisor();
    });

    fallbackSelect.addEventListener('change', () => {
      addBtn.disabled = !fallbackSelect.value;
    });
    addBtn.addEventListener('click', () => {
      const val = fallbackSelect.value;
      if (!val) return;
      const { primary, fallbacks } = chainParts();
      if (!fallbacks.includes(val) && primary !== val) {
        saveParts(primary, [...fallbacks, val]);
      }
      fallbackSelect.value = '';
      addBtn.disabled = true;
      renderFallbacks();
      refreshPreview();
      refreshAdvisor();
    });

    renderFallbacks();
    refreshPreview();
    host.appendChild(block);
  }

  const advisorBox = document.createElement('div');
  advisorBox.className = 'model-roles-advisor mt-2';
  const advisorLabel = document.createElement('label');
  advisorLabel.className = 'checkbox-line';
  advisorLabel.setAttribute('for', 'modelRolesAdvisorCheckbox');
  advisorInput.type = 'checkbox';
  advisorInput.id = 'modelRolesAdvisorCheckbox';
  advisorInput.setAttribute('data-role-advisor-toggle', '1');
  const advisorText = document.createElement('span');
  advisorText.textContent = 'Advisor review otomatis (memakai peran Review)';
  advisorLabel.appendChild(advisorInput);
  advisorLabel.appendChild(advisorText);

  advisorHint.id = 'modelRolesAdvisorHint';
  advisorHint.className = 'hint-sm';
  advisorInput.addEventListener('change', () => {
    setAdvisorEnabled(advisorInput.checked);
    refreshAdvisor();
  });

  refreshAdvisor();
  advisorBox.appendChild(advisorLabel);
  advisorBox.appendChild(advisorHint);
  host.appendChild(advisorBox);
  advisorBox.hidden = host.dataset.advisorAvailable !== 'true';
}
