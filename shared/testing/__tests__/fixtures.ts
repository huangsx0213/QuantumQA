import type {
  RequirementSnapshot,
  CoverageBaseline,
  TestDesignRevision,
  BindingPlan,
  CompileContext,
  ExecutableBundle,
  ExecutionProfile,
  TargetBinding,
  ApiBinding,
  ExecutableCase,
  ExecutableStep,
  RunReportV2,
} from '../contracts/index.ts';

export const DEFAULT_PROJECT_ID = 'proj-v2-test';
export const DEFAULT_SNAPSHOT_ID = 'snap-req-1';
export const DEFAULT_DESIGN_REVISION_ID = 'rev-design-1';
export const DEFAULT_BINDING_PLAN_ID = 'plan-binding-1';
export const DEFAULT_PROFILE_ID = 'prof-dev-1';
export const DEFAULT_BUNDLE_ID = 'bundle-v2-1';

export function makeRequirementSnapshot(
  overrides?: Partial<RequirementSnapshot>,
): RequirementSnapshot {
  return {
    id: DEFAULT_SNAPSHOT_ID,
    projectId: DEFAULT_PROJECT_ID,
    documentSnapshotIds: ['doc-1'],
    acceptanceCriteria: [
      { id: 'ac-1', text: 'User can enter credentials and log in successfully' },
      { id: 'ac-2', text: 'Empty password must reject login with validation error' },
    ],
    semanticHash: 'hash-req-semantic-001',
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeCoverageBaseline(
  overrides?: Partial<CoverageBaseline>,
): CoverageBaseline {
  return {
    id: 'base-cov-1',
    requirementSnapshotId: DEFAULT_SNAPSHOT_ID,
    conditions: [
      {
        id: 'cond-1',
        requirementId: 'ac-1',
        title: 'Valid login flow',
        category: 'flow',
        channel: 'ui',
        obligation: true,
      },
      {
        id: 'cond-2',
        requirementId: 'ac-2',
        title: 'Empty password validation',
        category: 'error',
        channel: 'ui',
        obligation: true,
      },
    ],
    channelObligations: {
      'cond-1': 'ui',
      'cond-2': 'ui',
    },
    decisions: [
      { conditionId: 'cond-1', decision: 'include' },
      { conditionId: 'cond-2', decision: 'include' },
    ],
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeDesignRevision(
  overrides?: Partial<TestDesignRevision>,
): TestDesignRevision {
  return {
    id: DEFAULT_DESIGN_REVISION_ID,
    projectId: DEFAULT_PROJECT_ID,
    status: 'approved',
    cases: [
      {
        id: 'case-design-1',
        name: 'Login Form Submission',
        channel: 'ui',
        conditionIds: ['cond-1'],
        operations: [
          {
            id: 'op-1',
            kind: 'navigate',
            pageRef: 'login-page',
            url: { kind: 'literal', value: '/login' },
          },
          {
            id: 'op-2',
            kind: 'ui',
            targetId: 'input-username',
            action: 'fill',
            value: { kind: 'literal', value: 'admin' },
          },
          {
            id: 'op-3',
            kind: 'ui',
            targetId: 'btn-submit',
            action: 'click',
          },
          {
            id: 'op-4',
            kind: 'assert',
            predicates: [
              {
                id: 'pred-1',
                conditionIds: ['cond-1'],
                expectedOrigin: 'requirement',
                observation: {
                  kind: 'ui',
                  targetId: 'welcome-heading',
                  property: 'visible',
                },
                operator: 'eq',
                expected: { kind: 'literal', value: true },
              },
            ],
          },
        ],
      },
    ],
    contentHash: 'hash-design-001',
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeTargetBinding(overrides?: Partial<TargetBinding>): TargetBinding {
  return {
    targetId: 'target-1',
    locators: [
      { strategy: 'testId', value: 'submit-button' },
      { strategy: 'css', value: '#submit' },
    ],
    resolution: 'unique',
    validationBasis: 'runtime',
    evidenceRefs: ['evidence-1'],
    approved: true,
    ...overrides,
  };
}

export function makeApiBinding(overrides?: Partial<ApiBinding>): ApiBinding {
  return {
    responseRef: 'resp-login',
    method: 'POST',
    routeTemplate: '/api/login',
    approved: true,
    ...overrides,
  };
}

export function makeBindingPlan(overrides?: Partial<BindingPlan>): BindingPlan {
  return {
    id: DEFAULT_BINDING_PLAN_ID,
    designRevisionId: DEFAULT_DESIGN_REVISION_ID,
    status: 'approved',
    targets: [
      makeTargetBinding({ targetId: 'input-username', locators: [{ strategy: 'testId', value: 'username-input' }] }),
      makeTargetBinding({ targetId: 'btn-submit', locators: [{ strategy: 'testId', value: 'submit-btn' }] }),
      makeTargetBinding({ targetId: 'welcome-heading', locators: [{ strategy: 'testId', value: 'welcome-msg' }] }),
    ],
    apiBindings: [makeApiBinding()],
    fixtureRefs: ['fix-db-clean'],
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeExecutionProfile(
  overrides?: Partial<ExecutionProfile>,
): ExecutionProfile {
  return {
    id: DEFAULT_PROFILE_ID,
    projectId: DEFAULT_PROJECT_ID,
    revision: 1,
    autOrigins: ['http://localhost:3000'],
    executionLocation: 'local',
    roles: {
      admin: { secretRef: 'sec-admin-password' },
    },
    fixturePolicy: {
      allowReset: true,
      allowedEndpoints: ['http://localhost:3000/api/test/reset'],
    },
    deploymentEvidence: {
      version: '1.0.0-test',
      commit: 'abc1234',
    },
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeBundle(overrides?: Partial<ExecutableBundle>): ExecutableBundle {
  const steps: ExecutableStep[] = [
    {
      id: 'step-nav',
      kind: 'navigate',
      pageRef: 'login-page',
      url: { kind: 'literal', value: 'http://localhost:3000/login' },
    },
    {
      id: 'step-fill',
      kind: 'ui',
      targetId: 'input-username',
      binding: makeTargetBinding({ targetId: 'input-username' }),
      action: 'fill',
      value: { kind: 'literal', value: 'testuser' },
    },
    {
      id: 'step-submit',
      kind: 'ui',
      targetId: 'btn-submit',
      binding: makeTargetBinding({ targetId: 'btn-submit' }),
      action: 'click',
    },
    {
      id: 'step-assert',
      kind: 'assert',
      predicates: [
        {
          id: 'pred-login-success',
          conditionIds: ['cond-1'],
          expectedOrigin: 'requirement',
          observation: {
            kind: 'ui',
            targetId: 'welcome-heading',
            property: 'visible',
          },
          operator: 'eq',
          expected: { kind: 'literal', value: true },
        },
      ],
    },
  ];

  const cases: ExecutableCase[] = [
    {
      id: 'case-exec-1',
      name: 'Execute Login Flow',
      channel: 'ui',
      conditionIds: ['cond-1'],
      steps,
    },
  ];

  return {
    schemaVersion: 2,
    id: DEFAULT_BUNDLE_ID,
    manifest: {
      projectId: DEFAULT_PROJECT_ID,
      designRevisionId: DEFAULT_DESIGN_REVISION_ID,
      bindingPlanId: DEFAULT_BINDING_PLAN_ID,
      semanticHash: 'hash-bundle-semantic-001',
    },
    cases,
    runtimeRequirements: {
      capabilities: ['ui_browser', 'http'],
    },
    fixtureRefs: ['fix-db-clean'],
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeCompileContext(overrides?: Partial<CompileContext>): CompileContext {
  return {
    designRevision: makeDesignRevision(),
    bindingPlan: makeBindingPlan(),
    approvals: [
      {
        id: 'appr-1',
        projectId: DEFAULT_PROJECT_ID,
        revisionId: DEFAULT_DESIGN_REVISION_ID,
        contentHash: 'hash-design-001',
        approvalKind: 'business',
        actor: 'product-owner@test.com',
        timestamp: '2026-11-01T00:00:00.000Z',
      },
    ],
    profile: makeExecutionProfile(),
    capabilities: {
      supportedChannels: ['ui', 'api', 'mixed'],
      supportedOperators: ['eq', 'ne', 'contains', 'notContains', 'exists', 'notExists', 'matches'],
      allowBrowser: true,
      allowHttp: true,
    },
    ...overrides,
  };
}

export function makeRunReport(overrides?: Partial<RunReportV2>): RunReportV2 {
  return {
    runId: 'run-report-1',
    bundleId: DEFAULT_BUNDLE_ID,
    attempt: 1,
    completion: 'completed',
    verdict: 'passed',
    cases: [
      {
        caseId: 'case-exec-1',
        verdict: 'passed',
        durationMs: 120,
        stepResults: [
          {
            stepIndex: 0,
            kind: 'navigate',
            durationMs: 50,
            predicates: [],
          },
          {
            stepIndex: 1,
            kind: 'ui',
            durationMs: 30,
            predicates: [],
          },
          {
            stepIndex: 2,
            kind: 'ui',
            durationMs: 25,
            predicates: [],
          },
          {
            stepIndex: 3,
            kind: 'assert',
            durationMs: 15,
            predicates: [
              {
                predicateId: 'pred-login-success',
                status: 'passed',
                actual: { status: 'value', value: true },
                expected: true,
              },
            ],
          },
        ],
      },
    ],
    durationMs: 125,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}
