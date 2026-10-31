import type { JobId, ProjectId, JsonValue } from './base.ts';

export type JobStatus =
  | 'queued'
  | 'running'
  | 'waiting_review'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type JobPhase =
  | 'intake'
  | 'proposal'
  | 'binding'
  | 'calibration'
  | 'publication'
  | 'execution';

export interface JobRecord {
  id: JobId;
  projectId: ProjectId;
  status: JobStatus;
  phase: JobPhase;
  attempt: number;
  leaseWorkerId?: string;
  leaseExpiresAt?: number;
  inputRefs: Record<string, string>;
  outputRefs: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface JobEvent {
  id: string;
  jobId: JobId;
  projectId: ProjectId;
  sequence: number;
  type: string;
  payload: JsonValue;
  createdAt: string;
}
