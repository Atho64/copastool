// @module harness-types.ts: shared data model for the translation harness,
// custom skills, and MCP bridge. Pure types/factories (no DOM or state imports).

export type HarnessMode = 'H' | 'A' | 'B' | 'C';
export type HarnessStage = 'idle' | 'explore' | 'conventions' | 'translate' | 'review' | 'done';
export type HarnessStatus =
  | 'idle'
  | 'running'
  | 'waiting_conventions'
  | 'waiting_checkpoint'
  | 'waiting_review'
  | 'waiting_gate'
  | 'paused'
  | 'completed'
  | 'error';

export type HarnessActor = 'user' | 'auto' | 'mcp' | 'skill' | 'system';

export type HarnessGateType =
  | 'conventions'
  | 'checkpoint'
  | 'paste'
  | 'batch_approval'
  | 'validation'
  | 'skill_tool'
  | 'review'
  | 'mcp_approval'
  | 'question'
  | 'notice';

export type HarnessGateStatus = 'pending' | 'resolved' | 'rejected' | 'cancelled' | 'expired';

export interface HarnessConfig {
  waveSize: number;
  batchSize: number;
  exploreChunkLines: number;
  reviewChunkLines: number;
  maxValidationRetries: number;
  /** auto = API when a key exists, otherwise copy-paste gate. */
  aiPath: 'auto' | 'api' | 'paste';
}

export interface ProposedTerm {
  source: string;
  target: string;
  type: string;
  desc?: string;
  note?: string;
}

export interface VoicePreviewItem {
  line_num?: number | null;
  speaker?: string;
  source: string;
  proposed: string;
  note?: string;
}

export interface HarnessConventions {
  storySummary: string;
  styleGuide: string;
  honorificPolicy: string;
  pronounPolicy: string;
  sfxPolicy: string;
  terms: ProposedTerm[];
  voicePreview: VoicePreviewItem[];
  openQuestions: string[];
}

export interface HarnessQuestion {
  id: string;
  line_num?: number | null;
  speaker?: string;
  kind?: string;
  question: string;
  options?: string[];
  sample?: string;
  answer?: string;
  status: 'pending' | 'answered' | 'dismissed';
  createdAt: number;
  wave?: number;
}

export type ReviewCategory = 'A' | 'B' | 'C' | 'D';

export interface ReviewFinding {
  id: string;
  line_num: number;
  category: ReviewCategory;
  severity?: number;
  issue: string;
  source?: string;
  old_translation?: string;
  suggestion?: string;
  source_evidence?: string;
  status: 'pending' | 'applied' | 'rejected' | 'deferred';
  wave?: number;
  createdAt: number;
}

export interface NeedsReviewItem {
  id: string;
  line_num?: number | null;
  kind: string;
  detail: string;
  data?: unknown;
  wave?: number;
  createdAt: number;
  resolved?: boolean;
}

export interface DecisionLogEntry {
  id: string;
  ts: number;
  actor: HarnessActor;
  type: string;
  summary: string;
  detail?: string;
  data?: unknown;
}

export interface HarnessGate {
  id: string;
  type: HarnessGateType;
  title: string;
  description?: string;
  payload: unknown;
  status: HarnessGateStatus;
  createdAt: number;
  resolvedAt?: number;
  decision?: unknown;
  /** True for awaited in-memory gates (paste/batch/skill/validation); false for
   *  persistent gates (conventions/checkpoint) that survive reload. */
  ephemeral?: boolean;
}

export interface CompletedWave {
  index: number;
  mode: HarnessMode;
  fromLine: number;
  toLine: number;
  lineCount: number;
  completedAt: number;
  translatedCount: number;
  humanLockedCount: number;
  reviewApplied: number;
  reviewRejected: number;
  needsReviewCount: number;
}

export interface ExploreCharacter {
  source: string;
  romaji?: string;
  aliases?: string[];
  gender?: string;
  voice?: string;
  true_identity?: string;
}

export interface ExploreStyle {
  tone?: string;
  register?: string;
  honorifics?: string;
  sfx?: string;
  pronouns?: Array<{ from?: string; to?: string; form?: string }>;
}

export interface ExploreChunkResult {
  index: number;
  fromLine: number;
  toLine: number;
  lineCount: number;
  summary: string;
  characters: ExploreCharacter[];
  terms: ProposedTerm[];
  style: ExploreStyle;
  voicePreview: VoicePreviewItem[];
  questions: HarnessQuestion[];
  uncertain: Array<{ line_num?: number | null; reason: string }>;
  callbacks: Array<{ from_line?: number; to_line?: number; note?: string }>;
}

export interface HarnessExceptions {
  /** Line numbers allowed to keep kana/kanji (e.g. intentional honorific/term). */
  allowKanaKanjiOnLines?: number[];
  /** Substrings allowed to retain Japanese characters anywhere. */
  allowTerms?: string[];
  /** Extra control tags/placeholders allowed per line number (or '*'). */
  tagExceptions?: Record<string, string[]>;
}

export interface HarnessState {
  version: 1;
  mode: HarnessMode;
  status: HarnessStatus;
  stage: HarnessStage;
  config: HarnessConfig;
  currentWave: number;
  totalWaves: number;
  completedWaves: CompletedWave[];
  exploreChunks: ExploreChunkResult[];
  conventions: HarnessConventions | null;
  conventionsStatus: 'none' | 'pending' | 'approved';
  conventionsApprovedBy?: string;
  conventionsApprovedAt?: number;
  gates: HarnessGate[];
  decisionLog: DecisionLogEntry[];
  questions: HarnessQuestion[];
  pendingWaveTerms: ProposedTerm[];
  reviewFindings: ReviewFinding[];
  needsReview: NeedsReviewItem[];
  skillToolApprovals: Record<string, 'approved'>;
  /** undefined = belum pernah diatur untuk proyek ini (default semua skill aktif). */
  enabledSkills?: string[];
  exceptions: HarnessExceptions;
  lastError?: string | null;
  startedAt?: number | null;
  updatedAt: number;
}

export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {
  waveSize: 1500,
  batchSize: 100,
  exploreChunkLines: 500,
  reviewChunkLines: 100,
  maxValidationRetries: 2,
  aiPath: 'auto',
};

export function createEmptyHarnessState(): HarnessState {
  return {
    version: 1,
    mode: 'H',
    status: 'idle',
    stage: 'idle',
    config: { ...DEFAULT_HARNESS_CONFIG },
    currentWave: 0,
    totalWaves: 0,
    completedWaves: [],
    exploreChunks: [],
    conventions: null,
    conventionsStatus: 'none',
    gates: [],
    decisionLog: [],
    questions: [],
    pendingWaveTerms: [],
    reviewFindings: [],
    needsReview: [],
    skillToolApprovals: {},
    exceptions: {},
    lastError: null,
    startedAt: null,
    updatedAt: Date.now(),
  };
}
