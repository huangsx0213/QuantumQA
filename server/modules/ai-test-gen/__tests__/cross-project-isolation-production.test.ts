// @vitest-environment node
/**
 * 跨项目隔离生产调用链回归测试（Comment 1：loadCoverageFromLogs projectId 参数）。
 *
 * 驱动真实 Orchestrator.start / retry / continueRemainingBatches 调用链，
 * 验证被引用历史 run 及 retry/continue 路径中 loadCoverageFromLogs 传入 projectId
 * 后，他项目条目被过滤，本项目条目正常载入。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const OWN_PROJECT = 'project-own';
const FOREIGN_PROJECT = 'project-foreign';
const FOREIGN_SECRET = 'FOREIGN_PROJECT_PRIVATE_DETAILS';

const mockRequirementRepo = vi.hoisted(() => ({
  listByProject: vi.fn(),
}));

const mockPipelineRepo = vi.hoisted(() => ({
  getPromptOverride: vi.fn(),
  getRun: vi.fn(),
  getFailedRun: vi.fn(),
  getRunState: vi.fn(() => null),
  getAgentLogs: vi.fn((_runId: string, _agent?: string) => []),
  getProviderConfigByName: vi.fn(() => undefined),
  getActiveProviderConfig: vi.fn(() => undefined),
  updateModelInfo: vi.fn(),
  updateBatchCount: vi.fn(),
  updateCurrentBatch: vi.fn(),
  updateThreadId: vi.fn(),
  setRunWaiting: vi.fn(),
  setRunRunning: vi.fn(),
  markRunCompleted: vi.fn(),
  markRunFailed: vi.fn(),
  updateRunState: vi.fn(),
  insertAuditLog: vi.fn(),
  getLatestQualityOutputs: vi.fn(() => []),
  getWaitingRuns: vi.fn(() => []),
  getRunningRuns: vi.fn(() => []),
  touchRun: vi.fn(),
  updateAgentLogOutput: vi.fn((_runId: string, _agent: string, _output: any, _batch?: number) => true),
  saveAgentLog: vi.fn(),
  getCacheStore: vi.fn(() => ({
    getCache: vi.fn(), setCache: vi.fn(),
    invalidateByPromptVersion: vi.fn(), invalidateAll: vi.fn(),
  })),
  getMonthlyTokenUsage: vi.fn(() => 0),
  getAccumulatedTokenUsage: vi.fn(() => ({ prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, latency_ms: 0 })),
  createRun: vi.fn(),
  listRunsByProject: vi.fn(() => []),
  getActiveRun: vi.fn(() => null),
  getRunInfo: vi.fn(() => null),
  getAuditLogs: vi.fn(() => []),
  updatePhase: vi.fn(),
  saveThinkingData: vi.fn(),
  getThinkingData: vi.fn(() => null),
  getRunWithThreadId: vi.fn(),
}));

vi.mock('../../requirements/repository.ts', () => ({
  requirementRepo: mockRequirementRepo,
}));

vi.mock('../repository.ts', () => ({
  pipelineRepo: mockPipelineRepo,
  decryptApiKey: vi.fn((key: string) => key),
}));

vi.mock('../../../shared/db/client.ts', () => ({
  db: {
    prepare: vi.fn(() => {
      const stmt: any = { run: vi.fn(), get: vi.fn(), all: vi.fn(() => []) };
      stmt.run = vi.fn(() => stmt);
      return stmt;
    }),
  },
}));

import { Orchestrator } from '../orchestrator.ts';
import { SSEGateway } from '../sse-gateway.ts';
import { RunCacheRegistry } from '../run-cache-registry.ts';
import type { ContextBuilder, RunContext } from '../context.ts';
import type { BatchInput } from '../session.ts';
import { CoverageIndex } from '../coverage-index.ts';
import { makeQualityNode } from '../graph/nodes/quality.ts';
import { emitReviewSkill } from '../graph/skills/emit-review-skill.ts';
import { mergeQuestionLedgers, transitionQuestion, upsertQuestion } from '../graph/skills/question-ledger.ts';
import type { AIProvider, ChatMessage, StreamChunk } from '../infra/provider.ts';
import type { ToolCallRecord } from '../graph/nodes/types.ts';
import type { QuestionLedgerEntry } from '../graph/state.ts';

function ownRequirements() {
  return [
    { id: 'epic-own', projectId: OWN_PROJECT, title: 'Own epic', description: '', level: 'epic', status: 'APPROVED', position: 0, parentId: null, isFlow: false, relatedRequirementIds: [] },
    { id: 'story-own', projectId: OWN_PROJECT, title: 'Own story', description: 'Own details', level: 'story', status: 'APPROVED', position: 1, parentId: 'epic-own', isFlow: false, relatedRequirementIds: [] },
    { id: 'ac-own', projectId: OWN_PROJECT, title: 'Own AC', description: 'Given ... When ... Then ...', level: 'ac', status: 'APPROVED', position: 2, parentId: 'story-own', isFlow: false, relatedRequirementIds: [] },
  ] as any[];
}

function foreignRequirements() {
  return [
    { id: 'story-foreign', projectId: FOREIGN_PROJECT, title: FOREIGN_SECRET, description: FOREIGN_SECRET, level: 'story', status: 'APPROVED', position: 0, parentId: 'epic-foreign', isFlow: false, relatedRequirementIds: [] },
  ] as any[];
}

function multiBatchRequirements() {
  return [1, 2, 3].flatMap((batch) => [
    { id: `epic-${batch}`, projectId: OWN_PROJECT, title: `Epic ${batch}`, description: '', level: 'epic', status: 'APPROVED', position: batch * 2, parentId: null, isFlow: false, relatedRequirementIds: [] },
    { id: batch === 1 ? 'story-own' : `story-own-${batch}`, projectId: OWN_PROJECT, title: `Story ${batch}`, description: '', level: 'story', status: 'APPROVED', position: batch * 2 + 1, parentId: `epic-${batch}`, isFlow: false, relatedRequirementIds: [] },
  ]);
}

function makeContext(captured: { batchInputs: BatchInput[]; coverage: CoverageIndex[] }): RunContext {
  const sendEvent = vi.fn();
  return {
    scope: {
      sendEvent,
      setBatch: vi.fn(),
      flushAndPersistThinking: vi.fn(),
      markFailed: vi.fn(),
      markComplete: vi.fn(),
      get currentBatch() { return 0; },
    },
    sendEvent,
    isAborted: () => true,
    releaseSlot: vi.fn(),
    session: {
      startBatch: vi.fn(async (batch: BatchInput) => ({
        type: 'complete',
        result: { batchIndex: batch.batchIndex, cases: [], tokenUsage: { input: 0, output: 0, total: 0 }, lastState: {} },
      })),
    },
  } as unknown as RunContext;
}

function makeQuestionProvider(records: ToolCallRecord[]): AIProvider {
  return {
    kind: 'mock',
    async *streamChat(_messages: ChatMessage[], _options: any): AsyncGenerator<StreamChunk> {
      for (const record of records) {
        yield { type: 'tool_call_start', toolCall: { id: record.name, name: record.name, args: {} } };
        yield { type: 'tool_call_end', content: JSON.stringify(record.output), toolCall: { id: record.name, name: record.name, args: JSON.stringify(record.input) } };
      }
      yield { type: 'done', finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0 } };
    },
  };
}

function reviewRecord(openQuestions: unknown[]): ToolCallRecord {
  return {
    name: 'emit_review',
    input: { caseId: 'TC-1', status: 'approved', reviewSummary: 'ok', changeLog: [], openQuestions },
    output: { ack: true },
    latencyMs: 1,
  };
}

function questionNode(records: ToolCallRecord[]) {
  return makeQualityNode({
    provider: makeQuestionProvider(records),
    observer: {
      onStep: vi.fn(), onToolCall: vi.fn(), onComplete: vi.fn(), onError: vi.fn(),
    },
    skills: [emitReviewSkill],
  });
}

function questionState(questionLedger: QuestionLedgerEntry[], runId = 'run-retry') {
  return {
    runId,
    projectId: OWN_PROJECT,
    currentBatch: [],
    draftTestCases: [{ id: 'TC-1', conditionId: 'C-1', requirementId: 'story-own', title: 'Case', category: 'functional', testLevel: 'component', priority: 'high', techniqueApplied: 'EP', preconditions: [], testData: [], steps: [], tags: [] }],
    testConditions: [{ id: 'C-1', requirementId: 'story-own', condition: 'Condition', conditionType: 'component', category: 'functional', primaryTechnique: 'EP' }],
    questionLedger,
  } as any;
}

describe('cross-project isolation production call-chain (Comment 1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequirementRepo.listByProject.mockImplementation((projectId: string) =>
      projectId === OWN_PROJECT ? ownRequirements() : foreignRequirements(),
    );
  });

  async function runStart(options: {
    referenceRunIds: string[];
    refProjects: Record<string, string | undefined>;
    refLogs?: Record<string, unknown[]>;
    requirementIds?: string[];
  }) {
    mockPipelineRepo.getRun.mockImplementation((runId: string) => {
      const projectId = options.refProjects[runId];
      return projectId ? { id: runId, project_id: projectId } : undefined;
    });
    mockPipelineRepo.getAgentLogs.mockImplementation((runId: string, agent?: string) =>
      (options.refLogs?.[`${runId}:${agent}`] ?? []) as any[],
    );

    const captured = { batchInputs: [] as BatchInput[], coverage: [] as CoverageIndex[] };
    const context = makeContext(captured);
    const contextBuilder = { build: vi.fn(async () => context) } as unknown as ContextBuilder;
    const orchestrator = new Orchestrator(new SSEGateway(), new RunCacheRegistry(), contextBuilder);
    const persisted = vi.spyOn(orchestrator as any, 'persistRunStateCoverage').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await orchestrator.start('run-current', OWN_PROJECT, {
      requirementIds: options.requirementIds ?? ['story-own'],
      providerConfigName: 'provider-1',
      mode: 'auto',
      referenceRunIds: options.referenceRunIds,
    } as any);

    const res = {
      captured,
      persisted,
      runState: persisted.mock.calls.at(-1)?.[1] as CoverageIndex | undefined,
    };
    errSpy.mockRestore();
    return res;
  }

  it('start: reference run from foreign project does not load its coverage', async () => {
    const { runState, captured } = await runStart({
      referenceRunIds: ['run-foreign'],
      refProjects: { 'run-foreign': FOREIGN_PROJECT },
      refLogs: {
        'run-foreign:test_analyst': [{
          batch: 1, status: 'COMPLETED',
          output_data: {
            testConditions: [{
              id: 'C-foreign', requirementId: 'story-foreign', condition: FOREIGN_SECRET,
              conditionType: 'component', category: 'functional', primaryTechnique: 'EP',
            }],
          },
        }],
        'run-foreign:quality_manager': [{
          batch: 1, status: 'COMPLETED',
          output_data: { finalTestCases: [{ title: FOREIGN_SECRET, requirementId: 'story-foreign', testLevel: 'component' }] },
        }],
      },
    });

    expect(runState?.size ?? 0).toBe(0);
    const serializedBatchInputs = JSON.stringify(captured.batchInputs);
    expect(serializedBatchInputs).not.toContain(FOREIGN_SECRET);
    // Foreign run should be skipped at entry; its agent logs are never read.
    expect(mockPipelineRepo.getAgentLogs).not.toHaveBeenCalledWith('run-foreign', expect.anything());
  });

  it('start: same-project reference run loads coverage (no regression)', async () => {
    const { runState } = await runStart({
      referenceRunIds: ['run-own'],
      refProjects: { 'run-own': OWN_PROJECT },
      refLogs: {
        'run-own:test_analyst': [{
          batch: 1, status: 'COMPLETED',
          output_data: {
            testConditions: [{
              id: 'C-own', requirementId: 'story-own', condition: 'Own condition text',
              conditionType: 'component', category: 'functional', primaryTechnique: 'EP',
            }],
          },
        }],
        'run-own:quality_manager': [{
          batch: 1, status: 'COMPLETED',
          output_data: { finalTestCases: [{ title: 'Own case', requirementId: 'story-own', testLevel: 'component' }] },
        }],
      },
    });

    expect(mockPipelineRepo.getAgentLogs).toHaveBeenCalledWith('run-own', 'test_analyst');
    expect(runState?.size ?? 0).toBe(1);
    expect(runState?.componentConditionsFor('story-own')).toHaveLength(1);
    expect(runState?.casesFor('story-own')).toHaveLength(1);
  });

  it('start: mixed reference runs — only same-project entries loaded, foreign filtered', async () => {
    const { runState } = await runStart({
      referenceRunIds: ['run-own', 'run-foreign'],
      refProjects: { 'run-own': OWN_PROJECT, 'run-foreign': FOREIGN_PROJECT },
      refLogs: {
        'run-own:test_analyst': [{
          batch: 1, status: 'COMPLETED',
          output_data: {
            testConditions: [{
              id: 'C-own', requirementId: 'story-own', condition: 'Own condition',
              conditionType: 'component', category: 'functional', primaryTechnique: 'EP',
            }],
          },
        }],
        'run-foreign:test_analyst': [{
          batch: 1, status: 'COMPLETED',
          output_data: {
            testConditions: [{
              id: 'C-foreign', requirementId: 'story-foreign', condition: FOREIGN_SECRET,
              conditionType: 'component', category: 'functional', primaryTechnique: 'EP',
            }],
          },
        }],
      },
    });

    expect(runState?.size ?? 0).toBe(1);
    expect(runState?.componentConditionsFor('story-own')).toHaveLength(1);
    expect(runState?.componentConditionsFor('story-foreign')).toHaveLength(0);
    expect(JSON.stringify(runState?.serialize())).not.toContain(FOREIGN_SECRET);
  });

  it('start: empty selected requirement IDs load no historical coverage', async () => {
    const { runState } = await runStart({
      referenceRunIds: ['run-own'],
      refProjects: { 'run-own': OWN_PROJECT },
      requirementIds: [],
      refLogs: {
        'run-own:test_analyst': [{
          batch: 1, status: 'COMPLETED',
          output_data: { testConditions: [{ id: 'C-own', requirementId: 'story-own', condition: 'Own condition' }] },
        }],
        'run-own:quality_manager': [{
          batch: 1, status: 'COMPLETED',
          output_data: { finalTestCases: [{ title: 'Own case', requirementId: 'story-own', testLevel: 'component' }] },
        }],
      },
    });

    expect(runState?.size ?? 0).toBe(0);
  });

  it.each([
    ['mixed configured IDs', ['story-own', 'story-foreign'], ['story-own']],
    ['empty configured IDs', [], []],
  ] as const)('retry coverage reload: %s filters log entries by project-owned selection', async (_label, requirementIds, expectedRequirementIds) => {
    const condition = (id: string, requirementId: string) => ({
      id, requirementId, condition: id, conditionType: 'component', category: 'functional', primaryTechnique: 'EP',
    });
    mockPipelineRepo.getRun.mockReturnValue({ id: 'retry-run', status: 'FAILED' });
    mockPipelineRepo.getFailedRun.mockReturnValue({
      id: 'retry-run', project_id: OWN_PROJECT, status: 'FAILED', phase: 'quality',
      thread_id: 'checkpoint-thread', mode: 'auto',
      config: { requirementIds, flowIds: [], mode: 'auto' }, current_batch: 2, total_batches: 2,
    });
    mockPipelineRepo.getRunState.mockReturnValue(null);
    mockPipelineRepo.getAgentLogs.mockImplementation((_runId: string, agent?: string) =>
      agent === 'test_analyst' ? [{
        batch: 1, status: 'COMPLETED',
        output_data: { testConditions: [condition('own', 'story-own'), condition('foreign', 'story-foreign')] },
      }] : [],
    );
    const context = {
      scope: { restoreBatchState: vi.fn(), markComplete: vi.fn(), markFailed: vi.fn() },
      session: { retryFromLastCheckpoint: vi.fn(async () => ({
        type: 'complete', result: { cases: [], lastState: { testConditions: [], finalTestCases: [] } },
      })) },
      isAborted: () => false,
      releaseSlot: vi.fn(),
    };
    const contextBuilder = { build: vi.fn(async () => context) } as unknown as ContextBuilder;
    const orchestrator = new Orchestrator(new SSEGateway(), new RunCacheRegistry(), contextBuilder);

    await orchestrator.retry('retry-run');

    const serialized = mockPipelineRepo.updateRunState.mock.calls.at(-1)?.[1] as string;
    const summary = new Map<string, any>(JSON.parse(serialized).summary);
    expect([...summary.keys()]).toEqual(expectedRequirementIds);
    expect(JSON.stringify(serialized)).not.toContain(FOREIGN_SECRET);
  });

  it('retry/rebuild/continue: recovers persisted ledger, preserves status, deduplicates concurrent replay, and reopens changed content', async () => {
    mockRequirementRepo.listByProject.mockReturnValue(multiBatchRequirements());
    const answeredLedger = transitionQuestion(upsertQuestion([], {
      questionId: 'Q-recovered', contentHash: 'hash-a', status: 'open', askedBy: 'quality', resumeId: 'retry-ledger',
    }), 'Q-recovered', 'retry-ledger', 'answered') as QuestionLedgerEntry[];
    let agentLogs: any[] = [
      { run_id: 'retry-ledger', batch: 1, agent_name: 'test_analyst', status: 'COMPLETED', output_data: {
        testConditions: [{ id: 'C-own', requirementId: 'story-own', condition: 'Own' }, { id: 'C-foreign', requirementId: 'story-foreign', condition: FOREIGN_SECRET }],
      } },
      { run_id: 'retry-ledger', batch: 1, agent_name: 'test_designer', status: 'COMPLETED', output_data: { draftTestCases: [] } },
      { run_id: 'retry-ledger', batch: 1, agent_name: 'quality_manager', status: 'COMPLETED', output_data: {
        questionLedger: JSON.parse(JSON.stringify(answeredLedger)),
      } },
      { run_id: 'retry-ledger', batch: 2, agent_name: 'test_analyst', status: 'COMPLETED', output_data: {
        testConditions: [{ id: 'C-own-current', requirementId: 'story-own-2', condition: 'Current' }],
      } },
      { run_id: 'retry-ledger', batch: 2, agent_name: 'test_designer', status: 'COMPLETED', output_data: { draftTestCases: [] } },
    ];
    mockPipelineRepo.getRun.mockReturnValue({ id: 'retry-ledger', status: 'FAILED' });
    mockPipelineRepo.getFailedRun.mockReturnValue({
      id: 'retry-ledger', project_id: OWN_PROJECT, status: 'FAILED', phase: 'analyst',
      thread_id: null, mode: 'auto',
      config: { requirementIds: ['story-own', 'story-own-2', 'story-own-3', 'story-foreign'], flowIds: [], mode: 'auto' },
      current_batch: 2, total_batches: 3,
    });
    mockPipelineRepo.getRunState.mockReturnValue(null);
    mockPipelineRepo.getAgentLogs.mockImplementation((_runId: string, agent?: string) =>
      agent ? agentLogs.filter((entry) => entry.agent_name === agent) : agentLogs,
    );
    mockPipelineRepo.updateAgentLogOutput.mockImplementation((_runId: string, agent: string, output: any, batch?: number) => {
      const existing = agentLogs.find((entry) => entry.agent_name === agent && entry.batch === batch);
      if (existing) existing.output_data = { ...existing.output_data, ...output };
      else agentLogs.push({ run_id: 'retry-ledger', batch, agent_name: agent, status: 'COMPLETED', output_data: output });
      return true;
    });

    const capturedRetryInputs: BatchInput[] = [];
    const capturedContinuationInputs: BatchInput[] = [];
    let currentBatch = 0;
    const retryErrors: string[] = [];
    const context = {
      scope: {
        restoreBatchState: vi.fn((batch: number) => { currentBatch = batch; }),
        setBatch: vi.fn((batch: number) => { currentBatch = batch; }),
        get currentBatch() { return currentBatch; },
        markComplete: vi.fn(),
        markFailed: vi.fn((message: string) => { retryErrors.push(message); }),
      },
      sendEvent: vi.fn(),
      session: {
        retryFromAgentLogs: vi.fn(async (_threadId: string, _batchIndex: number, input: Record<string, unknown>) => {
          capturedRetryInputs.push({ batchIndex: _batchIndex, inputState: input } as BatchInput);
          const ledger = input.questionLedger as QuestionLedgerEntry[];
          const replay = { questionId: 'Q-recovered', contentHash: 'hash-a', title: 'Same', content: 'Unchanged' };
          const [first, second] = await Promise.all([
            questionNode([reviewRecord([replay])])(questionState(ledger, 'retry-ledger')),
            questionNode([reviewRecord([replay])])(questionState(ledger, 'retry-ledger')),
          ]);
          const merged = mergeQuestionLedgers(first.questionLedger, second.questionLedger);
          return { type: 'complete', result: { cases: [], lastState: { questionLedger: merged } } };
        }),
        startBatch: vi.fn(async (batchInput: BatchInput) => {
          const replay = batchInput.batchIndex === 2
            ? { questionId: 'Q-recovered', contentHash: 'hash-b', title: 'Changed', content: 'Changed materially' }
            : { questionId: 'Q-recovered', contentHash: 'hash-a', title: 'Same', content: 'Unchanged' };
          capturedContinuationInputs.push(batchInput);
          const [first, second] = await Promise.all([
            questionNode([reviewRecord([replay, replay])])(questionState((batchInput.inputState as any).questionLedger ?? [], 'retry-ledger')),
            questionNode([reviewRecord([replay])])(questionState((batchInput.inputState as any).questionLedger ?? [], 'retry-ledger')),
          ]);
          const merged = mergeQuestionLedgers(first.questionLedger, second.questionLedger);
          return { type: 'complete', result: { batchIndex: batchInput.batchIndex, cases: [], lastState: {
            questionLedger: merged, testConditions: [], finalTestCases: [],
          } } };
        }),
      },
      isAborted: () => false,
      releaseSlot: vi.fn(),
    };
    const contextBuilder = { build: vi.fn(async () => context) } as unknown as ContextBuilder;
    const orchestrator = new Orchestrator(new SSEGateway(), new RunCacheRegistry(), contextBuilder);

    await orchestrator.retry('retry-ledger');

    expect(retryErrors).toEqual([]);
    expect(capturedRetryInputs).toHaveLength(1);
    expect((capturedRetryInputs[0].inputState as any).questionLedger).toEqual(answeredLedger);
    expect(capturedContinuationInputs.map((batch) => batch.batchIndex)).toEqual([2]);
    const resumedState = (capturedContinuationInputs[0].inputState as any).questionLedger as QuestionLedgerEntry[];
    expect(resumedState).toMatchObject([{ questionId: 'Q-recovered', status: 'answered', contentHash: 'hash-a', reopenCount: 0 }]);
    const continuationCoverage = capturedContinuationInputs[0].inputState.previousBatchCoverageSummary as any[];
    expect(continuationCoverage.map((entry) => entry.requirementId)).toEqual(['story-own', 'story-own-2']);
    const rebuiltCoverage = capturedRetryInputs[0].inputState.previousBatchCoverageSummary as any[];
    expect(rebuiltCoverage.map((entry) => entry.requirementId)).toEqual(['story-own']);
    expect(JSON.stringify(capturedRetryInputs)).not.toContain(FOREIGN_SECRET);

    const savedLedger = agentLogs.find((entry) => entry.agent_name === 'quality_manager' && entry.batch === 2)?.output_data.questionLedger as QuestionLedgerEntry[];
    expect(savedLedger).toMatchObject([{ questionId: 'Q-recovered', status: 'answered', contentHash: 'hash-a', reopenCount: 0 }]);
    expect(mockPipelineRepo.updateAgentLogOutput).toHaveBeenCalledWith('retry-ledger', 'quality_manager', expect.objectContaining({ questionLedger: savedLedger }), 2);
    expect(savedLedger).toHaveLength(1);
    const changedLedger = agentLogs.find((entry) => entry.agent_name === 'quality_manager' && entry.batch === 3)?.output_data.questionLedger as QuestionLedgerEntry[];
    expect(changedLedger).toMatchObject([{ questionId: 'Q-recovered', status: 'open', contentHash: 'hash-b', reopenCount: 1 }]);
    expect(changedLedger).toHaveLength(1);
  });
});
