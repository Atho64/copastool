import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as constants from '../src/constants.ts';
import * as strings from '../src/string-utils.ts';
import * as speakers from '../src/speaker-name.ts';

class Events {
  listeners = new Map();
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    return true;
  }
}

function element() {
  const classes = new Set();
  return {
    value: '', textContent: '', hidden: true, disabled: false, attributes: {},
    classList: {
      add: value => classes.add(value),
      remove: value => classes.delete(value),
      contains: value => classes.has(value),
      toggle(value, force) {
        const enabled = force ?? !classes.has(value);
        if (enabled) classes.add(value);
        else classes.delete(value);
        return enabled;
      },
    },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

function app() {
  const effects = { saves: 0, snapshots: 0, reads: 0, writes: [], hints: [] };
  const intervals = new Map();
  const timeouts = [];
  const elements = new Map(['semiAutoCopasStatus', 'btnSemiAutoCopas', 'btnToggleFloatingBubble']
    .map(id => [id, element()]));
  const document = new Events();
  document.hidden = false;
  document.getElementById = id => elements.get(id) || null;
  const window = new Events();
  window.setInterval = fn => { const id = Symbol(); intervals.set(id, fn); return id; };
  let clipboard = '';
  let write = async text => { clipboard = text; return true; };
  let read = async () => clipboard;
  const modules = {
    './constants': constants,
    './string-utils': strings,
    './speaker-name': speakers,
    './harness-types': { createEmptyHarnessState: () => ({ version: 2, decisionLog: [], needsReview: [], skillToolApprovals: {}, disabledSkills: [], exceptions: {}, updatedAt: Date.now() }) },
    './selection': {
      getDisplayOrderedLines: () => modules['./state'].state.lines,
      normalizeSelectionBatchSize(value, fallback) { const n = parseInt(value); return n > 0 ? n : fallback; },
      scrollPreviewToLine() {},
    },
    './line-label': { getLineDisplayName: line => line.name },
    './file-list': {}, './download-helper': {}, './increment': {},
    './project': { queueAutoSave: () => effects.saves++ },
    './render': {
      pushUndoSnapshot: () => effects.snapshots++,
      syncCheckboxUI() {}, refreshWorkspaceFast() {}, updateButtonStates() {},
      flashHint: message => effects.hints.push(message),
    },
    './native-clipboard': {
      async readClipboardText() { effects.reads++; return read(); },
      async writeClipboardText(text) { effects.writes.push(text); return write(text); },
    },
  };
  const compiled = app.compiled ||= new Map();
  function load(name) {
    if (!compiled.has(name)) {
      const source = fs.readFileSync(new URL('../src/' + name + '.ts', import.meta.url), 'utf8');
      compiled.set(name, ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const exports = {};
    vm.runInNewContext(compiled.get(name), {
      exports, console, document, window,
      navigator: { vibrate() {} },
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      setTimeout: fn => { timeouts.push(fn); return timeouts.length; },
      clearInterval: id => intervals.delete(id),
      alert: message => { throw new Error(message); },
      require(id) {
        if (id in modules) return modules[id];
        throw new Error('Unexpected import: ' + id);
      },
    }, { filename: name + '.ts' });
    modules['./' + name] = exports;
    return exports;
  }
  const { state, ui, normalizeLineDict } = load('state');
  const formats = load('ai-format');
  load('glossary');
  load('harness-validation');
  load('harness-state');
  load('agent-mutations');
  const translate = load('translate');
  const semi = load('semi-auto-copas');
  ui.pasteArea = element();
  state.currentProjectId = 'project-a';
  state.selectionBatchSize = 2;
  state.contextLines = 0;
  state.contextLinesAfter = 0;
  state.aiTranslationFormat = 'numbered';
  state.aiInstructionHeader = constants.DEFAULT_PROMPT_HEADER;
  state.useDialogueTags = true;
  function lines(rows) {
    state.lines = rows.map(row => normalizeLineDict({
      file: 'scene.json', name: null, message: '静かな朝だった。', ...row,
    }));
    state.lineByNum = new Map(state.lines.map(line => [line.line_num, line]));
    state.selectedLines = new Set();
  }
  lines([1, 2, 3].map(line_num => ({ line_num })));
  return {
    semi, state, ui, formats, translate, effects, window, document, elements, intervals, lines,
    flushTimeouts() { for (const fn of timeouts.splice(0)) fn(); },
    async tick() { for (const fn of intervals.values()) fn(); await settle(); },
    clipboard(value) { if (value !== undefined) clipboard = value; return clipboard; },
    write(fn) { write = fn; }, read(fn) { read = fn; },
  };
}

async function settle() { for (let i = 0; i < 16; i++) await Promise.resolve(); }
let checks = 0;
function check(condition, message) { checks++; assert.ok(condition, message); }

{
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  check(a.semi.isSemiAutoRunning(), 'start activates the session');
  check(a.clipboard().includes('1. [N] 静かな朝だった。'), 'clipboard contains the actual first prompt');
  check(a.clipboard().includes('2. [N] 静かな朝だった。'), 'first prompt contains the full selected batch');
  check(!a.clipboard().includes('3. [N] 静かな朝だった。'), 'first prompt respects batch size');
  a.clipboard('1. [N] Pagi itu tenang.\n2. [N] Angin bertiup pelan.');
  await a.tick();
  check(a.state.lines[0].trans_message === 'Pagi itu tenang.', 'clipboard polling commits line 1');
  check(a.state.lines[1].trans_message === 'Angin bertiup pelan.', 'clipboard polling commits line 2');
  check(a.effects.saves === 1 && a.effects.snapshots === 1, 'accepted batch is saved and undoable');
  check(a.clipboard().includes('3. [N] 静かな朝だった。'), 'accepted reply copies the actual next prompt');
  check(a.elements.get('semiAutoCopasStatus').textContent.includes('Batch 2'), 'UI identifies the next batch');
  a.flushTimeouts();
  a.clipboard('3. [N] Mereka berjalan pulang.');
  await a.tick();
  check(a.state.lines[2].trans_message === 'Mereka berjalan pulang.', 'last batch is committed');
  check(!a.semi.isSemiAutoRunning() && a.intervals.size === 0, 'finished session stops polling');
  check(a.effects.saves === 2, 'both batches were persisted');
  check(a.elements.get('btnSemiAutoCopas').attributes['aria-pressed'] === 'false', 'stop is reflected accessibly');
}

for (const reply of [
  '', 'x', 'Teks biasa tanpa nomor.',
  '1. [N] Pagi.',
  '1. [N] Pagi.\n1. [N] Duplikat.',
  '1. [N] Pagi.\n3. [N] Nyasar.',
  '1. [N] Pagi.\nformat rusak\n2. [N] Angin.',
  '{"num":1,"text":"Pagi."}\n{"num":2}',
  '[1,"Pagi."]\n[2]',
  '[line 1]\ntext: Pagi.\n[line 2]\nwrong: Angin.',
  '{"num":1,"text":"Pagi."}\n{"num":2,"text":"Angin."}\n{"broken":',
]) {
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  const prompt = a.clipboard();
  check(!await a.semi.applyTranslationFromClipboard(reply), 'invalid/partial/duplicate/malformed payload is rejected');
  check(a.state.lines.every(line => !line.is_translated), 'invalid payload never changes a line');
  check(a.effects.saves === 0 && a.effects.snapshots === 0, 'invalid payload never saves an apply');
  check(a.clipboard() === prompt && a.effects.writes.length === 1, 'invalid payload never advances or overwrites clipboard');
}

{
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  check(!await a.semi.applyTranslationFromClipboard(a.clipboard()), 'own prompt is rejected');
  check(a.effects.saves === 0, 'own prompt cannot apply');
  a.clipboard('1. [N] Pagi.\n2. [N] Angin.');
  await a.tick();
  const saves = a.effects.saves;
  a.clipboard('1. [N] Pagi.\n2. [N] Angin.');
  await a.tick();
  check(a.effects.saves === saves, 'the previous reply is never applied again to a new batch');
}

for (const [format, reply] of [
  ['numbered', '1. [N] Pagi.\n2. [N] Angin.'],
  ['block', '[line 1]\ntext: Pagi.\n[line 2]\ntext: Angin.'],
  ['jsonl', '{"num":1,"text":"Pagi."}\n{"num":2,"text":"Angin."}'],
  ['jsonarray', '[1,"Pagi."]\n[2,"Angin."]'],
]) {
  const a = app();
  a.state.aiTranslationFormat = format;
  a.state.aiInstructionHeader = a.formats.getDefaultPromptHeaderForFormat(format);
  await a.semi.startSemiAutoCopas(false);
  check(await a.semi.applyTranslationFromClipboard(reply), format + ' reply is applied');
  check(a.state.lines[0].trans_message === 'Pagi.' && a.state.lines[1].trans_message === 'Angin.', format + ' uses the real parser/apply');
}

{
  const a = app();
  a.state.enableBackgroundChaining = true;
  a.state.currentBackground = 'Ringkasan lama.';
  await a.semi.startSemiAutoCopas(false);
  const sections = '\n<summary>Ringkasan baru.</summary>\n<new_terms>[term] 朝 = pagi</new_terms>';
  check(!await a.semi.applyTranslationFromClipboard('1. [N] Pagi.' + sections), 'partial answer with summary/glossary is rejected');
  check(a.state.currentBackground === 'Ringkasan lama.' && a.state.glossaryText === '', 'rejected answer cannot change summary or glossary');
  check(await a.semi.applyTranslationFromClipboard('1. [N] Pagi.\n2. [N] Angin.' + sections), 'complete answer preserves summary/glossary support');
  check(a.state.currentBackground === 'Ringkasan baru.' && a.state.glossaryText.includes('朝 = pagi'), 'accepted answer updates the actual summary and glossary');
  check(a.clipboard().includes('Ringkasan baru.') && a.clipboard().includes('朝 = pagi'), 'the next prompt uses accepted summary/glossary settings');
}

{
  const a = app();
  a.lines([
    { line_num: 1, human_locked: true, trans_message: 'Pilihan pemilik.', is_translated: false },
    { line_num: 2 }, { line_num: 3, _hidden: true },
    { line_num: 4, message: '[Ilustrasi]', epub_img_src: 'cover.jpg' },
  ]);
  a.state.selectedLines = new Set([1, 2, 3, 4]);
  await a.semi.startSemiAutoCopas(false);
  check(Array.from(a.state.selectedLines).join(',') === '2', 'initial selection excludes locked, hidden and illustration lines');
  check(!a.clipboard().includes('1. [N]'), 'locked line is not a translation target in the prompt');
  check(await a.semi.applyTranslationFromClipboard('2. [N] Baris terbuka.'), 'remaining unlocked line can be translated');
  check(a.state.lines[0].trans_message === 'Pilihan pemilik.' && a.state.lines[0].human_locked, 'human_locked value survives the whole session');
  check(!a.state.lines[2].is_translated && !a.state.lines[3].is_translated, 'hidden and illustration lines stay untouched');
  check(!a.semi.isSemiAutoRunning(), 'only locked/hidden/illustration rows left means finished');
}

{
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  a.state.lines[0].human_locked = true;
  a.state.lines[0].trans_message = 'Keputusan pemilik.';
  check(!await a.semi.applyTranslationFromClipboard('1. [N] Timpa.\n2. [N] Angin.'), 'a lock added while AI is answering invalidates the batch');
  check(a.state.lines[0].trans_message === 'Keputusan pemilik.' && !a.state.lines[1].is_translated, 'lock conflict rejects the batch atomically');
  check(!a.semi.isSemiAutoRunning() && a.effects.saves === 0, 'lock conflict stops instead of silently advancing');
}

{
  const a = app();
  a.state.checkKanaResidue = true;
  await a.semi.startSemiAutoCopas(false);
  check(!await a.semi.applyTranslationFromClipboard('1. [N] こんにちは。\n2. [N] Angin.'), 'normal apply validation also gates semi-auto');
  check(a.state.lines.every(line => !line.is_translated) && a.effects.saves === 0, 'failed apply validation is atomic');
}

{
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  await a.semi.applyTranslationFromClipboard('1. [N] Pagi.\n2. [N] Angin.');
  a.clipboard('3. [N] Pulang.');
  await a.tick();
  check(a.state.lines[2].is_translated === false && a.semi.isSemiAutoRunning(), 'a no-op apply keeps the current batch available');
  check(a.effects.saves === 1 && a.effects.writes.length === 2, 'a throttled apply neither saves nor advances');
  a.flushTimeouts();
  await a.tick();
  check(a.state.lines[2].trans_message === 'Pulang.' && !a.semi.isSemiAutoRunning(), 'the next poll retries the unchanged clipboard once the shared apply is ready');
}

{
  const a = app();
  a.write(async () => false);
  await a.semi.startSemiAutoCopas(false);
  check(!a.semi.isSemiAutoRunning() && a.intervals.size === 0, 'clipboard write failure cannot activate polling');
  check(a.elements.get('semiAutoCopasStatus').classList.contains('is-error'), 'clipboard failure is visible');
}

{
  const a = app();
  a.lines([{ line_num: 1, human_locked: true }]);
  await a.semi.startSemiAutoCopas(false);
  check(!a.semi.isSemiAutoRunning() && a.effects.writes.length === 0, 'a project containing only locked rows cannot start a prompt');
}

{
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  a.write(async () => false);
  check(await a.semi.applyTranslationFromClipboard('1. [N] Pagi.\n2. [N] Angin.'), 'already accepted translation survives next-prompt failure');
  check(a.state.lines[0].is_translated && !a.state.lines[2].is_translated, 'next-prompt failure never loses accepted work');
  check(!a.semi.isSemiAutoRunning(), 'next-prompt write failure stops with a retryable error');
}

for (const cancel of ['stop', 'project-id', 'project-lines', 'project-event', 'translation-event']) {
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  let resolve;
  a.read(() => new Promise(done => { resolve = done; }));
  const pending = a.tick();
  await settle();
  if (cancel === 'stop') a.semi.stopSemiAutoCopas();
  if (cancel === 'project-id') a.state.currentProjectId = 'project-b';
  if (cancel === 'project-lines') a.lines([{ line_num: 1 }, { line_num: 2 }]);
  if (cancel === 'project-event') a.document.dispatchEvent({ type: 'cstl:project-change' });
  if (cancel === 'translation-event') a.document.dispatchEvent({ type: 'cstl:translation-start' });
  resolve('1. [N] Tidak boleh diterapkan.\n2. [N] Jawaban lama.');
  await pending;
  await settle();
  check(a.state.lines.every(line => !line.is_translated) && a.effects.saves === 0, cancel + ' discards an in-flight clipboard answer');
  check(!a.semi.isSemiAutoRunning(), cancel + ' leaves no old session alive');
}

{
  const a = app();
  let resolve;
  a.write(() => new Promise(done => { resolve = done; }));
  const starting = a.semi.startSemiAutoCopas(false);
  a.semi.stopSemiAutoCopas();
  resolve(true);
  await starting;
  check(!a.semi.isSemiAutoRunning() && a.intervals.size === 0, 'a delayed start cannot revive a stopped session');
}

{
  const a = app();
  await a.semi.startSemiAutoCopas(false);
  a.document.hidden = true;
  a.clipboard('1. [N] Pagi.\n2. [N] Angin.');
  await a.tick();
  check(a.effects.reads === 0 && a.effects.saves === 0, 'ordinary polling neither reads nor applies while hidden');
  a.document.hidden = false;
  a.document.dispatchEvent({ type: 'visibilitychange' });
  await settle();
  check(a.state.lines[0].trans_message === 'Pagi.', 'returning to CopasTool reads and applies the answer');
  a.flushTimeouts();
  const status = a.elements.get('semiAutoCopasStatus').textContent;
  await a.tick();
  await a.tick();
  check(a.effects.saves === 1 && a.elements.get('semiAutoCopasStatus').textContent === status, 'unchanged clipboard does not repeat apply/status work');
}

{
  const a = app();
  let foreground = false;
  a.window.AndroidBridge = { isAppInForeground: () => foreground };
  await a.semi.startSemiAutoCopas(false);
  a.clipboard('1. [N] Pagi.\n2. [N] Angin.');
  await a.tick();
  a.window.dispatchEvent({ type: 'focus' });
  a.document.dispatchEvent({ type: 'visibilitychange' });
  await settle();
  check(a.effects.reads === 0 && a.effects.saves === 0, 'Android Activity background prevents reads even when the resumed WebView reports visible/focused');
  foreground = true;
  await a.tick();
  check(a.state.lines[0].trans_message === 'Pagi.' && a.effects.reads === 1, 'Android foreground activity permits normal polling again');
}

{
  const a = app();
  let foreground = true;
  let resolve;
  a.window.AndroidBridge = { isAppInForeground: () => foreground };
  await a.semi.startSemiAutoCopas(false);
  a.read(() => new Promise(done => { resolve = done; }));
  await a.tick();
  foreground = false;
  resolve('1. [N] Jawaban terlambat.\n2. [N] Tetap di clipboard.');
  await settle();
  check(a.effects.reads === 1 && a.effects.saves === 0 && a.state.lines.every(line => !line.is_translated), 'a clipboard read completed after Activity background cannot apply');
  check(a.semi.isSemiAutoRunning(), 'Activity background pauses polling without discarding the pending batch');
}

{
  const a = app();
  let visible = false;
  const bubbleWrites = [];
  let cancelled = 0;
  a.window.AndroidBridge = {
    isAppInForeground: () => false,
    canDrawOverlays: () => true,
    showFloatingBubble: () => { visible = true; return 'ok'; },
    hideFloatingBubble: () => { visible = false; return 'ok'; },
    isFloatingBubbleVisible: () => visible,
    writeClipboardAndRestoreOverlay: text => { bubbleWrites.push(text); a.clipboard(text); return 'ok'; },
    cancelOverlayFocus: () => { cancelled++; return 'ok'; },
    setBackgroundWork: () => 'ok',
  };
  await a.semi.toggleFloatingBubble();
  check(visible && a.semi.isSemiAutoRunning(), 'bubble control starts a valid session and opens the native bubble');
  const prompt = a.clipboard();
  a.state.selectedLines = new Set([3]);
  await a.window.__cstlOnBubbleRecopy();
  check(bubbleWrites.at(-1) === prompt, 'bubble recopy is bound to the active batch despite selection changes');
  await a.tick();
  check(a.effects.reads === 0 && a.effects.saves === 0, 'native Activity background prevents polling with an active bubble');
  await a.window.__cstlOnBubbleTriggered('1. [N] Pagi.\n2. [N] Angin.');
  check(a.state.lines[0].trans_message === 'Pagi.' && bubbleWrites.at(-1).includes('3. [N]'), 'explicit bubble capture applies in background and copies the next prompt');
  a.flushTimeouts();
  await a.window.__cstlOnBubbleTriggered('jawaban salah');
  check(cancelled === 1 && a.state.lines[2].is_translated === false, 'invalid bubble answer restores focus without advancing');
  a.semi.stopSemiAutoCopas();
  await a.window.__cstlOnBubbleTriggered('3. [N] Jawaban setelah stop.');
  check(!a.semi.isSemiAutoRunning() && !a.state.lines[2].is_translated && !visible, 'bubble callback never restarts a stopped session');
}

console.log('Semi-auto copas: ' + checks + ' behavioral checks passed with real prompt/parser/apply modules.');
