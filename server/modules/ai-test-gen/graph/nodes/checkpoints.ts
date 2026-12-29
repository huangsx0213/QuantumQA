import { Command, interrupt } from '@langchain/langgraph';
import { PHASE_BY_CHECKPOINT } from '../state';
import type { TestGenState, Phase } from '../state';
import { Log } from '../../../../shared/services/logger.ts';
import { summarizeQualityOutputs } from 'shared/recording/test-gen-results.ts';

interface CheckpointInterruptPayload {
  checkpointNumber: number;
  phase: Phase;
  conditions?: unknown[];
  analysis?: unknown;
  cases?: unknown[];
  matrix?: unknown;
}

const NEXT_AGENT: Record<number, string> = {
  1: 'designer',
  2: 'quality',
  3: 'complete',
};

const RETURN_AGENT: Record<number, string> = {
  1: 'analyst',
  2: 'designer',
  3: 'quality',
};

type CheckpointResponse = {
  conditions?: unknown[];
  cases?: unknown[];
  analysis?: unknown;
  matrix?: unknown;
  feedback?: string;
  retry?: boolean;
};

export function makeCheckpoint(checkpointNum: number) {
  return (state: TestGenState): Command => {
    const log = Log.for(`checkpoint_${checkpointNum}`);
    const phase = PHASE_BY_CHECKPOINT[checkpointNum] ?? `checkpoint_${checkpointNum}` as Phase;

    if (state.mode === 'auto') {
      if (checkpointNum === 1 || checkpointNum === 2) {
        const isAnalysis = checkpointNum === 1;
        const agent = isAnalysis ? 'analyst' : 'designer';
        const count = isAnalysis ? state.testConditions?.length : state.draftTestCases?.length;
        const artifact = isAnalysis ? 'test conditions' : 'draft test cases';
        if (!count) {
          if (state.emptyOutputRetried?.[agent]) {
            throw new Error(`Auto checkpoint ${checkpointNum}: ${agent} generated no ${artifact} after retry`);
          }
          log.warn(`No ${artifact} generated. Retrying ${agent} once`);
          return new Command({
            goto: agent,
            update: {
              emptyOutputRetried: { ...state.emptyOutputRetried, [agent]: true },
              humanReviewFeedback: `Auto-gate: generate at least one ${isAnalysis ? 'test condition' : 'draft test case'}.`,
            },
          });
        }
      }
      if (checkpointNum === 1) {
        const conditions = state.testConditions ?? [];
        log.info(`AUTO mode ── auto-pass ✓ (${conditions.length} conditions)`);
        return new Command({
          goto: NEXT_AGENT[checkpointNum],
          update: {
            approvedConditions: conditions,
            humanReviewFeedback: '',
            phase: 'design' as Phase,
          },
        });
      }

      if (checkpointNum === 2) {
        const draftCases = state.draftTestCases ?? [];
        log.info(`AUTO mode ── auto-pass ✓ (${draftCases.length} draft cases)`);
        return new Command({
          goto: NEXT_AGENT[checkpointNum],
          update: {
            approvedDraftCases: draftCases,
            humanReviewFeedback: '',
            phase: 'quality' as Phase,
          },
        });
      }

      const totalBatches = state.batchContext?.totalBatches ?? 1;
      const { stats } = summarizeQualityOutputs([state], totalBatches);
      if (stats.batchesWithGaps > 0) {
        log.warn(`Quality gaps: ${stats.totalCases} exportable, ${stats.rejectedCount} rejected, ${stats.missingCount} missing conditions`);
      }
      return new Command({
        goto: NEXT_AGENT[checkpointNum],
        update: { phase: 'complete' as Phase, qualityGaps: stats.batchesWithGaps > 0 },
      });
    }

    // Interactive mode: interrupt and wait for review
    const payload: CheckpointInterruptPayload = { checkpointNumber: checkpointNum, phase };

    switch (checkpointNum) {
      case 1: {
        const tcCount = state.testConditions?.length ?? 0;
        log.info(`ENTER ── ${tcCount} conditions awaiting review`);
        payload.conditions = state.testConditions;
        payload.analysis = state.requirementAnalysis;
        break;
      }
      case 2: {
        const draftCount = state.draftTestCases?.length ?? 0;
        log.info(`ENTER ── ${draftCount} draft cases awaiting review`);
        payload.cases = state.draftTestCases;
        break;
      }
      case 3: {
        const finalCount = state.finalTestCases?.length ?? 0;
        log.info(`ENTER ── ${finalCount} final cases awaiting review`);
        payload.cases = state.finalTestCases;
        payload.matrix = state.coverageMatrix;
        break;
      }
    }

    const response = interrupt<CheckpointResponse>(payload);

    if (response?.retry) {
      log.info(`Retry requested ── returning to ${RETURN_AGENT[checkpointNum]}`);
      return new Command({
        goto: RETURN_AGENT[checkpointNum],
        update: { humanReviewFeedback: response.feedback ?? '' },
      });
    }

    // Approve
    switch (checkpointNum) {
      case 1: {
        const approved = response?.conditions?.length ?? state.testConditions?.length ?? 0;
        log.success(`EXIT ── ${approved} conditions approved`);
        return new Command({
          goto: NEXT_AGENT[checkpointNum],
          update: {
            approvedConditions: (response?.conditions ?? state.testConditions ?? []) as any,
            humanReviewFeedback: response?.feedback ?? '',
            phase: 'design' as Phase,
          },
        });
      }
      case 2: {
        const approved = response?.cases?.length ?? state.draftTestCases?.length ?? 0;
        log.success(`EXIT ── ${approved} draft cases approved`);
        return new Command({
          goto: NEXT_AGENT[checkpointNum],
          update: {
            approvedDraftCases: (response?.cases ?? state.draftTestCases ?? []) as any,
            humanReviewFeedback: response?.feedback ?? '',
            phase: 'quality' as Phase,
          },
        });
      }
      case 3: {
        const totalBatches = state.batchContext?.totalBatches ?? 1;
        const { stats } = summarizeQualityOutputs([state], totalBatches);
        log.success(`EXIT ── test generation complete (qualityGaps=${stats.batchesWithGaps > 0})`);
        return new Command({
          goto: NEXT_AGENT[checkpointNum],
          update: {
            finalTestCases: (response?.cases ?? state.finalTestCases ?? []) as any,
            coverageMatrix: (response?.matrix ?? state.coverageMatrix) as any,
            humanReviewFeedback: response?.feedback ?? '',
            qualityGaps: stats.batchesWithGaps > 0,
          },
        });
      }
      default:
        return new Command({ goto: NEXT_AGENT[checkpointNum] });
    }
  };
}
