// @module mcp-bridge.ts: MCP permission flag and frontend tool-call bridge.
// The stdio MCP server is launched by the MCP client (`CopasTool --mcp`) as a
// headless process; this module only registers tool schemas and executes
// tool-call events through the shared TS core. The Settings toggle writes the
// native permission flag checked by the headless launcher.

import { isTauri } from './native-storage';
import { isAndroidPlatform } from './platform';
import {
  nativeMcpRegisterTools,
  nativeMcpRespond,
  nativeMcpSetPermission,
  nativeMcpStatus,
  type NativeMcpRuntimeInfo,
} from './native-harness';
import { MCP_TOOL_SCHEMAS, executeMcpTool } from './mcp-tools';
import { remoteAccess } from './mcp-remote';
import { logDecision } from './harness-state';

const MCP_ENABLED_KEY = 'cstl_mcp_enabled';

export interface McpBridgeStatus {
  supported: boolean;
  enabled: boolean;
  permission: boolean;
  headless: boolean;
  toolsRegistered: boolean;
  message: string;
}

let listenerReady = false;
let listenerPromise: Promise<void> | null = null;
let lastRuntimeInfo: NativeMcpRuntimeInfo | null = null;

export function isMcpSupported(): boolean {
  return isTauri() && !isAndroidPlatform();
}

export function mcpUnsupportedMessage(): string {
  if (isAndroidPlatform()) return 'MCP server nonaktif di Android (hanya tersedia di aplikasi desktop).';
  if (!isTauri()) return 'MCP server hanya tersedia di aplikasi desktop Tauri, bukan di browser/PWA.';
  return '';
}

export function isMcpEnabled(): boolean {
  if (!isMcpSupported()) return false;
  try {
    return localStorage.getItem(MCP_ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export function setMcpEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(MCP_ENABLED_KEY, enabled ? '1' : '0');
  } catch { /* ignore quota */ }
}

async function ensureToolCallListener(): Promise<void> {
  if (listenerReady) return;
  if (listenerPromise) return listenerPromise;
  // Platform-specific @tauri-apps/api module only exists inside Tauri; import
  // at runtime so the browser/PWA bundle remains loadable.
  listenerPromise = (async () => {
    const eventMod = await import('@tauri-apps/api/event');
    type ToolCallPayload = { id?: unknown; name?: unknown; args?: unknown; remoteId?: unknown; deadline?: unknown };
    await eventMod.listen<ToolCallPayload>('mcp-tool-call', (event) => {
      void (async () => {
        const payload = event.payload || {};
        const id = typeof payload.id === 'string' ? payload.id : String(payload.id ?? '');
        const name = typeof payload.name === 'string' ? payload.name : '';
        if (!id || !name) return;
        try {
          const remote = payload.remoteId == null ? undefined : remoteAccess(payload.remoteId, payload.deadline);
          const result = await executeMcpTool(name, payload.args, remote);
          if (remote?.cancelled()) throw new Error('Sharing stopped or request expired.');
          await nativeMcpRespond(id, true, result, null);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await nativeMcpRespond(id, false, null, message);
        }
      })();
    });
    listenerReady = true;
  })();
  return listenerPromise;
}

async function syncNativePermission(enabled: boolean): Promise<void> {
  if (!isMcpSupported()) return;
  try {
    await nativeMcpSetPermission(enabled);
  } catch (err) {
    console.warn('[MCP] Gagal menyinkronkan izin MCP native:', err);
  }
}

/**
 * Called once at app startup (normal GUI and hidden `--mcp` frontend). Always
 * registers tools and the event listener on desktop so a headless process is
 * ready; the permission flag is only overwritten from localStorage in GUI mode.
 */
export async function syncMcpBridge(): Promise<McpBridgeStatus> {
  if (!isMcpSupported()) return getMcpStatus();
  await ensureToolCallListener();
  await nativeMcpRegisterTools(MCP_TOOL_SCHEMAS);
  let info: NativeMcpRuntimeInfo | null = null;
  try { info = await nativeMcpStatus(); } catch { /* status best-effort */ }
  if (info) lastRuntimeInfo = info;
  const headless = !!info?.headless;
  if (!headless) await syncNativePermission(isMcpEnabled());
  return getMcpStatus();
}

export async function handleMcpToggle(enabled: boolean): Promise<McpBridgeStatus> {
  if (!isMcpSupported()) return getMcpStatus();
  setMcpEnabled(enabled);
  await syncNativePermission(enabled);
  logDecision({
    actor: 'user',
    type: enabled ? 'mcp_enabled' : 'mcp_disabled',
    summary: enabled
      ? 'Izin MCP server diaktifkan; klien MCP dapat menjalankan CopasTool --mcp.'
      : 'Izin MCP server dimatikan.',
  });
  return getMcpStatus();
}

export async function getMcpStatus(): Promise<McpBridgeStatus> {
  if (!isMcpSupported()) {
    return {
      supported: false,
      enabled: false,
      permission: false,
      headless: false,
      toolsRegistered: false,
      message: mcpUnsupportedMessage(),
    };
  }
  let info: NativeMcpRuntimeInfo | null = null;
  try {
    info = await nativeMcpStatus();
  } catch { /* status is best-effort */ }
  if (info) lastRuntimeInfo = info;
  const enabled = isMcpEnabled();
  const permission = info?.permission ?? false;
  const headless = !!info?.headless;
  const toolsRegistered = !!info?.tools_registered;
  let message: string;
  if (permission) {
    message = headless
      ? 'MCP headless aktif di proses ini (stdin/stdout JSON-RPC).'
      : 'MCP diizinkan. Klien MCP dapat menjalankan `CopasTool --mcp` (tanpa jendela).';
  } else if (enabled) {
    message = 'Izin MCP aktif di pengaturan; flag native akan disinkronkan saat aplikasi dimuat.';
  } else {
    message = 'MCP dimatikan (default).';
  }
  return { supported: true, enabled, permission, headless, toolsRegistered, message };
}
