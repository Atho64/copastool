// @module native-harness.ts: typed wrappers for the Rust commands used by the
// harness (skill subprocesses, MCP bridge). Browser/PWA returns null so callers
// can show a clear unsupported message.

import { isTauri } from './native-storage';

type InvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

let cachedInvoke: InvokeFn | null = null;

async function getInvoke(): Promise<InvokeFn | null> {
  if (cachedInvoke) return cachedInvoke;
  if (!isTauri()) return null;
  try {
    // Platform-specific module: only exists in the Tauri runtime.
    const mod = await import('@tauri-apps/api/core');
    cachedInvoke = mod.invoke as InvokeFn;
    return cachedInvoke;
  } catch (err) {
    console.warn('[NativeHarness] Failed to load Tauri invoke:', err);
    return null;
  }
}

export interface NativeSkillToolRequest {
  projectId: string;
  skillId: string;
  program: string;
  args: string[];
  stdin: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface NativeSkillMarkdownFile {
  path: string;
  content: string;
}

export interface NativeSkillToolResult {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timed_out: boolean;
  markdown_files?: NativeSkillMarkdownFile[];
}

export async function nativeRunSkillTool(req: NativeSkillToolRequest): Promise<NativeSkillToolResult | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  return invoke<NativeSkillToolResult>('native_run_skill_tool', { ...req });
}

export async function nativeWriteStorageText(name: string, content: string): Promise<boolean> {
  const invoke = await getInvoke();
  if (!invoke) return false;
  try {
    await invoke('native_save_file_text', { name, content });
    return true;
  } catch (err) {
    console.warn('[NativeHarness] native_save_file_text failed:', err);
    return false;
  }
}

export async function nativeReadStorageText(name: string): Promise<string | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  try {
    return await invoke<string>('native_read_file_text', { name });
  } catch (err) {
    const msg = String(err || '').toLowerCase();
    if (!msg.includes('not found') && !msg.includes('tidak ditemukan')) {
      console.warn('[NativeHarness] native_read_file_text failed:', err);
    }
    return null;
  }
}

export async function nativeDeleteStorageEntry(name: string): Promise<boolean> {
  const invoke = await getInvoke();
  if (!invoke) return false;
  try {
    await invoke('native_delete_file', { name });
    return true;
  } catch (err) {
    console.warn('[NativeHarness] native_delete_file failed:', err);
    return false;
  }
}

export interface NativeMcpRuntimeInfo {
  permission: boolean;
  tools_registered: boolean;
  headless: boolean;
}

export async function nativeMcpSetPermission(enabled: boolean): Promise<boolean | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  return invoke<boolean>('mcp_set_permission', { enabled });
}

export async function nativeMcpStatus(): Promise<NativeMcpRuntimeInfo | null> {
  const invoke = await getInvoke();
  if (!invoke) return null;
  return invoke<NativeMcpRuntimeInfo>('mcp_bridge_status', {});
}

export async function nativeMcpRegisterTools(tools: unknown[]): Promise<boolean> {
  const invoke = await getInvoke();
  if (!invoke) return false;
  try {
    await invoke('mcp_bridge_register_tools', { tools });
    return true;
  } catch (err) {
    console.warn('[NativeHarness] mcp_bridge_register_tools failed:', err);
    return false;
  }
}

export async function nativeMcpRespond(
  id: string,
  ok: boolean,
  result: unknown,
  error: string | null,
): Promise<boolean> {
  const invoke = await getInvoke();
  if (!invoke) return false;
  try {
    await invoke('mcp_bridge_respond', { id, ok, result, error });
    return true;
  } catch (err) {
    console.warn('[NativeHarness] mcp_bridge_respond failed:', err);
    return false;
  }
}
