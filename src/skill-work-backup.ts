import { getOpfsRoot } from './state';
import { isTauri } from './native-storage';
import { withSkillWork } from './skill-work-queue';

interface WorkFile { path: string; content: string }

// Only portable text artifacts belong in a checkpoint. Never restore a helper
// script, temporary lock or the generated project.copas into a working folder.
function isWorkData(path: string): boolean {
  return /\.(?:md|markdown|txt|json|jsonl|ndjson|csv|tsv|log|yaml|yml|toml|xml|srt|ass|vtt|po|xliff)$/i.test(path)
    && path.split('/').every(p => p && !/[. ]$|[\\:\0]/.test(p) && p !== '__pycache__');
}

async function workDir(id: string, create: boolean) {
  const root = await getOpfsRoot();
  return (await root.getDirectoryHandle('_skill_work', { create })).getDirectoryHandle(id, { create });
}

async function workFile(dir: FileSystemDirectoryHandle, path: string, create: boolean) {
  const parts = path.split('/');
  const file = parts.pop()!;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
  return dir.getFileHandle(file, { create });
}

async function listWorkData(id: string): Promise<string[]> {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const paths = await invoke<string[]>('native_list_skill_work_files', { projectId: id });
    return paths.filter(isWorkData);
  }
  // Preserve a desktop checkpoint through a browser restore and re-export.
  const paths: string[] = [];
  async function visit(dir: FileSystemDirectoryHandle, prefix: string) {
    for await (const [name, handle] of (dir as any).entries()) {
      const path = prefix + name;
      if (handle.kind === 'directory') await visit(handle, path + '/');
      else if (isWorkData(path)) paths.push(path);
    }
  }
  let dir;
  try { dir = await workDir(id, false); }
  catch (e) {
    if ((e as DOMException).name === 'NotFoundError') return [];
    throw e;
  }
  await visit(dir, '');
  return paths.sort();
}

export function hasWorkData(id: string) {
  return withSkillWork(id, async () => (await listWorkData(id)).length > 0);
}

// Capture app data and work files at the same point between worker commands.
export function captureCheckpoint(id: string, snapshot: () => Record<string, any>) {
  return withSkillWork(id, async () => {
    const data = JSON.parse(JSON.stringify(snapshot()));
    delete data.skill_work_files;
    const paths = await listWorkData(id);
    if (!paths.length) return data;
    const dir = await workDir(id, false);
    const files: WorkFile[] = [];
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (const path of paths) {
      const file = await (await workFile(dir, path, false)).getFile();
      files.push({ path, content: decoder.decode(await file.arrayBuffer()) });
    }
    data.skill_work_files = files;
    return data;
  });
}

export async function restoreWorkData(id: string, files: unknown): Promise<void> {
  if (files == null) return;
  if (!Array.isArray(files)) throw new Error('Daftar file kerja tidak valid.');
  const seen = new Set<string>();
  for (const file of files) {
    if (typeof file?.path !== 'string' || !isWorkData(file.path) || typeof file.content !== 'string'
        || seen.has(file.path.toLowerCase())) throw new Error('File kerja dalam backup tidak valid.');
    seen.add(file.path.toLowerCase());
  }
  if (!files.length) return;
  await withSkillWork(id, async () => {
    const dir = await workDir(id, true);
    for (const { path, content } of files) {
      const stream = await (await workFile(dir, path, true)).createWritable();
      try {
        await stream.write(content);
        await stream.close();
      } catch (e) {
        await stream.abort().catch(() => {});
        throw e;
      }
    }
  });
}
