// Browser fetch() sends Origin headers that providers like 9router reject with 401
// on CORS preflight from Tauri's http://tauri.localhost origin. Inside the desktop
// app we send requests through Rust (no Origin, no preflight); web/PWA/Node tests
// keep the standard fetch.

import { isTauri } from './native-storage';

type FetchFn = typeof fetch;

let cachedFetch: Promise<FetchFn | null> | null = null;

async function resolveNativeFetch(): Promise<FetchFn | null> {
  if (!isTauri()) return null;
  if (!cachedFetch) {
    cachedFetch = import('@tauri-apps/plugin-http')
      .then(mod => mod.fetch as unknown as FetchFn)
      .catch(err => {
        cachedFetch = null;
        console.warn('[HttpFetch] Native HTTP plugin unavailable, falling back to window.fetch:', err);
        return null;
      });
  }
  return cachedFetch;
}

export async function httpFetch(url: string, init?: RequestInit): Promise<Response> {
  const nativeFetch = await resolveNativeFetch();
  if (!nativeFetch) return fetch(url, init);
  const headers = new Headers(init?.headers);
  headers.delete('origin');
  return nativeFetch(url, { ...init, headers });
}
