import { z } from 'zod';
import type {
  JsonValue,
  ValueRef,
  Diagnostic,
  PredicateOperator,
  TemporalAssertion,
  ObservationRef,
  PredicateSpec,
} from './base.ts';
import type {
  ChannelType,
  UiActionType,
  HttpMethod,
  DesignOperation,
  DesignCase,
  TestDesignRevision,
} from './design.ts';
import type {
  LocatorStrategy,
  LocatorPlan,
  TargetBinding,
  ApiBinding,
  BindingPlan,
} from './binding.ts';
import type {
  ExecutableStep,
  ExecutableCase,
  BundleManifest,
  ExecutableBundle,
} from './executable.ts';

// Recursive JsonValue schema
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const ValueRefSchema: z.ZodType<ValueRef> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('literal'), value: JsonValueSchema }),
  z.object({ kind: z.literal('parameter'), key: z.string().min(1) }),
  z.object({ kind: z.literal('secret'), key: z.string().min(1) }),
  z.object({ kind: z.literal('extracted'), key: z.string().min(1) }),
]);

export const DiagnosticSchema: z.ZodType<Diagnostic> = z.object({
  code: z.string().min(1),
  level: z.enum(['error', 'warning', 'info']),
  message: z.string().min(1),
  refs: z.array(z.string()),
  requiresReview: z.boolean(),
  path: z.array(z.string()).optional(),
});

export const PredicateOperatorSchema: z.ZodType<PredicateOperator> = z.enum([
  'eq',
  'ne',
  'contains',
  'notContains',
  'exists',
  'notExists',
  'matches',
  'gt',
  'gte',
  'lt',
  'lte',
]);

export const TemporalAssertionSchema: z.ZodType<TemporalAssertion> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('immediate') }),
  z.object({
    kind: z.literal('eventually'),
    timeoutMs: z.number().positive(),
    intervalMs: z.number().positive(),
  }),
  z.object({
    kind: z.literal('throughout'),
    durationMs: z.number().positive(),
    sampleIntervalMs: z.number().positive().optional(),
  }),
]);

export const ObservationRefSchema: z.ZodType<ObservationRef> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ui'),
    targetId: z.string().min(1),
    property: z.enum(['text', 'value', 'attribute', 'visible', 'enabled', 'checked', 'count']),
    attributeName: z.string().optional(),
  }),
  z.object({
    kind: z.literal('page'),
    pageRef: z.string().min(1),
    property: z.enum(['url', 'title']),
  }),
  z.object({
    kind: z.literal('response'),
    responseRef: z.string().min(1),
    property: z.enum(['status', 'body', 'header']),
    jsonPath: z.string().optional(),
    headerName: z.string().optional(),
  }),
  z.object({
    kind: z.literal('network'),
    watchId: z.string().min(1),
    property: z.enum(['count', 'matched_response']),
  }),
]);

export const PredicateSpecSchema: z.ZodType<PredicateSpec> = z.object({
  id: z.string().min(1),
  conditionIds: z.array(z.string()),
  expectedOrigin: z.enum(['requirement', 'human_decision', 'inferred']),
  observation: ObservationRefSchema,
  operator: PredicateOperatorSchema,
  expected: ValueRefSchema.optional(),
  temporal: TemporalAssertionSchema.optional(),
  failurePolicy: z.enum(['collect', 'stop']).optional(),
});

export const ChannelTypeSchema: z.ZodType<ChannelType> = z.enum(['ui', 'api', 'mixed']);

export const UiActionTypeSchema: z.ZodType<UiActionType> = z.enum([
  'click',
  'dblclick',
  'hover',
  'fill',
  'clear',
  'select',
  'check',
  'uncheck',
  'press',
]);

export const HttpMethodSchema: z.ZodType<HttpMethod> = z.enum([
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'HEAD',
]);

export const LocatorStrategySchema: z.ZodType<LocatorStrategy> = z.enum([
  'testId',
  'role',
  'label',
  'css',
  'xpath',
]);

export const LocatorPlanSchema: z.ZodType<LocatorPlan> = z.object({
  strategy: LocatorStrategySchema,
  value: z.string().min(1),
  options: z
    .object({
      exact: z.boolean().optional(),
      role: z.string().optional(),
    })
    .optional(),
});

export const TargetBindingSchema: z.ZodType<TargetBinding> = z.object({
  targetId: z.string().min(1),
  page: z.string().optional(),
  frame: z.string().optional(),
  locators: z.array(LocatorPlanSchema),
  resolution: z.enum(['unique', 'collection']),
  validationBasis: z.enum(['runtime', 'source-conditional']),
  evidenceRefs: z.array(z.string()),
  approved: z.boolean(),
});

export const ApiBindingSchema: z.ZodType<ApiBinding> = z.object({
  responseRef: z.string().min(1),
  method: z.string().min(1),
  routeTemplate: z.string().min(1),
  endpointRef: z.string().optional(),
  authRef: z.string().optional(),
  approved: z.boolean(),
});

export const BindingPlanSchema: z.ZodType<BindingPlan> = z.object({
  id: z.string().min(1),
  designRevisionId: z.string().min(1),
  assetSnapshotId: z.string().optional(),
  profileRevisionId: z.string().optional(),
  status: z.enum(['unbound', 'proposed', 'validated', 'approved', 'stale', 'unsupported']),
  targets: z.array(TargetBindingSchema),
  apiBindings: z.array(ApiBindingSchema),
  fixtureRefs: z.array(z.string()),
  createdAt: z.string(),
});

export const DesignOperationSchema: z.ZodType<DesignOperation> = z.discriminatedUnion('kind', [
  z.object({
    id: z.string().optional(),
    kind: z.literal('navigate'),
    pageRef: z.string().min(1),
    url: ValueRefSchema,
  }),
  z.object({
    id: z.string().optional(),
    kind: z.literal('ui'),
    targetId: z.string().min(1),
    action: UiActionTypeSchema,
    value: ValueRefSchema.optional(),
    key: z.string().optional(),
  }),
  z.object({
    id: z.string().optional(),
    kind: z.literal('request'),
    responseRef: z.string().min(1),
    method: HttpMethodSchema,
    endpoint: ValueRefSchema,
    headers: z.record(z.string(), ValueRefSchema).optional(),
    body: ValueRefSchema.optional(),
  }),
  z.object({
    id: z.string().optional(),
    kind: z.literal('observe'),
    watchId: z.string().min(1),
    target: ObservationRefSchema,
    mode: z.enum(['start', 'stop']),
  }),
  z.object({
    id: z.string().optional(),
    kind: z.literal('wait'),
    durationMs: z.number().positive().optional(),
    until: PredicateSpecSchema.optional(),
  }),
  z.object({
    id: z.string().optional(),
    kind: z.literal('assert'),
    predicates: z.array(PredicateSpecSchema),
  }),
  z.object({
    id: z.string().optional(),
    kind: z.literal('extract'),
    source: ObservationRefSchema,
    key: z.string().min(1),
  }),
]);

export const DesignCaseSchema: z.ZodType<DesignCase> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  channel: ChannelTypeSchema,
  conditionIds: z.array(z.string()),
  operations: z.array(DesignOperationSchema),
});

export const TestDesignRevisionSchema: z.ZodType<TestDesignRevision> = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  parentRevisionId: z.string().optional(),
  status: z.enum(['draft', 'needs_review', 'approved', 'superseded']),
  cases: z.array(DesignCaseSchema),
  contentHash: z.string().min(1),
  createdAt: z.string(),
});

export const ExecutableStepSchema: z.ZodType<ExecutableStep> = z.discriminatedUnion('kind', [
  z.object({
    id: z.string(),
    kind: z.literal('navigate'),
    pageRef: z.string().min(1),
    url: ValueRefSchema,
  }),
  z.object({
    id: z.string(),
    kind: z.literal('ui'),
    targetId: z.string().min(1),
    binding: TargetBindingSchema,
    action: UiActionTypeSchema,
    value: ValueRefSchema.optional(),
    key: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('request'),
    responseRef: z.string().min(1),
    method: HttpMethodSchema,
    endpoint: ValueRefSchema,
    headers: z.record(z.string(), ValueRefSchema).optional(),
    body: ValueRefSchema.optional(),
    binding: ApiBindingSchema.optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('observe'),
    watchId: z.string().min(1),
    target: ObservationRefSchema,
    mode: z.enum(['start', 'stop']),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('wait'),
    durationMs: z.number().positive().optional(),
    until: PredicateSpecSchema.optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('assert'),
    predicates: z.array(PredicateSpecSchema),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('extract'),
    source: ObservationRefSchema,
    key: z.string().min(1),
  }),
]);

export const ExecutableCaseSchema: z.ZodType<ExecutableCase> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  channel: ChannelTypeSchema,
  conditionIds: z.array(z.string()),
  steps: z.array(ExecutableStepSchema),
});

export const BundleManifestSchema: z.ZodType<BundleManifest> = z.object({
  projectId: z.string().min(1),
  designRevisionId: z.string().min(1),
  bindingPlanId: z.string().min(1),
  semanticHash: z.string().min(1),
});

export const ExecutableBundleSchema: z.ZodType<ExecutableBundle> = z.object({
  schemaVersion: z.literal(2),
  id: z.string().min(1),
  manifest: BundleManifestSchema,
  cases: z.array(ExecutableCaseSchema),
  runtimeRequirements: z.object({
    capabilities: z.array(z.string()),
  }),
  fixtureRefs: z.array(z.string()),
  createdAt: z.string(),
});

export function parseExecutableBundle(raw: unknown): ExecutableBundle {
  return ExecutableBundleSchema.parse(raw);
}
