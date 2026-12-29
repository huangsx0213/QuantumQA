// @vitest-environment node
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TestGenRepository } from '../repository.ts';

describe('TestGenRepository agent log retry attempts', () => {
  let database: Database.Database;
  let repository: TestGenRepository;

  beforeEach(() => {
    database = new Database(':memory:');
    database.exec(`
      CREATE TABLE test_gen_agent_logs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        batch INTEGER NOT NULL,
        agent_name TEXT NOT NULL,
        phase TEXT NOT NULL,
        input_prompt TEXT,
        output_data TEXT,
        token_usage TEXT,
        latency_ms INTEGER,
        raw_trace TEXT,
        status TEXT NOT NULL,
        error_message TEXT,
        error_raw_response TEXT,
        tool_history TEXT,
        thinking_text TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    repository = new TestGenRepository(database);
  });

  afterEach(() => {
    database.close();
  });

  it('clears a failed attempt before RUNNING and completes with only current output', () => {
    const toolHistory = [{ name: 'query', input: {}, output: {}, latencyMs: 1 }];
    repository.saveAgentLog({
      logId: 'log-1',
      batch: 1,
      agentName: 'test_analyst',
      status: 'FAILED',
      outputData: { stalePartial: true },
      errorMessage: 'old failure',
      errorRawResponse: 'old raw response',
      rawTrace: [{ step: 1 }],
      toolHistory,
    }, 'run-1');
    database.prepare(`
      UPDATE test_gen_agent_logs SET thinking_text = 'old thinking' WHERE id = 'log-1'
    `).run();

    repository.saveAgentLog({
      logId: 'log-1',
      batch: 1,
      agentName: 'test_analyst',
      status: 'RUNNING',
      rawTrace: [],
      toolHistory,
    }, 'run-1');

    expect(database.prepare(`
      SELECT status, output_data, token_usage, latency_ms, raw_trace,
             error_message, error_raw_response, tool_history, thinking_text
      FROM test_gen_agent_logs WHERE id = 'log-1'
    `).get()).toEqual({
      status: 'RUNNING',
      output_data: null,
      token_usage: null,
      latency_ms: null,
      raw_trace: null,
      error_message: null,
      error_raw_response: null,
      tool_history: JSON.stringify(toolHistory),
      thinking_text: null,
    });

    repository.saveAgentLog({
      logId: 'log-1',
      batch: 1,
      agentName: 'test_analyst',
      status: 'COMPLETED',
      outputData: { testConditions: [{ id: 'current' }] },
      tokenUsage: { input: 2, output: 3, reasoning: 1 },
      latencyMs: 20,
      toolHistory,
    }, 'run-1');

    expect(repository.getAgentLogs('run-1')[0]).toMatchObject({
      status: 'COMPLETED',
      output_data: { testConditions: [{ id: 'current' }] },
      error_message: null,
      error_raw_response: null,
      tool_history: toolHistory,
    });
  });

  it('clears completed output before RUNNING and does not retain it on failure', () => {
    const firstAttemptTools = [{ name: 'first', input: {}, output: {}, latencyMs: 1 }];
    const durableTools = [
      ...firstAttemptTools,
      { name: 'retry', input: {}, output: {}, latencyMs: 2 },
    ];
    repository.saveAgentLog({
      logId: 'log-2',
      batch: 1,
      agentName: 'test_designer',
      status: 'COMPLETED',
      outputData: { draftTestCases: [{ id: 'stale-success' }] },
      toolHistory: firstAttemptTools,
    }, 'run-1');

    repository.saveAgentLog({
      logId: 'log-2',
      batch: 1,
      agentName: 'test_designer',
      status: 'RUNNING',
      rawTrace: [],
      toolHistory: firstAttemptTools,
    }, 'run-1');
    expect(repository.getAgentLogs('run-1')[0]).toMatchObject({
      status: 'RUNNING',
      output_data: null,
      error_message: null,
      error_raw_response: null,
      tool_history: firstAttemptTools,
    });

    repository.saveAgentLog({
      logId: 'log-2',
      batch: 1,
      agentName: 'test_designer',
      status: 'FAILED',
      errorMessage: 'current failure',
      errorRawResponse: 'current raw response',
      toolHistory: durableTools,
    }, 'run-1');

    expect(repository.getAgentLogs('run-1')[0]).toMatchObject({
      status: 'FAILED',
      output_data: null,
      error_message: 'current failure',
      error_raw_response: 'current raw response',
      tool_history: durableTools,
    });
  });

  it('stores checkpoint edits on the latest result for the specified batch', () => {
    for (const [logId, batch] of [['old-batch-1', 1], ['new-batch-1', 1], ['batch-2', 2]] as const) {
      repository.saveAgentLog({
        logId, batch, agentName: 'quality_manager', status: 'COMPLETED',
        outputData: { finalTestCases: [{ id: logId }] },
      }, 'run-1');
    }

    repository.updateAgentLogOutput('run-1', 'quality_manager', { finalTestCases: [{ id: 'reviewer-edit' }] }, 1);

    expect(repository.getAgentLogs('run-1', 'quality_manager').map((log) => log.output_data.finalTestCases[0].id))
      .toEqual(['old-batch-1', 'reviewer-edit', 'batch-2']);
    expect(repository.getLatestQualityOutputs('run-1')).toEqual([
      { finalTestCases: [{ id: 'reviewer-edit' }] },
      { finalTestCases: [{ id: 'batch-2' }] },
    ]);
  });

  it('writes to the latest log even when its status is not COMPLETED (does not silently skip)', () => {
    repository.saveAgentLog({
      logId: 'running-log', batch: 1, agentName: 'quality_manager', status: 'RUNNING',
      outputData: { draftTestCases: [{ id: 'old' }] },
    }, 'run-1');

    const written = repository.updateAgentLogOutput('run-1', 'quality_manager', { finalTestCases: [{ id: 'new' }] }, 1);

    expect(written).toBe(true);
    expect(repository.getAgentLogs('run-1', 'quality_manager')[0].output_data)
      .toMatchObject({ finalTestCases: [{ id: 'new' }] });
  });

  it('returns false when no agent log exists for the run/agent/batch', () => {
    const written = repository.updateAgentLogOutput('run-1', 'quality_manager', { finalTestCases: [] }, 1);
    expect(written).toBe(false);
  });

  it('uses the latest successful quality output with final cases in each batch', () => {
    const agentName = 'quality_manager';
    const outputData = { finalTestCases: [{ id: 'case-1' }] };
    repository.saveAgentLog({ logId: 'completed', batch: 1, agentName, status: 'COMPLETED', outputData }, 'run-1');
    repository.saveAgentLog({ logId: 'no-cases-retry', batch: 1, agentName, status: 'COMPLETED', outputData: {} }, 'run-1');
    repository.saveAgentLog({
      logId: 'failed-retry', batch: 1, agentName, status: 'FAILED', outputData: { finalTestCases: [] },
    }, 'run-1');
    repository.saveAgentLog({ logId: 'failed-other-batch', batch: 2, agentName, status: 'FAILED' }, 'run-1');

    expect(repository.getLatestQualityOutputs('run-1')).toEqual([outputData]);
  });

  it('persists completion with gaps and exposes counts through run info', () => {
    database.exec(`
      CREATE TABLE test_gen_runs (
        id TEXT PRIMARY KEY, status TEXT, phase TEXT, total_batches INTEGER,
        token_usage TEXT, updated_at TEXT, config TEXT
      );
      INSERT INTO test_gen_runs (id, status, total_batches) VALUES ('run-1', 'RUNNING', 1);
    `);
    repository.saveAgentLog({
      logId: 'review', batch: 1, agentName: 'quality_manager', status: 'COMPLETED',
      outputData: { finalTestCases: [{ status: 'rejected' }], coverageMatrix: { summary: { missingConditions: 2 } } },
    }, 'run-1');
    repository.markRunCompleted('run-1', 'complete', { total_tokens: 80 }, true);

    expect(repository.getRunInfo('run-1')).toMatchObject({
      status: 'COMPLETED_WITH_GAPS',
      quality_summary: { totalCases: 0, rejectedCount: 1, missingCount: 2, batchesWithGaps: 1 },
    });
  });
});
