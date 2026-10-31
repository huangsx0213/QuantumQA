import type { SnapshotId, ProjectId, RevisionId } from './base.ts';

export interface AcceptanceCriterion {
  id: string;
  text: string;
  sourceAnchor?: string;
}

export interface RequirementSnapshot {
  id: SnapshotId;
  projectId: ProjectId;
  documentSnapshotIds: string[];
  acceptanceCriteria: AcceptanceCriterion[];
  semanticHash: string;
  createdAt: string;
}

export interface SourceFileManifest {
  path: string;
  hash: string;
}

export interface SourceSnapshot {
  id: SnapshotId;
  projectId: ProjectId;
  manifest: SourceFileManifest[];
  commitSha?: string;
  parseScope: string[];
  excluded: string[];
  unsupported: string[];
  createdAt: string;
}

export interface AssetFact {
  id: string;
  kind: 'ui_element' | 'api_route' | 'rule' | 'relation';
  location: {
    file: string;
    line?: number;
    symbol?: string;
  };
  payload: Record<string, unknown>;
}

export interface AssetSnapshot {
  id: SnapshotId;
  sourceSnapshotId: SnapshotId;
  extractorVersion: string;
  facts: AssetFact[];
  createdAt: string;
}

export interface TestCondition {
  id: string;
  requirementId: string;
  title: string;
  category: 'field' | 'flow' | 'permission' | 'error' | 'boundary';
  channel: 'ui' | 'api' | 'mixed';
  obligation: boolean;
}

export interface CoverageDecision {
  conditionId: string;
  decision: 'include' | 'exclude';
  reason?: string;
}

export interface CoverageBaseline {
  id: string;
  requirementSnapshotId: SnapshotId;
  conditions: TestCondition[];
  channelObligations: Record<string, 'ui' | 'api' | 'mixed'>;
  decisions: CoverageDecision[];
  createdAt: string;
}

export type ApprovalKind = 'business' | 'binding' | 'publication';

export interface ApprovalRecord {
  id: string;
  projectId: ProjectId;
  revisionId: RevisionId;
  contentHash: string;
  approvalKind: ApprovalKind;
  actor: string;
  timestamp: string;
  reason?: string;
}

export interface ExecutionProfile {
  id: string;
  projectId: ProjectId;
  revision: number;
  autOrigins: string[];
  executionLocation: 'local' | 'remote' | 'agent';
  roles: Record<string, { secretRef: string }>;
  fixturePolicy: {
    allowReset: boolean;
    allowedEndpoints: string[];
  };
  deploymentEvidence?: {
    version?: string;
    commit?: string;
  };
  createdAt: string;
}
