// @module export.ts: project export for JSON, EPUB, and parser-plugin formats.

import { state, ui } from './state';
import { isTranslated, isIlustrasiLine } from './state';
import { unescapeStoredNewlines } from './string-utils';
import { buildSafeFileNameGlossary as buildSafeFileName } from './glossary';
import { isTauri } from './native-storage';
import {
  nativePackZip,
  u8ToBase64Chunked,
  type NativeZipEntryInput,
} from './native-backend';
import { WINDOWS_FILE_ORDER_COLLATOR } from './constants';
import { flashHint } from './render';
import { waitForCustomSourcesLoad, readCustomSourceFile, customLazySourceHas } from './project';
import { getActiveEpubZip } from './epub-images';
import { stringifyExportLinesAsync } from './storage-worker';
import { saveOrDownloadBlob } from './download-helper';
import type { Line } from './types';
import { cstlConfirm } from './dialog';

function writeTextNodeWithBreaks(node: Text, text: string): void {
  if (!text.includes('\n')) {
    node.data = text;
    return;
  }
  const fragment = document.createDocumentFragment();
  const parts = text.split('\n');
  parts.forEach((part, index) => {
    if (index > 0) fragment.appendChild(document.createElement('br'));
    fragment.appendChild(document.createTextNode(part));
  });
  node.parentNode?.replaceChild(fragment, node);
}

function replaceElementTextPreservingInlineStructure(el: Element, storedText: string): void {
  const text = unescapeStoredNewlines(storedText);

  // Ruby readings belong to the original language, so flatten them to base text
  // before distributing the translation.
  const rubyNodes = Array.from(el.querySelectorAll('ruby')).reverse();
  for (const ruby of rubyNodes) {
    const baseWalker = document.createTreeWalker(ruby, NodeFilter.SHOW_TEXT);
    const baseParts: string[] = [];
    let baseNode: Node | null;
    while ((baseNode = baseWalker.nextNode())) {
      const parent = (baseNode as Text).parentElement;
      if (!parent?.closest('rt, rp')) baseParts.push((baseNode as Text).data);
    }
    ruby.replaceWith(document.createTextNode(baseParts.join('')));
  }

  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const parent = (node as Text).parentElement;
    if (parent?.closest('rt, rp, script, style')) continue;
    textNodes.push(node as Text);
  }

  if (!textNodes.length) {
    el.textContent = text;
    return;
  }
  if (textNodes.length === 1) {
    writeTextNodeWithBreaks(textNodes[0], text);
    return;
  }

  // Distribute the translation across the original text-node proportions to keep
  // inline elements (em, links) instead of flattening them. Best effort only.
  const sourceLength = textNodes.reduce((sum, textNode) => sum + textNode.data.length, 0);
  if (!sourceLength) {
    textNodes[0].data = text;
    for (let i = 1; i < textNodes.length; i++) textNodes[i].data = '';
    return;
  }
  let offset = 0;
  let sourceOffset = 0;
  for (let i = 0; i < textNodes.length; i++) {
    sourceOffset += textNodes[i].data.length;
    const end = i === textNodes.length - 1
      ? text.length
      : Math.round(text.length * sourceOffset / sourceLength);
    writeTextNodeWithBreaks(textNodes[i], text.slice(offset, end));
    offset = end;
  }
}

export function onCopyForAi(ctxLines: Line[]): void {
  const ctxOut: string[] = [];
  for (const l of ctxLines) {
    const dN = l.name ? `${l.name}: ` : '';
    if (state.contextType === 'raw') {
      ctxOut.push(`${dN}${l.message}`);
    } else if (state.contextType === 'both') {
      ctxOut.push(`[Original] ${dN}${l.message}\n[Translated] ${dN}${l.trans_message || ''}`);
    } else {
      ctxOut.push(`${dN}${l.trans_message || l.message}`);
    }
  }
  navigator.clipboard.writeText(ctxOut.join('\n\n'));
  flashHint('Teks disalin ke clipboard');
}

export async function confirmExportWithUntranslatedReport(): Promise<boolean> {
  const untranslated = state.lines.filter(l => !l._hidden && !isTranslated(l));
  if (!untranslated.length) return true;

  const preview = untranslated.slice(0, 12).map(l => {
    const text = l.name ? `${l.name}: ${l.message}` : l.message;
    const shortText = text.length > 70 ? `${text.slice(0, 67)}...` : text;
    return `#${l.line_num} (${l.file}) ${shortText}`;
  }).join('\n');
  const rest = untranslated.length > 12 ? `\n...dan ${untranslated.length - 12} baris lainnya.` : '';
  return await cstlConfirm(`Masih ada ${untranslated.length} baris yang belum diterjemahkan.\n\n${preview}${rest}\n\nLanjut ekspor tetap?`, {
    title: 'Peringatan ekspor',
    confirmLabel: 'Tetap ekspor',
    cancelLabel: 'Batal',
  });
}

export async function onExport(): Promise<void> {
  if (!state.lines.length && !(state.projectType === 'epub' && state.epubSourceId)) return;
  if (!await confirmExportWithUntranslatedReport()) return;
  const exportProjectId = state.currentProjectId;
  if (!exportProjectId) return;
  const exportStillActive = () => state.currentProjectId === exportProjectId;
  
  if (state.projectType === 'epub' && state.epubSourceId) {
    try {
      flashHint('Membangun file EPUB...', true);
      document.body.style.cursor = 'wait';
      const zip = await getActiveEpubZip();
      if (!zip) throw new Error('File EPUB tidak dapat diakses.');
      if (!exportStillActive()) return;
      
      const linesByFile: Record<string, Line[]> = {};
      state.lines.forEach(l => {
        // Illustration placeholders have no XHTML counterpart, so they must not
        // consume a slot in the element<->line pairing below.
        if (isIlustrasiLine(l)) return;
        if (!linesByFile[l.file]) linesByFile[l.file] = [];
        linesByFile[l.file].push(l);
      });

      const tagsSelector = state.epubTags || 'p';

      for (const [href, fLines] of Object.entries(linesByFile)) {
        if (!exportStillActive()) return;
        const zf = zip.file(href);
        if (!zf) continue;
        const html = await zf.async('text');
        const xmlMatch = html.match(/^<\?xml.*?\?>/i);
        const xmlHeader = xmlMatch ? xmlMatch[0] + '\n' : '';
        const doc = new DOMParser().parseFromString(html, href.endsWith('.xhtml') ? 'application/xhtml+xml' : 'text/html');
        const els = Array.from(doc.querySelectorAll(tagsSelector));
        
        let lineIdx = 0;
        let elementIndex = 0;
        for (const el of els) {
          if ((el.textContent || '').replace(/\r?\n/g, ' ').trim() === '') continue;
          const l = fLines[lineIdx++];
          if (l && isTranslated(l)) {
            replaceElementTextPreservingInlineStructure(el, l.trans_message || '');
          }
          if (++elementIndex % 160 === 0) {
            flashHint(`Menyusun EPUB… ${href} (${elementIndex}/${els.length})`, true);
            await new Promise(resolve => setTimeout(resolve, 0));
          }
        }
        
        let newHtml = new XMLSerializer().serializeToString(doc);
        if (xmlHeader && !newHtml.startsWith('<?xml')) {
          newHtml = xmlHeader + newHtml;
        }
        zip.file(href, newHtml);
      }

      if (zip.file('mimetype')) {
        const mimeData = await zip.file('mimetype').async('text');
        zip.file('mimetype', mimeData, { compression: 'STORE' });
      }

      if (!exportStillActive()) return;
      const blob = await zip.generateAsync({
        type: 'blob',
        mimeType: 'application/epub+zip',
        compression: 'DEFLATE',
        // Lower compression spends much less CPU on Android while still
        // producing a standard, compact EPUB archive.
        compressionOptions: { level: 3 }
      });

      if (!exportStillActive()) return;
      const safeName = state.projectName.replace(/[<>:"\/\\|?*]/g, '_').trim() || 'export';
      await saveOrDownloadBlob(blob, `${safeName}_tl.epub`);
      flashHint('EPUB berhasil diekspor');
    } catch (err: any) {
      alert('Gagal mengekspor EPUB: ' + err.message);
    } finally {
      document.body.style.cursor = 'default';
    }
  } else {
    // Fallback generik: satu baris JSON per file, dipakai proyek JSON dan
    // proyek plugin parser yang plugin-nya hilang.
    const exportLinesAsJson = async (): Promise<void> => {
      const g = new Map<string, Line[]>();
      for (const l of state.lines) {
        if (!g.has(l.file)) g.set(l.file, []);
        g.get(l.file)!.push(l);
      }
      const res: { fn: string; content: string }[] = [];
      let fileIndex = 0;
      for (const [fn, lns] of g) {
        if (!exportStillActive()) return;
        res.push({
          fn: `${fn.replace(/\.(xhtml|html|json)$/i, '')}.json`,
          content: await stringifyExportLinesAsync(lns, state.disableEmptyLineValidation),
        });
        if (++fileIndex % 2 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (res.length > 1 && (isTauri() || (window as any).JSZip)) {
        const safeName = state.projectName.replace(/[<>:"\/\\|?*]/g, '_').trim() || 'export';
        let zipBlob: Blob | null = null;
        if (isTauri()) {
          try {
            const bytes = await nativePackZip(
              res.map((f) => ({ path: f.fn, text: f.content })),
              6,
            );
            if (bytes) zipBlob = new Blob([bytes], { type: 'application/zip' });
          } catch (err) {
            console.warn('[Export] Native ZIP pack failed, falling back to JSZip:', err);
          }
        }
        if (!zipBlob && (window as any).JSZip) {
          const zip = new (window as any).JSZip();
          res.forEach(f => zip.file(f.fn, f.content));
          zipBlob = await zip.generateAsync({
            type: 'blob',
            compression: 'DEFLATE',
            compressionOptions: { level: 6 },
          });
        }
        if (!exportStillActive()) return;
        if (zipBlob) {
          await saveOrDownloadBlob(zipBlob, `${safeName}_export.zip`);
          return;
        }
      }
      for (const f of res) {
        if (!exportStillActive()) return;
        const b = new Blob([f.content], { type: 'application/json;charset=utf-8' });
        await saveOrDownloadBlob(b, f.fn);
      }
    };

    if (state.projectType === 'custom') {
      const parser = (window as any).CSTL?.plugins?.getMeta(state.customParserId);
      if (!parser) {
        alert('Plugin parser untuk proyek ini sudah tidak ada (terhapus). Ekspor memakai format JSON.');
        await exportLinesAsJson();
        return;
      }
      if (!parser.enabled) {
        alert(`Plugin parser "${parser.name}" sedang nonaktif. Ekspor memakai format JSON.\n\nAktifkan plugin di Plugin Manager untuk round-trip.`);
        await exportLinesAsJson();
        return;
      }
      try {
        flashHint(`Mengekspor dengan plugin parser "${parser.name}"...`, true);
        document.body.style.cursor = 'wait';
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        await waitForCustomSourcesLoad(exportProjectId);
        if (!exportStillActive()) return;

        const g = new Map<string, Line[]>();
        for (const l of state.lines) {
          let groupKey = l.file;
          if (l.file && l.file.includes('/')) {
            const prefix = l.file.split('/')[0];
            const hasExact = customLazySourceHas(l.file) || !!state.customRawBuffers[l.file] || (state.customRawFiles[l.file] ?? '') !== '';
            const hasPrefix = customLazySourceHas(prefix) || !!state.customRawBuffers[prefix] || (state.customRawFiles[prefix] ?? '') !== '';
            if (!hasExact && hasPrefix) {
              groupKey = prefix;
            }
          }
          if (!g.has(groupKey)) g.set(groupKey, []);
          g.get(groupKey)!.push(l);
        }
        // LAZY: deteksi file sumber yang benar-benar tidak ada (bukan sekadar
        // belum ter-load di state), tanya langsung ke lazy source / state.
        const missingSourcesList: string[] = [];
        for (const fn of g.keys()) {
          const inLazy = customLazySourceHas(fn);
          const inState = !!state.customRawBuffers[fn] || (state.customRawFiles[fn] ?? '') !== '';
          if (!inLazy && !inState) missingSourcesList.push(fn);
        }
        if (missingSourcesList.length > 0) {
          alert(
            'File asli untuk proyek ini tidak tersedia di sidecar (kemungkinan dipulihkan dari backup lama):\n' +
            `- ${missingSourcesList.slice(0, 5).join('\n- ')}${missingSourcesList.length > 5 ? '\n- ...' : ''}\n\n` +
            'serialize() menerima text/bytes kosong untuk file tersebut. Impor ulang file asli untuk round-trip penuh.'
          );
        }
        const missingSourcesSet = new Set(missingSourcesList);

        const entries = Array.from(g.entries());
        const res: { fn: string; content: string | Uint8Array }[] = [];
        for (let fileIdx = 0; fileIdx < entries.length; fileIdx++) {
          if (!exportStillActive()) return;
          const [fileName, lns] = entries[fileIdx];
          // LAZY: baca file asli per-file dari sidecar OPFS saat ekspor
          // (fallback ke state in-memory utk proyek kecil/format lama).
          const src = await readCustomSourceFile(fileName);
          if (!src.bytes && !src.text && missingSourcesSet.has(fileName)) {
            // sudah dilaporkan di atas; tetap lanjut dgn ctx kosong
          }
          const rawText = src.text ?? '';
          let pluginBuffer: ArrayBuffer;
          if (src.bytes && src.bytes.byteLength > 0) {
            pluginBuffer = src.bytes.buffer.slice(src.bytes.byteOffset, src.bytes.byteOffset + src.bytes.byteLength) as ArrayBuffer;
          } else if (rawText) {
            pluginBuffer = new TextEncoder().encode(rawText).buffer as ArrayBuffer;
          } else {
            pluginBuffer = new ArrayBuffer(0);
          }

          const packRes = await (window as any).CSTL.plugins.callPack(parser, {
            fileName,
            projectName: state.projectName || undefined,
            buffer: pluginBuffer,
            lines: lns.map(l => ({
              line_num: l.line_num,
              file: l.file,
              name: l.name,
              message: l.message,
              trans_name: l.trans_name,
              trans_message: l.trans_message,
              character_name: l.trans_name || l.name,
              text: (l.trans_message != null && l.trans_message !== '') ? l.trans_message : l.message,
              translation: (l.trans_message != null && l.trans_message !== '') ? l.trans_message : (l.is_translated ? (l.trans_message ?? '') : undefined),
              is_translated: isTranslated(l) || (l.trans_message != null && l.trans_message !== ''),
              raw: l.custom_raw ?? null,
              index: (l as any).custom_index ?? null,
            })),
            settings: (window as any).CSTL?.plugins?.globalValuesFor(parser) || {}
          });
          let content: string | Uint8Array;
          if (packRes.blob instanceof Blob) {
            content = new Uint8Array(await packRes.blob.arrayBuffer());
          } else if (packRes.buffer instanceof Uint8Array) {
            content = packRes.buffer;
          } else if (packRes.buffer instanceof ArrayBuffer) {
            content = new Uint8Array(packRes.buffer);
          } else {
            content = String(packRes.content || '');
          }
          res.push({ fn: packRes.fileName || fileName, content });
          if (fileIdx % 2 === 1) await new Promise((r) => setTimeout(r, 0));
        }
        if (!exportStillActive()) return;

        if (res.length > 1 && (isTauri() || (window as any).JSZip)) {
          const safeName = state.projectName.replace(/[<>:"\/\\|?*]/g, '_').trim() || 'export';
          let zipBlob: Blob | null = null;
          if (isTauri()) {
            try {
              const zipEntries: NativeZipEntryInput[] = res.map((f) =>
                f.content instanceof Uint8Array
                  ? { path: f.fn, base64: u8ToBase64Chunked(f.content) }
                  : { path: f.fn, text: f.content },
              );
              const bytes = await nativePackZip(zipEntries, 6);
              if (bytes) zipBlob = new Blob([bytes], { type: 'application/zip' });
            } catch (err) {
              console.warn('[Export] Native custom ZIP pack failed, falling back to JSZip:', err);
            }
          }
          if (!zipBlob && (window as any).JSZip) {
            const zip = new (window as any).JSZip();
            for (const f of res) zip.file(f.fn, f.content);
            zipBlob = await zip.generateAsync({
              type: 'blob',
              compression: 'DEFLATE',
              compressionOptions: { level: 6 },
            });
          }
          if (!exportStillActive()) return;
          if (zipBlob) {
            await saveOrDownloadBlob(zipBlob, `${safeName}_custom_export.zip`);
          } else {
            for (const f of res) {
              if (!exportStillActive()) return;
              const isBytes = f.content instanceof Uint8Array;
              const b = new Blob([f.content as unknown as BlobPart], { type: isBytes ? 'application/octet-stream' : 'text/plain;charset=utf-8' });
              await saveOrDownloadBlob(b, f.fn);
            }
          }
        } else {
          for (const f of res) {
            if (!exportStillActive()) return;
            const isBytes = f.content instanceof Uint8Array;
            const b = new Blob([f.content as unknown as BlobPart], { type: isBytes ? 'application/octet-stream' : 'text/plain;charset=utf-8' });
            await saveOrDownloadBlob(b, f.fn);
          }
        }
        flashHint(`Ekspor dengan plugin parser "${parser.name}" berhasil`);
      } catch (err: any) {
        alert(`Gagal ekspor plugin parser: ${err.message}\n\nMencoba ekspor JSON sebagai fallback...`);
        await exportLinesAsJson();
      } finally {
        document.body.style.cursor = 'default';
      }
    } else {
      await exportLinesAsJson();
    }
  }
}
