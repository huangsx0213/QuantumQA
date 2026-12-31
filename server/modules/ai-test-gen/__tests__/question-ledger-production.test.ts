// @vitest-environment node
/**
 * 疑问生命周期生产调用链回归测试（Comment 2：upsertQuestion 接入 quality 真实生产流程）。
 *
 * 驱动 makeQualityNode（生产节点），用 mocked AIProvider 返回 emit_review.openQuestions，
 * 验证 questionLedger 状态输出覆盖：幂等、状态保持、contentHash 重开（≤ MAX_REOPEN_COUNT）。
 */
import { describe, expect, it, vi } from 'vitest';
import type { AIProvider, ChatMessage, StreamChunk } from '../infra/provider.ts';
import { makeQualityNode } from '../graph/nodes/quality.ts';
import { buildQualitySkills } from '../graph/skills/skills.ts';
import { transitionQuestion, upsertQuestion } from '../graph/skills/question-ledger.ts';
import type { ToolCallRecord } from '../graph/nodes/types.ts';
import type { QuestionLedgerEntry } from '../graph/state.ts';
import { emitReviewSkill } from '../graph/skills/emit-review-skill.ts';

const mockPipelineRepo = vi.hoisted(() => ({
  getPromptOverride: vi.fn(),
}));

vi.mock('../repository.ts', () => ({
  pipelineRepo: mockPipelineRepo,
  decryptApiKey: vi.fn((key: string) => key),
}));

function makeMockProvider(toolCallRecords: ToolCallRecord[]): AIProvider {
  return {
    kind: 'mock',
    async *streamChat(_messages: ChatMessage[], _options: any): AsyncGenerator<StreamChunk> {
      for (const rec of toolCallRecords) {
        yield { type: 'tool_call_start', toolCall: { id: rec.name, name: rec.name, args: {} } };
        yield { type: 'tool_call_end', content: JSON.stringify(rec.output), toolCall: { id: rec.name, name: rec.name, args: JSON.stringify(rec.input) } };
      }
      yield { type: 'done', finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0 } };
    },
  };
}

function emitReviewRecord(openQuestions: any[]): ToolCallRecord {
  return {
    name: 'emit_review',
    input: { caseId: 'TC-1', status: 'approved', reviewSummary: 'ok', changeLog: [], openQuestions },
    output: { ack: true },
    latencyMs: 1,
  };
}

function makeState(overrides: Partial<any> = {}): any {
  return {
    runId: 'run-1',
    projectId: 'project-1',
    currentBatch: [],
    draftTestCases: [
      { id: 'TC-1', conditionId: 'C-1', requirementId: 'REQ-1', title: 'Case 1', category: 'functional', testLevel: 'component', priority: 'high', techniqueApplied: 'EP', preconditions: [], testData: [], steps: [], tags: [] },
    ],
    testConditions: [{ id: 'C-1', requirementId: 'REQ-1', condition: 'cond', conditionType: 'component', category: 'functional', primaryTechnique: 'EP' }],
    approvedConditions: undefined,
    questionLedger: [],
    ...overrides,
  } as any;
}

function makeObserver() {
  const calls: any[] = [];
  return {
    calls,
    onStep: vi.fn((name: string, idx: number, step: string) => calls.push({ name, idx, step })),
    onToolCall: vi.fn((name: string, rec: ToolCallRecord) => calls.push({ name, rec })),
    onComplete: vi.fn((name: string, usage: any, latencyMs: number, messages: ChatMessage[], outputData: any) => calls.push({ name, usage, latencyMs, messages, outputData })),
    onError: vi.fn((name: string, err: Error) => calls.push({ name, err })),
  };
}

describe('question lifecycle production call-chain (Comment 2)', () => {
  it('emit_review.openQuestions → questionLedger written via upsertQuestion (idempotent, status open)', async () => {
    const records = [emitReviewRecord([{
      questionId: 'Q-1',
      contentHash: 'hash-a',
      title: 'Clarify requirement',
      content: 'What does field X mean?',
      relatedRequirementId: 'REQ-1',
    }])];

    const provider = makeMockProvider(records);
    const observer = makeObserver();
    const node = makeQualityNode({ provider, observer, skills: [emitReviewSkill] });

    const result = await node(makeState());

    expect(Array.isArray(result.questionLedger)).toBe(true);
    expect(result.questionLedger).toHaveLength(1);
    expect(result.questionLedger[0].questionId).toBe('Q-1');
    expect(result.questionLedger[0].contentHash).toBe('hash-a');
    expect(result.questionLedger[0].status).toBe('open');
    expect(result.questionLedger[0].askedBy).toBe('quality');
    expect(result.questionLedger[0].reopenCount).toBe(0);
    expect(result.questionLedger[0].resumeId).toBe('run-1');
    expect(result.questionLedger[0].relatedRequirementId).toBe('REQ-1');

    // Idempotency: re-running same node with same ledger + same question → no duplication
    const result2 = await node(makeState({ questionLedger: result.questionLedger }));
    expect(result2.questionLedger).toHaveLength(1);
    expect(result2.questionLedger[0].questionId).toBe('Q-1');
    expect(result2.questionLedger[0].contentHash).toBe('hash-a');
    expect(result2.questionLedger[0].status).toBe('open');
  });

  it('same questionId + contentHash + resumeId re-play → ledger unchanged (idempotency key)', async () => {
    const first = upsertQuestion([], {
      questionId: 'Q-1', contentHash: 'hash-a', status: 'open', askedBy: 'quality', resumeId: 'run-1',
      relatedRequirementId: 'REQ-1',
    });
    expect(first).toHaveLength(1);
    expect(first[0].status).toBe('open');

    const second = upsertQuestion(first, {
      questionId: 'Q-1', contentHash: 'hash-a', status: 'open', askedBy: 'quality', resumeId: 'run-1',
      relatedRequirementId: 'REQ-1',
    });
    expect(second).toHaveLength(1);
    expect(second[0].updatedAt).toBe(first[0].updatedAt); // no side effect
  });

  it('serialized answered ledger survives replay of unchanged quality question', async () => {
    const openLedger = upsertQuestion([], {
      questionId: 'Q-1', contentHash: 'hash-a', status: 'open', askedBy: 'quality', resumeId: 'run-1',
    }) as QuestionLedgerEntry[];
    const answeredLedger = transitionQuestion(openLedger, 'Q-1', 'run-1', 'answered');
    const restoredLedger = JSON.parse(JSON.stringify(answeredLedger)) as QuestionLedgerEntry[];
    const provider = makeMockProvider([emitReviewRecord([{
      questionId: 'Q-1', contentHash: 'hash-a', title: 'Q1', content: 'same question',
    }])]);
    const node = makeQualityNode({ provider, observer: makeObserver(), skills: [emitReviewSkill] });

    const result = await node(makeState({ questionLedger: restoredLedger }));

    expect(result.questionLedger).toHaveLength(1);
    expect(result.questionLedger[0].status).toBe('answered');
    expect(result.questionLedger[0].contentHash).toBe('hash-a');
    expect(result.questionLedger[0].reopenCount).toBe(0);
  });

  it('contentHash change → reopen to open, reopenCount + 1 (≤ MAX_REOPEN_COUNT)', async () => {
    // Pre-existing ledger with Q-1 answered at hash-a
    const answeredLedger = upsertQuestion([], {
      questionId: 'Q-1', contentHash: 'hash-a', status: 'open', askedBy: 'quality', resumeId: 'run-1',
      relatedRequirementId: 'REQ-1',
    }) as QuestionLedgerEntry[];
    answeredLedger[0].status = 'answered';
    answeredLedger[0].updatedAt = Date.now();

    const provider = makeMockProvider([emitReviewRecord([{
      questionId: 'Q-1', contentHash: 'hash-b', title: 'Updated', content: 'New content',
    }])]);
    const observer = makeObserver();
    const node = makeQualityNode({ provider, observer, skills: [emitReviewSkill] });

    const result = await node(makeState({ questionLedger: answeredLedger }));

    expect(result.questionLedger).toHaveLength(1);
    expect(result.questionLedger[0].status).toBe('open');
    expect(result.questionLedger[0].contentHash).toBe('hash-b');
    expect(result.questionLedger[0].reopenCount).toBe(1);
  });

  it('questionId different resumeId → separate entry (not idempotent across runs)', async () => {
    const records1 = [emitReviewRecord([{ questionId: 'Q-1', contentHash: 'hash-a', title: 'Q1', content: 'c1' }])];
    const provider1 = makeMockProvider(records1);
    const node1 = makeQualityNode({ provider: provider1, observer: makeObserver(), skills: [emitReviewSkill] });
    const r1 = await node1(makeState({ questionLedger: [], resumeId: 'run-1' }));
    expect(r1.questionLedger).toHaveLength(1);

    const records2 = [emitReviewRecord([{ questionId: 'Q-1', contentHash: 'hash-a', title: 'Q1', content: 'c1' }])];
    const provider2 = makeMockProvider(records2);
    const node2 = makeQualityNode({ provider: provider2, observer: makeObserver(), skills: [emitReviewSkill] });
    const r2 = await node2(makeState({ questionLedger: r1.questionLedger, runId: 'run-2', resumeId: 'run-2' }));

    // Different resumeId → new entry, total 2
    expect(r2.questionLedger).toHaveLength(2);
  });

  it('emit_review with no openQuestions → questionLedger unchanged (empty array passthrough)', async () => {
    const provider = makeMockProvider([emitReviewRecord([])]);
    const observer = makeObserver();
    const node = makeQualityNode({ provider, observer, skills: [emitReviewSkill] });

    const preLedger = upsertQuestion([], {
      questionId: 'Q-1', contentHash: 'hash-a', status: 'open', askedBy: 'quality', resumeId: 'run-1',
      relatedRequirementId: 'REQ-1',
    }) as QuestionLedgerEntry[];

    const result = await node(makeState({ questionLedger: preLedger }));
    expect(result.questionLedger).toHaveLength(1);
    expect(result.questionLedger[0].questionId).toBe('Q-1');
    expect(result.questionLedger[0].status).toBe('open');
  });

  it('multiple openQuestions across cases → all written to ledger', async () => {
    const records = [
      emitReviewRecord([
        { questionId: 'Q-1', contentHash: 'hash-a', title: 'Q1', content: 'c1', relatedRequirementId: 'REQ-1' },
        { questionId: 'Q-2', contentHash: 'hash-b', title: 'Q2', content: 'c2', relatedCaseId: 'TC-1' },
      ]),
    ];
    const provider = makeMockProvider(records);
    const observer = makeObserver();
    const node = makeQualityNode({ provider, observer, skills: [emitReviewSkill] });

    const result = await node(makeState());
    expect(result.questionLedger).toHaveLength(2);
    expect(result.questionLedger.map((q) => q.questionId).sort()).toEqual(['Q-1', 'Q-2']);
    expect(result.questionLedger.find((q) => q.questionId === 'Q-1')?.relatedRequirementId).toBe('REQ-1');
    expect(result.questionLedger.find((q) => q.questionId === 'Q-2')?.relatedCaseId).toBe('TC-1');
  });
});
