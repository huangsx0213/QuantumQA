// @vitest-environment node
/**
 * 跨项目历史引用风险回归测试（设计文档 §7.2 / §7.3，R1/R2，S1/S2/S3）。
 *
 * R1：`referenceRunIds` 载入历史覆盖时未校验被引用 run 的 project_id → 跨项目污染。
 * R2：污染后的 `previous_batch_*_query` 在归属校验通过（针对入参 requirementId）后，
 *     仍会返回 run.state 覆盖索引中的他项目条目。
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
  getAgentLogs: vi.fn((_runId?: string, _agent?: string) => []),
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
import {
  clearQueryCache,
  makePreviousBatchCasesQuery,
  makePreviousBatchConditionsQuery,
} from '../graph/skills/data-skills.ts';
import type { BatchInput } from '../session.ts';
import { CoverageIndex } from '../coverage-index.ts';

function ownRequirements() {
  return [
    {
      id: 'epic-own', projectId: OWN_PROJECT, title: 'Own epic', description: '',
      level: 'epic', status: 'APPROVED', position: 0, parentId: null,
      isFlow: false, relatedRequirementIds: [],
    },
    {
      id: 'story-own', projectId: OWN_PROJECT, title: 'Own story', description: 'Own details',
      level: 'story', status: 'APPROVED', position: 1, parentId: 'epic-own',
      isFlow: false, relatedRequirementIds: [],
    },
    {
      id: 'ac-own', projectId: OWN_PROJECT, title: 'Own AC', description: 'Given ... When ... Then ...',
      level: 'ac', status: 'APPROVED', position: 2, parentId: 'story-own',
      isFlow: false, relatedRequirementIds: [],
    },
  ] as any[];
}

function foreignRequirements() {
  return [
    {
      id: 'story-foreign', projectId: FOREIGN_PROJECT, title: FOREIGN_SECRET, description: FOREIGN_SECRET,
      level: 'story', status: 'APPROVED', position: 0, parentId: 'epic-foreign',
      isFlow: false, relatedRequirementIds: [],
    },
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
      startBatch: vi.fn(async (batch: BatchInput) => {
        captured.batchInputs.push(batch);
        return { type: 'complete', result: { batchIndex: batch.batchIndex, cases: [], tokenUsage: { input: 0, output: 0, total: 0 }, lastState: {} } };
      }),
    },
  } as unknown as RunContext;
}

describe('cross-project reference-run isolation (R1/R2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearQueryCache();
    mockRequirementRepo.listByProject.mockImplementation((projectId: string) =>
      projectId === OWN_PROJECT ? ownRequirements() : foreignRequirements());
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
      (options.refLogs?.[`${runId}:${agent}`] ?? []) as any[]);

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

  it('R1: skips a reference run that belongs to another project and does not load its coverage', async () => {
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

    // 跨项目参考 run 不载入：覆盖索引为空，且他项目文本不进入后续批次输入。
    expect(runState?.size ?? 0).toBe(0);
    const serializedBatchInputs = JSON.stringify(captured.batchInputs);
    expect(serializedBatchInputs).not.toContain(FOREIGN_SECRET);
    // 跨项目参考 run 被跳过（S1 在入口拦截）：不读取其 agent logs。
    expect(mockPipelineRepo.getAgentLogs).not.toHaveBeenCalled();
  });

  it('R1: skips a nonexistent reference run without failing the whole generation', async () => {
    const { runState } = await runStart({
      referenceRunIds: ['run-missing'],
      refProjects: {},
    });
    expect(runState?.size ?? 0).toBe(0);
    expect(mockPipelineRepo.getAgentLogs).not.toHaveBeenCalled();
  });

  it('R1: still loads coverage from a same-project reference run (no regression)', async () => {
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

  it('S2: loadCoverageFromLogs filters out entries that do not belong to the expected project', async () => {
    mockPipelineRepo.getAgentLogs.mockImplementation((_runId: string, agent?: string) => {
      if (agent === 'test_analyst') {
        return [
          { batch: 1, status: 'COMPLETED', output_data: { testConditions: [
            { id: 'C-own', requirementId: 'story-own', condition: 'Own condition', conditionType: 'component', category: 'functional', primaryTechnique: 'EP' },
            { id: 'C-foreign', requirementId: 'story-foreign', condition: FOREIGN_SECRET, conditionType: 'component', category: 'functional', primaryTechnique: 'EP' },
          ] } },
        ];
      }
      if (agent === 'quality_manager') {
        return [
          { batch: 1, status: 'COMPLETED', output_data: { finalTestCases: [
            { title: 'Own case', requirementId: 'story-own', testLevel: 'component' },
            { title: FOREIGN_SECRET, requirementId: 'story-foreign', testLevel: 'component' },
          ] } },
        ];
      }
      return [];
    });

    const orchestrator = new Orchestrator(new SSEGateway(), new RunCacheRegistry(), {} as any);
    const coverage = new CoverageIndex();
    (orchestrator as any).loadCoverageFromLogs(
      'run-any', coverage, undefined,
      ownRequirements().map((r) => r.id),
    );

    expect(coverage.size).toBe(1);
    expect(coverage.componentConditionsFor('story-own')).toHaveLength(1);
    expect(coverage.casesFor('story-own')).toHaveLength(1);
    expect(coverage.componentConditionsFor('story-foreign')).toHaveLength(0);
    expect(coverage.casesFor('story-foreign')).toHaveLength(0);
    expect(JSON.stringify(coverage.serialize())).not.toContain(FOREIGN_SECRET);
  });

  it('R2/S3: previous_batch queries do not return a foreign-owned entry from a polluted run.state', async () => {
    // 模拟旧版本遗留：run.state 已含他项目条目（story-foreign 挂到当前项目 run 上）。
    mockPipelineRepo.getRunState.mockReturnValue(JSON.stringify({
      summary: [['story-own', { requirementId: 'story-own', conditionCount: 1, categories: ['functional'], techniques: ['EP'], caseCountByLevel: { component: 1, integration: 0 } }]],
      componentConditions: [['story-own', [
        { id: 'C-own', requirementId: 'story-own', condition: 'Own condition', conditionType: 'component', category: 'functional', primaryTechnique: 'EP' },
        { id: 'C-foreign', requirementId: 'story-foreign', condition: FOREIGN_SECRET, conditionType: 'component', category: 'functional', primaryTechnique: 'EP' },
      ]]],
      cases: [['story-own', [
        { title: 'Own case', testLevel: 'component', conditionId: 'C-own', requirementId: 'story-own' },
        { title: FOREIGN_SECRET, testLevel: 'component', conditionId: 'C-foreign', requirementId: 'story-foreign' },
      ]]],
    }));
    mockPipelineRepo.getRun.mockReturnValue({ id: 'run-1', project_id: OWN_PROJECT });
    const repo = mockRequirementRepo;

    const conditions = makePreviousBatchConditionsQuery('run-1', OWN_PROJECT, mockPipelineRepo as any, repo as any);
    const cases = makePreviousBatchCasesQuery('run-1', OWN_PROJECT, mockPipelineRepo as any, repo as any);

    const conditionResult = await conditions.func({ requirementId: 'story-own' }) as any;
    const caseResult = await cases.func({ requirementId: 'story-own' }) as any;

    expect(JSON.stringify(conditionResult)).not.toContain(FOREIGN_SECRET);
    expect(JSON.stringify(caseResult)).not.toContain(FOREIGN_SECRET);
    expect(conditionResult.conditions.map((c: any) => c.id)).toEqual(['C-own']);
    expect(caseResult.cases.map((c: any) => c.title)).toEqual(['Own case']);
  });
});
