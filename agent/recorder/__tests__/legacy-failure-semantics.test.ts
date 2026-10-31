import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted mocks for Stagehand & Playwright
const { mockStagehand, mockPage, mockCdpBrowser, mockCdpContext, mockBrowser } = vi.hoisted(() => {
  const mockPage = {
    goto: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    url: vi.fn().mockResolvedValue('https://app.com/home'),
    title: vi.fn().mockResolvedValue('App'),
    evaluate: vi.fn().mockResolvedValue({ inputs: [], bodyText: '' }),
    locator: vi.fn(() => ({
      ariaSnapshot: vi.fn().mockResolvedValue(''),
      first: () => ({
        evaluate: vi.fn().mockRejectedValue(new Error('probe unsupported')),
        inputValue: vi.fn().mockRejectedValue(new Error('probe unsupported')),
        textContent: vi.fn().mockRejectedValue(new Error('probe unsupported')),
        isVisible: vi.fn().mockResolvedValue(true),
      }),
    })),
    on: vi.fn(),
    setViewportSize: vi.fn().mockResolvedValue(undefined),
  };
  const mockCdpContext = {
    _enableRecorder: vi.fn(),
    pages: vi.fn(() => [mockPage]),
    newCDPSession: vi.fn().mockResolvedValue({
      send: vi.fn().mockResolvedValue({ windowId: 1 }),
    }),
  };
  const mockCdpBrowser = {
    contexts: vi.fn(() => [mockCdpContext]),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const mockStagehand = {
    init: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    context: { pages: () => [mockPage] },
    connectURL: vi.fn().mockReturnValue('ws://localhost:9222'),
    act: vi.fn().mockResolvedValue({ success: true, actions: [] }),
    extract: vi.fn().mockResolvedValue({ data: { success: true, assertions: [] } }),
    observe: vi.fn().mockResolvedValue([]),
  };
  const mockBrowser = {
    newContext: vi.fn().mockResolvedValue({
      newPage: vi.fn().mockResolvedValue(mockPage),
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  return { mockStagehand, mockPage, mockCdpBrowser, mockCdpContext, mockBrowser };
});

vi.mock('@browserbasehq/stagehand', () => ({
  Stagehand: vi.fn().mockImplementation(() => mockStagehand),
}));

vi.mock('playwright', () => ({
  chromium: {
    launch: vi.fn().mockResolvedValue(mockBrowser),
    connectOverCDP: vi.fn().mockResolvedValue(mockCdpBrowser),
    executablePath: vi.fn().mockReturnValue('/path/to/chromium'),
  },
}));

vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
  json: vi.fn().mockResolvedValue({
    webSocketDebuggerUrl: 'ws://127.0.0.1:19222/devtools/browser/mock',
  }),
}));

vi.mock('../adapter', () => {
  const MockAdapter = vi.fn().mockImplementation(() => ({
    start: vi.fn(),
    stop: vi.fn(),
  }));
  (MockAdapter as any).isAvailable = vi.fn().mockReturnValue(false);
  return { PlaywrightRecorderAdapter: MockAdapter };
});

// Mock DB repos for finalize-run so DB is untouched
vi.mock('../../../server/modules/suites/repository.ts', () => ({ saveSuite: vi.fn() }));
vi.mock('../../../server/modules/nl-cases/repository.ts', () => ({
  nlCaseRepo: { get: vi.fn(), save: vi.fn() },
}));
vi.mock('../../../server/modules/ai-driven-recorder/draft-suite-saver.ts', () => ({
  saveDraftSuite: vi.fn(() => ({ suiteId: 'draft-s1', caseId: 'draft-c1' })),
}));

import { normalizeAssertSteps } from '../../../shared/execution-core/assert-normalizer.ts';
import type { TestStep, NlTestCase } from '../../../shared/contracts/index.ts';
import { AIRecordingSession } from '../ai-recording-session.ts';
import { recoverInterruptedRuns } from '../../../server/modules/ai-driven-recorder/recover.ts';
import { finalizeRunCompletion } from '../../../server/modules/ai-driven-recorder/finalize-run.ts';

function makeMockRepo(runOverrides: Record<string, unknown> = {}) {
  const run = {
    id: 'run-1',
    project_id: 'proj-1',
    nl_case_id: 'nl-1',
    status: 'running',
    started_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    result_suite_id: 'suite-1',
    result_case_id: 'case-1',
    options: '{}',
    ...runOverrides,
  };

  return {
    run,
    getRun: vi.fn((id: string) => (id === run.id ? run : null)),
    updateRunStatus: vi.fn((id, status, error) => {
      run.status = status;
      if (error) (run as any).error = error;
    }),
    updateRunResult: vi.fn(),
    listStaleActiveRuns: vi.fn(() => [run]),
  };
}

describe('Legacy Failure Semantics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fill -> submit -> assertValue does not move assert before submit', () => {
    const steps: TestStep[] = [
      { id: 'step-1', action: 'fill', target: '#search-box', data: 'hello' },
      { id: 'step-2', action: 'click', target: '#submit-btn' },
      { id: 'step-3', action: 'assertValue', target: '#search-box', data: 'hello' },
    ];

    const normalized = normalizeAssertSteps(steps);

    // The assertion MUST NOT be merged into step-1 (before submit)
    expect(normalized[0].assertions).toBeUndefined();
    // step-3 must remain after step-2 as an independent assert step
    expect(normalized).toHaveLength(3);
    expect(normalized[1].action).toBe('click');
    expect(normalized[2].action).toBe('assertValue');
    expect(normalized[2].assertions?.[0]?.expectedValue).toBe('hello');
  });

  it('ActResult.success=false does not emit step:complete and marks step failed', async () => {
    // Stagehand returns success=false
    mockStagehand.act.mockResolvedValue({
      success: false,
      message: 'Element #not-found is not clickable',
    });

    const emittedEvents: Array<{ event: string; data: any }> = [];
    const nlCase: NlTestCase = {
      id: 'nl-fail-act',
      projectId: 'proj-1',
      title: 'Failed Act Case',
      preconditions: ['https://app.com/login'],
      testData: [],
      steps: [
        { sequence: 1, action: 'Click the broken button', expected: '' },
      ],
      postconditions: [],
      tags: [],
      changeLog: [],
      status: 'APPROVED',
      priority: 'high',
    };

    const session = new AIRecordingSession();
    const sessionParams = {
      nlCase,
      providerConfig: {
        id: 'prov-1',
        name: 'test-prov',
        type: 'openai-compatible' as const,
        endpoint: 'https://test.com',
        apiKey: 'key',
        model: 'm',
      },
      options: {
        headless: true,
        maxRetriesPerStep: 0,
      },
      onConsolidatedStep: vi.fn(),
      onEvent: (event: string, data: any) => emittedEvents.push({ event, data }),
    };

    await session.start(sessionParams);

    // Must NOT emit step:complete for the failed act step
    const completedEvents = emittedEvents.filter((e) => e.event === 'step:complete');
    expect(completedEvents).toHaveLength(0);

    // Must emit step:failed
    const failedEvents = emittedEvents.filter((e) => e.event === 'step:failed');
    expect(failedEvents.length).toBeGreaterThan(0);
    expect(failedEvents[0].data.error).toContain('Element #not-found is not clickable');
  });

  it('recoverInterruptedRuns does not elevate interrupted run to completed', () => {
    const repo = makeMockRepo();
    const liveSteps = [
      {
        id: 's1',
        action: 'fill',
        target: '#input',
        data: 'draft text',
        description: '',
        enabled: 1,
        metadata: 'null',
        wait_for_network: 'null',
        assertions: 'null',
      },
    ];

    recoverInterruptedRuns({
      repository: repo as any,
      sseGateway: { emit: vi.fn(), cleanup: vi.fn() } as any,
      listLiveSteps: () => liveSteps,
    });

    // The run had live steps, but it was interrupted!
    // It should save the draft suite but MUST NOT update run status to completed
    expect(repo.updateRunStatus).not.toHaveBeenCalledWith(repo.run.id, 'completed');
    expect(repo.run.status).not.toBe('completed');
  });

  it('finalizeRunCompletion with incomplete or key failures marks run failed rather than completed', () => {
    const repo = makeMockRepo();

    finalizeRunCompletion(
      {
        repository: repo as any,
        sseGateway: { emit: vi.fn(), cleanup: vi.fn() } as any,
      },
      {
        runId: repo.run.id,
        suiteId: 'suite-1',
        caseId: 'case-1',
        refinedSteps: [{ id: 's1', action: 'click', target: '#btn' }],
        incomplete: true,
        incompleteReason: 'Session aborted due to key failure',
      } as any,
    );

    expect(repo.updateRunStatus).not.toHaveBeenCalledWith(repo.run.id, 'completed');
    expect(repo.run.status).toBe('failed');
  });
});
