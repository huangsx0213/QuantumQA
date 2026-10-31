import type { RunId, JsonValue, ObservationValue } from './base.ts';

export type RunCompletion = 'completed' | 'cancelled' | 'blocked' | 'infra_error';
export type RunVerdict = 'passed' | 'failed' | 'unknown';
export type PredicateResultStatus = 'passed' | 'failed' | 'error' | 'not_exercised';

export interface PredicateResult {
  predicateId: string;
  status: PredicateResultStatus;
  actual?: ObservationValue;
  expected?: JsonValue;
  message?: string;
}

export interface StepResult {
  stepIndex: number;
  kind: string;
  durationMs: number;
  predicates: PredicateResult[];
  error?: string;
}

export interface CaseReport {
  caseId: string;
  verdict: RunVerdict;
  durationMs: number;
  stepResults: StepResult[];
}

export interface RunReportV2 {
  runId: RunId;
  bundleId: string;
  attempt: number;
  completion: RunCompletion;
  verdict: RunVerdict;
  cases: CaseReport[];
  durationMs: number;
  createdAt: string;
}

export interface EvidenceRecord {
  id: string;
  runId: RunId;
  targetId?: string;
  predicateId?: string;
  observationValue?: ObservationValue;
  screenshotPath?: string;
  networkRecord?: unknown;
  timestamp: string;
}
