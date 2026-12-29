# AI Test Generation Strategy & Architecture

## 1. Applicable Standards

This document defines the test case generation strategy for the `e2e_test` platform. All design decisions are grounded in the following international standards:

| Standard | Full Title | Relevant Sections |
|----------|-----------|-------------------|
| **ISTQB CTFL 4.0** | ISTQB Certified Tester Foundation Level Syllabus v4.0 (2023) | Ch 2.2 Test Levels; Ch 4.2 Black-Box Test Techniques; Ch 4.4 Experience-Based Test Techniques |
| **ISO/IEC/IEEE 29119-1** | Software and Systems Engineering -- Software Testing -- Part 1: General Concepts | Clause 4: Test Process; Clause 5.3: Test Design |
| **ISO/IEC/IEEE 29119-3** | Part 3: Test Documentation | Clause 9.4: Test Case Specification (action + expected result per step) |
| **ISO/IEC/IEEE 29119-4** | Part 4: Test Techniques | Clause 5: Specification-Based Techniques; Clause 7: Coverage Measurement |
| **IEEE 829-2008** | Standard for Software and System Test Documentation | Clause 8: Test Procedure Specification (atomic, repeatable steps) |

---

## 2. Design Principles

### 2.1 Separation of Test Levels (ISTQB CTFL 4.0 Ch 2.2)
ISTQB defines distinct test levels, each with a dedicated objective. Mixing objectives across levels leads to redundancy and wasted effort.
*   **Component Testing** focuses on verifying the internal logic of a single module -- input validation, boundary values, error handling.
*   **Integration / System Testing** focuses on verifying the interactions between modules -- state transfer, interface contracts, end-to-end workflows.
**Applied Rule**: The Analyst assigns every test condition a `conditionType` of `component` (atomic single-component behavior) or `flow` (cross-component interaction). Each Epic selected for a run is processed as one mixed batch containing both its selected component Stories and selected Flow Stories. The Designer derives each case's `testLevel` from the condition (`component` → `component`, `flow` → `integration`) and must not override it. Flow conditions must not re-verify atomic behaviors already covered by component conditions; anti-redundancy gates in the Designer (F12) and Quality Manager (F16) enforce this overlap rule instead of separate sequential component/flow stages.

### 2.2 Orthogonal Coverage Dimensions (ISO/IEC/IEEE 29119-4 Clause 7)
*   **Requirement Coverage**: Every acceptance criterion (AC) must be exercised by at least one test condition using an appropriate specification-based technique (Equivalence Partitioning, Boundary Value Analysis, Decision Table Testing).
*   **Transition / Path Coverage**: Every critical state transition across modules must be exercised by at least one integration test case.
**Applied Rule**: Every batch's Quality Manager produces a Coverage Matrix. `reconcileCoverageMatrix` deterministically recomputes `coveredByCaseIds`, `coverageStatus`, `testLevel`, `primaryTechnique`, `category`, and `summary` from the batch's final test cases and conditions; the LLM only supplies semantic `conditionSummary`/`notes`. A condition counts as covered only when an exportable primary case (`status` `approved` or `approved_with_changes`) has `conditionId` equal to the condition. Cross-batch deduplication uses the run-scoped `CoverageIndex` (serialized into `test_gen_runs.state` and rebuildable from completed agent logs) plus optional `referenceRunIds` from prior completed runs; coverage is not stored in a project-wide table.

### 2.3 Risk-Based Prioritization (ISTQB CTFL 4.0 Ch 4.4)
The pipeline has no separate end-of-flow Error Guessing stage. Risk assessment is performed inside the Analyst's condition derivation (`analyst_rules`): each requirement is rated on Likelihood (complexity, novelty, dependencies, defect history) and Impact (business criticality, data exposure, blast radius), and `priority`/`riskLevel` are assigned from those axes (`critical` requires both high). The Analyst applies ISTQB black-box techniques (EP, BVA, Decision Table, State Transition, Use Case) to the selected scope and records the rationale for every condition.

### 2.4 Atomic Test Steps (ISTQB / IEEE 829 / ISO 29119-3)
**Applied Rule**: The Test Designer agent is constrained to produce atomic steps that can be directly mapped to a single browser automation command (e.g., Playwright `click()`, `fill()`, `selectOption()`). Scripted runtime gates enforce a closed action-verb vocabulary (first word of `action`) and the verb/intent contract; compound-action signals (`while <gerund>`, `, then`, `but leave/without`, `both`, semicolon-separated expectations) are flagged as `_needsReview` for the Quality Manager instead of rejecting the batch, and `action`/`expected` are capped at 200 characters.

### 2.5 Per-Batch Global Context (Agile Architecture)
The current implementation has no Phase 0 cached `Global Test Blueprint`. For each Epic batch, the orchestrator and preparation node inject:
*   `globalEpicIndex`: epic-level summary with story/AC counts, status breakdown, and child titles;
*   `crossEpicDependencies`: cross-epic references derived from AC `relatedRequirementIds`;
*   `previousBatchCoverageSummary`: accumulated condition/case counts for requirements from earlier batches in the run (and from optional `referenceRunIds`);
*   `relevantFlowBlueprints`: user-selected flows plus flows whose steps reference requirements in the batch;
*   an optional bound `htmlKnowledgeReference` used only through `html_knowledge_query` as untrusted supporting evidence.

Batches are processed sequentially by Epic (`mixed` component + flow). Each batch is executed through the LangGraph graph with its own checkpointer thread, so interrupt/resume and failed-node retry remain scoped to the batch.

---

## 3. Generation Pipeline

The pipeline processes one **mixed** batch per Epic that has at least one selected non-flow Story or approved selected Flow Story. Within a batch, the fixed 8-node LangGraph StateGraph runs in this order:

`preparation → analyst → checkpoint_1 → designer → checkpoint_2 → quality → checkpoint_3 → complete`

**Batch selection and pre-flight validation** (`orchestrator.ts`):
*   The client selects component stories (`requirementIds`) and flow stories (`flowIds`); both are grouped by their root Epic.
*   Before execution, every selected flow story must exist, have `isFlow = true`, and be `APPROVED`. Its AC `relatedRequirementIds` must point to existing `APPROVED` requirements, and every selected component story must be `APPROVED`. Failing checks raise `ValidationError` with phase `preflight`.
*   Orphan selections whose root is not a top-level Epic are skipped with a warning.
*   Flow-referenced component stories are injected into the batch prompt as context (`flowReferencedComponentContext`); they do not create extra batches.

### 3.1 Node Sequence

| Node | Behavior | Output / State |
|------|----------|----------------|
| `preparation` | No LLM call. Computes `crossEpicDependencies` from AC `relatedRequirementIds` and filters `relevantFlowBlueprints` (user-selected flows + flows sharing batch requirements). | Sets `phase: 'analysis'` |
| `analyst` | Test Analyst derives `testConditions` and `requirementAnalysis` using the Analyst output profile (Mode A or B). | `requirementAnalysis`, `testConditions`, `phase: 'review-conditions'` |
| `checkpoint_1` | Gates conditions (see §3.2). | In auto/interactive approve: `approvedConditions`, `phase: 'design'` |
| `designer` | Test Designer converts approved conditions into `draftTestCases` (§3.4). | `draftTestCases`, `phase: 'review-draft'` |
| `checkpoint_2` | Gates draft cases. | Approve: `approvedDraftCases`, `phase: 'quality'` |
| `quality` | Quality Manager reviews drafts, produces `finalTestCases` and reconciled `coverageMatrix`. | `finalTestCases`, `coverageMatrix`, `phase: 'final-review'` |
| `checkpoint_3` | Final review gate. In auto mode sets `qualityGaps` from `summarizeQualityOutputs([state])`. | `phase: 'complete'`, `qualityGaps` |
| `complete` | Terminal marker. | `phase: 'complete'` |

### 3.2 Checkpoint Behavior (auto / interactive)

*   **Auto mode**
    *   `checkpoint_1` (conditions) and `checkpoint_2` (draft cases): if the producing agent yielded no items, the checkpoint sends the agent back once (`emptyOutputRetried`) with `humanReviewFeedback` demanding at least one condition/case. A second empty result throws an error and fails the batch. Non-empty output is auto-approved (`approvedConditions` / `approvedDraftCases`) and advances.
    *   `checkpoint_3`: computes `qualityGaps` via `summarizeQualityOutputs([state])` and advances to `complete` (no human review).
*   **Interactive mode**
    *   Each checkpoint interrupts with `{ checkpointNumber, phase, conditions/analysis, cases, matrix }` and the run becomes `WAITING_REVIEW`.
    *   **Approve** advances to the next node, storing `approvedConditions` (cp1), `approvedDraftCases` (cp2), or `finalTestCases` + `coverageMatrix` (cp3); the response may also carry edited data.
    *   **Retry** returns to the producing agent (cp1 → `analyst`, cp2 → `designer`, cp3 → `quality`) with `humanReviewFeedback`.
    *   Checkpoint edits can be saved while waiting (`saveCheckpointEdits`): cp1 `conditions`/`analysis`, cp2 `cases`, cp3 `cases`/`matrix`; edits update both LangGraph state and the corresponding agent log.

### 3.3 Output Modes: Tool-Use (Mode A) and JSON (Mode B)

Every agent must pick **one** output mode for the entire batch; mixing is rejected as incomplete coverage. Any `emit_*` tool call locks the agent into Mode A; if no emit call is made, the agent must emit one complete ```` ```json ``` ```` block at the end (Mode B).

| Agent | Mode A tools | Mode B payload |
|-------|--------------|----------------|
| Analyst | `emit_analysis` once + `emit_condition` once per condition | `{ requirementAnalysis, testConditions }` |
| Designer | `emit_case` once per case (metadata + full `steps` array) | `{ draftTestCases }` |
| Quality | `emit_review` once per draft case + `emit_coverage_row` once per condition | `{ finalTestCases, coverageMatrix? }` |

Mode A records are assembled last-write-wins by id (`emit_condition`, `emit_case`, `emit_review`, `emit_coverage_row`). If the model abandons tools and writes a fuller JSON block in message content, emit extraction defers and the normal JSON extraction path is used. Mode A's tool schema enforces closed enums (e.g., `conditionType`, `verb`, `status`) at call time; Mode B relies on runtime schema validation.

### 3.4 Structured Output Profiles and Validation Rules

*   **Analyst (`createAnalystOutputProfile`)**
    *   Requires a non-empty `testConditions` array with all contract fields.
    *   `conditionType` must be `component` or `flow`; a `flow` condition must have at least one `flowStepRefs` entry.
    *   `primaryTechnique: "Use Case Testing"` requires `conditionType: "flow"`.
    *   `requirementId` outside the batch is auto-remapped from an AC/flow-blueprint ID to its parent story when possible; otherwise the condition is rejected with a repair gap.
    *   `dependencies` must reference real condition IDs (same output or external previous-batch condition IDs); fabricated/unknown IDs are rejected.
    *   Hallucinated `flowStepRefs[].flowId` values are remapped by matching `actionSummary`; any flow blueprint step not referenced by a flow condition gets an auto-generated stub flow condition (`C-###`) so every step is covered.
*   **Designer (`createDesignerOutputProfile`)**
    *   Requires a non-empty `draftTestCases` array. Each input condition must have at least one primary case (`conditionId`); missing conditions are rejected as a repair gap.
    *   Duplicate case IDs, unknown `conditionId`, mismatched `requirementId`, or `testLevel` not matching the condition type (`flow` → `integration`, `component` → `component`) are rejected.
    *   `coveredConditions` must contain condition IDs; a value matching a unique condition's `requirementId` is auto-remapped, otherwise rejected. An empty list defaults to `[conditionId]`.
    *   Integration cases must list `referencedComponentConditions` when at least one same-batch component condition or external component reference exists (F11); every reference must exist and be `component`-typed (F12). When no component condition is referencable, an empty list is accepted.
    *   Each step is checked against the shared step contract: first word must be one of the 20 generatable action verbs (`navigate, fill, clear, select, press, click, doubleClick, rightClick, hover, drag, toggle, check, uncheck, upload, scroll, switchTo, dialog, waitFor, verify, extract`; reserved `api`/`runModule` are rejected); `verify`/`waitFor` require `intent.expectation`; `fill`/`select`/`navigate`/`upload`/`press` require `intent.data`; `element-state` value ∈ `enabled|disabled|checked|unchecked`; `navigate` data has no whitespace; `action`/`expected` ≤ 200 characters; `expectation.kind` excludes `transient`.
    *   Compound actions and semicolon-separated expectations are flagged with `_needsReview` for the Quality Manager, not rejected.
    *   `selfReview` defaults to score 7 with empty lists when omitted or invalid.
*   **Quality (`createQualityOutputProfile`)**
    *   Requires a non-empty `finalTestCases` array with exactly one verdict per input draft case ID (missing or extra IDs rejected; duplicate IDs rejected).
    *   `id`, `conditionId`, and `requirementId` must be unchanged from the draft; `testLevel` must not be changed; original `coveredConditions` and `referencedComponentConditions` must be preserved and may not gain foreign IDs.
    *   Integration cases must still carry `referencedComponentConditions` when the batch has referencable component conditions (F15); otherwise empty is valid.
    *   New or edited steps are validated against the step contract (Mode B JSON path and Mode A `emit_review` replacements); unchanged inherited draft steps are exempt so human checkpoint edits remain valid. Semicolons in `expected` are normalized to `" and "`.
    *   Component-vs-integration overlap is auto-detected (token Jaccard > 0.55 for the same `requirementId`): instead of rejecting the batch, a `changeLog` entry with reason `redundancy: ...` is appended and `approved` becomes `approved_with_changes`.
    *   The coverage matrix rows/summary are reconciled deterministically after parsing; missing coverage rows are backfilled from condition text.

### 3.5 Cross-Batch Reference Rules

*   Analyst `dependencies`: only real condition IDs — from the same output (mixed mode) or from `previous_batch_conditions_query` (earlier batches). Compound IDs like `component:req-xxx:F-001` are rejected.
*   Designer `referencedComponentConditions`: use the plain `id` (`C-001`) for a component condition in the current batch. For an earlier batch, copy the `availableComponentConditions[].referenceId` value verbatim, formatted as `component:<requirementId>:<conditionId>`. Only `component`-typed conditions may be referenced.
*   External component references are loaded from the run-scoped `CoverageIndex` (rebuilt from state/logs, including `referenceRunIds`) via `loadComponentConditions`; `previous_batch_conditions_query` and `previous_batch_cases_query` expose prior-batch conditions/cases on demand.
*   Quality `previousBatchCoverage` is provided in the user message for the D2 cross-batch redundancy check.

### 3.6 Retry and Repair Strategy

*   **Pipeline-level retry**: a failed run can be retried from the last LangGraph checkpoint (`retryFromLastCheckpoint` reruns the failed node). When no checkpoint is usable, the batch input is rebuilt from the run config + requirement source; unambiguous completed Analyst/Designer outputs are recovered from agent logs, otherwise the batch restarts from scratch. Later batches continue after recovery.
*   **LLM call repair** (`callLLMWithStructuredOutput`):
    1. Phase 1 ReAct up to 40 rounds (`TEST_GEN_MAX_REACT_ROUNDS` override); Phase 1 temperature 0.5.
    2. Mode A emit extraction is validated; on failure, **Phase 1.25 emit-repair** retries up to 3 attempts with only `emit_*` tools and the validation gaps. If missing entities remain, **Phase 1.26 targeted completion** runs once asking only for the missing entities.
    3. Otherwise Phase 1 JSON extraction and a Phase 1.5 nudge (only when no JSON block was found, preserving full tool context) are attempted.
    4. **Phase 2 extraction** sends a condensed conversation with the JSON schema, extraction hints, and ground-truth facts; it retries up to 2 attempts with validation-error feedback (temperature 0).
    5. Truncated output raises `TruncatedOutputError` and is not retried; the batch must shrink.

### 3.7 Quality Gates, Gap Semantics, and Run Status

*   Review verdicts are `approved`, `approved_with_changes`, or `rejected`. Only `approved` and `approved_with_changes` are exportable and count toward coverage; `rejected` cases are excluded from coverage and export.
*   `summarizeQualityOutputs` de-duplicates exportable cases by `caseExportKey = JSON.stringify([title, conditionId])`. Historical logs without a `status` field are treated as `approved`.
*   A run completes with `COMPLETED_WITH_GAPS` when `batchesWithGaps > 0` or `totalCases === 0`; otherwise it completes as `COMPLETED`. `batchesWithGaps` counts missing batch outputs (`totalBatches - outputs.length`) plus any batch that has `qualityGaps === true`, zero approved cases, or `coverageMatrix.summary.missingConditions > 0`.
*   `checkpoint_3` in auto mode records the batch-level `qualityGaps` flag from `summarizeQualityOutputs([state])` before the final status is computed for the run.
*   **Output selection**: `getLatestQualityOutputs` selects the latest `COMPLETED` `quality_manager` log per batch whose `output_data.finalTestCases` is an array, ordered by batch. The same `latestQualityOutputs` helper is used by the client detail view. `finishRun`, `getRunInfo.quality_summary`, and `saveCases` all read from this selection.

### 3.8 Save / Export Semantics

*   `saveCases(runId)` loads the latest quality outputs for the run and summarizes them.
*   If no exportable cases exist, it throws `ConflictError` with rejected/missing counts.
*   Existing NL test cases in the project are de-duplicated by `caseExportKey`; duplicates are skipped.
*   New cases are saved with `status: 'APPROVED'` and a fresh id (the generated id is cleared). The response returns `{ saved, ...stats }` where stats include `totalCases`, `rejectedCount`, `missingCount`, `duplicateCount`, `batchesWithGaps`.
*   Rejected cases and cases not in the approved whitelist are never saved, even though they remain visible in run logs.

### 3.9 Prompt Version and Custom Prompt Overrides

*   `computePromptVersion()` returns `ai-test-gen-v4`; the value is persisted on the run (`prompt_version`) for LLM response cache invalidation and must be bumped when prompts, skills, or extraction schemas change.
*   Per-project, per-agent custom prompts are stored in `test_gen_prompt_overrides`. When a custom prompt is used, `buildSystemPrompt` prepends a role-specific `Runtime Contract` (required tool workflow, Mode A/B rules) and replaces supported variables (`{batch.currentBatch}`, `{batch.totalBatches}`, `{currentBatch.length}`, `{projectContext.name}`, `{mode}`/`{generationMode}`). When HTML knowledge is bound, the HTML source-of-truth policy and role guidance are appended to either default or custom prompts.

---

## 4. Test Step Atomicity Specification

### 4.1 Five Golden Rules

| # | Rule | Good Example | Bad Example (Composite Step) |
|---|------|-------------|-------------|
| 1 | **Single Action** | "Click the button labeled 'Sign In'" | "Fill in the form and submit it" |
| 2 | **Single Assertion** | "Button text changes to 'Signing in...'" | "Login succeeds and dashboard loads with stats" |
| 3 | **Element Identifiable**| "Type `admin` in the input with placeholder 'Username'" | "Enter the username" |
| 4 | **Concrete Data** | "Type `admin123`" | "Enter a valid password" |
| 5 | **No Implicit State** | Previous expected: "URL is /dashboard"; Current action: "On /dashboard, click 'Manage Users' link" | "Click 'Manage Users'" (assumes page context) |

### 4.2 NL-to-Code Mapping

| `NlTestCaseStep` Component | Playwright Automation Mapping | Example |
|----------------------------|-------------------|---------|
| Verb in `action` | Action API | "Type" -> `fill()`, "Click" -> `click()` |
| Element description in `action`| Stagehand/UI-TARS Locator | "input with placeholder 'Username'" -> `locator` targeting |
| Data value in `action` | Method Parameter | "`admin`" -> passed as `fill('admin')` |
| `expected` field | Assertion API | "displays text 'admin'" -> `expect(locator).toHaveValue('admin')` |

---

## 5. Implementation Reference

Run `npx vite build` from the repository root when changing client imports of shared test-generation code. The production build checks the browser module graph using `vite.config.ts`. Vitest uses its own module aliases and can pass when the browser build cannot resolve an import.

### 5.1 Orchestrator Batching

The orchestrator (`server/modules/ai-test-gen/orchestrator.ts`) executes selected requirements as follows:

```typescript
// One mixed batch per Epic (component + flow merged)
const { epics, rootGroups } = groupRequirementsByEpic(allIndex, selectedIds);
const totalBatches = computeTotalSubBatches(epics, rootGroups, reqMap);
for (const epic of epics) {
  const componentStoryIds = /* selected non-flow stories under epic */;
  const flowStoryIds = /* selected APPROVED flow stories under epic */;
  const combinedStoryIds = [...componentStoryIds, ...flowStoryIds];
  if (combinedStoryIds.length === 0) continue;

  const batchInput = buildBatchInputState({
    epic, combinedStoryIds, generationMode: 'mixed',
    selectedFlowIds: flowIds, flowReferencedComponentContext,
    previousBatchCoverageSummary: accumulatedCoverage.summaryList(),
    globalEpicIndex, globalStats, htmlKnowledgeReference,
  });
  const outcome = await session.startBatch(batchInput, `${runId}-batch-${epic.id}-mixed`);
  if (outcome.type === 'interrupt') {
    setRunWaiting(outcome.interrupt.phase);
    return; // resume with checkpoint state and continue remaining batches
  }
  accumulate(outcome.result.lastState, accumulatedCoverage);
  persistRunStateCoverage(runId, accumulatedCoverage);
}
```

Pre-flight validation runs before the loop: selected flow stories must be `APPROVED` flow stories, their AC `relatedRequirementIds` must exist and be `APPROVED`, and selected component stories must be `APPROVED`. Flow-referenced component contexts are injected into the batch input rather than creating additional batches. `referenceRunIds` load conditions and cases from previous completed runs into the initial `CoverageIndex`.

### 5.2 Run-Scoped Coverage State

Coverage is run-scoped (`CoverageIndex` in `coverage-index.ts`), serialized into `test_gen_runs.state` and rebuilt from completed agent logs when state is unavailable:

```typescript
interface PreviousBatchCoverageSummary {
  requirementId: string;
  conditionCount: number;
  categories: string[];
  techniques: string[];
  caseCountByLevel: { component: number; integration: number };
}
// CoverageIndex also indexes componentConditions and cases per requirement for on-demand queries.
```

After each completed batch, the orchestrator adds the batch's conditions and non-rejected final cases to the index. Subsequent batches receive `previousBatchCoverageSummary`; the LLM fetches detailed prior conditions/cases through `previous_batch_conditions_query`, `previous_batch_cases_query`, and `requirement_graph_query`.

### 5.3 Prompts, Rules, and Skills

*   **Rules**: `graph/skills/knowledge/analyst-rules.md`, `graph/skills/knowledge/designer-rules.md`, and `graph/skills/knowledge/quality-rules.md` are mandatory Markdown skills loaded during each agent's ReAct loop; ISTQB guides are loaded through `istqb_guide` (overview by default, explicit `techniques` array, at most 3 guides per call).
*   **Agent skills**:
    *   Analyst: `requirement_detail_query`, `requirement_graph_query`, `flow_detail_query`, `cross_epic_impact_query`, `previous_batch_conditions_query`, `istqb_guide`, `analyst_rules`, `emit_analysis`, `emit_condition`.
    *   Designer: `requirement_detail_query`, `requirement_graph_query`, `flow_detail_query`, `previous_batch_cases_query`, `istqb_guide`, `designer_rules`, `emit_case` (bound at node level to validate condition IDs, requirement/test-level consistency, and component references).
    *   Quality: `requirement_detail_query`, `flow_detail_query`, `previous_batch_cases_query`, `istqb_guide`, `quality_rules`, `emit_review`, `emit_coverage_row`, plus `draft_case_detail_query` added by the node.
    *   All three receive `html_knowledge_query` only when the run is bound to a valid HTML knowledge set.
*   **Prompts**: `graph/prompts.ts` builds the shared `Context and Global View` section, the HTML source-of-truth policy, and the Mode A/B instructions. Custom prompts are wrapped with the runtime contract as described in §3.9.

---

*This document is the authoritative technical specification for the test generation orchestrator and AI prompts.*
