// @module app.ts: entry point, bootstraps the app on DOMContentLoaded. Business
// logic lives in the other modules.

window.onerror = function(message, source, lineno, colno, error) {
  // ResizeObserver loop is a benign browser warning, ignore it.
  if (typeof message === 'string' && message.includes('ResizeObserver')) return true;
  const errDiv = document.createElement('div');
  errDiv.style.cssText = 'position:fixed;top:0;left:0;width:100%;background:red;color:white;z-index:9999;padding:10px;font-family:monospace;white-space:pre-wrap;cursor:pointer;';
  errDiv.textContent = `[Click to dismiss]\nError: ${message}\nSource: ${source}\nLine: ${lineno}:${colno}\nStack: ${error?.stack}`;
  errDiv.onclick = () => errDiv.remove();
  document.body.appendChild(errDiv);
};

window.addEventListener('unhandledrejection', function(event) {
  const errDiv = document.createElement('div');
  errDiv.style.cssText = 'position:fixed;top:50px;left:0;width:100%;background:darkred;color:white;z-index:9999;padding:10px;font-family:monospace;white-space:pre-wrap;cursor:pointer;';
  errDiv.textContent = `[Click to dismiss]\nUnhandled Promise Rejection: ${event.reason?.message || event.reason}\nStack: ${event.reason?.stack}`;
  errDiv.onclick = () => errDiv.remove();
  document.body.appendChild(errDiv);
});

import { init } from './ui-init';
import { APP_BUILD_ID, APP_VERSION } from './constants';
import { isTauri } from './native-storage';
import { initGlobalDialogs } from './dialog';
import { initTutorial } from './tutorial';
import { initI18n } from './i18n';
import JSZip from 'jszip';

// Runs at module scope, before bootstrap(): the markup is already parsed and the
// saved language has to be applied before the first paint of the workspace.
initI18n();

// EPUB import, restore, and image rendering use the shared JSZip global. Set it
// synchronously before the UI is interactive so these paths do not race the
// plugin bridge's lazy JSZip loader.
(window as any).JSZip = JSZip;

initGlobalDialogs();

// Dynamic CSS that Vite may strip from the external stylesheet.
(function injectDynamicStyles() {
  const style = document.createElement('style');
  style.id = 'cstl-dynamic-styles';
  style.textContent = [
    '.preview-row.row-translated { border-left: 3px solid var(--success) !important; }',
    '.preview-row.row-ai-checked { border-left: 3px solid var(--warning) !important; }',
  ].join('\n');
  document.head.appendChild(style);
})();

// Keep fixed overlays and the workspace inside the area left by the soft keyboard.
(function syncVisualViewport() {
  const root = document.documentElement;
  const sync = () => {
    const vv = window.visualViewport;
    const height = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    root.style.setProperty('--app-height', `${Math.round(height)}px`);
    root.style.setProperty('--vv-top', `${Math.round(top)}px`);
  };
  sync();
  window.visualViewport?.addEventListener('resize', sync, { passive: true });
  window.visualViewport?.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync, { passive: true });
})();

// The webview data directory survives an in-place install/update, so a service
// worker or cache left behind by an older build can keep serving the previous app
// shell, leaving the app unusable until Ctrl+Shift+R. Detect and repair it.

/** Cache Storage buckets that hold downloaded data, not app assets. */
const KEEP_CACHE_NAMES = new Set(['copastool-kuromoji-dict']);

async function invokeNative(command: string): Promise<any | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke(command);
  } catch (err) {
    console.warn(`[Boot] ${command} failed:`, err);
    return null;
  }
}

/**
 * Unregisters service workers and drops every Cache Storage bucket. Only called
 * from the Tauri build, where a stale service worker from an older release used
 * to make the app require Ctrl+Shift+R after an update.
 */
async function purgeWebCaches(): Promise<boolean> {
  let changed = false;
  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const reg of registrations) {
        try {
          if (await reg.unregister()) changed = true;
        } catch (_) {}
      }
    }
  } catch (_) {}
  try {
    if (typeof caches !== 'undefined') {
      for (const key of await caches.keys()) {
        // This holds the Kuromoji dictionary, not app-shell assets;
        // re-downloading it is a real cost.
        if (KEEP_CACHE_NAMES.has(key)) continue;
        try {
          if (await caches.delete(key)) changed = true;
        } catch (_) {}
      }
    }
  } catch (_) {}
  return changed;
}

/**
 * Makes sure the running frontend matches the installed native build. Returns
 * false when a reload was triggered (the caller must not continue).
 */
async function ensureFreshBuild(): Promise<boolean> {
  // Only the native build needs repairing: its webview data directory survives
  // in-place updates. The web/PWA build wants its service worker and cache.
  if (!isTauri()) return true;

  const rustStamp = await invokeNative('get_build_stamp');
  if (rustStamp == null) {
    // Older native builds do not expose a stamp, so keep the one-time
    // service-worker cleanup fallback; a leftover worker is the only detectable
    // leftover, so reload once when one was removed.
    const leftOverState = await purgeWebCaches();
    if (leftOverState) {
      window.location.reload();
      return false;
    }
    return true;
  }

  const previousBuildId = localStorage.getItem('cstl_frontend_build_id');
  if (previousBuildId !== APP_BUILD_ID) {
    localStorage.setItem('cstl_frontend_build_id', APP_BUILD_ID);
    const leftOverState = await purgeWebCaches();
    if (previousBuildId !== null || leftOverState) {
      console.warn(`[Boot] Frontend build berubah ke ${APP_BUILD_ID}; memuat aset terbaru.`);
      window.location.reload();
      return false;
    }
  }

  if (String(rustStamp) === APP_VERSION) {
    sessionStorage.removeItem('cstl_stale_reload');
    sessionStorage.removeItem('cstl_stale_purge');
    return true;
  }

  // Caches are only inspected when the native and frontend versions disagree.
  const leftOverState = await purgeWebCaches();

  console.warn(`[Boot] frontend ${APP_VERSION} does not match native ${rustStamp}, repairing.`);

  if (sessionStorage.getItem('cstl_stale_reload') === '1') {
    // A plain reload did not fix it, so the webview itself is serving the old
    // assets: drop the main window's browsing data once and reload again.
    if (sessionStorage.getItem('cstl_stale_purge') === '1') {
      console.error('[Boot] Frontend still stale after full purge, continuing anyway.');
      return true;
    }
    sessionStorage.setItem('cstl_stale_purge', '1');
    await invokeNative('clear_webview_browsing_data');
    window.location.reload();
    return false;
  }

  sessionStorage.setItem('cstl_stale_reload', '1');
  window.location.reload();
  return false;
}

function removeLoader() {
  const loader = document.getElementById('startupLoader');
  if (!loader) return;
  loader.classList.add('fade-out');
  setTimeout(() => loader.remove(), 250);
}

async function bootstrap() {
  try {
    if (!(await ensureFreshBuild())) return;
    await init();
    initTutorial();
  } finally {
    removeLoader();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}
