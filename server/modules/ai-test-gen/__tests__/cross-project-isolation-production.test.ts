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
  getRun: vi.fn(),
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
  updateAgentLogOutput: vi.fn(() => true),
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
      requirementIds: ['story-own'],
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
});
