// @vitest-environment node
/**
 * §5.4 业务资料按需分批读取测试（design §5.2a, §7.2 S3）。
 *
 * 覆盖：
 * - MAX_BATCH_REQUIREMENT_IDS=5 批量上限（requirement_detail_query / flow_detail_query）
 * - MAX_BATCH_HISTORY_ITEMS=20 历史条目上限（previous_batch_conditions_query / previous_batch_cases_query）
 *   §7.2 S3 归属复核：跨项目/不存在 requirementId 返回 ownership error，他项目条目被过滤
 * - 常量值断言
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const OWN_PROJECT = 'project-own';
const FOREIGN_PROJECT = 'project-foreign';

const mockRequirementRepo = vi.hoisted(() => ({
  listByProject: vi.fn(),
}));

const mockPipelineRepo = vi.hoisted(() => ({
  getRun: vi.fn(),
  getRunState: vi.fn(() => null),
}));

vi.mock('../../requirements/repository.ts', () => ({
  requirementRepo: mockRequirementRepo,
}));

vi.mock('../repository.ts', () => ({
  pipelineRepo: mockPipelineRepo,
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

import {
  MAX_BATCH_REQUIREMENT_IDS,
  MAX_BATCH_HISTORY_ITEMS,
  makeRequirementDetailQuery,
  makeFlowDetailQuery,
  makePreviousBatchConditionsQuery,
  makePreviousBatchCasesQuery,
  clearQueryCache,
} from '../graph/skills/data-skills.ts';

function ownRequirements(count = 8) {
  return Array.from({ length: count }, (_, i) => ({
    id: `req-${i}`,
    projectId: OWN_PROJECT,
    title: `Own requirement ${i}`,
    description: `Details for req-${i}`,
    level: i === 0 ? 'epic' : i === 1 ? 'story' : 'ac',
    status: 'APPROVED',
    position: i,
    parentId: i === 0 ? null : 'req-0',
    isFlow: false,
    relatedRequirementIds: [],
  }));
}

function foreignRequirements() {
  return [
    {
      id: 'req-foreign',
      projectId: FOREIGN_PROJECT,
      title: FOREIGN_PROJECT,
      description: 'FOREIGN_SECRET',
      level: 'story',
      status: 'APPROVED',
      position: 0,
      parentId: null,
      isFlow: false,
      relatedRequirementIds: [],
    },
  ];
}

function flowRequirements() {
  return [
    {
      id: 'flow-own',
      projectId: OWN_PROJECT,
      title: 'Own flow story',
      description: 'Flow details',
      level: 'story',
      status: 'APPROVED',
      position: 0,
      parentId: null,
      isFlow: true,
      flowType: 'happy-path',
      relatedRequirementIds: [],
    },
    ...ownRequirements(3).map((r) => ({ ...r, parentId: 'flow-own', level: 'ac' })),
  ];
}

describe('§5.2a 业务资料分批上限与常量', () => {
  it('MAX_BATCH_REQUIREMENT_IDS=5：单次批量查询最多处理 5 个 requirement ID', () => {
    expect(MAX_BATCH_REQUIREMENT_IDS).toBe(5);
  });

  it('MAX_BATCH_HISTORY_ITEMS=20：previous_batch_* 查询最多返回 20 条历史条目', () => {
    expect(MAX_BATCH_HISTORY_ITEMS).toBe(20);
  });
});

describe('requirement_detail_query 批量上限（§5.2a）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearQueryCache();
    mockRequirementRepo.listByProject.mockImplementation((projectId: string) =>
      projectId === OWN_PROJECT ? ownRequirements(8) : foreignRequirements()
    );
  });

  it('单次批量查询超过 5 个 ID 时，只返回前 5 条新查询，其余静默舍弃（不报错、不中断）', async () => {
    const skill = makeRequirementDetailQuery(OWN_PROJECT);
    const ids = ['req-0', 'req-1', 'req-2', 'req-3', 'req-4', 'req-5', 'req-6', 'req-7'];
    const result = await skill.func({ requirementId: ids }) as Record<string, unknown>;

    const foundIds = Object.keys(result);
    // 最多返回 5 个（批量上限 cap）
    expect(foundIds.length).toBeLessThanOrEqual(MAX_BATCH_REQUIREMENT_IDS);
    // 返回的都应在请求集合内
    for (const id of foundIds) expect(ids).toContain(id);
    // 超出上限的 req-5..req-7 不应出现在结果中（静默舍弃，不抛错）
    for (const id of ['req-5', 'req-6', 'req-7']) expect(foundIds).not.toContain(id);
  });

  it('单个 requirementId 查询不受 batch cap 影响（返回单条对象）', async () => {
    const skill = makeRequirementDetailQuery(OWN_PROJECT);
    const result = await skill.func({ requirementId: 'req-0' }) as Record<string, unknown>;
    expect(result.id).toBe('req-0');
    expect(result.title).toBe('Own requirement 0');
  });

  it('不存在的 requirementId 返回 ownership 错误（无 DB 命中）', async () => {
    const skill = makeRequirementDetailQuery(OWN_PROJECT);
    const result = await skill.func({ requirementId: 'req-nonexistent' }) as Record<string, unknown>;
    expect(result.error).toBeDefined();
  });

  it('条件 ID 形态（如 C-001）被识别并给出 actionable hint', async () => {
    const skill = makeRequirementDetailQuery(OWN_PROJECT);
    const result = await skill.func({ requirementId: 'C-001' }) as Record<string, unknown>;
    expect(result.error).toBeDefined();
    expect(String(result._hint ?? '')).toContain('condition ID');
  });
});

describe('flow_detail_query 批量上限（§5.2a）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearQueryCache();
    mockRequirementRepo.listByProject.mockImplementation(() => flowRequirements());
  });

  it('批量查询流明细时返回每条流的 steps 与关联要求', async () => {
    const skill = makeFlowDetailQuery(OWN_PROJECT);
    const result = await skill.func({ flowId: ['flow-own'] }) as Record<string, { id: string; steps: unknown[] }>;
    const flow = result['flow-own'];
    expect(flow.id).toBe('flow-own');
    expect(Array.isArray(flow.steps)).toBe(true);
    expect(flow.steps.length).toBeGreaterThan(0);
  });

  it('非 flow / 未批准的 flowId 返回 ownership 错误与 actionable hint', async () => {
    const skill = makeFlowDetailQuery(OWN_PROJECT);
    const result = await skill.func({ flowId: 'req-0' }) as Record<string, unknown>;
    // req-0 是 ac 级别，不是 flow story
    expect(result.error).toBeDefined();
  });
});

describe('previous_batch_conditions_query 归属复核与上限（§7.2 S3, §5.2a）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearQueryCache();
    mockRequirementRepo.listByProject.mockImplementation((projectId: string) =>
      projectId === OWN_PROJECT ? ownRequirements(3) : foreignRequirements()
    );
    mockPipelineRepo.getRun.mockImplementation((runId: string) =>
      runId === 'run-own' ? { id: 'run-own', project_id: OWN_PROJECT } : undefined
    );
  });

  it('run 不存在或项目不匹配时返回 ownership 错误，cases 为空', async () => {
    const skill = makePreviousBatchConditionsQuery('run-missing', OWN_PROJECT, mockPipelineRepo as any, mockRequirementRepo as any);
    const result = await skill.func({ requirementId: 'req-0' }) as any;
    expect(result.error).toBe('Requirement not found in current project');
    expect(result.conditions).toEqual([]);
  });

  it('requirementId 不属于当前项目时返回 ownership 错误', async () => {
    const skill = makePreviousBatchConditionsQuery('run-own', OWN_PROJECT, mockPipelineRepo as any, mockRequirementRepo as any);
    const result = await skill.func({ requirementId: 'req-foreign' }) as any;
    expect(result.error).toBe('Requirement not found in current project');
    expect(result.conditions).toEqual([]);
  });

  it('返回的条目被过滤为仅属于当前项目的 requirementId，且不超过 MAX_BATCH_HISTORY_ITEMS', async () => {
    // 构造 run.state：混入他项目条目（story-foreign 挂到当前项目 run 上）
    mockPipelineRepo.getRunState.mockReturnValue(JSON.stringify({
      summary: [['req-0', { requirementId: 'req-0', conditionCount: 1, categories: ['functional'], techniques: ['EP'], caseCountByLevel: { component: 1, integration: 0 } }]],
      componentConditions: [['req-0', [
        { id: 'C-own', requirementId: 'req-0', condition: 'Own condition', conditionType: 'component', category: 'functional', primaryTechnique: 'EP' },
        { id: 'C-foreign', requirementId: 'req-foreign', condition: 'FOREIGN_SECRET', conditionType: 'component', category: 'functional', primaryTechnique: 'EP' },
      ]]],
      cases: [['req-0', []]],
    }));

    const skill = makePreviousBatchConditionsQuery('run-own', OWN_PROJECT, mockPipelineRepo as any, mockRequirementRepo as any);
    const result = await skill.func({ requirementId: 'req-0' }) as any;

    expect(result.requirementId).toBe('req-0');
    expect(result.conditions.map((c: any) => c.id)).toEqual(['C-own']);
    expect(JSON.stringify(result)).not.toContain('FOREIGN_SECRET');
    expect(result.conditions.length).toBeLessThanOrEqual(MAX_BATCH_HISTORY_ITEMS);
  });
});

describe('previous_batch_cases_query 归属复核与上限（§7.2 S3, §5.2a）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearQueryCache();
    mockRequirementRepo.listByProject.mockImplementation((projectId: string) =>
      projectId === OWN_PROJECT ? ownRequirements(3) : foreignRequirements()
    );
    mockPipelineRepo.getRun.mockImplementation((runId: string) =>
      runId === 'run-own' ? { id: 'run-own', project_id: OWN_PROJECT } : undefined
    );
  });

  it('run 不存在或项目不匹配时返回 ownership 错误，cases 为空', async () => {
    const skill = makePreviousBatchCasesQuery('run-missing', OWN_PROJECT, mockPipelineRepo as any, mockRequirementRepo as any);
    const result = await skill.func({ requirementId: 'req-0' }) as any;
    expect(result.error).toBe('Requirement not found in current project');
    expect(result.cases).toEqual([]);
  });

  it('requirementId 不属于当前项目时返回 ownership 错误', async () => {
    const skill = makePreviousBatchCasesQuery('run-own', OWN_PROJECT, mockPipelineRepo as any, mockRequirementRepo as any);
    const result = await skill.func({ requirementId: 'req-foreign' }) as any;
    expect(result.error).toBe('Requirement not found in current project');
    expect(result.cases).toEqual([]);
  });

  it('返回的 case 条目被过滤为仅属于当前项目的 requirementId，且不超过 MAX_BATCH_HISTORY_ITEMS', async () => {
    mockPipelineRepo.getRunState.mockReturnValue(JSON.stringify({
      summary: [['req-0', { requirementId: 'req-0', conditionCount: 1, categories: ['functional'], techniques: ['EP'], caseCountByLevel: { component: 1, integration: 0 } }]],
      componentConditions: [['req-0', []]],
      cases: [['req-0', [
        { title: 'Own case', testLevel: 'component', conditionId: 'C-own', requirementId: 'req-0' },
        { title: FOREIGN_PROJECT, testLevel: 'component', conditionId: 'C-foreign', requirementId: 'req-foreign' },
      ]]],
    }));

    const skill = makePreviousBatchCasesQuery('run-own', OWN_PROJECT, mockPipelineRepo as any, mockRequirementRepo as any);
    const result = await skill.func({ requirementId: 'req-0' }) as any;

    expect(result.requirementId).toBe('req-0');
    expect(result.cases.map((c: any) => c.title)).toEqual(['Own case']);
    expect(JSON.stringify(result)).not.toContain(FOREIGN_PROJECT);
    expect(result.cases.length).toBeLessThanOrEqual(MAX_BATCH_HISTORY_ITEMS);
  });
});
