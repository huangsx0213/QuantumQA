import { Annotation } from '@langchain/langgraph';
import type {
  PipelineBusinessFlowBlueprint,
} from '../../../../shared/contracts/index.ts';
import type {
  TestConditionContract,
  DraftTestCaseContract,
  FinalTestCaseContract,
  CoverageMatrixContract,
} from '../../../../shared/recording/agent-contracts.ts';
import type { HtmlKnowledgeReference } from '../html-knowledge/types.ts';

export interface BatchContext {
  currentBatch: number;
  totalBatches: number;
  processedCount: number;
}

/**
 * A requirement record (story or AC) within the current batch. Mirrors the
 * shape produced by `buildBatchInputState` in orchestrator.ts — including
 * `isFlow`, `description`, and nested `acceptanceCriteria` so prompt builders
 * and nodes can access them without per-access casts.
 */
export interface BatchRequirement {
  id: string;
  title: string;
  level: string;
  parentId: string;
  description?: string;
  isFlow?: boolean;
  acceptanceCriteria?: BatchAcceptanceCriteria[];
}

export interface BatchAcceptanceCriteria {
  id: string;
  title: string;
  description?: string;
  flowType?: string;
  relatedRequirementIds?: string[];
}

export interface SkillCallRecord {
  agent: string;
  skillName: string;
  input: unknown;
  output: unknown;
  latencyMs: number;
  timestamp: number;
}

/** skillCalls channel 的最大条数（有界 reducer，防止 checkpoint 无限增长）。 */
const MAX_SKILL_CALL_RECORDS = 200;

export type Phase =
  | 'init'
  | 'preparation'
  | 'analysis'
  | 'review-conditions'
  | 'design'
  | 'review-draft'
  | 'quality'
  | 'final-review'
  | 'complete';

export const CHECKPOINT_BY_PHASE: Readonly<Record<string, number>> = {
  'review-conditions': 1,
  'review-draft': 2,
  'final-review': 3,
};

export const PHASE_BY_CHECKPOINT: Readonly<Record<number, Phase>> = {
  1: 'review-conditions',
  2: 'review-draft',
  3: 'final-review',
};

export const AGENT_NAME_BY_CHECKPOINT: Readonly<Record<number, string>> = {
  1: 'test_analyst',
  2: 'test_designer',
  3: 'quality_manager',
};

// L1 index layer: Epic-level global summary (replaces injecting requirement-level globalRequirementIndex into the prompt)
export interface GlobalEpicEntryChild {
  id: string;
  title: string;
  level: string;       // 'story' | 'ac'
  isFlow: boolean;
  // Nested ACs for story-level children (undefined for AC-level children).
  // Populated so the prompt can list story + AC titles/ids without a tool call.
  acs?: GlobalEpicEntryChild[];
}

export interface GlobalEpicEntry {
  epicId: string;
  title: string;
  requirementCount: number;
  storyCount: number;
  nonFlowAcCount: number;
  flowAcCount: number;
  flowCount: number;          // flow story count (subset of storyCount)
  statusBreakdown: Record<string, number>;
  children: GlobalEpicEntryChild[];   // direct children (stories + standalone ACs)
}

// L2 association layer: cross-epic dependency summary (precomputed by the preparation node, containing only entries relevant to the current batch)
export interface CrossEpicDependency {
  fromRequirementId: string;       // Requirement within the current batch
  toRequirementId: string;         // Cross-epic target requirement
  toEpicId: string;
  toEpicTitle: string;
  toRequirementTitle: string;
  relationType: 'depends-on' | 'depended-by' | 'sibling-in-other-epic' | 'referenced-by' | 'references';
}

// L2 association layer: coverage summary of completed batches (grouped by requirementId, replaces accumulating full condition text)
export interface PreviousBatchCoverageSummary {
  requirementId: string;
  conditionCount: number;
  categories: string[];
  techniques: string[];
  // Case-level cross-batch dedup view: only keeps counts by testLevel to avoid accumulating title lists.
  // Call previous_batch_cases_query when the LLM needs specific titles.
  caseCountByLevel: { component: number; integration: number };
}

/**
 * §8 疑问生命周期条目。questionId + contentHash 幂等键；
 * 状态机：open → deferred / answered / rejected / expired / auto_closed；
 * reopenCount ≤ 10，仅审核者动作迁移。
 */
export interface QuestionLedgerEntry {
  questionId: string;
  contentHash: string;
  status: 'open' | 'deferred' | 'answered' | 'rejected' | 'expired' | 'auto_closed';
  askedBy: 'user' | 'quality' | 'analyst' | 'designer';
  askedAt: number;
  updatedAt: number;
  reopenCount: number;
  resumeId: string;
  relatedRequirementId?: string;
  relatedCaseId?: string;
}

export const TestGenStateAnnotation = Annotation.Root({
  // === Run Identity ===
  projectId: Annotation<string>,
  runId: Annotation<string>,
  mode: Annotation<'auto' | 'interactive'>,

  // === Batch Context ===
  requirementIds: Annotation<string[]>,
  epic: Annotation<{ id: string; title: string; description: string } | undefined>,
  currentBatch: Annotation<BatchRequirement[]>,
  batchContext: Annotation<BatchContext>,
  projectContext: Annotation<{ name: string; pages: { name: string }[]; endpoints: { name: string; method: string }[] }>,
  businessFlowBlueprints: Annotation<PipelineBusinessFlowBlueprint[] | undefined>,
  htmlKnowledgeReference: Annotation<HtmlKnowledgeReference | undefined>,

  // === Global Statistics (shared across all batches) ===
  globalStats: Annotation<{ totalRequirements: number; totalEpics: number; totalFlows: number } | undefined>,

  // === L1 Index Layer: Epic-level Global Summary (replaces injecting requirement-level list into the prompt) ===
  globalEpicIndex: Annotation<GlobalEpicEntry[] | undefined>,

  // === L2 Association Layer: Cross-epic Dependency Summary (precomputed by the preparation node) ===
  crossEpicDependencies: Annotation<CrossEpicDependency[] | undefined>,

  // === L2 Association Layer: Completed Batch Coverage Summary (grouped by requirementId, replaces accumulating full condition text) ===
  previousBatchCoverageSummary: Annotation<PreviousBatchCoverageSummary[] | undefined>,

  // === L2 Association Layer: Flow Blueprints Relevant to the Current Batch (written after preparation node filtering) ===
  relevantFlowBlueprints: Annotation<PipelineBusinessFlowBlueprint[] | undefined>,

  

  // === Test Analyst Outputs ===
  requirementAnalysis: Annotation<{ overallApproach: string; riskAssessmentSummary: string } | undefined>,
  testConditions: Annotation<TestConditionContract[] | undefined>,
  approvedConditions: Annotation<TestConditionContract[] | undefined>,

  // === Test Designer Outputs ===
  draftTestCases: Annotation<DraftTestCaseContract[] | undefined>,
  approvedDraftCases: Annotation<DraftTestCaseContract[] | undefined>,

  // === Quality Manager Outputs ===
  finalTestCases: Annotation<FinalTestCaseContract[] | undefined>,
  coverageMatrix: Annotation<CoverageMatrixContract | undefined>,
  qualityGaps: Annotation<boolean | undefined>,

  // === Generation Mode ===
  generationMode: Annotation<'component' | 'flow' | 'mixed'>,
  selectedFlowIds: Annotation<string[]>,

  // === Pre-built Analyst User Prompt JSON ===
  analystInput: Annotation<Record<string, unknown> | undefined>,

  // === Review Feedback ===
  humanReviewFeedback: Annotation<string>,
  emptyOutputRetried: Annotation<{ analyst?: boolean; designer?: boolean } | undefined>,

// === Skill Call Records ===
  // 有界 reducer：仅保留最近 MAX_SKILL_CALL_RECORDS 条，避免跨批次长 run 使
  // checkpoint 无限膨胀（真值另存于 agent_logs.tool_history）。
  skillCalls: Annotation<SkillCallRecord[]>({
    reducer: (current, update) => {
      const merged = [...current, ...update];
      return merged.length > MAX_SKILL_CALL_RECORDS ? merged.slice(-MAX_SKILL_CALL_RECORDS) : merged;
    },
    default: () => [],
  }),

  // === Phase Tracking ===
  phase: Annotation<Phase>,

  // === Question Ledger (§8 疑问生命周期) ===
  // 每条疑问：questionId + contentHash 幂等键，状态机 open→deferred/answered/rejected/expired/auto_closed，
  // reopenCount ≤ 10。仅审核者动作迁移；quality 的 emit_review.openQuestions 只能提新 open（askedBy:'quality'），
  // 不得改旧疑问状态。由 emit/质量环节写入，状态机在服务端确定性代码中重判。
  questionLedger: Annotation<QuestionLedgerEntry[]>({
    reducer: (current, update) => {
      const byId = new Map<string, QuestionLedgerEntry>();
      for (const e of [...current, ...update]) {
        byId.set(e.questionId, e);
      }
      return [...byId.values()];
    },
    default: () => [],
  }),
});

export type TestGenState = typeof TestGenStateAnnotation.State;
