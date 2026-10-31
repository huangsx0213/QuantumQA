import type {
  RevisionId,
  ProjectId,
  ValueRef,
  ObservationRef,
  PredicateSpec,
} from './base.ts';

export type ChannelType = 'ui' | 'api' | 'mixed';

export type UiActionType =
  | 'click'
  | 'dblclick'
  | 'hover'
  | 'fill'
  | 'clear'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'press';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD';

export type DesignOperation =
  | {
      id?: string;
      kind: 'navigate';
      pageRef: string;
      url: ValueRef;
    }
  | {
      id?: string;
      kind: 'ui';
      targetId: string;
      action: UiActionType;
      value?: ValueRef;
      key?: string;
    }
  | {
      id?: string;
      kind: 'request';
      responseRef: string;
      method: HttpMethod;
      endpoint: ValueRef;
      headers?: Record<string, ValueRef>;
      body?: ValueRef;
    }
  | {
      id?: string;
      kind: 'observe';
      watchId: string;
      target: ObservationRef;
      mode: 'start' | 'stop';
    }
  | {
      id?: string;
      kind: 'wait';
      durationMs?: number;
      until?: PredicateSpec;
    }
  | {
      id?: string;
      kind: 'assert';
      predicates: PredicateSpec[];
    }
  | {
      id?: string;
      kind: 'extract';
      source: ObservationRef;
      key: string;
    };

export interface DesignCase {
  id: string;
  name: string;
  channel: ChannelType;
  conditionIds: string[];
  operations: DesignOperation[];
}

export type DesignRevisionStatus = 'draft' | 'needs_review' | 'approved' | 'superseded';

export interface TestDesignRevision {
  id: RevisionId;
  projectId: ProjectId;
  parentRevisionId?: RevisionId;
  status: DesignRevisionStatus;
  cases: DesignCase[];
  contentHash: string;
  createdAt: string;
}
