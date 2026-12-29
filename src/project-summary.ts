import { isIlustrasiLine } from './state';

/** Shared by the dashboard's worker scan and the cache update after a save. */
export function projectSummary(data: any) {
  let totalLines = 0;
  let translatedLines = 0;
  const allowEmpty = !!data.disable_empty_line_validation;
  if (Array.isArray(data.lines)) {
    for (const line of data.lines) {
      if (isIlustrasiLine(line)) continue;
      totalLines++;
      if (line?.is_translated && (allowEmpty || String(line.trans_message || '').trim())) translatedLines++;
    }
  }
  return {
    name: data.projectName,
    updatedAt: data.updatedAt,
    fileCount: Array.isArray(data.imported_files) && data.imported_files.length
      ? data.imported_files.length
      : (Array.isArray(data.file_order) ? data.file_order.length : 0),
    lineCount: totalLines,
    totalLines,
    translatedLines,
    projectType: data.projectType,
    customParserId: data.custom_parser_id || null,
  };
}
