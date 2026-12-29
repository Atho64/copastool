import { state } from './state';
import { chatCompletionText, describeModelFallback } from './ai-client';
import { isAdvisorEnabled } from './model-roles';
import { computeAdvisorUpdates, runAdvisorReview } from './advisor-review';
import { applyAdvisorBatch, readAdvisorContext, runAdvisorPreflight } from './copas-skill-runtime';
import { gateMutation } from './agent-review';
import { prepareMutation } from './agent-mutations';
import { beginPlanActivity } from './agent-plan';

export async function reviewProjectWave(
  lineNums: number[],
  options: { isCancelled: () => boolean; onProgress?: (message: string) => void; scope?: string },
): Promise<string> {
  if (!isAdvisorEnabled()) return 'Review model kedua nonaktif. Atur profil Review di Pengaturan API.';
  const projectId = state.currentProjectId;
  if (!projectId) return 'Buka proyek sebelum menjalankan review.';
  const isCancelled = () => options.isCancelled() || state.currentProjectId !== projectId;
  const nums = [...new Set(lineNums)].filter(num => {
    const line = state.lineByNum.get(num);
    return line?.trans_message && !line.human_locked && !line._hidden;
  });
  if (!nums.length) return 'Tidak ada baris terjemahan yang bisa direview.';
  const { mode, styleGuide } = await readAdvisorContext(projectId);
  const nonblocking = mode !== 'H' && mode !== 'B';
  const finish = beginPlanActivity('Review model kedua');
  let reviewed = 0;
  let findings = 0;
  let rejected = 0;
  let applied = 0;
  let deferred = 0;
  try {
    const chunkSize = 120;
    for (let start = 0; start < nums.length; start += chunkSize) {
      if (isCancelled()) break;
      options.onProgress?.(`Review model kedua: baris ${start + 1}–${Math.min(start + chunkSize, nums.length)} dari ${nums.length}.`);
      const result = await runAdvisorReview({
        changedLines: nums.slice(start, start + chunkSize),
        styleGuide: styleGuide || state.aiCheckLocalizationNotes,
        nonblocking,
        isCancelled,
        complete: prompt => chatCompletionText(prompt, {
          role: 'review', scope: options.scope || 'chat', isCancelled, rateLimited: true,
          onFallback: info => options.onProgress?.(describeModelFallback(info)),
        }),
        reviewPre: rows => runAdvisorPreflight(projectId, rows, isCancelled),
        onApply: async selected => {
          const { updates } = computeAdvisorUpdates(selected);
          const plan = prepareMutation(updates, row => row.num, row => ({ trans_message: row.newText }));
          const cancelled = () => isCancelled() || plan.projectChanged();
          if (!await gateMutation('Review model kedua', plan.items, { isCancelled: cancelled, onUpdate: options.onProgress })) return false;
          const count = await applyAdvisorBatch(projectId, plan.ready(), cancelled);
          applied += count;
          return count > 0;
        },
      });
      reviewed += result.reviewedLines.length;
      findings += result.findings.length;
      rejected += result.rejected.length;
      if (result.status === 'cancelled') break;
      if (result.status === 'deferred') deferred += result.findings.length;
    }
    if (isCancelled()) {
      finish('failed', 'Dibatalkan');
      return `Review dibatalkan. ${applied} baris sudah diperbaiki.`;
    }
    const summary = `${reviewed} baris, ${findings} temuan lolos, ${rejected} dibuang${applied ? `, ${applied} baris diperbaiki` : ''}${deferred ? `, ${deferred} ditunda` : ''}`;
    finish('done', summary);
    return `Review model kedua: ${summary}.${nonblocking && findings ? ' Temuan masuk Perlu ditinjau.' : ''}`;
  } catch (error) {
    finish('failed', error instanceof Error ? error.message : String(error));
    throw error;
  }
}
