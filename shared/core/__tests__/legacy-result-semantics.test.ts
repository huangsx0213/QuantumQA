import { describe, it, expect, vi } from 'vitest';
import { executeSteps } from '../step-loop.ts';
import { executeSingleCase } from '../case-executor.ts';
import type {
  TestStep,
  TaskPayload,
  IExecutionLogger,
  IVariableContext,
  IUiExecutor,
  ApiExecutionResult,
} from '../../contracts/index.ts';
import type { ExecutorDeps } from '../types.ts';

function mockLogger(): IExecutionLogger & { logs: any[] } {
  const logs: any[] = [];
  return {
    logs,
    log: vi.fn((entry) => logs.push(entry)),
    progress: vi.fn(),
    complete: vi.fn(),
  };
}

function mockContext(): IVariableContext {
  return {
    resolve: vi.fn(),
    resolveAll: vi.fn(() => ({})),
    resolveDetailed: vi.fn(() => ({})),
    interpolate: vi.fn((s: string) => s),
    getCurrentStep: vi.fn(() => null),
    setCurrentStep: vi.fn(),
    setCurrentContext: vi.fn(),
    onVariableSet: vi.fn(),
    removeOnVariableSet: vi.fn(),
    createChildContext: vi.fn(),
    mergeChildExtractedVars: vi.fn(),
    clearCaseVars: vi.fn(),
    clearSuiteVars: vi.fn(),
    clearScenarioVars: vi.fn(),
    setSharedRuntimeVars: vi.fn(),
    setDynamicVariableCaches: vi.fn(),
    getDynamicVariableCaches: vi.fn(() => ({})),
    setRuntimeVar: vi.fn(),
  };
}

function mockAbortSignal(aborted = false): AbortSignal {
  return {
    aborted,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    onabort: null,
    reason: '',
    throwIfAborted: vi.fn(),
  } as unknown as AbortSignal;
}

const noopExecutor: IUiExecutor = {
  initialize: vi.fn(async () => {}),
  executeStep: vi.fn(),
  captureStateScreenshot: vi.fn(),
  cleanup: vi.fn(),
};

describe('Legacy Result Semantics', () => {
  it('API status=401 does not fail step when explicit API_STATUS assertion passes', async () => {
    const logger = mockLogger();
    const context = mockContext();
    const step: TestStep = {
      id: 'step-api-401',
      action: 'apiPost',
      target: '/api/login',
      assertions: [
        {
          id: 'assert-status-401',
          source: 'API_STATUS',
          operator: 'EQUALS',
          expectedValue: '401',
        },
      ],
    };

    const mockApiResult: ApiExecutionResult = {
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      body: '{"error":"Unauthorized"}',
      durationMs: 45,
      resolvedUrl: 'http://localhost/api/login',
      resolvedMethod: 'POST',
      resolvedHeaders: {},
      resolvedBody: '{}',
      assertionLogs: [
        {
          status: 'PASS',
          level: 'success',
          message: 'API_STATUS equals 401',
        },
      ],
      extractionLogs: [],
    };

    const deps: ExecutorDeps = {
      createContext: vi.fn(() => context),
      executeApiStep: vi.fn(async () => mockApiResult),
    };

    const payload = {
      project: { id: 'p1' },
      request: { environment: 'test' },
      assets: {},
    } as unknown as TaskPayload;

    // Must not throw an error because status 401 was explicitly expected and asserted as PASS
    await expect(
      executeSteps([step], context, payload, logger, mockAbortSignal(), noopExecutor, deps, 0),
    ).resolves.not.toThrow();

    const passLog = logger.logs.find(
      (l) => l.stepId === 'step-api-401' && l.status === 'PASS',
    );
    expect(passLog).toBeDefined();
  });

  it('soft assertion failure continues execution but case RunResult.status is FAILED', async () => {
    const logger = mockLogger();
    const context = mockContext();

    const step1: TestStep = {
      id: 'step-soft-fail',
      action: 'apiGet',
      target: '/api/resource',
      failureStrategy: 'soft',
      assertions: [
        {
          id: 'assert-failing',
          source: 'API_STATUS',
          operator: 'EQUALS',
          expectedValue: '200',
        },
      ],
    };

    const step2: TestStep = {
      id: 'step-subsequent',
      action: 'waitForTimeout',
      data: '10',
    };

    const failingApiResult: ApiExecutionResult = {
      status: 500,
      statusText: 'Internal Server Error',
      headers: {},
      body: '{"error":"Crash"}',
      durationMs: 30,
      resolvedUrl: 'http://localhost/api/resource',
      resolvedMethod: 'GET',
      resolvedHeaders: {},
      resolvedBody: '',
      assertionLogs: [
        {
          status: 'FAIL',
          level: 'error',
          message: '❌ Expected 200 but received 500',
        },
      ],
      extractionLogs: [],
    };

    const deps: ExecutorDeps = {
      createContext: vi.fn(() => context),
      executeApiStep: vi.fn(async () => failingApiResult),
    };

    const payload: TaskPayload = {
      runId: 'run-1',
      reportId: 'rep-1',
      request: { type: 'suite', projectId: 'p1', suiteId: 's1', caseId: 'c1', environment: 'dev' },
      project: { id: 'p1', name: 'Test', pages: [], modules: [], scenarios: [], plans: [] },
      suite: {
        id: 's1',
        projectId: 'p1',
        name: 'Suite 1',
        cases: [
          {
            id: 'c1',
            name: 'Case 1',
            steps: [step1, step2],
          },
        ],
      },
      assets: { headers: [], bodies: [], endpoints: [] },
      environmentVariables: {},
      dynamicVariables: {},
      dynamicVariableConfigs: {},
      settings: { id: 'sett-1' },
    } as unknown as TaskPayload;

    const result = await executeSingleCase(
      payload,
      logger,
      mockAbortSignal(),
      noopExecutor,
      deps,
    );

    // Step 2 must have run (soft failure did not abort early)
    const step2Log = logger.logs.find((l) => l.stepId === 'step-subsequent');
    expect(step2Log).toBeDefined();

    // But overall result MUST be FAILED
    expect(result.status).toBe('FAILED');
    expect(result.passedCases).toBe(0);
    expect(result.failedCases).toBe(1);
    expect(result.passRate).toBe(0);
  });
});
