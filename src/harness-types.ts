// @module harness-types.ts: project-scoped workflow state shared by chat
// skills, approvals, decision log, and MCP tools. Persisted as `project.harness`.

export type HarnessActor = 'user' | 'auto' | 'mcp' | 'skill' | 'system' | 'agent';

export interface DecisionLogEntry {
  id: string;
  ts: number;
  actor: HarnessActor;
  type: string;
  summary: string;
  detail?: string;
  data?: unknown;
}

export interface NeedsReviewItem {
  id: string;
  line_num?: number | null;
  kind: string;
  detail: string;
  data?: unknown;
  createdAt: number;
  resolved?: boolean;
}

export interface HarnessExceptions {
  /** Line numbers allowed to keep kana/kanji (for example intentional honorifics). */
  allowKanaKanjiOnLines?: number[];
  /** Substrings allowed to retain Japanese characters anywhere. */
  allowTerms?: string[];
  /** Extra control tags/placeholders allowed per line number (or '*'). */
  tagExceptions?: Record<string, string[]>;
}

export interface HarnessState {
  version: 2;
  decisionLog: DecisionLogEntry[];
  needsReview: NeedsReviewItem[];
  skillToolApprovals: Record<string, 'approved'>;
  /** undefined = legacy default (all installed skills enabled). */
  enabledSkills?: string[];
  /** Explicit per-project disables, preferred over enabledSkills. */
  disabledSkills: string[];
  exceptions: HarnessExceptions;
  updatedAt: number;
}

export function createEmptyHarnessState(): HarnessState {
  return {
    version: 2,
    decisionLog: [],
    needsReview: [],
    skillToolApprovals: {},
    disabledSkills: [],
    exceptions: {},
    updatedAt: Date.now(),
  };
}
