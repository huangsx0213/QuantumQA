import type {
  ValueRef,
  ObservationRef,
  PredicateSpec,
  Diagnostic,
  RevisionId,
  ProjectId,
} from './base.ts';
import type { ChannelType, UiActionType, HttpMethod } from './design.ts';
import type { TargetBinding, ApiBinding, BindingPlan } from './binding.ts';
import type { TestDesignRevision } from './design.ts';
import type { ApprovalRecord, ExecutionProfile } from './input.ts';

export type ExecutableStep =
  | {
      id: string;
      kind: 'navigate';
      pageRef: string;
      url: ValueRef;
    }
  | {
      id: string;
      kind: 'ui';
      targetId: string;
      binding: TargetBinding;
      action: UiActionType;
      value?: ValueRef;
      key?: string;
    }
  | {
      id: string;
      kind: 'request';
      responseRef: string;
      method: HttpMethod;
      endpoint: ValueRef;
      headers?: Record<string, ValueRef>;
      body?: ValueRef;
      binding?: ApiBinding;
    }
  | {
      id: string;
      kind: 'observe';
      watchId: string;
      target: ObservationRef;
      mode: 'start' | 'stop';
    }
  | {
      id: string;
      kind: 'wait';
      durationMs?: number;
      until?: PredicateSpec;
    }
  | {
      id: string;
      kind: 'assert';
      predicates: PredicateSpec[];
    }
  | {
      id: string;
      kind: 'extract';
      source: ObservationRef;
      key: string;
    };

export interface ExecutableCase {
  id: string;
  name: string;
  channel: ChannelType;
  conditionIds: string[];
  steps: ExecutableStep[];
}

export interface BundleManifest {
  projectId: ProjectId;
  designRevisionId: RevisionId;
  bindingPlanId: string;
  semanticHash: string;
}

export interface RuntimeRequirements {
  capabilities: string[];
}

export interface ExecutableBundle {
  schemaVersion: 2;
  id: string;
  manifest: BundleManifest;
  cases: ExecutableCase[];
  runtimeRequirements: RuntimeRequirements;
  fixtureRefs: string[];
  createdAt: string;
}

export interface RuntimeCapabilities {
  supportedChannels: ChannelType[];
  supportedOperators: string[];
  allowBrowser: boolean;
  allowHttp: boolean;
}

export interface CompileContext {
  designRevision: TestDesignRevision;
  bindingPlan: BindingPlan;
  approvals: ApprovalRecord[];
  profile: ExecutionProfile;
  capabilities: RuntimeCapabilities;
}

export type CompileResult =
  | {
      status: 'compiled';
      bundle: ExecutableBundle;
      diagnostics: Diagnostic[];
    }
  | {
      status: 'blocked';
      bundle?: undefined;
      diagnostics: Diagnostic[];
    };
