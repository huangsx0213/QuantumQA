import type {
  ExecutableBundle,
  ExecutionProfile,
  JsonValue,
  ObservationRef,
  ObservationValue,
  TargetBinding,
  UiActionType,
  HttpMethod,
} from '../contracts/index.ts';

export interface ExecutionInput {
  bundle: ExecutableBundle;
  profile: ExecutionProfile;
  runId: string;
  attempt: number;
  parameters?: Record<string, JsonValue>;
}

export interface RuntimeUiAdapter {
  executeAction(
    target: TargetBinding,
    action: UiActionType,
    value?: JsonValue,
    key?: string,
  ): Promise<{ durationMs: number }>;

  readObservation(
    observation: ObservationRef,
    target?: TargetBinding,
  ): Promise<ObservationValue>;

  startObserver(watchId: string, observation: ObservationRef): Promise<void>;

  stopObserver(watchId: string): Promise<ObservationValue>;

  cleanup(): Promise<void>;
}

export interface RuntimeHttpAdapter {
  executeRequest(request: {
    method: HttpMethod;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  }): Promise<{
    status: number;
    statusText: string;
    headers: Record<string, string>;
    body: JsonValue;
    durationMs: number;
  }>;
}

export interface RuntimeDeps {
  uiAdapter: RuntimeUiAdapter;
  httpAdapter: RuntimeHttpAdapter;
  resolveSecret: (key: string) => Promise<string | undefined>;
  executeFixture: (fixtureRef: string, mode: 'prepare' | 'cleanup') => Promise<void>;
  clock: () => number;
  logger: (entry: { level: 'info' | 'warn' | 'error'; message: string; timestamp?: number }) => void;
  recordEvidence: (evidence: unknown) => Promise<void>;
}
