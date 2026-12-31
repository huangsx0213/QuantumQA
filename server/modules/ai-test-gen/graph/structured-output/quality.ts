import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { nlStepIntentSchema, validateStepContract, type NlStepIntent } from 'shared/recording/nl-intent.ts';
import {
  finalTestCaseContractSchema,
  type CoverageMatrixContract,
} from 'shared/recording/agent-contracts.ts';
import { makeSchemaOpenAICompatible, zodToJsonSchema } from '../nodes/utils.ts';
import { tryExtractJson } from '../nodes/json-extract.ts';
import type { ToolCallRecord } from '../nodes/types.ts';
import {
  arrayFromRecordValues,
  coerceNumber,
  coercedStringSchema,
  formatZodValidationError,
  normalizeAtomicExpected,
  normalizeNlStepIntent,
  normalizeTestLevel,
  nullToEmptyArray,
  nullToUndefined,
} from './helpers.ts';
import type { StructuredOutputProfile } from './profile.ts';
import { throwRepairGap } from './repair-plan.ts';
import { Log } from '../../../../shared/services/logger.ts';

const QualityStepSchema = z.object({
  stepNumber: z.number(),
  action: z.string(),
  intent: nlStepIntentSchema.optional(),
  expected: z.string().max(200),
});

const QualityCaseSchema = z.object({
  ...finalTestCaseContractSchema.shape,
  testData: z.array(coercedStringSchema),
  steps: z.array(QualityStepSchema),
});

const QualityRuntimeSchema = z.object({
  finalTestCases: z.preprocess(
    (value) => Array.isArray(value) ? value : [],
    z.array(QualityCaseSchema).min(1),
  ),
  // Coverage rows supply observations. Reconciliation fills missing rows and computes coverage.
  coverageMatrix: z.object({
    rows: z.array(z.object({
      conditionId: z.string(),
      conditionSummary: z.string(),
      requirementId: z.string(),
      // D1 原则：testLevel 由 reconcileCoverageMatrix 确定性重算
      //（conditionType==='flow' → integration，否则 component）。LLM 实测每次都省略它，
      // 强制必填 → Phase 1 整批失败 → 回退 Phase 2（浪费一轮）。改为可选，由 TS 层兜底。
      testLevel: z.string().optional(),
      primaryTechnique: z.string(),
      category: z.string(),
      conditionType: z.enum(['component', 'flow']).optional(),
      flowStepRef: z.object({
        flowId: z.string(),
        sequence: z.number(),
        actionSummary: z.string().optional(),
      }).optional(),
      coveredByCaseIds: z.array(z.string()),
      coverageStatus: z.enum(['covered', 'missing']),
      notes: z.string().optional(),
    })),
    summary: z.object({
      totalConditions: z.number(),
      coveredConditions: z.number(),
      missingConditions: z.number(),
      byTestLevel: z.record(z.string(), z.number()),
      byTechnique: z.record(z.string(), z.number()),
      byCategory: z.record(z.string(), z.number()),
      // F29: condition-type breakdown so the UI can show component vs flow counts.
      byConditionType: z.record(z.string(), z.number()).optional(),
    }),
  }).optional(),
  // §8.3：质量环节提的新 open 疑问（askedBy:'quality'），可加入账本与用例标记。
  openQuestions: z.array(z.object({
    questionId: z.string().min(1),
    contentHash: z.string().min(1),
    status: z.enum(['open', 'deferred', 'answered', 'rejected', 'expired', 'auto_closed']).default('open'),
    askedBy: z.enum(['user', 'quality', 'analyst', 'designer']).default('quality'),
    title: z.string().min(1).max(200).optional(),
    content: z.string().max(5000).optional(),
    askedAt: z.number().optional(),
    updatedAt: z.number().optional(),
    reopenCount: z.number().optional(),
    resumeId: z.string().optional(),
    relatedRequirementId: z.string().optional(),
    relatedCaseId: z.string().optional(),
  })).default([]),
});

type QualityRuntimeOutput = z.infer<typeof QualityRuntimeSchema>;

interface ExpectedDraftCase {
  id: string;
  conditionId: string;
  requirementId: string;
  expectedTestLevel?: 'component' | 'integration';
  coveredConditions?: string[];
  referencedComponentConditions?: string[];
}

/**
 * Full draft case — Quality merges its emit_review verdicts onto these to
 * produce finalTestCases (Mode A). The coverage-check fields (id/conditionId/
 * requirementId/expectedTestLevel/coveredConditions/referencedComponentConditions)
 * are also used by validateDraftCaseCoverage; the remaining fields are needed
 * only for Mode A merge and are optional so the coverage-only call sites
 * (tests, legacy) keep working. `testLevel` (draft field name) aliases
 * `expectedTestLevel` (coverage-check name).
 */
export interface QualityDraftCase {
  id: string;
  conditionId: string;
  requirementId: string;
  expectedTestLevel?: 'component' | 'integration';
  coveredConditions?: string[];
  referencedComponentConditions?: string[];
  title?: string;
  priority?: string;
  category?: string;
  testLevel?: 'component' | 'integration';
  techniqueApplied?: string;
  preconditions?: string[];
  testData?: string[];
  steps?: Array<{ stepNumber: number; action: string; expected: string; intent?: unknown }>;
  tags?: string[];
}

function validateDraftCaseCoverage(
  parsed: QualityRuntimeOutput,
  expectedDraftCases: ExpectedDraftCase[],
): QualityRuntimeOutput {
  if (expectedDraftCases.length === 0) return parsed;

  const expectedById = new Map(expectedDraftCases.map((draftCase) => [draftCase.id, draftCase]));
  const allowedCoveredConditionIds = new Set(
    expectedDraftCases.flatMap((draftCase) => [
      draftCase.conditionId,
      ...(draftCase.coveredConditions ?? []),
    ]),
  );
  const allowedReferencedConditionIds = new Set(
    expectedDraftCases.flatMap((draftCase) => draftCase.referencedComponentConditions ?? []),
  );
  // F15 degrade-trigger: if NO draft case references any component condition,
  // the batch likely has no component conditions available (flow-only batch with
  // out-of-scope components). Rejecting empty referencedComponentConditions in that
  // case would force an unsatisfiable loop.
  const hasReferencableComponentConditions = allowedReferencedConditionIds.size > 0;
  const seenCaseIds = new Set<string>();

  for (const testCase of parsed.finalTestCases) {
    if (seenCaseIds.has(testCase.id)) {
      throwRepairGap(new z.ZodError([
        {
          code: 'custom',
          path: ['finalTestCases'],
          message: `Duplicate final test case id: ${testCase.id}`,
          input: testCase,
        },
      ]), { type: 'identity-mismatch', entityId: testCase.id, field: 'id', fix: `rename this case to a unique id (duplicate: ${testCase.id})` });
    }
    seenCaseIds.add(testCase.id);

    if (!expectedById.has(testCase.id)) {
      throwRepairGap(new z.ZodError([
        {
          code: 'custom',
          path: ['finalTestCases'],
          message: `Final reviewed case ${testCase.id} does not match any input draft case id`,
          input: testCase,
        },
      ]), { type: 'identity-mismatch', entityId: testCase.id, field: 'id', fix: 'use an existing draft case id' });
    }
  }

  for (const testCase of parsed.finalTestCases) {
    const expected = expectedById.get(testCase.id)!;
    if (testCase.conditionId !== expected.conditionId || testCase.requirementId !== expected.requirementId) {
      throwRepairGap(new z.ZodError([
        {
          code: 'custom',
          path: ['finalTestCases'],
          message: `Final reviewed case ${testCase.id} changed conditionId or requirementId`,
          input: testCase,
        },
      ]), { type: 'identity-mismatch', entityId: testCase.id, field: 'conditionId/requirementId', fix: 'restore the original conditionId and requirementId from the draft case' });
    }
    for (const [field, allowedIds] of [
      ['coveredConditions', allowedCoveredConditionIds],
      ['referencedComponentConditions', allowedReferencedConditionIds],
    ] as const) {
      const missingTraceabilityIds = (expected[field] ?? [])
        .filter((id) => !testCase[field].includes(id));
      if (missingTraceabilityIds.length > 0) {
        throwRepairGap(new z.ZodError([
          {
            code: 'custom',
            path: ['finalTestCases'],
            message: `Final reviewed case ${testCase.id} dropped ${field} IDs: ${missingTraceabilityIds.join(', ')}`,
            input: testCase,
          },
        ]), { type: 'bad-reference', entityId: testCase.id, field, badValue: missingTraceabilityIds.join(', '), fix: `restore the dropped ${field} IDs: ${missingTraceabilityIds.join(', ')}` });
      }
      const foreignTraceabilityIds = testCase[field].filter((id) => !allowedIds.has(id));
      if (foreignTraceabilityIds.length > 0) {
        throwRepairGap(new z.ZodError([
          {
            code: 'custom',
            path: ['finalTestCases'],
            message: `Final reviewed case ${testCase.id} added FOREIGN ${field} IDs: ${foreignTraceabilityIds.join(', ')}`,
            input: testCase,
          },
        ]), { type: 'bad-reference', entityId: testCase.id, field, badValue: foreignTraceabilityIds.join(', '), fix: `remove the foreign ${field} IDs: ${foreignTraceabilityIds.join(', ')}` });
      }
    }
    if (expected.expectedTestLevel && testCase.testLevel !== expected.expectedTestLevel) {
      throwRepairGap(new z.ZodError([
        {
          code: 'custom',
          path: ['finalTestCases'],
          message: `Final reviewed case ${testCase.id} has testLevel="${testCase.testLevel}" but the Designer assigned testLevel="${expected.expectedTestLevel}". Quality MUST NOT change testLevel — restore it to "${expected.expectedTestLevel}".`,
          input: testCase,
        },
      ]), { type: 'wrong-value', entityId: testCase.id, field: 'testLevel', badValue: testCase.testLevel, fix: `restore testLevel to "${expected.expectedTestLevel}"` });
    }
    // F15: integration cases must still declare referencedComponentConditions.
    // Degrade: matches Designer's F11 — when the batch has NO component conditions to
    // reference at all (e.g. only flow conditions were produced), an empty list is
    // legitimate, not a defect — forcing a value would drive an infinite repair loop.
    if (testCase.testLevel === 'integration'
      && testCase.referencedComponentConditions.length === 0
      && hasReferencableComponentConditions) {
      throwRepairGap(new z.ZodError([
        {
          code: 'custom',
          path: ['finalTestCases'],
          message: `Final reviewed case ${testCase.id} is testLevel="integration" but referencedComponentConditions is empty. Integration cases must explicitly name the component conditions they assume as preconditions.`,
          input: testCase,
        },
      ]), { type: 'missing-entity', entityId: testCase.id, field: 'referencedComponentConditions', fix: 'list the component-typed condition ids this integration case assumes as preconditions' });
    }
  }

  const missingIds = expectedDraftCases
    .map((draftCase) => draftCase.id)
    .filter((draftCaseId) => !seenCaseIds.has(draftCaseId));
  if (missingIds.length > 0) {
    throwRepairGap(new z.ZodError([
      {
        code: 'custom',
        path: ['finalTestCases'],
        message: `Missing final reviewed cases for draft case ids: ${missingIds.join(', ')}`,
        input: parsed,
      },
    ]), { type: 'missing-entity', entityId: missingIds.join(','), field: 'finalTestCases', fix: `emit a final review for each missing draft case: ${missingIds.join(', ')}` });
  }

  return parsed;
}

/**
 * F16: anti-redundancy hard check at the Quality layer. For every pair
 * (componentCase, integrationCase) sharing the same requirementId, scan the
 * integration case's `steps[].expected` for verbatim / near-verbatim overlaps
 * with the component case's `steps[].expected`. If substantial overlap is
 * found, the integration case has re-asserted what a sibling component case
 * already covers — a redundancy defect.
 *
 * Heuristic: tokenize each expected into lowercase word-tokens, drop short
 * stopwords, and compute Jaccard overlap. > 0.55 overlap = redundancy signal.
 */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'and', 'or', 'but', 'if', 'then', 'than', 'so', 'to', 'of', 'in', 'on',
  'at', 'for', 'with', 'by', 'from', 'as', 'it', 'its', 'this', 'that',
  'these', 'those', 'i', 'you', 'we', 'they', 'he', 'she',
]);

function tokenize(s: string): Set<string> {
  return new Set(
    String(s ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) if (b.has(t)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

interface RedundancyFlag {
  integrationCaseId: string;
  componentCaseId: string;
  componentExpected: string;
  integrationExpected: string;
  overlap: number;
}

function detectRedundancy(
  finalTestCases: QualityRuntimeOutput['finalTestCases'],
): RedundancyFlag[] {
  const componentCases = finalTestCases.filter((tc) => tc.testLevel === 'component');
  const integrationCases = finalTestCases.filter((tc) => tc.testLevel === 'integration');
  const flags: RedundancyFlag[] = [];
  for (const ic of integrationCases) {
    const icExpecteds = ic.steps.map((s) => s.expected);
    const icTokens = icExpecteds.map(tokenize);
    for (const cc of componentCases) {
      if (cc.requirementId !== ic.requirementId) continue;
      for (let i = 0; i < cc.steps.length; i++) {
        const ccTokens = tokenize(cc.steps[i].expected);
        for (let j = 0; j < icExpecteds.length; j++) {
          const overlap = jaccard(ccTokens, icTokens[j]);
          if (overlap > 0.55) {
            flags.push({
              integrationCaseId: ic.id,
              componentCaseId: cc.id,
              componentExpected: cc.steps[i].expected,
              integrationExpected: icExpecteds[j],
              overlap,
            });
          }
        }
      }
    }
  }
  return flags;
}

function validateAntiRedundancy(
  parsed: QualityRuntimeOutput,
  draftCases: QualityDraftCase[],
): QualityRuntimeOutput {
  const draftById = new Map(draftCases.map((draft) => [draft.id, draft]));
  const changedCaseIds = new Set<string>();
  for (const tc of parsed.finalTestCases) {
    if (!tc.changeLog.some((change) => /redundan|overlap/i.test(change.reason))) continue;
    const draft = draftById.get(tc.id);
    if (!draft) continue;
    const draftSteps = draft.steps?.map((step) => {
      const normalized = normalizeQualityStep(structuredClone(step));
      const baseline = QualityStepSchema.safeParse(normalized);
      return baseline.success ? baseline.data : normalized;
    });
    if ((draftSteps && !isDeepStrictEqual(draftSteps, tc.steps))
      || (draft.testData && !isDeepStrictEqual(draft.testData, tc.testData))) {
      changedCaseIds.add(tc.id);
    }
  }
  const flags = detectRedundancy(parsed.finalTestCases).filter(
    (f) => !changedCaseIds.has(f.integrationCaseId),
  );
  if (flags.length > 0) {
    // Auto-fix: instead of blocking the entire batch with a hard validation
    // error (which the LLM often fails to self-correct across all 3 Phase 2
    // retries), auto-add changeLog entries for the unresolved redundancy.
    // The changeLog entry makes the redundancy visible to the reviewer, who
    // can decide whether to fix it (move to preconditions) or accept it.
    // This is consistent with the D2 cross-batch redundancy pattern: flag,
    // don't delete, let the reviewer decide.
    const log = Log.for('quality:auto-redundancy');
    const byId = new Map(parsed.finalTestCases.map(c => [c.id, c]));
    for (const flag of flags) {
      const tc = byId.get(flag.integrationCaseId);
      if (tc) {
        tc.changeLog.push({
          field: 'steps',
          reason: `redundancy: auto-detected overlap with ${flag.componentCaseId} (overlap=${flag.overlap.toFixed(2)}) — integration step "${flag.integrationExpected}" duplicates component step "${flag.componentExpected}". Reviewer should move to preconditions if needed.`,
        });
        if (tc.status === 'approved') {
          tc.status = 'approved_with_changes';
        }
      }
    }
    const summary = flags
      .slice(0, 5)
      .map((f) => `${f.integrationCaseId} ↔ ${f.componentCaseId} (overlap=${f.overlap.toFixed(2)})`)
      .join('; ');
    log.warn(`Auto-flagged ${flags.length} redundancy issue(s): ${summary}`);
  }
  return parsed;
}

/**
 * Coerce a changeLog from/to value to string. The LLM frequently returns
 * arrays (e.g. when the changed field is coveredConditions), which causes
 * schema validation to fail because from/to are typed as string.
 */
function coerceChangeLogValue(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function normalizeQualityStep(step: unknown) {
  const raw = step && typeof step === 'object' ? step as Record<string, unknown> : {};
  return {
    ...raw,
    stepNumber: coerceNumber(raw.stepNumber),
    intent: normalizeNlStepIntent(raw.intent),
    expected: normalizeAtomicExpected(raw.expected),
  };
}

function makeQualityJsonSchema(draftCases: QualityDraftCase[]) {
  const draftById = new Map(draftCases.map((draft) => [draft.id, draft]));
  return QualityRuntimeSchema.superRefine(({ finalTestCases }, ctx) => {
    for (const [caseIndex, testCase] of finalTestCases.entries()) {
      const draftSteps = (draftById.get(testCase.id)?.steps ?? []).map((step) =>
        QualityStepSchema.safeParse(normalizeQualityStep(structuredClone(step))),
      );
      for (const [stepIndex, step] of testCase.steps.entries()) {
        // A step may move or be renumbered when another step is added or removed.
        const inheritedIndex = draftSteps.findIndex((draft) =>
          draft.success && draft.data.action === step.action && draft.data.expected === step.expected
          && isDeepStrictEqual(draft.data.intent, step.intent),
        );
        if (inheritedIndex >= 0) {
          draftSteps.splice(inheritedIndex, 1);
          continue;
        }
        for (const message of validateStepContract(step.action, step.intent as NlStepIntent | undefined)) {
          ctx.addIssue({ code: 'custom', path: ['finalTestCases', caseIndex, 'steps', stepIndex, 'action'], message });
        }
      }
    }
  });
}

function normalizeFinalTestCase(
  value: unknown,
  fallbackTestLevelById?: Map<string, 'component' | 'integration'>,
): Record<string, unknown> {
  const tc = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const steps = Array.isArray(tc.steps)
    ? tc.steps.map(normalizeQualityStep)
    : tc.steps;

  const changeLog = nullToEmptyArray(tc.changeLog as Record<string, unknown>[] | null | undefined)
    .map((change) => {
      const normalizedChange = change && typeof change === 'object' ? change as Record<string, unknown> : {};
      return {
        ...normalizedChange,
        from: coerceChangeLogValue(normalizedChange.from),
        to: coerceChangeLogValue(normalizedChange.to),
        // schema 要求 changeLog[].reason 为必填 string；LLM 频繁遗漏（undefined/null）。
        // 确定性兜底为空串，避免整批因一个缺失 reason 触发 3 次重试。
        reason: typeof normalizedChange.reason === 'string' ? normalizedChange.reason : '',
      };
    });

  // testLevel: 先按大小写/变体归一化；仍无法映射时回退到 draft 的 expectedTestLevel
  //（Quality 本就不该改 testLevel —— prompt 明确要求 preserve；兜底以 draft 为准）。
  const normalizedTestLevel = normalizeTestLevel(tc.testLevel);
  let testLevel = normalizedTestLevel;
  if (normalizedTestLevel !== 'component' && normalizedTestLevel !== 'integration') {
    const fallback = fallbackTestLevelById?.get(String(tc.id ?? ''));
    if (fallback) testLevel = fallback;
  }

  return {
    ...tc,
    testLevel,
    coveredConditions: nullToEmptyArray(tc.coveredConditions as string[] | null | undefined),
    referencedComponentConditions: nullToEmptyArray(tc.referencedComponentConditions as string[] | null | undefined),
    steps,
    tags: nullToEmptyArray(tc.tags as string[] | null | undefined),
    changeLog,
  };
}

/**
 * Normalize the coverageMatrix produced by the Quality Manager.
 * F27: only nullable optional fields are normalized; required values pass
 * through unchanged so the runtime schema can reject omissions and bad types.
 */
function normalizeCoverageMatrix(raw: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...raw };

  if (Array.isArray(raw.rows)) {
    normalized.rows = raw.rows.map((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;

      const row = { ...value as Record<string, unknown> };
      if (row.conditionType === null) row.conditionType = nullToUndefined(row.conditionType);
      if (row.notes === null) row.notes = nullToUndefined(row.notes);
      if (row.flowStepRef === null) {
        row.flowStepRef = nullToUndefined(row.flowStepRef);
      } else if (row.flowStepRef && typeof row.flowStepRef === 'object' && !Array.isArray(row.flowStepRef)) {
        const flowStepRef = { ...row.flowStepRef as Record<string, unknown> };
        if (flowStepRef.actionSummary === null) {
          flowStepRef.actionSummary = nullToUndefined(flowStepRef.actionSummary);
        }
        row.flowStepRef = flowStepRef;
      }
      return row;
    });
  }

  if (raw.summary && typeof raw.summary === 'object' && !Array.isArray(raw.summary)) {
    const summary = { ...raw.summary as Record<string, unknown> };
    if (summary.byConditionType === null) {
      summary.byConditionType = nullToUndefined(summary.byConditionType);
    }
    normalized.summary = summary;
  }

  return normalized;
}

export function createQualityOutputProfile(draftCases: QualityDraftCase[] = []): StructuredOutputProfile<QualityRuntimeOutput> {
  const qualityJsonSchema = makeQualityJsonSchema(draftCases);
  const expectedDraftCases: ExpectedDraftCase[] = draftCases.map((d) => ({
    id: d.id,
    conditionId: d.conditionId,
    requirementId: d.requirementId,
    expectedTestLevel: d.testLevel ?? d.expectedTestLevel,
    coveredConditions: d.coveredConditions ?? [],
    referencedComponentConditions: d.referencedComponentConditions ?? [],
  }));
  return {
    toolSchema: makeSchemaOpenAICompatible(zodToJsonSchema(QualityRuntimeSchema)),
    emitExtract: (toolCallRecords, contentText, agentName) =>
      tryExtractQualityFromEmitTools(toolCallRecords, contentText, draftCases, agentName),
    shouldAttemptPhase1Extraction(raw: unknown): boolean {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const obj = raw as Record<string, unknown>;
      if ('finalTestCases' in obj) return true;
      // Accept array-like objects: { "0": {...}, "1": {...}, ... }
      const keys = Object.keys(obj);
      return keys.length > 0 && keys.every(k => /^\d+$/.test(k));
    },
    normalize(raw: unknown): unknown {
      let input = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      // Handle array-like objects: { "0": {...}, "1": {...}, ... }
      if (!('finalTestCases' in input) && !('coverageMatrix' in input)) {
        const keys = Object.keys(input);
        if (keys.length > 0 && keys.every(k => /^\d+$/.test(k))) {
          input = { finalTestCases: arrayFromRecordValues<unknown>(input) };
        }
      }
      const fallbackTestLevelById = new Map<string, 'component' | 'integration'>(
        expectedDraftCases
          .filter((d): d is ExpectedDraftCase & { expectedTestLevel: 'component' | 'integration' } => d.expectedTestLevel != null)
          .map((d) => [d.id, d.expectedTestLevel]),
      );
      const normalized: Record<string, unknown> = {
        finalTestCases: arrayFromRecordValues<unknown>(input.finalTestCases)
          .map((tc) => normalizeFinalTestCase(tc, fallbackTestLevelById)),
      };
      // Preserve coverageMatrix if the LLM produced one
      if (input.coverageMatrix && typeof input.coverageMatrix === 'object') {
        normalized.coverageMatrix = normalizeCoverageMatrix(input.coverageMatrix as Record<string, unknown>);
      }
      // Preserve openQuestions (quality env 可提新 open 疑问，需随结果一起透传)
      if (Array.isArray(input.openQuestions)) {
        normalized.openQuestions = input.openQuestions.filter(
          (q) => q && typeof q === 'object' && typeof (q as Record<string, unknown>).questionId === 'string',
        );
      }
      return normalized;
    },
    parse(normalized: unknown, source?: 'emit'): QualityRuntimeOutput {
      // Emit replacements are checked by emit_review. Inherited draft steps can include human edits.
      const schema = source === 'emit' ? QualityRuntimeSchema : qualityJsonSchema;
      const parsed = validateDraftCaseCoverage(schema.parse(normalized), expectedDraftCases);
      return validateAntiRedundancy(parsed, draftCases);
    },
    formatValidationError(error: unknown): string {
      return formatZodValidationError(error, {
        finalTestCases: 'Provide finalTestCases as a non-empty array of reviewed test cases, and preserve every input draft case id exactly once.',
        'finalTestCases.testLevel': 'Each final test case must declare testLevel as either "component" or "integration" (preserve from draft).',
        'finalTestCases.coveredConditions': 'Each final test case must list the Analyst conditionIds it covers.',
        'finalTestCases.referencedComponentConditions': 'Preserve the draft references. Integration cases use an empty list only when no component conditions are available.',
        'finalTestCases.tags': 'Use an array, not null, for tags.',
        'finalTestCases.changeLog': 'Use an array, not null, for changeLog.',
        coverageMatrix: 'Supply coverage rows with condition observations where available. Missing rows and computed coverage are reconciled by the server.',
        'coverageMatrix.rows': 'Each row must reference a real Analyst conditionId and list coveredByCaseIds from finalTestCases.',
        'coverageMatrix.summary': 'Provide totalConditions, coveredConditions, missingConditions, byTestLevel, byTechnique, byCategory. byConditionType is optional but recommended.',
      });
    },
    extractionHints: [
      'Copy unchanged draft step content. For new or edited steps, use supported action verbs and include intent fields required by the verb. Keep expected at or below 200 chars.',
      '- Each step must have exactly ONE action and ONE observable expected result.',
      '- Split semicolon-separated assertions into steps. Remaining semicolons are normalized into conjunctions.',
      '  WRONG: "button is disabled; error message appears" (two assertions)',
      '  RIGHT: split into two steps — step A expected "button is disabled", step B expected "error message appears".',
      '- `action` must be a single operation (no "and"/"then"/"with X/Y" bundling).',
    ].join('\n'),
  };
}

export const qualityOutputProfile: StructuredOutputProfile<QualityRuntimeOutput> = createQualityOutputProfile();

// ============================================================
// D1: Hybrid Coverage Matrix Reconciliation
// TS computes deterministic mapping fields (coveredByCaseIds,
// coverageStatus, summary), LLM provides assessment fields
// (notes, conditionSummary). This eliminates LLM mapping errors
// while preserving semantic evaluation.
// ============================================================

interface ReconcileCondition {
  id: string;
  requirementId: string;
  conditionType?: 'component' | 'flow';
  primaryTechnique?: string;
  category?: string;
  condition: string;
  flowStepRefs?: Array<{ flowId: string; sequence: number; actionSummary?: string }>;
}

export function reconcileCoverageMatrix(
  llmMatrix: QualityRuntimeOutput['coverageMatrix'],
  finalTestCases: QualityRuntimeOutput['finalTestCases'],
  conditions: ReconcileCondition[],
): CoverageMatrixContract {
  // 早退：无条件时返回空矩阵。LLM 未输出 coverageMatrix 时不应早退
  // ——TS 层仍需从 finalTestCases 确定性计算覆盖矩阵。
  if (!conditions.length) return { rows: [], summary: { totalConditions: 0, coveredConditions: 0, missingConditions: 0, byTestLevel: {}, byTechnique: {}, byCategory: {} } } as any;
  const llmRows = llmMatrix?.rows ?? [];

  // A condition needs an exportable primary case. Additional traceability claims stay on the case.
  const caseIdsByCondition = new Map<string, string[]>();
  for (const tc of finalTestCases) {
    if (tc.status !== 'approved' && tc.status !== 'approved_with_changes') continue;
    if (!tc.conditionId) continue;
    const caseIds = caseIdsByCondition.get(tc.conditionId) ?? [];
    caseIds.push(tc.id);
    caseIdsByCondition.set(tc.conditionId, caseIds);
  }

  // Build LLM row lookup (for notes, conditionSummary, flowStepRef)
  const llmRowByCond = new Map<string, any>();
  for (const row of llmRows) {
    llmRowByCond.set(row.conditionId, row);
  }

  // Reconcile each row
  const rows = conditions.map(cond => {
    const llmRow = llmRowByCond.get(cond.id);
    const coveredBy = caseIdsByCondition.get(cond.id) ?? [];
    const conditionType = cond.conditionType ?? (llmRow?.conditionType as 'component' | 'flow' | undefined);
    return {
      conditionId: cond.id,
      conditionSummary: llmRow?.conditionSummary ?? cond.condition.slice(0, 120),
      requirementId: cond.requirementId,
      testLevel: conditionType === 'flow' ? 'integration' : (llmRow?.testLevel ?? 'component'),
      primaryTechnique: cond.primaryTechnique ?? llmRow?.primaryTechnique ?? '',
      category: cond.category ?? llmRow?.category ?? '',
      conditionType,
      flowStepRef: llmRow?.flowStepRef ?? (cond.flowStepRefs?.[0]
        ? { flowId: cond.flowStepRefs[0].flowId, sequence: cond.flowStepRefs[0].sequence, actionSummary: cond.flowStepRefs[0].actionSummary }
        : undefined),
      coveredByCaseIds: coveredBy,
      coverageStatus: (coveredBy.length > 0 ? 'covered' : 'missing') as 'covered' | 'missing',
      notes: llmRow?.notes ?? '',
    };
  });

  // Recompute summary
  const byTestLevel: Record<string, number> = {};
  const byTechnique: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  const byConditionType: Record<string, number> = {};
  let covered = 0;
  for (const row of rows) {
    byTestLevel[row.testLevel] = (byTestLevel[row.testLevel] ?? 0) + 1;
    if (row.primaryTechnique) byTechnique[row.primaryTechnique] = (byTechnique[row.primaryTechnique] ?? 0) + 1;
    if (row.category) byCategory[row.category] = (byCategory[row.category] ?? 0) + 1;
    if (row.conditionType) byConditionType[row.conditionType] = (byConditionType[row.conditionType] ?? 0) + 1;
    if (row.coverageStatus === 'covered') covered++;
  }

  return {
    rows,
    summary: {
      totalConditions: rows.length,
      coveredConditions: covered,
      missingConditions: rows.length - covered,
      byTestLevel,
      byTechnique,
      byCategory,
      byConditionType,
    },
  } as any;
}

// ============================================================
// Mode A emit-extract — emit_review + emit_coverage_row → raw
// ============================================================

/**
 * 从 ReAct 工具调用记录中收集 Quality 的 emit_review / emit_coverage_row 调用，
 * 拼装成 { finalTestCases, coverageMatrix }（待 QualityRuntimeSchema 校验的 raw）。
 *
 * - emit_review 是 patch：final case = draft case（剥 selfReview/postconditions）
 *   + { status, reviewSummary, changeLog }，仅在 LLM 显式给出 steps/testData 时整体替换。
 *   未 review 的 draft case 默认 status=approved + 空 changeLog（覆盖语义由 validateDraftCaseCoverage 兜底校验完整性）。
 * - emit_coverage_row 只提供 conditionSummary/notes；coveredByCaseIds/coverageStatus/
 *   testLevel/primaryTechnique/category/summary 由 reconcileCoverageMatrix 确定性命中，
 *   这里仅给占位值（parse 阶段 schema 通过，节点层 reconcile 重算）。
 * - 同一 caseId/conditionId 多次 emit，后写覆盖前写。
 *
 * 返回 null 表示未走 emit 路径（无 emit_review/emit_coverage_row），或 contentText 中
 * 已有更完整的 finalTestCases JSON（LLM 弃用工具转 JSON）→ 调用方回退 JSON 提取。
 */
function tryExtractQualityFromEmitTools(
  toolCallRecords: ToolCallRecord[],
  contentText: string,
  draftCases: QualityDraftCase[],
  agentName: string,
): Record<string, unknown> | null {
  const reviews = toolCallRecords.filter((r) => r.name === 'emit_review');
  const coverageRows = toolCallRecords.filter((r) => r.name === 'emit_coverage_row');
  if (reviews.length === 0 && coverageRows.length === 0) return null;

  const extractLog = Log.for(`llm:${agentName}:emit-extract`);

  // LLM 弃用工具转 JSON：contentText 里有更完整的 finalTestCases → defer。
  const jsonCases = countFinalTestCasesInText(contentText);
  if (jsonCases > draftCases.length && jsonCases > 0) {
    extractLog.info(`emitted ${reviews.length} review(s) but thinking text has ${jsonCases} final cases — LLM switched to JSON; deferring`);
    return null;
  }

  extractLog.info(`emit_review=${reviews.length}, emit_coverage_row=${coverageRows.length}`);

  // last-write-wins by caseId
  const reviewByCase = new Map<string, Record<string, unknown>>();
  // §8.3：按 caseId 收集质量环节提的新 open 疑问（askedBy:'quality'），用于 questionLedger 写入与用例标记。
  const openQuestionsByCase = new Map<string, Record<string, unknown>[]>();
  const allOpenQuestions: Record<string, unknown>[] = [];
  for (const rec of reviews) {
    if (!rec.input || typeof rec.input !== 'object') continue;
    const caseId = String((rec.input as any).caseId ?? '').trim();
    if (caseId) reviewByCase.set(caseId, rec.input as Record<string, unknown>);
    const openQuestions = Array.isArray((rec.input as any).openQuestions)
      ? (rec.input as any).openQuestions
      : [];
    const valid = openQuestions.filter(
      (q) => q && typeof q === 'object' && String(q.questionId ?? '').trim(),
    );
    if (valid.length > 0) {
      const existing = openQuestionsByCase.get(caseId) ?? [];
      openQuestionsByCase.set(caseId, [...existing, ...valid]);
      allOpenQuestions.push(...valid);
    }
  }

  const finalTestCases: Record<string, unknown>[] = [];
  for (const draft of draftCases) {
    const review = reviewByCase.get(draft.id);
    if (!review) continue;
    // §8：本条用例的未解决疑问在用例中标记。
    const caseQuestions = openQuestionsByCase.get(draft.id) ?? [];
    const unresolvedQuestions = caseQuestions
      .filter((q) => {
        const status = String(q.status ?? 'open');
        return status === 'open' || status === 'deferred';
      })
      .map((q) => ({
        questionId: String(q.questionId),
        status: String(q.status ?? 'open'),
      }));
    finalTestCases.push({
      id: draft.id,
      title: draft.title ?? `Case ${draft.id}`,
      conditionId: draft.conditionId,
      requirementId: draft.requirementId,
      coveredConditions: draft.coveredConditions ?? [],
      referencedComponentConditions: draft.referencedComponentConditions ?? [],
      priority: draft.priority ?? 'medium',
      category: draft.category ?? 'functional',
      testLevel: draft.testLevel ?? draft.expectedTestLevel ?? 'component',
      techniqueApplied: draft.techniqueApplied ?? 'Equivalence Partitioning',
      preconditions: draft.preconditions ?? [],
      testData: draft.testData ?? [],
      steps: draft.steps ?? [],
      tags: draft.tags ?? [],
      status: review.status,
      reviewSummary: review.reviewSummary,
      changeLog: Array.isArray(review.changeLog) ? review.changeLog : [],
      ...(Array.isArray(review.steps) ? { steps: review.steps } : {}),
      ...(Array.isArray(review.testData) ? { testData: review.testData } : {}),
      ...(unresolvedQuestions.length > 0 ? { unresolvedQuestions } : {}),
    });
  }

  // last-write-wins by conditionId
  const rowByCond = new Map<string, Record<string, unknown>>();
  for (const rec of coverageRows) {
    if (!rec.input || typeof rec.input !== 'object') continue;
    const cid = String((rec.input as any).conditionId ?? '').trim();
    if (cid) rowByCond.set(cid, rec.input as Record<string, unknown>);
  }

  const rows = [...rowByCond.values()].map((r) => ({
    conditionId: String(r.conditionId ?? ''),
    conditionSummary: String(r.conditionSummary ?? ''),
    requirementId: '',
    testLevel: 'component',
    primaryTechnique: '',
    category: '',
    coveredByCaseIds: [],
    coverageStatus: 'missing',
    notes: String(r.notes ?? ''),
  }));

  const coverageMatrix = {
    rows,
    summary: {
      totalConditions: rows.length,
      coveredConditions: 0,
      missingConditions: rows.length,
      byTestLevel: {} as Record<string, number>,
      byTechnique: {} as Record<string, number>,
      byCategory: {} as Record<string, number>,
    },
  };

  return {
    finalTestCases,
    coverageMatrix,
    // §8.3：质量环节提的新 open 疑问，由调用方（quality node）写入 questionLedger。
    openQuestions: allOpenQuestions,
  };
}

function countFinalTestCasesInText(contentText: string): number {
  if (!contentText || typeof contentText !== 'string') return 0;
  const parsed = tryExtractJson(contentText, { allowTruncatedRepair: true });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
  const list = (parsed as any).finalTestCases;
  return Array.isArray(list) ? list.length : 0;
}
