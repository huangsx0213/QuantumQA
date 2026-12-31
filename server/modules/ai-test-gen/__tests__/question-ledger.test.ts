import { describe, it, expect } from 'vitest';
import {
  upsertQuestion,
  transitionQuestion,
  rejudgeContentHashChange,
  filterQuestions,
  getUnresolvedQuestions,
  getQuestionsByRequirement,
  hasUnresolved,
  mergeQuestionLedgers,
  type QuestionLedgerEntry,
  MAX_REOPEN_COUNT,
} from '../graph/skills/question-ledger.ts';

const now = Date.now();
const baseEntry = (overrides: Partial<QuestionLedgerEntry> = {}): QuestionLedgerEntry => ({
  questionId: 'Q-1',
  contentHash: 'hash-a',
  status: 'open',
  askedBy: 'quality',
  askedAt: now,
  updatedAt: now,
  reopenCount: 0,
  resumeId: 'resume-1',
  ...overrides,
});

const openQ = (id: string, hash: string, status: QuestionLedgerEntry['status'] = 'open', reqId?: string): QuestionLedgerEntry => ({
  ...baseEntry({ questionId: id, contentHash: hash, status, relatedRequirementId: reqId }),
});

describe('question-ledger §8 state machine', () => {
  // ---- §8.4a 基础幂等与新增 ----\
  it('upsertQuestion: 新增疑问写入为 open，reopenCount=0', () => {
    const ledger = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' }));
    expect(ledger).toHaveLength(1);
    expect(ledger[0].status).toBe('open');
    expect(ledger[0].reopenCount).toBe(0);
  });

  it('upsertQuestion: 同 questionId+contentHash+resumeId 重放 → 幂等，无副作用', () => {
    const ledger = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' }));
    const again = upsertQuestion(ledger, baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' }));
    expect(again).toHaveLength(1);
    expect(again[0].updatedAt).toBe(ledger[0].updatedAt);
  });

  it('upsertQuestion: 不同 questionId 并列存在，互不影响', () => {
    const ledger = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' }));
    const withTwo = upsertQuestion(ledger, baseEntry({ questionId: 'Q-2', contentHash: 'hash-b' }));
    expect(withTwo).toHaveLength(2);
  });

  it('mergeQuestionLedgers: repeated updates are idempotent and resume IDs remain distinct', () => {
    const first = baseEntry({ questionId: 'Q-1', resumeId: 'resume-1' });
    const secondRun = baseEntry({ questionId: 'Q-1', resumeId: 'resume-2' });
    const merged = mergeQuestionLedgers([first], [first, secondRun]);
    expect(merged).toHaveLength(2);
    expect(merged.map((entry) => entry.resumeId).sort()).toEqual(['resume-1', 'resume-2']);
  });

  // ---- §8.4a 状态机迁移 ----\
  it('transitionQuestion: open → deferred / answered / rejected 均允许（审核者）', () => {
    const base = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' })); // open
    expect(transitionQuestion(base, 'Q-1', 'resume-1', 'deferred')[0].status).toBe('deferred');
    expect(transitionQuestion(base, 'Q-1', 'resume-1', 'answered')[0].status).toBe('answered');
    expect(transitionQuestion(base, 'Q-1', 'resume-1', 'rejected')[0].status).toBe('rejected');
  });

  it('transitionQuestion: deferred → answered / rejected 允许，deferred → open 不允许', () => {
    const base = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' })); // open
    const deferred = transitionQuestion(base, 'Q-1', 'resume-1', 'deferred'); // deferred
    expect(transitionQuestion(deferred, 'Q-1', 'resume-1', 'answered')[0].status).toBe('answered');
    expect(transitionQuestion(deferred, 'Q-1', 'resume-1', 'rejected')[0].status).toBe('rejected');
    expect(transitionQuestion(deferred, 'Q-1', 'resume-1', 'open')[0].status).toBe('deferred'); // blocked
  });

  it('transitionQuestion: answered/rejected → deferred 禁止（不允许改为低优先级）', () => {
    const base = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' })); // open
    const answered = transitionQuestion(base, 'Q-1', 'resume-1', 'answered'); // answered
    expect(transitionQuestion(answered, 'Q-1', 'resume-1', 'deferred')[0].status).toBe('answered'); // blocked

    const base2 = upsertQuestion([], baseEntry({ questionId: 'Q-2', contentHash: 'hash-b' })); // open
    const rejected = transitionQuestion(base2, 'Q-2', 'resume-1', 'rejected'); // rejected
    expect(transitionQuestion(rejected, 'Q-2', 'resume-1', 'deferred')[0].status).toBe('rejected'); // blocked
  });

  it('transitionQuestion: 不允许将任何状态置为 resolved（模块不支持 resolved）', () => {
    const ledger = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a', status: 'open' }));
    const blocked = transitionQuestion(ledger, 'Q-1', 'resume-1', 'resolved' as any);
    expect(blocked[0].status).toBe('open');
  });

  it('transitionQuestion: expired/auto_closed 不可被审核者迁回 open', () => {
    const expired: QuestionLedgerEntry[] = [openQ('Q-1', 'hash-a', 'expired')];
    const blocked = transitionQuestion(expired, 'Q-1', 'resume-1', 'open');
    expect(blocked[0].status).toBe('expired');

    const autoClosed: QuestionLedgerEntry[] = [openQ('Q-2', 'hash-b', 'auto_closed')];
    const blocked2 = transitionQuestion(autoClosed, 'Q-2', 'resume-1', 'open');
    expect(blocked2[0].status).toBe('auto_closed');
  });

  it('transitionQuestion: 幂等重放 answered→answered / deferred→deferred 无副作用', () => {
    const base = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' })); // open
    const answered = transitionQuestion(base, 'Q-1', 'resume-1', 'answered'); // answered
    const again = transitionQuestion(answered, 'Q-1', 'resume-1', 'answered'); // blocked (answered→answered not allowed)
    expect(again[0].updatedAt).toBe(answered[0].updatedAt);
  });

  // ---- §8.4c 实质变化重开（f1） ----\
  it('rejudgeContentHashChange: contentHash 实质变化 → 状态回 open，reopenCount + 1', () => {
    const base = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' })); // open
    const answered = transitionQuestion(base, 'Q-1', 'resume-1', 'answered'); // answered
    const reopened = rejudgeContentHashChange(answered, 'Q-1', 'resume-1', 'hash-b');
    expect(reopened[0].status).toBe('open');
    expect(reopened[0].contentHash).toBe('hash-b');
    expect(reopened[0].reopenCount).toBe(1);
  });

  it('rejudgeContentHashChange: 仅措辞微调（contentHash 相同）不重开', () => {
    const base = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' })); // open
    const answered = transitionQuestion(base, 'Q-1', 'resume-1', 'answered'); // answered
    const unchanged = rejudgeContentHashChange(answered, 'Q-1', 'resume-1', 'hash-a');
    expect(unchanged[0].status).toBe('answered');
    expect(unchanged[0].reopenCount).toBe(0);
  });

  it('rejudgeContentHashChange: reopenCount 达上限 10 不再重开', () => {
    const ledger: QuestionLedgerEntry[] = [openQ('Q-1', 'hash-a', 'answered', undefined)];
    ledger[0].reopenCount = MAX_REOPEN_COUNT;
    const blocked = rejudgeContentHashChange(ledger, 'Q-1', 'resume-1', 'hash-z');
    expect(blocked[0].status).toBe('answered');
    expect(blocked[0].reopenCount).toBe(MAX_REOPEN_COUNT);
  });

  it('rejudgeContentHashChange: 不存在的 questionId 不做任何操作', () => {
    const ledger = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' }));
    const unchanged = rejudgeContentHashChange(ledger, 'Q-999', 'resume-1', 'hash-b');
    expect(unchanged).toHaveLength(1);
    expect(unchanged[0].status).toBe('open');
  });

  // ---- §8.3 质量环节只提新 open，不改旧状态 ----\
  it('emit_review openQuestions（askedBy: quality）入账为 open，不改旧 answered 状态', () => {
    const base = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a' })); // open
    const answered = transitionQuestion(base, 'Q-1', 'resume-1', 'answered'); // answered
    // 模拟质量环节再次提同 questionId 但 contentHash 不同：视为实质变化回 open
    const ledger = rejudgeContentHashChange(answered, 'Q-1', 'resume-1', 'hash-b');
    expect(ledger[0].status).toBe('open');
  });

  // ---- 筛选与聚合 ----\
  it('getUnresolvedQuestions: 仅返回 open / deferred', () => {
    const ledger: QuestionLedgerEntry[] = [
      openQ('Q-1', 'a', 'open'),
      openQ('Q-2', 'b', 'deferred'),
      openQ('Q-3', 'c', 'answered'),
    ];
    const unresolved = getUnresolvedQuestions(ledger);
    expect(unresolved.map((q) => q.questionId).sort()).toEqual(['Q-1', 'Q-2']);
  });

  it('getQuestionsByRequirement: 按 relatedRequirementId 聚合', () => {
    const ledger = upsertQuestion([], openQ('Q-1', 'hash-a', 'open', 'REQ-1'));
    const withTwo = upsertQuestion(ledger, openQ('Q-2', 'hash-b', 'open', 'REQ-1'));
    const withOther = upsertQuestion(withTwo, openQ('Q-3', 'hash-c', 'open', 'REQ-2'));
    const req1 = getQuestionsByRequirement(withOther, 'REQ-1');
    expect(req1.map((q) => q.questionId).sort()).toEqual(['Q-1', 'Q-2']);
  });

  it('hasUnresolved: 有 open/deferred 时返回 true，全 resolved 时返回 false', () => {
    expect(hasUnresolved([])).toBe(false);
    const openLedger = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'a', status: 'open' }));
    expect(hasUnresolved(openLedger)).toBe(true);
    const resolvedLedger: QuestionLedgerEntry[] = [openQ('Q-1', 'a', 'answered')];
    expect(hasUnresolved(resolvedLedger)).toBe(false);
  });

  it('filterQuestions: 按自定义谓词筛选账本条目', () => {
    const ledger = upsertQuestion([], openQ('Q-1', 'hash-a', 'open', 'REQ-1'));
    const withTwo = upsertQuestion(ledger, openQ('Q-2', 'hash-b', 'open', 'REQ-2'));
    const req1Only = filterQuestions(withTwo, (q) => q.relatedRequirementId === 'REQ-1');
    expect(req1Only.map((q) => q.questionId)).toEqual(['Q-1']);
  });

  // ---- questionId + contentHash + resumeId 三元幂等键 ----\
  it('upsertQuestion: 同 questionId+contentHash 但不同 resumeId 视为不同条目（不幂等覆盖）', () => {
    const ledger = upsertQuestion([], baseEntry({ questionId: 'Q-1', contentHash: 'hash-a', resumeId: 'resume-1' }));
    const diffResume = upsertQuestion(ledger, baseEntry({ questionId: 'Q-1', contentHash: 'hash-a', resumeId: 'resume-2' }));
    expect(diffResume).toHaveLength(2);
  });

  // ---- MAX_REOPEN_COUNT 常量 ----\
  it('upsertQuestion: 达到重开上限后保留旧状态与内容', () => {
    const capped: QuestionLedgerEntry[] = [{
      ...baseEntry({ contentHash: 'hash-old', status: 'answered' }),
      reopenCount: MAX_REOPEN_COUNT,
    }];
    const unchanged = upsertQuestion(capped, baseEntry({ contentHash: 'hash-new' }));
    expect(unchanged[0]).toMatchObject({
      contentHash: 'hash-old',
      status: 'answered',
      reopenCount: MAX_REOPEN_COUNT,
    });
  });

  it('MAX_REOPEN_COUNT 等于 10（设计上限）', () => {
    expect(MAX_REOPEN_COUNT).toBe(10);
  });
});
