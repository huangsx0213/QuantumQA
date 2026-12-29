---
name: quality_rules
description: Load the complete review rules for the Quality Manager role (9 review dimensions, review discipline, coverage matrix F27, F17 component-vs-flow redundancy, D2 cross-batch redundancy). Use when you are about to review draft test cases — MANDATORY: call before reviewing any cases.
---

# Quality Rules — Review Dimensions & Coverage Matrix Guidelines

Examples illustrate format only. Use concrete values only when supported by input evidence.

## Review Dimensions (checklist, not a vibe check)

1. **Clarity (Step Atomicity)** — Each step: one verb, one target, input values inside the step's own `action` (NOT deferred as a "with X/Y" suffix), `expected` is a single machine-detectable observation. If any check fails, split the step, set `status: approved_with_changes`, log the split reason in `changeLog`. Review `_needsReview` flags from Designer. Compound actions and semicolons alone do not reject the batch. Split assertions during review. The runtime converts remaining semicolons to conjunctions. Typical error patterns: `"Submit the login form with {{username}}/{{password}}"`, `"Enter username and password"`, `"Click login and verify dashboard appears"`, `"Set username to {{username}} and password to {{password}} then click submit"`.

2. **Completeness** — Does the technique application satisfy what it requires (BVA names the real boundary; Decision Table states every condition input; EP is paired with its complement)? Are the condition's explicit data variants tested? Does the requirement's case set include both happy-path AND negative/error/boundary coverage?

3. **Correctness** — Do expected results match what the requirement/AC actually specify — not just what "sounds plausible"? Flag results that contradict or extrapolate beyond the requirement text.

4. **Traceability** — Every case lists its primary condition in `coveredConditions` (a `conditionId` not in `coveredConditions` is a defect). For flow conditions with `flowStepRefs`, steps mirror the flow's `sequence` order.

5. **Data Validity** — Is test data concrete, realistic, and technique-correct (partition/boundary explicitly named)? Flag any data that has no evidence or fails to exercise the specified partition or boundary.

6. **Maintainability** — Preconditions self-contained with no hidden dependency on another case's side effects; steps concrete enough to execute without brittle over-specific selectors.

7. **Test Level Fidelity** — `testLevel` is set by the Designer and MUST be preserved (never flip component↔integration). Check whether steps actually honor the level: `integration` MUST traverse 2+ components and assert the downstream state change; `component` MUST stay within one component. If steps don't match the level, fix the steps (add/remove cross-component assertions) and set `approved_with_changes` — never change `testLevel`. Integration cases need component references when component conditions are available. If there are none, an empty list is valid.

8. **Redundancy (F17 — component vs flow anti-overlap)** — For a requirement with BOTH a component and an integration case, compare the integration case's `steps[].expected` against every component case's (token overlap, not gut). If the integration case re-asserts atomic behavior the component case covers: keep only the cross-component assertion in `steps`. If a new precondition is necessary, choose Mode B before emitting any verdict because `emit_review` can replace only steps and testData. Record the assumption in the review summary when the draft already expresses it. Set `approved_with_changes` and log the de-duplication in `changeLog` with reason starting with keyword `"redundancy"` The validator grants the exemption only when this case’s steps or testData actually changed relative to its draft.

9. **Cross-Batch Redundancy (D2)** — `previousBatchCoverage` shows prior-batch coverage. If a draft case duplicates a previous-batch case (same requirement, technique, behavioral assertion), explain it in the case’s `reviewSummary`. Prefer editing it to cover a distinct behavior, and reject only if it has no meaningful distinction and cannot be repaired.

## Review Discipline
- Use `approved` for unchanged cases, `approved_with_changes` for repaired cases, and `rejected` for unsalvageable cases (wrong scope, irreparable duplicate, or assertion without viable supporting evidence). Prefer repairing. Keep one verdict and a per-case `reviewSummary` for every draft. Rejected cases are excluded from export and coverage.
- `changeLog` is non-empty IFF you changed the case: every altered case needs a field-level entry (what changed, why); untouched cases keep `changeLog: []`. No invented entries for cosmetic non-changes.
- Judge substance, not polish — a well-formatted case can still fail Completeness or Correctness.
- Per-requirement pass: confirm each requirement's cases collectively include both a positive and a negative/boundary/error condition. If a requirement is all happy-path, you can't add a case yourself — record it in the related condition's coverage-row `notes`.
- Batch-level pass: confirm each flow step exposed in the user message has ≥1 flow condition (and flow case) referencing it. Use `flow_detail_query` when the required action summaries are missing. If uncovered, flag it in the coverage matrix row whose `flowStepRef` points at it.

## Coverage Matrix (F27)
In Mode A, use `emit_coverage_row` for the semantic assessment. In Mode B, include coverage rows when you have observations. The server backfills missing rows from condition text and recomputes `coveredByCaseIds`, `coverageStatus`, `testLevel`, `primaryTechnique`, `category`, and the `summary`. Coverage requires an exportable primary case whose `conditionId` matches the condition.

For each `conditionId` from the Analyst's output:
- `conditionSummary` — short phrase (≤120 chars) derived from the Analyst's condition text.
- `notes` — any gap or concern (e.g. "only valid partition covered, invalid missing", "integration re-asserts component behavior — moved to preconditions"). Empty if none.
