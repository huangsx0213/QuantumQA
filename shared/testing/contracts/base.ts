export type SnapshotId = string;
export type RevisionId = string;
export type AssetId = string;
export type ConditionId = string;
export type PredicateId = string;
export type ArtifactId = string;
export type ProjectId = string;
export type TargetId = string;
export type ResponseRef = string;
export type PageRef = string;
export type WatchId = string;
export type RunId = string;
export type JobId = string;
export type ProfileId = string;
export type FixtureId = string;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ValueRef =
  | { kind: 'literal'; value: JsonValue }
  | { kind: 'parameter'; key: string }
  | { kind: 'secret'; key: string }
  | { kind: 'extracted'; key: string };

export interface Diagnostic {
  code: string;
  level: 'error' | 'warning' | 'info';
  message: string;
  refs: string[];
  requiresReview: boolean;
  path?: string[];
}

export type PredicateOperator =
  | 'eq'
  | 'ne'
  | 'contains'
  | 'notContains'
  | 'exists'
  | 'notExists'
  | 'matches'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export type TemporalAssertion =
  | { kind: 'immediate' }
  | { kind: 'eventually'; timeoutMs: number; intervalMs: number }
  | { kind: 'throughout'; durationMs: number; sampleIntervalMs?: number };

export type ObservationRef =
  | {
      kind: 'ui';
      targetId: string;
      property: 'text' | 'value' | 'attribute' | 'visible' | 'enabled' | 'checked' | 'count';
      attributeName?: string;
    }
  | {
      kind: 'page';
      pageRef: string;
      property: 'url' | 'title';
    }
  | {
      kind: 'response';
      responseRef: string;
      property: 'status' | 'body' | 'header';
      jsonPath?: string;
      headerName?: string;
    }
  | {
      kind: 'network';
      watchId: string;
      property: 'count' | 'matched_response';
    };

export type ExpectedOrigin = 'requirement' | 'human_decision' | 'inferred';

export interface PredicateSpec {
  id: string;
  conditionIds: string[];
  expectedOrigin: ExpectedOrigin;
  observation: ObservationRef;
  operator: PredicateOperator;
  expected?: ValueRef;
  temporal?: TemporalAssertion;
  failurePolicy?: 'collect' | 'stop';
}

export type ObservationValue =
  | { status: 'value'; value: JsonValue }
  | { status: 'missing'; reason: string }
  | { status: 'error'; code: string; message: string };

export type ComparisonResult =
  | { status: 'passed' }
  | { status: 'failed'; actual: ObservationValue; expected?: JsonValue; reason?: string }
  | { status: 'error'; message: string; code?: string };

export interface ValueContext {
  parameters?: Record<string, JsonValue>;
  extracted?: Record<string, JsonValue>;
  resolveSecret: (key: string) => Promise<string | undefined>;
}
