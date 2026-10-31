import type { RevisionId, SnapshotId, TargetId, ResponseRef } from './base.ts';

export type LocatorStrategy = 'testId' | 'role' | 'label' | 'css' | 'xpath';

export interface LocatorPlan {
  strategy: LocatorStrategy;
  value: string;
  options?: {
    exact?: boolean;
    role?: string;
  };
}

export type TargetResolution = 'unique' | 'collection';
export type ValidationBasis = 'runtime' | 'source-conditional';

export interface TargetBinding {
  targetId: TargetId;
  page?: string;
  frame?: string;
  locators: LocatorPlan[];
  resolution: TargetResolution;
  validationBasis: ValidationBasis;
  evidenceRefs: string[];
  approved: boolean;
}

export interface ApiBinding {
  responseRef: ResponseRef;
  method: string;
  routeTemplate: string;
  endpointRef?: string;
  authRef?: string;
  approved: boolean;
}

export type BindingPlanStatus =
  | 'unbound'
  | 'proposed'
  | 'validated'
  | 'approved'
  | 'stale'
  | 'unsupported';

export interface BindingPlan {
  id: string;
  designRevisionId: RevisionId;
  assetSnapshotId?: SnapshotId;
  profileRevisionId?: string;
  status: BindingPlanStatus;
  targets: TargetBinding[];
  apiBindings: ApiBinding[];
  fixtureRefs: string[];
  createdAt: string;
}
