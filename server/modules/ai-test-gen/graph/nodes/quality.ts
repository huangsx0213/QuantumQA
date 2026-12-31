import type { TestGenState, QuestionLedgerEntry } from '../state';
import type { AgentObserver, SkillDefinition } from './types';
import type { AIProvider } from '../../infra/provider.ts';
import type { CoverageMatrix } from '../../../../../shared/contracts/index.ts';
import type { FinalTestCaseContract } from '../../../../../shared/recording/agent-contracts.ts';
import { upsertQuestion } from '../skills/question-ledger.ts';
import { mergeSignals } from '../../infra/provider.ts';
import { callLLMWithStructuredOutput, toSkillCallRecords } from './utils';
import { buildQualitySystemPrompt, buildQualityUserMessage } from '../prompts';
import { buildQualitySkills } from '../skills/skills.ts';
import { makeDraftCaseDetailQuery } from '../skills/data-skills.ts';
import { pipelineRepo } from '../../repository.ts';
import { createQualityOutputProfile, reconcileCoverageMatrix } from '../structured-output/quality.ts';
import { Log } from '../../../../shared/services/logger.ts';
import {
  requireMatchingHtmlKnowledgeRuntime,
  type ResolvedHtmlKnowledgeRuntime,
} from '../skills/html-knowledge.ts';
import { AGENT_NODE_TIMEOUT_MS } from '../timing.ts';

// ============================================================
// Node
// ============================================================
export interface QualityNodeOptions {
  provider: AIProvider;
  skills?: SkillDefinition[];
  observer?: AgentObserver;
  timeoutMs?: number;
  signal?: AbortSignal;
  htmlKnowledge?: ResolvedHtmlKnowledgeRuntime;
}

export function makeQualityNode(opts: QualityNodeOptions) {
  const { provider, observer, timeoutMs = AGENT_NODE_TIMEOUT_MS, signal } = opts;
  const agentName = 'quality_manager';

  return async (state: TestGenState): Promise<Partial<TestGenState>> => {
    const startTime = Date.now();
    const log = Log.for(agentName);
    const draftCount = (state.approvedDraftCases ?? state.draftTestCases ?? []).length;
    const fb = state.humanReviewFeedback ? `, feedback="${state.humanReviewFeedback.slice(0, 80)}"` : '';
    log.info(`ENTER ── ${draftCount} draft cases to review${fb}`);

    const htmlKnowledge = requireMatchingHtmlKnowledgeRuntime(
      state.projectId,
      state.htmlKnowledgeReference,
      opts.htmlKnowledge,
    );
// Build skills dynamically: pass runId for previous_batch_cases_query (D2 cross-batch check)
    // and currentBatch for requirement_detail_query fallback
    const baseSkills = opts.skills ?? buildQualitySkills(state.runId, state.projectId, state.currentBatch, htmlKnowledge);
    // B1 input-side: append draft_case_detail_query so Quality can pull a case's
    // full steps/preconditions text on demand instead of carrying it verbatim in
    // the user message (which would re-serialize the Designer's output).
    const draftCases = state.approvedDraftCases ?? state.draftTestCases ?? [];
    const skills: SkillDefinition[] = [...baseSkills, makeDraftCaseDetailQuery(draftCases as any)];
    log.kv('skills.available', skills.length);

    observer?.onStart?.(agentName);

    try {
      const override = pipelineRepo.getPromptOverride(state.projectId, agentName);
      const systemPrompt = buildQualitySystemPrompt(state, override?.custom_prompt ?? undefined);
const outputProfile = createQualityOutputProfile(draftCases as any);

      const messages = [
        { role: 'system' as const, content: systemPrompt },
        { role: 'user' as const, content: buildQualityUserMessage(state) },
      ];

      const nodeSignal = signal ? mergeSignals(signal, AbortSignal.timeout(timeoutMs)) : AbortSignal.timeout(timeoutMs);
      const { output: validated, usage, toolCallRecords } = await callLLMWithStructuredOutput(
        provider,
        messages,
        skills,
        outputProfile,
        {
          onStep: observer?.onStep,
          onThinking: observer?.onThinking,
          onToolCall: observer?.onToolCall,
        },
        agentName,
        { signal: nodeSignal, agentName, timeoutMs },
      );

      const computedCoverageMatrix = reconcileCoverageMatrix(
        (validated as any).coverageMatrix,
        validated.finalTestCases,
        (state.approvedConditions ?? state.testConditions ?? []) as any,
      );

      const latencyMs = Date.now() - startTime;
      const finalCount = validated.finalTestCases?.length ?? 0;
      const matrixRows = computedCoverageMatrix?.rows?.length ?? 0;
      const skillCallCount = toolCallRecords?.length ?? 0;
      const approvedCount = validated.finalTestCases?.filter((tc: any) => tc.status === 'approved').length ?? 0;
      const changedCount = validated.finalTestCases?.filter((tc: any) => tc.status === 'approved_with_changes').length ?? 0;
      const rejectedCount = validated.finalTestCases?.filter((tc: any) => tc.status === 'rejected').length ?? 0;
      observer?.onStep?.(agentName, 4, `Reviewed ${finalCount} cases (${approvedCount} approved, ${changedCount} changed, ${rejectedCount} rejected)`);
      const coverageSummary = {
        totalRequirements: state.currentBatch?.length ?? 0,
        totalConditions: (state.approvedConditions ?? state.testConditions ?? []).length,
        totalCases: finalCount,
        overallCoverage: computedCoverageMatrix?.summary
          ? Math.round(
              (computedCoverageMatrix.summary.coveredConditions /
                Math.max(1, computedCoverageMatrix.summary.totalConditions)) *
                100,
            )
          : 0,
      };
      log.success(`EXIT ── ${finalCount} final cases (approved=${approvedCount}, changed=${changedCount}, rejected=${rejectedCount})`);
      log.kv('coverage.rows', matrixRows);
      log.kv('coverage.summary', `${coverageSummary.totalRequirements} reqs / ${coverageSummary.totalConditions} conditions / ${coverageSummary.overallCoverage}% overall`);
      log.kv('skill.calls', skillCallCount);
      log.kv('tokens', usage.input + usage.output);
      log.kv('tokens.cached', usage.cached);
      log.kv('latency', `${latencyMs}ms`);
      observer?.onComplete?.(agentName, usage, latencyMs, messages, {
        ...validated,
        coverageMatrix: computedCoverageMatrix,
      });

      // §8.3：将质量环节 emit_review.openQuestions 写入 questionLedger。
      // 经由 upsertQuestion 走幂等/状态保持/内容实质变化重开状态机（questionId + contentHash + resumeId 幂等键），
      // 由服务端确定性代码重判；quality 只能提新 open，不得改旧疑问状态。
      let questionLedger: QuestionLedgerEntry[] = state.questionLedger ?? [];
      for (const rec of toolCallRecords ?? []) {
        if (rec.name !== 'emit_review') continue;
        if (!rec.input || typeof rec.input !== 'object') continue;
        const openQuestions = Array.isArray((rec.input as any).openQuestions)
          ? (rec.input as any).openQuestions
          : [];
        for (const q of openQuestions) {
          if (!q || typeof q !== 'object') continue;
          const questionId = String(q.questionId ?? '').trim();
          if (!questionId) continue;
          questionLedger = upsertQuestion(questionLedger, {
            questionId,
            contentHash: String(q.contentHash ?? ''),
            status: 'open',
            askedBy: 'quality',
            resumeId: state.runId,
            relatedRequirementId: q.relatedRequirementId ? String(q.relatedRequirementId) : undefined,
            relatedCaseId: q.relatedCaseId ? String(q.relatedCaseId) : undefined,
          });
        }
      }

      return {
        finalTestCases: validated.finalTestCases as FinalTestCaseContract[],
        coverageMatrix: computedCoverageMatrix,
        skillCalls: toSkillCallRecords(agentName, toolCallRecords),
        phase: 'final-review' as const,
        questionLedger,
      };
    } catch (err: any) {
      observer?.onError?.(agentName, err);
      throw err;
    }
  };
}
