// A Python invocation exports project.copas even for read-only commands.
// Keep its export, execution and import together with all other workdir access.
const tails = new Map<string, Promise<void>>();

export async function withSkillWork<T>(projectId: string, task: () => Promise<T>): Promise<T> {
  const key = projectId.toLowerCase();
  const previous = tails.get(key);
  let release!: () => void;
  const tail = new Promise<void>(resolve => { release = resolve; });
  tails.set(key, tail);
  try {
    await previous;
    return await task();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}
