// Session credentials stay in the desktop webview until sharing stops.
import { state } from './state';
import { t } from './i18n';
import { writeClipboardText } from './native-clipboard';

interface RemoteEndpoint {
  id: string;
  token: string;
  host: string;
  localHelper: boolean;
}

let active: (RemoteEndpoint & { project: string; writes: boolean }) | null = null;
let generation = 0;
let busy = false;
let panelReady = false;

const el = (id: string) => document.getElementById('remoteMcp' + id)!;
const writes = () => el('Writes') as HTMLInputElement;
const status = (text: string) => { el('Status').textContent = t(text); };

export function remoteAccess(id: unknown, deadline: unknown) {
  const session = active;
  if (!session || id !== session.id || session.project !== state.currentProjectId ||
      typeof deadline !== 'number' || !Number.isFinite(deadline) || Date.now() >= deadline) {
    throw new Error('This project is no longer shared.');
  }
  return {
    writes: session.writes,
    cancelled: () => active !== session || session.project !== state.currentProjectId || Date.now() >= deadline,
  };
}

function tunnelCommand(endpoint: RemoteEndpoint): string {
  const helper = endpoint.localHelper ? '& "$env:LOCALAPPDATA/CopasTool/bin/cloudflared.exe"' : 'cloudflared';
  return helper + ' tunnel --no-autoupdate --http-host-header ' + endpoint.host + ' --url http://' + endpoint.host;
}

export function renderRemoteMcp(): void {
  if (!panelReady) return;
  el('Panel').hidden = false;
  el('Start').hidden = !!active;
  (el('Start') as HTMLButtonElement).disabled = busy || !state.currentProjectId;
  writes().disabled = busy || !!active;
  el('Stop').hidden = el('QuickStop').hidden = el('Details').hidden = !active;
  el('Url').textContent = active ? 'http://' + active.host + '/mcp' : '';
  el('Command').textContent = active ? tunnelCommand(active) : '';
  if (active) status(active.writes ? 'Server lokal aktif. Akses edit diizinkan.' : 'Server lokal aktif. Akses baca saja.');
}

async function revoke(id: string): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('remote_mcp_stop', { id });
}

export function stopRemoteMcp(): void {
  generation++;
  const old = active;
  active = null; // Reject tool calls and pending approvals before the next await.
  if (!panelReady) return;
  writes().checked = false;
  if (!old) return;
  busy = true;
  renderRemoteMcp();
  status('');
  void revoke(old.id)
    .then(() => status('Berbagi dihentikan. Tutup tunnel dengan Ctrl+C di terminal.'))
    .catch(err => status(String(err)))
    .finally(() => { busy = false; renderRemoteMcp(); });
}

async function startRemoteMcp(): Promise<void> {
  const project = state.currentProjectId;
  if (!project || busy || active) return;
  const started = ++generation;
  const allowWrites = writes().checked;
  busy = true;
  status('');
  renderRemoteMcp();
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    if (started !== generation) return;
    const endpoint = await invoke<RemoteEndpoint>('remote_mcp_start', { writes: allowWrites });
    if (started !== generation || state.currentProjectId !== project) {
      await revoke(endpoint.id);
      return;
    }
    active = { ...endpoint, project, writes: allowWrites };
  } catch (err) {
    status(String(err));
  } finally {
    busy = false;
    renderRemoteMcp();
  }
}

export function initRemoteMcp(): void {
  if (panelReady || !document.getElementById('remoteMcpPanel')) return;
  panelReady = true;
  writes().checked = false;
  el('Start').addEventListener('click', () => { void startRemoteMcp(); });
  el('Stop').addEventListener('click', stopRemoteMcp);
  el('QuickStop').addEventListener('click', stopRemoteMcp);
  for (const field of ['Token', 'Command']) {
    el('Copy' + field).addEventListener('click', async () => {
      const session = active;
      if (!session) return;
      const ok = await writeClipboardText(field === 'Token' ? session.token : tunnelCommand(session));
      if (active !== session) return;
      if (!ok) status('Gagal menyalin ke clipboard.');
      else status(field === 'Token' ? 'Token disalin. Jaga kerahasiaannya.' : 'Perintah tunnel disalin.');
    });
  }
  renderRemoteMcp();
}
